/**
 * Pure helper functions for PeerTerm Relay Server.
 */

import crypto from 'crypto';
import path from 'path';

/**
 * Parse a positive integer with fallback.
 */
export function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Clamp a numeric duration between default and maximum.
 */
export function clampDuration(value, defaultMs, maxMs) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return defaultMs;
  return Math.min(value, maxMs);
}

/**
 * Generate a random 6-digit session code string.
 */
export function generateSessionCode() {
  return String(crypto.randomInt(100000, 999999));
}

/**
 * Resolve trusted proxies from environment variables.
 * In production (NODE_ENV === 'production'), requires explicit TRUSTED_PROXIES (defaults to none).
 * In development/test, defaults to loopback only.
 * RFC 1918 private ranges are NOT trusted by default to prevent IP spoofing.
 */
export function resolveTrustedProxies(envValue = process.env.TRUSTED_PROXIES, nodeEnv = process.env.NODE_ENV) {
  if (typeof envValue === 'string') {
    const trimmed = envValue.trim();
    if (trimmed) {
      return trimmed.split(',').map(s => s.trim()).filter(Boolean);
    }
    return [];
  }
  if (nodeEnv === 'production') {
    return [];
  }
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
}

/**
 * Parse a CIDR string into { subnet, prefixLen } for IPv4.
 * Returns null for non-CIDR plain IPs or invalid input.
 */
export function parseCIDR(cidr) {
  if (typeof cidr !== 'string') return null;
  const match = cidr.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/);
  if (!match) return null;
  const parts = match[1].split('.').map(Number);
  const prefixLen = Number(match[2]);
  if (parts.some(p => p < 0 || p > 255) || prefixLen < 0 || prefixLen > 32) return null;
  const subnet = (parts[0] << 24 | parts[1] << 16 | parts[2] << 8 | parts[3]) >>> 0;
  return { subnet, prefixLen };
}

/**
 * Convert an IPv4 string to a 32-bit unsigned integer.
 * Handles ::ffff: mapped addresses.
 */
export function ipv4ToInt(ip) {
  if (typeof ip !== 'string') return null;
  const mapped = ip.replace(/^::ffff:/, '');
  const parts = mapped.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => isNaN(p) || p < 0 || p > 255)) return null;
  return (parts[0] << 24 | parts[1] << 16 | parts[2] << 8 | parts[3]) >>> 0;
}

/**
 * Check whether `ip` matches any entry in `proxies`.
 * Supports exact match and IPv4 CIDR notation.
 */
export function isTrustedProxy(ip, proxies = []) {
  if (!ip || !Array.isArray(proxies) || proxies.length === 0) return false;
  const normalised = ip.replace(/^::ffff:/, '');
  for (const entry of proxies) {
    // Exact match (handles IPv6 loopback and plain addresses)
    if (entry === ip || entry === normalised) return true;

    // CIDR match (IPv4 only)
    const cidr = parseCIDR(entry);
    if (cidr) {
      const ipInt = ipv4ToInt(ip);
      if (ipInt !== null) {
        const mask = cidr.prefixLen === 0 ? 0 : (~0 << (32 - cidr.prefixLen)) >>> 0;
        if ((ipInt & mask) === (cidr.subnet & mask)) return true;
      }
    }
  }
  return false;
}

/**
 * Extract the real client IP from a request.
 * Only trusts X-Forwarded-For when direct connection comes from a recognized proxy address.
 */
export function getClientIp(req, proxies = []) {
  const directIp = req.socket?.remoteAddress || 'unknown';

  if (isTrustedProxy(directIp, proxies)) {
    const forwardedFor = req.headers?.['x-forwarded-for'];
    if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
      // Take the left-most (original client) address
      return forwardedFor.split(',')[0].trim();
    }
  }

  return directIp;
}

const XTERM_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.min.js';
const XTERM_FIT_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.min.js';
const XTERM_STYLE_URL = 'https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/css/xterm.min.css';

/**
 * Build the HTTP Content-Security-Policy header value for the relay server.
 * Disallows 'unsafe-inline' in script-src, pins xterm CDN asset paths, and
 * enforces frame-ancestors 'none', object-src 'none', base-uri 'self', and form-action 'self'.
 */
export function buildCspPolicy({ extraScriptSrc = [] } = {}) {
  const scriptSrc = [
    "'self'",
    XTERM_SCRIPT_URL,
    XTERM_FIT_SCRIPT_URL,
    'https://www.googletagmanager.com',
    ...extraScriptSrc,
  ].join(' ');

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline' ${XTERM_STYLE_URL} https://fonts.googleapis.com`,
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: https://www.googletagmanager.com https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com",
    "connect-src 'self' ws: wss: https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ') + ';';
}

/**
 * Apply browser supply-chain and security headers to an HTTP response.
 */
export function applySecurityHeaders(res, { extraScriptSrc = [] } = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', buildCspPolicy({ extraScriptSrc }));
}

/**
 * Escape HTML special characters for safe interpolation into fallback responses.
 */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

/**
 * Safely parse a request URL and resolve a static file path strictly within `clientDir`.
 * Returns `{ status: 200, pathname, filePath }` on success, or `{ status: 400 | 403, error }` on failure.
 */
export function resolveStaticFilePath(reqUrl, clientDir) {
  if (typeof reqUrl !== 'string' || !reqUrl) {
    return { status: 400, error: 'Bad Request' };
  }

  let pathname;
  try {
    // Prefix origin when reqUrl starts with '/' so '//host/path' is not treated as a protocol-relative URL
    const parsed = reqUrl.startsWith('/')
      ? new URL(`http://localhost${reqUrl}`)
      : new URL(reqUrl);
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { status: 400, error: 'Bad Request' };
  }

  // Reject null-byte poisoning
  if (pathname.includes('\0')) {
    return { status: 400, error: 'Bad Request' };
  }

  const baseDir = path.resolve(clientDir);

  if (pathname === '/' || pathname === '/index.html') {
    return { status: 200, pathname, filePath: path.join(baseDir, 'index.html') };
  }

  const relativePath = pathname.replace(/^[/\\]+/, '');
  if (!relativePath) {
    return { status: 200, pathname: '/', filePath: path.join(baseDir, 'index.html') };
  }

  const resolvedPath = path.resolve(baseDir, relativePath);
  const rel = path.relative(baseDir, resolvedPath);

  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { status: 403, error: 'Forbidden' };
  }

  return { status: 200, pathname, filePath: resolvedPath };
}


