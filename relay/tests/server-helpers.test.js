/**
 * Tests for relay server helper functions.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  parsePositiveInt,
  clampDuration,
  generateSessionCode,
  resolveTrustedProxies,
  parseCIDR,
  ipv4ToInt,
  isTrustedProxy,
  getClientIp,
  buildCspPolicy,
  applySecurityHeaders,
  escapeHtml,
  resolveStaticFilePath,
} from '../helpers.js';

// ─── parsePositiveInt ────────────────────────────────────────────────────────

describe('parsePositiveInt', () => {
  it('parses valid positive integers', () => {
    assert.strictEqual(parsePositiveInt('500', 100), 500);
    assert.strictEqual(parsePositiveInt('1', 100), 1);
    assert.strictEqual(parsePositiveInt('9999', 100), 9999);
  });

  it('returns fallback for zero', () => {
    assert.strictEqual(parsePositiveInt('0', 100), 100);
  });

  it('returns fallback for negative numbers', () => {
    assert.strictEqual(parsePositiveInt('-5', 100), 100);
  });

  it('returns fallback for non-numeric strings', () => {
    assert.strictEqual(parsePositiveInt('abc', 100), 100);
    assert.strictEqual(parsePositiveInt('', 100), 100);
  });

  it('returns fallback for undefined/null', () => {
    assert.strictEqual(parsePositiveInt(undefined, 100), 100);
    assert.strictEqual(parsePositiveInt(null, 100), 100);
  });

  it('truncates floats to integer part', () => {
    assert.strictEqual(parsePositiveInt('3.9', 100), 3);
  });
});

// ─── CIDR / IP matching logic (relay trusted proxy) ──────────────────────────

const ipInCIDR = (ip, cidr) => isTrustedProxy(ip, [cidr]);

describe('ipInCIDR', () => {
  it('matches exact IPs', () => {
    assert.strictEqual(ipInCIDR('127.0.0.1', '127.0.0.1'), true);
    assert.strictEqual(ipInCIDR('127.0.0.2', '127.0.0.1'), false);
  });

  it('matches RFC1918 ranges', () => {
    assert.strictEqual(ipInCIDR('10.0.0.1', '10.0.0.0/8'), true);
    assert.strictEqual(ipInCIDR('10.255.255.255', '10.0.0.0/8'), true);
    assert.strictEqual(ipInCIDR('11.0.0.1', '10.0.0.0/8'), false);

    assert.strictEqual(ipInCIDR('192.168.1.100', '192.168.0.0/16'), true);
    assert.strictEqual(ipInCIDR('192.169.1.100', '192.168.0.0/16'), false);

    assert.strictEqual(ipInCIDR('172.16.0.1', '172.16.0.0/12'), true);
    assert.strictEqual(ipInCIDR('172.31.255.255', '172.16.0.0/12'), true);
    assert.strictEqual(ipInCIDR('172.32.0.1', '172.16.0.0/12'), false);
  });

  it('handles /32 as exact match', () => {
    assert.strictEqual(ipInCIDR('1.2.3.4', '1.2.3.4/32'), true);
    assert.strictEqual(ipInCIDR('1.2.3.5', '1.2.3.4/32'), false);
  });

  it('parseCIDR and ipv4ToInt handle invalid inputs', () => {
    assert.strictEqual(parseCIDR('invalid'), null);
    assert.strictEqual(parseCIDR(123), null);
    assert.strictEqual(parseCIDR('256.0.0.0/8'), null);
    assert.strictEqual(parseCIDR('10.0.0.0/33'), null);
    assert.strictEqual(ipv4ToInt('not-an-ip'), null);
    assert.strictEqual(ipv4ToInt(null), null);
  });
});

// ─── Session code generation ─────────────────────────────────────────────────

describe('session code format', () => {
  it('6-digit codes are always 6 characters of digits', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateSessionCode();
      assert.match(code, /^\d{6}$/);
      assert.ok(parseInt(code) >= 100000);
      assert.ok(parseInt(code) <= 999999);
    }
  });
});

// ─── clampDuration ───────────────────────────────────────────────────────────

describe('clampDuration', () => {
  it('clamps duration to maxMs', () => {
    assert.strictEqual(clampDuration(10000, 5000, 8000), 8000);
  });

  it('preserves valid durations within bounds', () => {
    assert.strictEqual(clampDuration(6000, 5000, 8000), 6000);
  });

  it('falls back to defaultMs for invalid or non-positive durations', () => {
    assert.strictEqual(clampDuration(0, 5000, 8000), 5000);
    assert.strictEqual(clampDuration(-100, 5000, 8000), 5000);
    assert.strictEqual(clampDuration('fast', 5000, 8000), 5000);
    assert.strictEqual(clampDuration(NaN, 5000, 8000), 5000);
  });
});

// ─── Trusted proxy configuration & client IP resolution ─────────────────────

describe('trusted proxy configuration and IP resolution', () => {
  it('defaults to loopback only in non-production environments', () => {
    const proxies = resolveTrustedProxies(undefined, 'development');
    assert.deepStrictEqual(proxies, ['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  });

  it('requires explicit TRUSTED_PROXIES in production (defaults to empty)', () => {
    const proxies = resolveTrustedProxies(undefined, 'production');
    assert.deepStrictEqual(proxies, []);
  });

  it('parses explicit TRUSTED_PROXIES across environments', () => {
    const proxiesProd = resolveTrustedProxies('10.0.0.1, 192.168.1.0/24', 'production');
    assert.deepStrictEqual(proxiesProd, ['10.0.0.1', '192.168.1.0/24']);

    const proxiesDev = resolveTrustedProxies('127.0.0.1, 172.16.0.0/12', 'development');
    assert.deepStrictEqual(proxiesDev, ['127.0.0.1', '172.16.0.0/12']);
  });

  it('handles empty or whitespace-only TRUSTED_PROXIES', () => {
    assert.deepStrictEqual(resolveTrustedProxies('', 'development'), []);
    assert.deepStrictEqual(resolveTrustedProxies('   ', 'production'), []);
  });

  it('does not trust RFC1918 private ranges by default in development', () => {
    const devProxies = resolveTrustedProxies(undefined, 'development');
    assert.strictEqual(isTrustedProxy('127.0.0.1', devProxies), true);
    assert.strictEqual(isTrustedProxy('::1', devProxies), true);
    assert.strictEqual(isTrustedProxy('::ffff:127.0.0.1', devProxies), true);

    // Private RFC1918 ranges must NOT be trusted by default
    assert.strictEqual(isTrustedProxy('10.0.0.1', devProxies), false);
    assert.strictEqual(isTrustedProxy('172.16.0.1', devProxies), false);
    assert.strictEqual(isTrustedProxy('192.168.1.1', devProxies), false);
  });

  it('trusts nothing by default in production', () => {
    const prodProxies = resolveTrustedProxies(undefined, 'production');
    assert.strictEqual(isTrustedProxy('127.0.0.1', prodProxies), false);
    assert.strictEqual(isTrustedProxy('10.0.0.1', prodProxies), false);
    assert.strictEqual(isTrustedProxy('192.168.1.1', prodProxies), false);
  });

  it('getClientIp extracts forwarded IP only from trusted proxies', () => {
    const devProxies = resolveTrustedProxies(undefined, 'development');

    // Trusted loopback connection -> X-Forwarded-For trusted
    const trustedReq = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.195, 127.0.0.1' },
    };
    assert.strictEqual(getClientIp(trustedReq, devProxies), '203.0.113.195');

    // Untrusted connection (e.g. internal network attempting spoof) -> direct remoteAddress used
    const untrustedReq = {
      socket: { remoteAddress: '10.0.0.5' },
      headers: { 'x-forwarded-for': '203.0.113.195' },
    };
    assert.strictEqual(getClientIp(untrustedReq, devProxies), '10.0.0.5');

    // Production without TRUSTED_PROXIES -> loopback is also untrusted
    const prodProxies = resolveTrustedProxies(undefined, 'production');
    assert.strictEqual(getClientIp(trustedReq, prodProxies), '127.0.0.1');
  });
});

// ─── Browser supply-chain & security headers ────────────────────────────────

describe('buildCspPolicy and applySecurityHeaders', () => {
  it('sets all required security headers including frame protections', () => {
    const headers = new Map();
    const mockRes = {
      setHeader(name, value) {
        headers.set(name, value);
      },
    };

    applySecurityHeaders(mockRes);

    assert.strictEqual(headers.get('X-Content-Type-Options'), 'nosniff');
    assert.strictEqual(headers.get('X-Frame-Options'), 'DENY');
    assert.strictEqual(headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');

    const csp = headers.get('Content-Security-Policy');
    assert.ok(csp, 'Content-Security-Policy header must be set');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /base-uri 'self'/);
    assert.match(csp, /form-action 'self'/);
  });

  it('disallows unsafe-inline in script-src and pins xterm CDN asset paths', () => {
    const csp = buildCspPolicy();
    const scriptDirective = csp.split(';').map(d => d.trim()).find(d => d.startsWith('script-src '));
    assert.ok(scriptDirective);
    assert.ok(!scriptDirective.includes("'unsafe-inline'"), 'script-src must not allow unsafe-inline');
    assert.ok(scriptDirective.includes('https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.min.js'));
    assert.ok(scriptDirective.includes('https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.min.js'));
    assert.ok(!/script-src[^;]*\shttps:\/\/cdn\.jsdelivr\.net(?:\s|;|$)/.test(csp));
  });

  it('supports optional extra script-src hashes for fallback HTML without enabling unsafe-inline', () => {
    const csp = buildCspPolicy({ extraScriptSrc: ["'sha256-abc123='"] });
    const scriptDirective = csp.split(';').map(d => d.trim()).find(d => d.startsWith('script-src '));
    assert.ok(scriptDirective.includes("'sha256-abc123='"));
    assert.ok(!scriptDirective.includes("'unsafe-inline'"));
  });

  it('escapeHtml escapes HTML metacharacters', () => {
    assert.strictEqual(
      escapeHtml('<script>"test"&\'host\'</script>'),
      '&lt;script&gt;&quot;test&quot;&amp;&#39;host&#39;&lt;/script&gt;'
    );
  });
});

// ─── Static file path resolution & containment ──────────────────────────────

describe('resolveStaticFilePath', () => {
  const clientDir = path.resolve('/var/www/peerterm');

  it('serves index.html for / and /index.html with query strings', () => {
    assert.deepStrictEqual(resolveStaticFilePath('/', clientDir), {
      status: 200,
      pathname: '/',
      filePath: path.join(clientDir, 'index.html'),
    });
    assert.deepStrictEqual(resolveStaticFilePath('/index.html?code=123456', clientDir), {
      status: 200,
      pathname: '/index.html',
      filePath: path.join(clientDir, 'index.html'),
    });
  });

  it('resolves valid client assets inside clientDir', () => {
    const res = resolveStaticFilePath('/app.js?v=1', clientDir);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.pathname, '/app.js');
    assert.strictEqual(res.filePath, path.join(clientDir, 'app.js'));
  });

  it('returns 400 on malformed percent-encoding instead of throwing', () => {
    assert.deepStrictEqual(resolveStaticFilePath('/%c0%af', clientDir), {
      status: 400,
      error: 'Bad Request',
    });
    assert.deepStrictEqual(resolveStaticFilePath('/%E0%A4%A', clientDir), {
      status: 400,
      error: 'Bad Request',
    });
  });

  it('returns 400 on null-byte poisoning or invalid non-string URLs', () => {
    assert.deepStrictEqual(resolveStaticFilePath('/app.js%00.png', clientDir), {
      status: 400,
      error: 'Bad Request',
    });
    assert.deepStrictEqual(resolveStaticFilePath('', clientDir), {
      status: 400,
      error: 'Bad Request',
    });
    assert.deepStrictEqual(resolveStaticFilePath(null, clientDir), {
      status: 400,
      error: 'Bad Request',
    });
  });

  it('blocks percent-encoded slash traversal with 403', () => {
    assert.deepStrictEqual(resolveStaticFilePath('/..%2frelay/server.js', clientDir), {
      status: 403,
      error: 'Forbidden',
    });
    assert.deepStrictEqual(resolveStaticFilePath('/%2e%2e%2frelay/server.js', clientDir), {
      status: 403,
      error: 'Forbidden',
    });
    assert.deepStrictEqual(resolveStaticFilePath('/sub/%2e%2e%2f%2e%2e%2frelay/server.js', clientDir), {
      status: 403,
      error: 'Forbidden',
    });
  });

  it('clamps literal dot-segments inside clientDir without escaping', () => {
    const res = resolveStaticFilePath('/../relay/server.js', clientDir);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.filePath, path.join(clientDir, 'relay', 'server.js'));
    assert.ok(!path.relative(clientDir, res.filePath).startsWith('..'));

    const dotRes = resolveStaticFilePath('/.', clientDir);
    assert.strictEqual(dotRes.status, 200);
    assert.strictEqual(dotRes.filePath, path.join(clientDir, 'index.html'));
  });

  it('does not confuse //host/path with protocol-relative hostnames', () => {
    const res = resolveStaticFilePath('//styles.css', clientDir);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.filePath, path.join(clientDir, 'styles.css'));
  });

  it('allows legitimate files whose names start with two dots inside clientDir', () => {
    const res = resolveStaticFilePath('/..well-known.txt', clientDir);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.filePath, path.join(clientDir, '..well-known.txt'));
  });
});


