    // ─── DOM Elements ──────────────────────────────────────────────────────
    const connectScreen   = document.getElementById('connect-screen');
    const terminalScreen  = document.getElementById('terminal-screen');
    const codeInput       = document.getElementById('code-input');
    const connectBtn      = document.getElementById('connect-btn');
    const errorMsg        = document.getElementById('error-msg');
    const connectingOvl   = document.getElementById('connecting-overlay');
    const statusCode      = document.getElementById('status-code');
    const terminalEl      = document.getElementById('terminal-container');
    const connIndicator   = document.getElementById('connection-indicator');
    const readonlyBadge   = document.getElementById('readonly-badge');
    const pasteBtn        = document.getElementById('paste-btn');
    const copyBtn         = document.getElementById('copy-btn');
    const clipToast       = document.getElementById('clipboard-toast');
    const kbdToggleBtn    = document.getElementById('kbd-toggle-btn');
    const fontDownBtn     = document.getElementById('font-down-btn');
    const fontUpBtn       = document.getElementById('font-up-btn');
    const tabBtn          = document.getElementById('tab-btn');
    const toastContainer  = document.getElementById('toast-container');
    const sessionTimerEl  = document.getElementById('session-timer');
    const sessionEndedOvl = document.getElementById('session-ended-overlay');
    const sessionEndedCloseBtn = document.getElementById('session-ended-close');

    // File upload DOM elements
    const fileUploadZone  = document.getElementById('file-upload-zone');
    const fileInput       = document.getElementById('file-input');
    const uploadBtn       = document.getElementById('upload-btn');
    const uploadProgress  = document.getElementById('upload-progress');
    const uploadFilename  = document.getElementById('upload-filename');
    const uploadBarFill   = document.getElementById('upload-bar-fill');
    const uploadPercent   = document.getElementById('upload-percent');

    // ─── Toast Notification System ────────────────────────────────────────
    const TOAST_MAX = 4;

    function showToast(message, type = 'info', duration = 4000) {
      const safeMessage = String(message ?? '');
      const safeType = ['info', 'success', 'warning', 'error'].includes(type) ? type : 'info';

      // Deduplicate: skip if same message is already visible
      const existing = toastContainer.querySelectorAll('.toast:not(.removing)');
      for (const t of existing) {
        if (t.dataset.msg === safeMessage) return;
      }

      const el = document.createElement('div');
      el.className = `toast toast-${safeType}`;
      el.dataset.msg = safeMessage;

      const msgEl = document.createElement('span');
      msgEl.className = 'toast-msg';
      msgEl.textContent = safeMessage;
      el.appendChild(msgEl);

      // Click to dismiss
      el.addEventListener('click', () => removeToast(el));

      toastContainer.appendChild(el);

      // Enforce max visible
      const all = toastContainer.querySelectorAll('.toast:not(.removing)');
      if (all.length > TOAST_MAX) {
        removeToast(all[0]);
      }

      // Auto-remove after duration
      el._timeout = setTimeout(() => removeToast(el), duration);
    }

    function removeToast(el) {
      if (!el || el.classList.contains('removing')) return;
      clearTimeout(el._timeout);
      el.classList.add('removing');
      setTimeout(() => {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 260);
    }

    // ─── State ─────────────────────────────────────────────────────────────
    let ws          = null;
    let terminal    = null;
    let fitAddon    = null;
    let keyPair     = null;
    let sharedKey   = null;
    let sessionCode = '';
    let fingerprintPromptEl = null;

    // Phase 2: Heartbeat & Reconnect state
    let heartbeatInterval = null;
    let missedPings = 0;
    let reconnectInterval = null;
    let isReconnecting = false;
    let sessionEnded = false;
    let hostWaitingForReconnect = false;
    let awaitingHostAuthorization = false;
    let previousIndicatorState = 'relay';
    let reconnectDeadline = null;          // Timestamp: stop retrying after this
    let inflightReconnectWs = null;        // Track the in-flight reconnect socket
    const HEARTBEAT_MS = 5000;
    const MAX_MISSED = 2;
    const RECONNECT_MS = 5000;
    const RECONNECT_WINDOW_MS = 2 * 60 * 1000; // 2 minutes — matches relay rejoin window

    // Session duration timer state
    let sessionStartTime = null;
    let sessionTimerInterval = null;

    // Phase 3: Feature state
    let isReadOnly = false;
    let readOnlyHint = false;
    let sessionConfigApplied = false;
    let currentFontSize = 14;
    const isMobile = navigator.maxTouchPoints > 0;

    // Disposable listener removers — cleaned up in resetToConnectScreen()
    let terminalDisposables = [];

    // Phase 4: WebRTC state
    let peerConnection = null;
    let dataChannel = null;
    let useDataChannel = false;
    let sameLAN = false;
    let peerSameLAN = false;
    let iceTimer = null;
    let dcTimer = null;
    let pendingIceCandidates = [];  // Queue ICE candidates arriving before the offer/peerConnection

    // File upload state
    const FILE_CHUNK_SIZE = 16 * 1024; // 16KB raw per chunk
    let activeUpload = null; // { id, name, size, totalChunks, sentChunks }

    // ─── Relay URLs (Fallback list) ──────────────────────────────────────────
    const DEFAULT_RELAYS = [
      'wss://relay.dhananjaybalekar.in'
    ];

    function getRelayUrls() {
      const params = new URLSearchParams(window.location.search);
      const custom = params.get('relay');
      if (custom) return [custom];
      
      // If the client is served directly from a relay server, use its origin automatically.
      // Skip self-detection only for known static/CDN hosts that aren't relay servers.
      const staticHosts = ['peerterm.dhananjaybalekar.in'];
      if (!staticHosts.includes(location.hostname)) {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const selfRelay = `${proto}//${location.host}`;
        // Prepend self-origin and deduplicate against defaults
        const combined = [selfRelay, ...DEFAULT_RELAYS.filter(u => u !== selfRelay)];
        return combined;
      }
      
      // Static site / CDN — use hardcoded defaults
      return DEFAULT_RELAYS;
    }
    const RELAY_URLS = getRelayUrls();

    // ═════════════════════════════════════════════════════════════════════════
    // ENCRYPTION (ECDH P-256 + AES-256-GCM) — must match host exactly
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * Generate an ephemeral ECDH P-256 key pair.
     */
    async function generateKeyPair() {
      return await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey']
      );
    }

    /**
     * Safely convert a Uint8Array or byte buffer to a base64 string
     * in chunks (8KB) to prevent "Maximum call stack size exceeded" errors
     * on large payloads (e.g. large pastes, terminal outputs, file transfers).
     */
    function bytesToBase64(bytes) {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const CHUNK_SIZE = 8192;
      let binary = '';
      for (let i = 0; i < u8.length; i += CHUNK_SIZE) {
        binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK_SIZE));
      }
      return btoa(binary);
    }

    /**
     * Safely convert a base64 string to a Uint8Array.
     */
    function base64ToBytes(base64) {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }

    /**
     * Export a public key to base64 (raw format).
     */
    async function exportPublicKey(publicKey) {
      const raw = await crypto.subtle.exportKey('raw', publicKey);
      return bytesToBase64(raw);
    }

    /**
     * Import a peer's public key from base64.
     */
    async function importPublicKey(base64) {
      const raw = base64ToBytes(base64);
      return await crypto.subtle.importKey(
        'raw',
        raw,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
    }

    /**
     * Derive the shared AES-256-GCM key using ECDH.
     * Both sides derive the identical key independently.
     */
    async function deriveSharedKey(privateKey, peerPublicKey) {
      return await crypto.subtle.deriveKey(
        { name: 'ECDH', public: peerPublicKey },
        privateKey,
        { name: 'AES-GCM', length: 256 },
        false,                       // extractable: false
        ['encrypt', 'decrypt']       // usages
      );
    }

    /**
     * Compute the short authentication string displayed by both peers.
     */
    async function fingerprintPublicKeys(code, hostPublicKeyBase64, clientPublicKeyBase64) {
      const transcript = [
        'PeerTerm SAS v1',
        String(code || ''),
        String(hostPublicKeyBase64 || ''),
        String(clientPublicKeyBase64 || ''),
      ].join('\n');

      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(transcript)
      );
      const hex = Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase()
        .slice(0, 16);
      return hex.match(/.{1,4}/g).join('-');
    }

    /**
     * Encrypt plaintext with AES-256-GCM.
     * Returns base64( random_12_byte_IV + ciphertext ).
     */
    async function encrypt(key, plaintext) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encoded = new TextEncoder().encode(plaintext);
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        encoded
      );
      // Combine IV + ciphertext
      const combined = new Uint8Array(iv.length + ciphertext.byteLength);
      combined.set(iv, 0);
      combined.set(new Uint8Array(ciphertext), iv.length);
      return bytesToBase64(combined);
    }

    /**
     * Decrypt a base64 AES-GCM message.
     * Splits first 12 bytes as IV, rest as ciphertext.
     */
    async function decrypt(key, base64data) {
      const combined = base64ToBytes(base64data);
      const iv = combined.slice(0, 12);
      const ciphertext = combined.slice(12);

      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ciphertext
      );
      return new TextDecoder().decode(plaintext);
    }

    // ═════════════════════════════════════════════════════════════════════════
    // ANALYTICS & UI LOGIC
    // ═════════════════════════════════════════════════════════════════════════

    function trackEvent(eventName, params = {}) {
      try {
        if (typeof gtag === 'function') {
          gtag('event', eventName, params);
        }
      } catch (err) {
        console.warn('[Analytics] Failed to send event:', err);
      }
    }

    let connectionSource = 'manual';

    // Only allow digits in the code input
    codeInput.addEventListener('input', () => {
      codeInput.value = codeInput.value.replace(/\D/g, '').slice(0, 6);
      hideError();
    });

    // Connect on Enter key
    codeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') connectBtn.click();
    });

    // Connect button click
    connectBtn.addEventListener('click', () => {
      const code = codeInput.value.trim();
      if (code.length !== 6) {
        showError('Please enter a 6-digit code');
        return;
      }
      connectionSource = 'manual';
      startConnection(code);
    });

    // ─── QR Code Auto-Connect ──────────────────────────────────────────────
    // If the URL contains ?code=XXXXXX (e.g. from scanning a QR code),
    // auto-fill the input and connect immediately.
    {
      const urlParams = new URLSearchParams(window.location.search);
      const prefilledCode = urlParams.get('code');

      if (prefilledCode && /^\d{6}$/.test(prefilledCode)) {
        // Strip the code from the URL to prevent it from lingering in browser history
        const cleanUrl = window.location.pathname + window.location.hash;
        window.history.replaceState({}, '', cleanUrl || '/');

        // Pre-fill and auto-connect
        codeInput.value = prefilledCode;
        connectionSource = 'url';
        // Small delay to let the page finish rendering before connecting
        setTimeout(() => startConnection(prefilledCode), 100);
      }
    }

    function showError(msg) {
      errorMsg.textContent = String(msg ?? '');
      errorMsg.classList.add('visible');
    }

    function hideError() {
      errorMsg.classList.remove('visible');
    }

    function setLoading(loading) {
      connectBtn.disabled = loading;
      codeInput.disabled = loading;
      if (loading) {
        connectBtn.classList.add('loading');
      } else {
        connectBtn.classList.remove('loading');
      }
    }

    function closeFingerprintPrompt() {
      if (fingerprintPromptEl && fingerprintPromptEl.parentNode) {
        fingerprintPromptEl.parentNode.removeChild(fingerprintPromptEl);
      }
      fingerprintPromptEl = null;
    }

    function verifyFingerprint(fingerprint) {
      closeFingerprintPrompt();

      return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'fingerprint-overlay';

        const dialog = document.createElement('div');
        dialog.className = 'fingerprint-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'fingerprint-title');

        const title = document.createElement('h2');
        title.id = 'fingerprint-title';
        title.textContent = 'Verify host fingerprint';

        const desc = document.createElement('p');
        desc.textContent = 'Ask the host to read their fingerprint before terminal access starts.';

        const codeEl = document.createElement('div');
        codeEl.className = 'fingerprint-code';
        codeEl.textContent = String(fingerprint ?? '');

        const actions = document.createElement('div');
        actions.className = 'fingerprint-actions';

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'fingerprint-confirm';
        confirmBtn.textContent = 'I verified it matches';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'fingerprint-cancel';
        cancelBtn.textContent = 'Disconnect';

        actions.appendChild(confirmBtn);
        actions.appendChild(cancelBtn);
        dialog.appendChild(title);
        dialog.appendChild(desc);
        dialog.appendChild(codeEl);
        dialog.appendChild(actions);
        overlay.appendChild(dialog);

        const finish = (verified) => {
          closeFingerprintPrompt();
          resolve(verified);
        };

        confirmBtn.addEventListener('click', () => finish(true));
        cancelBtn.addEventListener('click', () => finish(false));

        fingerprintPromptEl = overlay;
        document.body.appendChild(overlay);
        confirmBtn.focus();
      });
    }

    // ═════════════════════════════════════════════════════════════════════════
    // CONNECTION FLOW
    // ═════════════════════════════════════════════════════════════════════════

    function startConnection(code) {
      sessionCode = code;
      sessionEnded = false;
      hideError();
      setLoading(true);
      updateConnIndicator('connecting');

      // Track connection attempt
      trackEvent('session_join_attempt', {
        source: connectionSource
      });

      connectToRelay(code, 0);
    }

    /**
     * Core WebSocket connection logic. Extracted so reconnect can call it too.
     * When called during reconnection, closes any in-flight reconnect socket
     * first to prevent overlapping WebSockets.
     */
    function connectToRelay(code, urlIndex = 0) {
      if (urlIndex >= RELAY_URLS.length) {
        setLoading(false);
        showError('All relay servers failed to connect');
        trackEvent('session_join_failed', {
          reason: 'All relay servers failed to connect',
          is_reconnecting: isReconnecting
        });
        return;
      }

      // Close any in-flight reconnect socket to prevent overlapping connections
      if (inflightReconnectWs) {
        try {
          inflightReconnectWs.onopen = null;
          inflightReconnectWs.onmessage = null;
          inflightReconnectWs.onerror = null;
          inflightReconnectWs.onclose = null;
          if (inflightReconnectWs.readyState === WebSocket.CONNECTING ||
              inflightReconnectWs.readyState === WebSocket.OPEN) {
            inflightReconnectWs.close();
          }
        } catch {}
        inflightReconnectWs = null;
      }

      const url = RELAY_URLS[urlIndex];
      const newWs = new WebSocket(url);
      ws = newWs;

      // Track this socket during reconnection so we can abort it later
      if (isReconnecting) {
        inflightReconnectWs = newWs;
      }
      
      let isConnected = false;

      newWs.onopen = () => {
        // Stale socket — a newer attempt superseded us
        if (ws !== newWs) {
          try { newWs.close(); } catch {}
          return;
        }
        isConnected = true;
        newWs.send(JSON.stringify({ type: 'client-join', code }));
      };

      newWs.onmessage = async (event) => {
        // Stale socket guard
        if (ws !== newWs) return;

        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (msg.type) {
          // ─── Error from relay ─────────────────────────────────────────
          case 'error':
            trackEvent('session_join_failed', {
              reason: msg.msg || 'Connection failed',
              is_reconnecting: isReconnecting
            });
            if (isReconnecting) {
              if (msg.msg === 'Session already in use' || msg.msg === 'Host is reconnecting. Try again shortly.') {
                // Transient reconnect state; retry on the next reconnect tick.
                if (newWs.readyState === WebSocket.OPEN) newWs.close();
                return;
              }
              // During reconnect, errors mean session is gone
              sessionEnded = true;
              stopReconnecting();
              if (terminal) {
                terminal.write('\r\n\x1b[1;31m Session has ended.\x1b[0m\r\n');
                updateStatusDot('red');
                updateConnIndicator('lost');
              }
              setTimeout(() => showSessionEndedModal(), 3000);
            } else {
              setLoading(false);
              showError(msg.msg || 'Connection failed');
              // Toast for specific error messages
              if (msg.msg === 'Invalid or expired code') {
                showToast('Invalid or expired code', 'error');
              } else if (msg.msg === 'Too many attempts. Try again in 60 seconds.') {
                showToast('Too many attempts. Try again in 60 seconds.', 'error');
              } else if (msg.msg === 'Session already in use') {
                showToast('Session is already in use', 'error');
              } else if (msg.msg) {
                showToast(msg.msg, 'error');
              }
              newWs.close();
            }
            break;

          // ─── Host is connected, start key exchange ────────────────────
          case 'host-connected':
            // Reconnect succeeded — clear in-flight tracking
            if (inflightReconnectWs === newWs) inflightReconnectWs = null;

            if (isWebRTCActive()) {
              console.log('[PeerTerm] WS reconnected, but direct WebRTC is active. Keeping existing session keys.');
              stopReconnecting();
              startHeartbeat();
              break;
            }
            sessionConfigApplied = false;
            readOnlyHint = msg.readonly === true;
            // UNTRUSTED - relay envelope hint only.
            // Real enforcement comes from encrypted session-config.
            if (readOnlyHint) {
              showViewOnlyBadge();
            } else if (!isReconnecting) {
              hideViewOnlyBadge();
            }
            if (!isReconnecting) {
              connectingOvl.classList.add('visible');
            }
            keyPair = await generateKeyPair();
            break;

          // ─── Key exchange — receive host's public key ─────────────────
          case 'key-exchange': {
            if (!keyPair) return;
            const hostPublicKey = msg.publicKey;
            const peerPubKey = await importPublicKey(hostPublicKey);
            sharedKey = await deriveSharedKey(keyPair.privateKey, peerPubKey);
            sessionConfigApplied = false;

            const ourPubKey = await exportPublicKey(keyPair.publicKey);
            newWs.send(JSON.stringify({ type: 'key-exchange', publicKey: ourPubKey }));

            const isSecureMode = msg.secureMode === true;

            if (isSecureMode) {
              const fingerprint = await fingerprintPublicKeys(sessionCode, hostPublicKey, ourPubKey);
              const verified = await verifyFingerprint(fingerprint);
              if (!verified) {
                sessionEnded = true;
                if (ws && ws.readyState === WebSocket.OPEN) ws.close();
                resetToConnectScreen();
                showError('Fingerprint verification cancelled');
                return;
              }

              awaitingHostAuthorization = true;
              showToast('Fingerprint verified. Encrypted tunnel pending host authorization.', 'success', 6000);

              if (isReconnecting) {
                stopReconnecting();
                if (terminal) {
                  terminal.write('\r\n\x1b[1;32m Fingerprint verified. Waiting for host authorization...\x1b[0m\r\n');
                }
                showToast('Waiting for host authorization', 'info', 6000);
                updateStatusDot('green');
                updateConnIndicator('relay');
              } else if (hostWaitingForReconnect) {
                hostWaitingForReconnect = false;
                showToast('Fingerprint verified. Waiting for host authorization.', 'info', 6000);
                updateStatusDot('green');
                updateConnIndicator('relay');
              } else {
                showTerminal();
              }
            } else {
              awaitingHostAuthorization = false;
              showToast('Encrypted tunnel active', 'success');

              if (isReconnecting) {
                stopReconnecting();
                if (terminal) {
                  terminal.write('\r\n\x1b[1;32m Reconnected\x1b[0m\r\n');
                }
                showToast('Reconnected', 'success');
                updateStatusDot('green');
                updateConnIndicator('relay');
              } else if (hostWaitingForReconnect) {
                hostWaitingForReconnect = false;
                showToast('Host session restored', 'success');
                updateStatusDot('green');
                updateConnIndicator('relay');
              } else {
                showTerminal();
              }
            }
            break;
          }

          // ─── Phase 4: WebRTC signaling messages ───────────────────────────
          case 'signal':
            if (sharedKey) {
              try {
                const plaintext = await decrypt(sharedKey, msg.payload);
                handleSignalMessage(JSON.parse(plaintext));
              } catch (err) {
                console.error('[WebRTC] Signal decryption failed:', err);
              }
            }
            break;

          // ─── Heartbeat from host ──────────────────────────────────────
          case 'heartbeat':
            missedPings = 0;
            if (hostWaitingForReconnect) {
              hostWaitingForReconnect = false;
              if (terminal) {
                terminal.write('\r\n\x1b[1;32m Host connection restored.\x1b[0m\r\n');
                showToast('Host reconnected', 'success');
                updateStatusDot('green');
                updateConnIndicator(previousIndicatorState);
              }
              startHeartbeat();
            }
            break;

          // ─── Encrypted data from host (PTY output) ────────────────────
          case 'data':
            if (!sharedKey) return;
            try {
              // Check for resize message from host
              if (msg.meta === 'resize') {
                if (!terminal) return;
                const resizeData = JSON.parse(await decrypt(sharedKey, msg.payload));
                if (resizeData.type === 'resize' && resizeData.cols && resizeData.rows) {
                  terminal.resize(resizeData.cols, resizeData.rows);
                }
                break;
              }
              // Check for session configuration envelope from host
              if (msg.meta === 'session-config') {
                const configData = JSON.parse(await decrypt(sharedKey, msg.payload));
                if (configData && configData.type === 'session-config') {
                  applySessionConfig(configData);
                }
                break;
              }
              const plaintext = await decrypt(sharedKey, msg.payload);
              handleDecryptedHostMessage(plaintext);
            } catch (err) {
              console.error('Decryption error:', err);
            }
            break;

          // ─── Host PTY exited normally ─────────────────────────────────
          case 'session-ended':
            sessionEnded = true;
            stopHeartbeat();
            stopReconnecting();
            if (terminal) {
              terminal.write('\r\n\x1b[1;32m Shell exited. Session ended.\x1b[0m\r\n');
              updateStatusDot('red');
              updateConnIndicator('lost');
            }
            showToast('Host ended the session', 'error', 5000);
            setTimeout(() => showSessionEndedModal(), 3000);
            break;

          // ─── Session expired (rejoin window passed or code expired) ───
          case 'session-expired':
            sessionEnded = true;
            hostWaitingForReconnect = false;
            stopHeartbeat();
            stopReconnecting();
            if (terminal) {
              const expMsg = msg.msg || 'Session has ended.';
              terminal.write(`\r\n\x1b[1;31m ${expMsg}\x1b[0m\r\n`);
              updateStatusDot('red');
              updateConnIndicator('lost');
              showToast('Session has ended', 'error', 5000);
            }
            setTimeout(() => showSessionEndedModal(), 3000);
            break;

          case 'host-reconnecting':
            if (isWebRTCActive()) {
              showToast('Relay connection lost. Direct session is still active.', 'warning', 6000);
              updateStatusDot('green');
              updateConnIndicator('direct');
              break;
            }
            waitForHostReconnect();
            showToast('Host lost connection. Waiting for host to reconnect...', 'warning', 6000);
            break;
          // ─── Host reconnected after IP change/drop ────────────────────
          case 'host-reconnected':
            if (isWebRTCActive()) {
              hostWaitingForReconnect = false;
              missedPings = 0;
              showToast('Relay connection restored', 'success');
              updateStatusDot('green');
              updateConnIndicator('direct');
              startHeartbeat();
              break;
            }

            stopHeartbeat();
            missedPings = 0;
            sharedKey = null;
            keyPair = await generateKeyPair();
            if (terminal) {
              terminal.write('\r\n\x1b[1;32m Host reconnected. Resuming session.\x1b[0m\r\n');
              showToast('Host reconnected', 'success');
              updateStatusDot('yellow');
              updateConnIndicator('reconnecting');
            }
            break;

          // ─── Host disconnected ────────────────────────────────────────
          case 'peer-disconnected':
            if (isWebRTCActive()) {
              console.log('[PeerTerm] Host relay connection lost, but direct DataChannel is still active.');
              break;
            }
            stopHeartbeat();
            sharedKey = null;
            keyPair = null;
            // Phase 4: Clean up WebRTC on peer disconnect
            cleanupWebRTC();

            if (msg.reason === 'host-ended') {
              // Host deliberately closed — no reconnect
              sessionEnded = true;
              stopReconnecting();
              if (terminal) {
                terminal.write('\r\n\x1b[1;31m Host ended the session.\x1b[0m\r\n');
                showToast('Host ended the session', 'error', 5000);
                updateStatusDot('red');
                updateConnIndicator('lost');
              }
              setTimeout(() => showSessionEndedModal(), 3000);
            } else {
              if (terminal) {
                terminal.write('\r\n\x1b[1;33m Connection lost. Attempting to reconnect...\x1b[0m\r\n');
                showToast('Connection lost. Attempting to reconnect...', 'warning', 5000);
                updateStatusDot('yellow');
                updateConnIndicator('reconnecting');
              }
              beginReconnecting();
            }
            break;
        }
      };

      newWs.onerror = () => {
        // Stale socket guard
        if (ws !== newWs) return;

        if (!isConnected && urlIndex + 1 < RELAY_URLS.length) {
          // Silent fallback to next relay
          connectToRelay(code, urlIndex + 1);
        } else if (isReconnecting) {
          // Silent — reconnect loop will retry
        } else if (!isConnected) {
          setLoading(false);
          showError('Could not connect to relay server');
        }
      };

      newWs.onclose = () => {
        // Stale socket guard
        if (ws !== newWs) return;

        // Clean up in-flight tracking
        if (inflightReconnectWs === newWs) inflightReconnectWs = null;

        if (!isConnected && urlIndex + 1 < RELAY_URLS.length) {
          // Fallback is handled by onerror usually, but we abort here just in case
          return;
        }

        setLoading(false);

        // If we're in a live session and WS drops unexpectedly, start reconnecting
        if (terminal && !isReconnecting && !sessionEnded) {
          stopHeartbeat();

          if (isWebRTCActive()) {
            showToast('Relay connection lost. Direct session is still active.', 'warning', 5000);
            updateStatusDot('green');
            updateConnIndicator('direct');
            beginReconnecting();
            return;
          }

          sharedKey = null;
          keyPair = null;
          // Phase 4: Clean up WebRTC on WS drop
          cleanupWebRTC();
          if (terminal) {
            terminal.write('\r\n\x1b[1;33m Connection lost. Attempting to reconnect...\x1b[0m\r\n');
            showToast('Connection lost. Attempting to reconnect...', 'warning', 5000);
            updateStatusDot('yellow');
            updateConnIndicator('reconnecting');
          }
          beginReconnecting();
        }
      };
    }

    // ═════════════════════════════════════════════════════════════════════════
    // TERMINAL
    // ═════════════════════════════════════════════════════════════════════════

    function showViewOnlyBadge() {
      readonlyBadge.style.display = 'flex';
    }

    function hideViewOnlyBadge() {
      readonlyBadge.style.display = 'none';
    }

    function setReadonly(readonly, suppressToast = false) {
      isReadOnly = readonly === true;
      readOnlyHint = false;

      if (isReadOnly) {
        showViewOnlyBadge();
        if (!suppressToast) {
          showToast('View only mode', 'info');
        }
        pasteBtn.style.display = 'none';
        if (tabBtn) tabBtn.disabled = true;
        // Hide file upload in readonly mode
        if (fileUploadZone) fileUploadZone.style.display = 'none';
      } else {
        hideViewOnlyBadge();
        pasteBtn.style.display = '';
        if (tabBtn) tabBtn.disabled = false;
        // Show file upload if not readonly
        if (fileUploadZone) {
          fileUploadZone.style.display = '';
        }
      }

      if (terminal) {
        terminal.options.disableStdin = isReadOnly;
        terminal.options.cursorBlink = !isReadOnly;
      }
    }

    function applySessionConfig(config) {
      // Trusted: came from the host through the encrypted tunnel.
      const isDynamicChange = sessionConfigApplied;
      const prevReadonly = isReadOnly;

      sessionConfigApplied = true;

      if (isDynamicChange) {
        if (typeof config.readonly === 'boolean' && config.readonly !== prevReadonly) {
          setReadonly(config.readonly, true);
          if (config.readonly) {
            showToast('Host switched session to Read-Only mode', 'info');
          } else {
            showToast('Host granted write access (Interactive mode)', 'success');
          }
        }
      } else {
        setReadonly(config.readonly);
      }

      if (awaitingHostAuthorization) {
        awaitingHostAuthorization = false;
        showToast('Host authorized encrypted tunnel', 'success');
        updateStatusDot('green');
        updateConnIndicator('relay');
        startHeartbeat();
        if (terminal && terminal.cols && terminal.rows) {
          (async () => {
            try {
              const resizeJson = JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
              const payload = await encrypt(sharedKey, resizeJson);
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'data', payload, meta: 'resize' }));
              }
            } catch {}
          })();
        }
      }
      console.debug('[PeerTerm] Session config', {
        shell: config.shell,
        startPath: config.startPath,
        version: config.version,
      });
    }

    function handleDecryptedHostMessage(plaintext) {

      // Handle file upload ack/error responses from host
      try {
        const parsed = JSON.parse(plaintext);
        if (parsed && parsed.type === 'file-ack') {
          resetUploadUI();
          showToast(`File uploaded: ${parsed.name || 'file'}`, 'success');
          return;
        }
        if (parsed && parsed.type === 'file-error') {
          resetUploadUI();
          showToast(`Upload failed: ${parsed.msg || 'unknown error'}`, 'error');
          return;
        }
      } catch {
        // Not JSON — it's normal PTY output, fall through
      }

      if (awaitingHostAuthorization) return;

      if (terminal) {
        terminal.write(plaintext);
      }
    }

    function markDataChannelInactive(reason) {
      if (useDataChannel) {
        console.warn(`[WebRTC] ${reason} — falling back to relay`);
        useDataChannel = false;
        updateConnIndicator('relay');
      }
    }

    function sendViaRelay(payload, meta) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;

      const msg = { type: 'data', payload };
      if (meta) msg.meta = meta;

      try {
        ws.send(JSON.stringify(msg));
        return true;
      } catch {
        return false;
      }
    }

    function sendEncryptedToHost(payload, options = {}) {
      const directPayload = options.directPayload || payload;

      if (useDataChannel) {
        if (dataChannel && dataChannel.readyState === 'open') {
          try {
            dataChannel.send(directPayload);
            return true;
          } catch {
            markDataChannelInactive('DataChannel send failed');
          }
        } else {
          markDataChannelInactive('DataChannel unavailable');
        }
      }

      return sendViaRelay(payload, options.meta);
    }

    function showTerminal() {
      // Hide connect screen, show terminal
      document.body.classList.add('terminal-active');
      connectScreen.style.display = 'none';
      connectingOvl.classList.remove('visible');
      terminalScreen.classList.add('active');
      statusCode.textContent = `Session ${sessionCode}`;
      updateConnIndicator('relay');

      // Start session duration timer
      startSessionTimer();

      // When a connection is established and terminal is ready
      trackEvent('session_connected', {
        mode: (isReadOnly || readOnlyHint) ? 'view_only' : 'interactive',
        transport: 'relay'
      });

      // Read-only mode setup
      if (isReadOnly || readOnlyHint) {
        showViewOnlyBadge();
      } else {
        hideViewOnlyBadge();
      }
      pasteBtn.style.display = isReadOnly ? 'none' : '';

      // Initialize xterm.js
      terminal = new Terminal({
        cursorBlink: !isReadOnly,
        cursorStyle: 'bar',
        fontSize: currentFontSize,
        fontFamily: "'JetBrains Mono', 'Cascadia Code', 'Fira Code', monospace",
        disableStdin: isReadOnly,
        theme: {
          background: '#0c1018',
          foreground: '#e2e8f0',
          cursor: '#38bdf8',
          cursorAccent: '#0c1018',
          selectionBackground: 'rgba(56, 189, 248, 0.2)',
          selectionForeground: '#f1f5f9',
          black: '#1e293b',
          red: '#f87171',
          green: '#34d399',
          yellow: '#fbbf24',
          blue: '#60a5fa',
          magenta: '#c084fc',
          cyan: '#22d3ee',
          white: '#e2e8f0',
          brightBlack: '#475569',
          brightRed: '#fca5a5',
          brightGreen: '#6ee7b7',
          brightYellow: '#fde68a',
          brightBlue: '#93c5fd',
          brightMagenta: '#d8b4fe',
          brightCyan: '#67e8f9',
          brightWhite: '#f8fafc',
        },
        allowProposedApi: true,
      });

      fitAddon = new FitAddon.FitAddon();
      terminal.loadAddon(fitAddon);
      terminal.open(terminalEl);
      fitAddon.fit();

      // Send initial terminal dimensions to host so PTY matches browser size
      if (sharedKey && !awaitingHostAuthorization && terminal.cols && terminal.rows) {
        (async () => {
          try {
            const resizeJson = JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
            const payload = await encrypt(sharedKey, resizeJson);
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'data', payload, meta: 'resize' }));
            }
          } catch {}
        })();
      }

      // Handle terminal input → encrypt → send to host
      terminal.onData(async (data) => {
        if (!sharedKey || isReadOnly || hostWaitingForReconnect || awaitingHostAuthorization) return;
        try {
          const payload = await encrypt(sharedKey, data);
          sendEncryptedToHost(payload);
        } catch (err) {
          console.error('Encryption error:', err);
        }
      });

      // Terminal resize → encrypt → send to host
      terminal.onResize(async ({ cols, rows }) => {
        if (!sharedKey || awaitingHostAuthorization) return;
        try {
          const resizeJson = JSON.stringify({ type: 'resize', cols, rows });
          const payload = await encrypt(sharedKey, resizeJson);
          sendEncryptedToHost(payload, {
            directPayload: JSON.stringify({ _meta: 'resize', payload }),
            meta: 'resize',
          });
        } catch {}
      });

      // Handle window resize → refit terminal (tracked for cleanup)
      const onWindowResize = () => { if (fitAddon) fitAddon.fit(); };
      window.addEventListener('resize', onWindowResize);
      terminalDisposables.push(() => window.removeEventListener('resize', onWindowResize));

      // ─── Clipboard: Copy on selection ──────────────────────────────────
      let lastMouseUp = { x: 0, y: 0 };
      const onMouseUp = (e) => { lastMouseUp = { x: e.clientX, y: e.clientY }; };
      terminalEl.addEventListener('mouseup', onMouseUp);
      terminalDisposables.push(() => terminalEl.removeEventListener('mouseup', onMouseUp));

      terminal.onSelectionChange(() => {
        const sel = terminal.getSelection();
        if (sel && sel.length > 0) {
          // Position copy button just above where the selection ended
          const btnWidth = 50;
          const btnHeight = 28;
          let top = lastMouseUp.y - btnHeight - 8;
          let left = lastMouseUp.x - btnWidth / 2;

          // Keep within viewport
          if (top < 4) top = lastMouseUp.y + 8;
          if (left < 4) left = 4;
          if (left + btnWidth > window.innerWidth - 4) left = window.innerWidth - btnWidth - 4;

          copyBtn.style.top = `${top}px`;
          copyBtn.style.left = `${left}px`;
          copyBtn.textContent = 'Copy';
          copyBtn.classList.remove('copied');
          copyBtn.classList.add('visible');
        } else {
          copyBtn.classList.remove('visible');
        }
      });

      // ─── Clipboard: Keyboard shortcuts ─────────────────────────────────
      terminal.attachCustomKeyEventHandler((e) => {
        // Ctrl+Shift+C → copy
        if (e.ctrlKey && e.shiftKey && e.key === 'C' && e.type === 'keydown') {
          doCopy();
          return false;
        }
        // Ctrl+Shift+V → paste
        if (e.ctrlKey && e.shiftKey && e.key === 'V' && e.type === 'keydown') {
          doPaste();
          return false;
        }
        return true;
      });

      // ─── Mobile: tap terminal to focus ─────────────────────────────────────
      if (isMobile) {
        const onTouchStart = () => { terminal.focus(); };
        terminalEl.addEventListener('touchstart', onTouchStart);
        terminalDisposables.push(() => terminalEl.removeEventListener('touchstart', onTouchStart));
      }

      // Focus terminal
      terminal.focus();

      // Start heartbeat after terminal is ready
      if (!awaitingHostAuthorization) {
        startHeartbeat();
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // CLIPBOARD
    // ═════════════════════════════════════════════════════════════════════════

    copyBtn.addEventListener('click', () => doCopy());

    pasteBtn.addEventListener('click', () => doPaste());

    function doCopy() {
      if (!terminal) return;
      const sel = terminal.getSelection();
      if (!sel) return;

      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(sel).then(() => {
          showCopiedFeedback();
          showToast('Copied to clipboard', 'success', 2000);
        }).catch(() => {
          fallbackCopy(sel);
        });
      } else {
        fallbackCopy(sel);
      }
    }

    function fallbackCopy(text) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showCopiedFeedback();
      } catch {
        showClipToast('Copy failed. Please copy manually.');
        showToast('Clipboard access denied', 'error');
      }
    }

    function showCopiedFeedback() {
      copyBtn.textContent = '\u2713 Copied';
      copyBtn.classList.add('copied');
      setTimeout(() => {
        copyBtn.classList.remove('visible', 'copied');
      }, 1500);
    }

    async function doPaste() {
      if (!terminal || !sharedKey || isReadOnly || awaitingHostAuthorization) return;
      try {
        if (!navigator.clipboard || !navigator.clipboard.readText) {
          showClipToast('Clipboard access denied. Please paste manually.');
          showToast('Clipboard access denied', 'error');
          return;
        }
        const text = await navigator.clipboard.readText();
        if (!text) return;
        const payload = await encrypt(sharedKey, text);
        sendEncryptedToHost(payload);
      } catch {
        showClipToast('Clipboard access denied. Please paste manually.');
        showToast('Clipboard access denied', 'error');
      }
    }

    function showClipToast(msg) {
      clipToast.textContent = msg;
      clipToast.classList.add('visible');
      setTimeout(() => clipToast.classList.remove('visible'), 3000);
    }

    // Keyboard toggle button
    kbdToggleBtn.addEventListener('click', () => {
      if (terminal) terminal.focus();
    });

    // Tab button (mobile only)
    if (tabBtn) {
      tabBtn.addEventListener('click', async () => {
        if (isReadOnly || !sharedKey || !terminal) return;
        tabBtn.classList.add('active');
        setTimeout(() => tabBtn.classList.remove('active'), 150);
        
        try {
          const payload = await encrypt(sharedKey, '\t');
          sendEncryptedToHost(payload);
        } catch {}
      });
    }

    // Font size buttons
    fontDownBtn.addEventListener('click', () => {
      if (currentFontSize > 10 && terminal) {
        currentFontSize -= 2;
        terminal.options.fontSize = currentFontSize;
        if (fitAddon) fitAddon.fit();
      }
    });

    fontUpBtn.addEventListener('click', () => {
      if (currentFontSize < 20 && terminal) {
        currentFontSize += 2;
        terminal.options.fontSize = currentFontSize;
        if (fitAddon) fitAddon.fit();
      }
    });

    // ═════════════════════════════════════════════════════════════════════════
    // CONNECTION INDICATOR
    // ═════════════════════════════════════════════════════════════════════════

    function updateConnIndicator(state) {
      const states = {
        connecting:    '\u23F3 Connecting...',
        negotiating:   'Establishing direct connection...',
        direct:        '\uD83D\uDFE2 Direct (Local)',
        relay:         '\uD83D\uDD34 Relay',
        reconnecting:  '\uD83D\uDFE1 Reconnecting...',
        lost:          '\u274C Connection Lost',
      };
      if (connIndicator) {
        connIndicator.textContent = states[state] || '';
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // SESSION DURATION TIMER
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * Format elapsed milliseconds as MM:SS or HH:MM:SS when >= 1 hour.
     */
    function formatElapsed(ms) {
      const totalSeconds = Math.floor(ms / 1000);
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;

      const pad = (n) => String(n).padStart(2, '0');

      if (hours > 0) {
        return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
      }
      return `${pad(minutes)}:${pad(seconds)}`;
    }

    function startSessionTimer() {
      stopSessionTimer();
      sessionStartTime = Date.now();

      // Show the timer element
      if (sessionTimerEl) {
        sessionTimerEl.textContent = '00:00';
        sessionTimerEl.classList.add('active');
      }

      sessionTimerInterval = setInterval(() => {
        if (!sessionStartTime || !sessionTimerEl) return;
        const elapsed = Date.now() - sessionStartTime;
        sessionTimerEl.textContent = formatElapsed(elapsed);
      }, 1000);
    }

    function stopSessionTimer() {
      if (sessionTimerInterval) {
        clearInterval(sessionTimerInterval);
        sessionTimerInterval = null;
      }
      sessionStartTime = null;
      if (sessionTimerEl) {
        sessionTimerEl.classList.remove('active');
        sessionTimerEl.textContent = '00:00';
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // PHASE 4: WebRTC LOCAL P2P
    // ═══════════════════════════════════════════════════════════════════════════

    const LOCAL_IP_REGEX = /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/;
    const ICE_TIMEOUT_MS = 3000;
    const DC_OPEN_TIMEOUT_MS = 5000;

    /**
     * Parse an ICE candidate string to check if it's a "host" type
     * with a local/private IP address.
     */
    function isHostCandidate(candidateStr) {
      if (!candidateStr) return false;
      const typMatch = candidateStr.match(/typ\s+(\S+)/);
      if (!typMatch) return false;
      if (typMatch[1] !== 'host') return false;
      // Check for private IP
      const ipMatch = candidateStr.match(/(\d+\.\d+\.\d+\.\d+)/);
      if (ipMatch && LOCAL_IP_REGEX.test(ipMatch[1])) return true;
      // IPv6 link-local
      if (candidateStr.includes('fe80::')) return true;
      // typ host is enough
      return true;
    }

    /**
     * Helper to encrypt and send WebRTC signaling messages.
     */
    async function sendEncryptedSignal(payloadObj) {
      if (ws && ws.readyState === WebSocket.OPEN && sharedKey) {
        try {
          const payloadStr = JSON.stringify(payloadObj);
          const encryptedPayload = await encrypt(sharedKey, payloadStr);
          ws.send(JSON.stringify({ type: 'signal', payload: encryptedPayload }));
        } catch (err) {
          console.error('[WebRTC] Signal encryption failed:', err);
        }
      }
    }

    /**
     * Handle incoming WebRTC signaling messages from the host via relay.
     */
    function handleSignalMessage(payload) {
      if (!payload || !payload.kind) return;

      switch (payload.kind) {
        case 'offer':
          setupWebRTC(payload);
          break;

        case 'ice':
          if (peerConnection && payload.candidate) {
            // Check if remote candidate is host type
            if (!peerSameLAN && isHostCandidate(payload.candidate)) {
              peerSameLAN = true;
              console.log('[WebRTC] Remote host-type ICE candidate found');
            }
            try {
              peerConnection.addIceCandidate(new RTCIceCandidate({
                candidate: payload.candidate,
                sdpMid: payload.mid || '0',
                sdpMLineIndex: 0,
              })).catch(() => {});
            } catch {}
          } else if (payload.candidate) {
            // peerConnection not ready yet — queue for when offer arrives
            console.log('[WebRTC] ICE candidate arrived before offer — queuing');
            pendingIceCandidates.push(payload);
          }
          break;

        case 'webrtc-abort':
          console.log('[WebRTC] Host aborted WebRTC — using relay');
          cleanupWebRTC();
          break;
      }
    }

    /**
     * Set up the browser-side WebRTC PeerConnection in response to an offer.
     */
    async function setupWebRTC(offerPayload) {
      try {
        // Preserve ICE candidates queued before the offer arrived;
        // cleanupWebRTC resets the queue, but these are for the NEW connection.
        const savedCandidates = pendingIceCandidates;

        // Clean up any previous connection
        cleanupWebRTC();

        // Restore — these will be flushed after setRemoteDescription
        pendingIceCandidates = savedCandidates;

        console.log('[WebRTC] Setting up peer connection...');
        updateConnIndicator('negotiating');

        peerConnection = new RTCPeerConnection({ iceServers: [] });

        // ─── ICE candidate handling ──────────────────────────────────
        peerConnection.onicecandidate = (e) => {
          if (!e.candidate) return;
          const candidateStr = e.candidate.candidate;

          // Check if our own candidate is host type
          if (!sameLAN && isHostCandidate(candidateStr)) {
            sameLAN = true;
            console.log('[WebRTC] Local host-type ICE candidate found');
          }

          // Send candidate to host via relay
          sendEncryptedSignal({ kind: 'ice', candidate: candidateStr, mid: e.candidate.sdpMid });
        };

        peerConnection.onconnectionstatechange = () => {
          const state = peerConnection ? peerConnection.connectionState : 'unknown';
          console.log('[WebRTC] Connection state:', state);
          if (state === 'disconnected' || state === 'failed' || state === 'closed') {
            if (useDataChannel) {
              console.log('[WebRTC] Connection lost — falling back to relay');
              showToast('Switched to relay connection', 'warning');
              useDataChannel = false;
              updateConnIndicator('relay');
            }
            cleanupWebRTC();
          }
        };

        // ─── DataChannel handling (host creates the channel, we receive it) ──
        peerConnection.ondatachannel = (e) => {
          dataChannel = e.channel;
          console.log('[WebRTC] DataChannel received:', dataChannel.label);

          dataChannel.onopen = () => {
            clearWebRTCTimers();
            useDataChannel = true;
            console.log('[WebRTC] DataChannel open — relay bypassed');
            showToast('Direct local connection established', 'success');
            updateConnIndicator('direct');
            // File upload zone visibility is handled by setReadonly
            if (!isReadOnly && fileUploadZone) fileUploadZone.style.display = '';

            trackEvent('webrtc_connected', {
              role: 'client'
            });
          };

          dataChannel.onclose = () => {
            console.log('[WebRTC] DataChannel closed');
            if (useDataChannel) {
              useDataChannel = false;
              updateConnIndicator('relay');
            }
            // File upload zone visibility is handled by setReadonly
          };

          dataChannel.onerror = (err) => {
            console.error('[WebRTC] DataChannel error:', err);
          };

          dataChannel.onmessage = async (event) => {
            if (!sharedKey) return;
            try {
              const rawData = event.data;

              // Check if this is a tagged message (resize)
              let parsed;
              try {
                parsed = JSON.parse(rawData);
              } catch {
                parsed = null;
              }

              if (parsed && parsed._meta === 'resize') {
                if (!terminal) return;
                const resizeData = JSON.parse(await decrypt(sharedKey, parsed.payload));
                if (resizeData.type === 'resize' && resizeData.cols && resizeData.rows) {
                  terminal.resize(resizeData.cols, resizeData.rows);
                }
                return;
              }

              // Check for session configuration envelope from host
              if (parsed && parsed._meta === 'session-config') {
                const configData = JSON.parse(await decrypt(sharedKey, parsed.payload));
                if (configData && configData.type === 'session-config') {
                  applySessionConfig(configData);
                }
                return;
              }

              // Normal encrypted terminal data
              const plaintext = await decrypt(sharedKey, rawData);
              handleDecryptedHostMessage(plaintext);
            } catch (err) {
              console.error('[WebRTC] Decryption error:', err);
            }
          };
        };

        // ─── Set remote offer and create answer ─────────────────────
        await peerConnection.setRemoteDescription(new RTCSessionDescription({
          type: offerPayload.sdpType || 'offer',
          sdp: offerPayload.sdp,
        }));

        // Flush any ICE candidates that arrived before the offer
        if (pendingIceCandidates.length > 0) {
          console.log(`[WebRTC] Flushing ${pendingIceCandidates.length} queued ICE candidate(s)`);
          for (const ic of pendingIceCandidates) {
            if (!peerSameLAN && isHostCandidate(ic.candidate)) {
              peerSameLAN = true;
              console.log('[WebRTC] Remote host-type ICE candidate found (queued)');
            }
            try {
              peerConnection.addIceCandidate(new RTCIceCandidate({
                candidate: ic.candidate,
                sdpMid: ic.mid || '0',
                sdpMLineIndex: 0,
              })).catch(() => {});
            } catch {}
          }
          pendingIceCandidates = [];
        }

        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);

        // Send answer back to host via relay
        sendEncryptedSignal({ kind: 'answer', sdp: answer.sdp, sdpType: answer.type });

        // ─── ICE timeout: 3 seconds ───────────────────────────────
        iceTimer = setTimeout(() => {
          if (useDataChannel) return; // Already connected
          if (!sameLAN || !peerSameLAN) {
            console.log('[WebRTC] Not on same LAN — using relay');
            sendEncryptedSignal({ kind: 'webrtc-abort' });
            cleanupWebRTC();
            showToast('Connected via relay', 'info');
            updateConnIndicator('relay');
          } else {
            // Same LAN confirmed — wait for DataChannel
            console.log('[WebRTC] Same LAN detected — waiting for DataChannel...');
            dcTimer = setTimeout(() => {
              if (useDataChannel) return;
              console.log('[WebRTC] DataChannel open timeout — falling back to relay');
              sendEncryptedSignal({ kind: 'webrtc-abort' });
              cleanupWebRTC();
              showToast('Connected via relay', 'info');
              updateConnIndicator('relay');
            }, DC_OPEN_TIMEOUT_MS);
          }
        }, ICE_TIMEOUT_MS);

      } catch (err) {
        console.error('[WebRTC] Setup failed:', err);
        cleanupWebRTC();
        updateConnIndicator('relay');
      }
    }

    function clearWebRTCTimers() {
      if (iceTimer) { clearTimeout(iceTimer); iceTimer = null; }
      if (dcTimer) { clearTimeout(dcTimer); dcTimer = null; }
    }

    function isWebRTCActive() {
      return useDataChannel && dataChannel && dataChannel.readyState === 'open';
    }

    function cleanupWebRTC() {
      clearWebRTCTimers();
      useDataChannel = false;
      sameLAN = false;
      peerSameLAN = false;
      pendingIceCandidates = [];

      if (dataChannel) {
        try { dataChannel.close(); } catch {}
        dataChannel = null;
      }
      if (peerConnection) {
        try { peerConnection.close(); } catch {}
        peerConnection = null;
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // FILE UPLOAD — chunk, encrypt, send over DataChannel only
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * Generate a random 8-character hex ID for each file transfer.
     */
    function generateUploadId() {
      const arr = crypto.getRandomValues(new Uint8Array(4));
      return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    /**
     * Send a file-transfer JSON message (encrypted).
     */
    async function sendFileMessage(msgObj) {
      if (!sharedKey) return;
      try {
        const json = JSON.stringify(msgObj);
        const payload = await encrypt(sharedKey, json);
        sendEncryptedToHost(payload);
      } catch (err) {
        console.error('[FileUpload] Send failed:', err);
      }
    }

    /**
     * Start uploading a file to the host.
     * Reads the file as ArrayBuffer, chunks it into FILE_CHUNK_SIZE pieces,
     * base64-encodes each chunk, encrypts, and sends over DataChannel.
     */
    async function startFileUpload(file) {
      // Guard: not in readonly mode
      if (isReadOnly) {
        showToast('Cannot upload in view-only mode', 'error');
        return;
      }
      // Guard: no concurrent uploads
      if (activeUpload) {
        showToast('Upload already in progress', 'warning');
        return;
      }

      const id = generateUploadId();
      const totalChunks = Math.ceil(file.size / FILE_CHUNK_SIZE) || 1; // at least 1 chunk for empty files

      activeUpload = { id, name: file.name, size: file.size, totalChunks, sentChunks: 0, aborted: false };

      const timeoutId = setTimeout(() => {
        if (activeUpload && activeUpload.id === id) {
          activeUpload.aborted = true;
          sendFileMessage({ type: 'file-cancel', id });
          showToast(`Upload timed out after 2 minutes`, 'error');
          resetUploadUI();
        }
      }, 2 * 60 * 1000);

      // Show progress UI
      uploadFilename.textContent = file.name;
      uploadBarFill.style.width = '0%';
      uploadPercent.textContent = '0%';
      uploadProgress.style.display = '';

      // Send file-start
      await sendFileMessage({ type: 'file-start', id, name: file.name, size: file.size, totalChunks });

      // Read file as ArrayBuffer and chunk it
      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);

        for (let i = 0; i < totalChunks; i++) {
          const start = i * FILE_CHUNK_SIZE;
          const end = Math.min(start + FILE_CHUNK_SIZE, bytes.length);
          const chunk = bytes.slice(start, end);

          if (activeUpload.aborted) {
            break;
          }

          // Convert chunk to base64 safely
          const base64 = bytesToBase64(chunk);

          await sendFileMessage({ type: 'file-chunk', id, index: i, data: base64 });

          // Yield the event loop between chunks on the relay path to avoid
          // overwhelming the relay's backpressure threshold.
          if (!dataChannel || dataChannel.readyState !== 'open') {
            await new Promise(resolve => setTimeout(resolve, 0));
          }

          // Update progress
          activeUpload.sentChunks = i + 1;
          const pct = Math.round(((i + 1) / totalChunks) * 100);
          uploadBarFill.style.width = `${pct}%`;
          uploadPercent.textContent = `${pct}%`;
        }

        if (!activeUpload.aborted) {
          // Send file-end
          await sendFileMessage({ type: 'file-end', id });
        }
      } catch (err) {
        console.error('[FileUpload] Read/send error:', err);
        showToast(`Upload failed: ${err.message}`, 'error');
        resetUploadUI();
      } finally {
        clearTimeout(timeoutId);
      }
    }

    /**
     * Reset the upload progress UI and clear active upload state.
     */
    function resetUploadUI() {
      activeUpload = null;
      if (uploadProgress) uploadProgress.style.display = 'none';
      if (uploadBarFill) uploadBarFill.style.width = '0%';
      if (uploadPercent) uploadPercent.textContent = '0%';
      if (uploadFilename) uploadFilename.textContent = '';
    }


    // ─── Upload button & file input handlers ──────────────────────────────
    uploadBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
      if (e.target.files[0]) startFileUpload(e.target.files[0]);
      fileInput.value = ''; // reset so same file can be re-selected
    });

    // ─── Drag-and-drop on the upload zone ─────────────────────────────────
    fileUploadZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      fileUploadZone.classList.add('drag-over');
    });
    fileUploadZone.addEventListener('dragleave', () => {
      fileUploadZone.classList.remove('drag-over');
    });
    fileUploadZone.addEventListener('drop', (e) => {
      e.preventDefault();
      fileUploadZone.classList.remove('drag-over');
      if (e.dataTransfer.files[0]) startFileUpload(e.dataTransfer.files[0]);
    });

    // ═════════════════════════════════════════════════════════════════════════
    // HEARTBEAT — 5s ping, 2 missed = connection dead
    // ═════════════════════════════════════════════════════════════════════════

    function waitForHostReconnect(message) {
      if (hostWaitingForReconnect || sessionEnded) return;
      if (isWebRTCActive()) {
        missedPings = 0;
        updateStatusDot('green');
        updateConnIndicator('direct');
        return;
      }

      hostWaitingForReconnect = true;
      stopHeartbeat();
      previousIndicatorState = useDataChannel ? 'direct' : 'relay';
      cleanupWebRTC();

      if (terminal) {
        terminal.write(message || '\r\n\x1b[1;33m Host lost connection. Waiting for host to reconnect...\x1b[0m\r\n');
        updateStatusDot('yellow');
        updateConnIndicator('reconnecting');
      }
    }

    function startHeartbeat() {
      stopHeartbeat();
      missedPings = 0;
      heartbeatInterval = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat' }));
        }

        if (isWebRTCActive()) {
          missedPings = 0;
          return;
        }

        missedPings++;

        if (missedPings >= MAX_MISSED + 1) {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'heartbeat-timeout' }));
            waitForHostReconnect('\r\n\x1b[1;33m Host heartbeat lost. Waiting for host to reconnect...\x1b[0m\r\n');
          } else {
            stopHeartbeat();
            sharedKey = null;
            keyPair = null;
            // Phase 4: Clean up WebRTC on heartbeat loss
            cleanupWebRTC();
            if (terminal) {
              terminal.write('\r\n\x1b[1;33m Connection lost. Attempting to reconnect...\x1b[0m\r\n');
              updateStatusDot('yellow');
              updateConnIndicator('reconnecting');
            }
            beginReconnecting();
          }
        }
      }, HEARTBEAT_MS);
    }

    function stopHeartbeat() {
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // RECONNECT — retry every 5s with stored code
    // ═════════════════════════════════════════════════════════════════════════

    function beginReconnecting() {
      if (isReconnecting || sessionEnded) return;
      isReconnecting = true;
      reconnectDeadline = Date.now() + RECONNECT_WINDOW_MS;

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }

      reconnectInterval = setInterval(() => {
        if (sessionEnded) { stopReconnecting(); return; }

        // Stop retrying once the rejoin window has expired
        if (reconnectDeadline && Date.now() > reconnectDeadline) {
          console.log('[PeerTerm] Reconnect deadline exceeded — giving up');
          stopReconnecting();
          if (terminal) {
            terminal.write('\r\n\x1b[1;31m Reconnect window expired. Session has ended.\x1b[0m\r\n');
            updateStatusDot('red');
            updateConnIndicator('lost');
            showToast('Reconnect window expired', 'error', 5000);
          }
          setTimeout(() => showSessionEndedModal(), 3000);
          return;
        }

        connectToRelay(sessionCode);
      }, RECONNECT_MS);
    }

    function stopReconnecting() {
      isReconnecting = false;
      reconnectDeadline = null;
      if (reconnectInterval) {
        clearInterval(reconnectInterval);
        reconnectInterval = null;
      }
      // Clean up any in-flight reconnect socket
      if (inflightReconnectWs) {
        try {
          inflightReconnectWs.onopen = null;
          inflightReconnectWs.onmessage = null;
          inflightReconnectWs.onerror = null;
          inflightReconnectWs.onclose = null;
          if (inflightReconnectWs.readyState === WebSocket.CONNECTING ||
              inflightReconnectWs.readyState === WebSocket.OPEN) {
            inflightReconnectWs.close();
          }
        } catch {}
        inflightReconnectWs = null;
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // STATUS DOT — visual connection state
    // ═════════════════════════════════════════════════════════════════════════

    function updateStatusDot(color) {
      const dot = document.querySelector('.status-brand .dot');
      if (!dot) return;
      const colors = {
        green:  { bg: '#34d399', shadow: 'rgba(52, 211, 153, 0.5)' },
        yellow: { bg: '#fbbf24', shadow: 'rgba(251, 191, 36, 0.5)' },
        red:    { bg: '#f87171', shadow: 'rgba(248, 113, 113, 0.5)' },
      };
      const c = colors[color] || colors.green;
      dot.style.background = c.bg;
      dot.style.boxShadow = `0 0 6px ${c.shadow}`;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // SESSION ENDED MODAL — show GitHub star prompt before returning
    // ═════════════════════════════════════════════════════════════════════════

    function showSessionEndedModal() {
      // Don't show the modal if the session never fully connected
      if (!sessionStartTime) {
        resetToConnectScreen();
        return;
      }
      sessionEndedOvl.classList.add('visible');
    }

    sessionEndedCloseBtn.addEventListener('click', () => {
      sessionEndedOvl.classList.remove('visible');
      resetToConnectScreen();
    });

    // ═════════════════════════════════════════════════════════════════════════
    // RESET — return to the code entry screen
    // ═════════════════════════════════════════════════════════════════════════

    function resetToConnectScreen() {
      sessionEndedOvl.classList.remove('visible');
      sessionEnded = true;
      if (sessionStartTime) {
        const durationSeconds = Math.round((Date.now() - sessionStartTime) / 1000);
        trackEvent('session_disconnected', {
          duration_seconds: durationSeconds
        });
      }
      stopHeartbeat();
      stopReconnecting();
      stopSessionTimer();
      // Phase 4: Clean up WebRTC
      cleanupWebRTC();
      closeFingerprintPrompt();

      // Remove all DOM event listeners added during showTerminal()
      for (const dispose of terminalDisposables) {
        try { dispose(); } catch {}
      }
      terminalDisposables = [];

      if (terminal) {
        terminal.dispose();
        terminal = null;
      }
      fitAddon = null;
      terminalEl.innerHTML = '';
      updateConnIndicator('connecting');

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
      ws = null;

      keyPair = null;
      sharedKey = null;
      sessionCode = '';
      isReadOnly = false;
      readOnlyHint = false;
      sessionConfigApplied = false;
      hostWaitingForReconnect = false;
      awaitingHostAuthorization = false;
      currentFontSize = 14;

      // Reset file upload state
      resetUploadUI();
      if (fileUploadZone) fileUploadZone.style.display = 'none';

      // Reset UI
      document.body.classList.remove('terminal-active');
      terminalScreen.classList.remove('active');
      connectScreen.style.display = '';
      connectingOvl.classList.remove('visible');
      hideViewOnlyBadge();
      pasteBtn.style.display = '';
      copyBtn.classList.remove('visible');

      updateStatusDot('green');

      codeInput.value = '';
      codeInput.disabled = false;
      connectBtn.disabled = false;
      connectBtn.classList.remove('loading');
      hideError();

      codeInput.focus();
    }

    // When a session is created (for external callers / tests)
    window.trackSessionCreated = function() {
      trackEvent('session_created', {
        role: 'host'
      });
    };
