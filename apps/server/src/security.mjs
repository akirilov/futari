import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';

export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const SCREENSHOT_FILENAME_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_[0-2]\.(png|jpg|webp)$/;

const MAX_IMAGE_DIM = 16384;

/**
 * Fast header-only check on the first >= 12 bytes during streaming to abort invalid uploads immediately.
 */
export function hasValidImagePrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // PNG
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // JPEG (SOI + valid 4th marker byte)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[3] >= 0xc0 && buf[3] <= 0xfe) {
    return true;
  }
  // WebP (RIFF....WEBP)
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return true;
  }
  return false;
}

/**
 * Strict structural image verification for PNG, JPEG, and WebP.
 * Blocks SVG, HTML, GIF, decompression bombs (>16384px), and trivial magic-byte polyglots.
 */
export function detectSafeImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;

  // PNG: 8-byte signature + IHDR chunk + sane dimensions + IEND trailer
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    if (buf.length < 33) return null;
    // IHDR chunk length must be 13, type = "IHDR"
    if (buf.readUInt32BE(8) !== 13 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width === 0 || height === 0 || width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM) {
      return null;
    }
    // Must end with IEND chunk (00 00 00 00 49 45 4E 44 AE 42 60 82)
    const iend = Buffer.from('0000000049454e44ae426082', 'hex');
    if (!buf.subarray(buf.length - 12).equals(iend)) return null;
    return { ext: 'png', mime: 'image/png' };
  }

  // JPEG: SOI (FF D8 FF xx) + valid EOI (FF D9) at end (no trailing polyglot data)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[3] >= 0xc0 && buf[3] <= 0xfe) {
    if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return null;
    // Verify at least one valid marker segment length parses cleanly
    const segLen = buf.readUInt16BE(4);
    if (segLen < 2 || 4 + segLen > buf.length) return null;
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // WebP: RIFF <size> WEBP + VP8 / VP8L / VP8X FourCC and matching RIFF container length
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const riffSize = buf.readUInt32LE(4);
    if (riffSize + 8 !== buf.length) return null;
    const fourCC = buf.toString('ascii', 12, 16);
    if (fourCC !== 'VP8 ' && fourCC !== 'VP8L' && fourCC !== 'VP8X') return null;
    return { ext: 'webp', mime: 'image/webp' };
  }

  return null;
}

/**
 * Constant-time token verification using SHA-256 digests (prevents both timing and length leaks).
 */
export function verifyAdminToken(expectedToken, authHeader) {
  if (!expectedToken || expectedToken.length < 16) return false;
  if (typeof authHeader !== 'string') return false;

  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  if (!provided) return false;

  const hExpected = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const hProvided = crypto.createHash('sha256').update(provided, 'utf8').digest();
  return crypto.timingSafeEqual(hExpected, hProvided);
}

/**
 * Resolves a relative path inside `baseDir` and verifies no traversal escapes `baseDir`.
 */
export function safeResolveInside(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return resolvedTarget;
}

const DEFAULT_TRUSTED_PROXIES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isTrustedProxySocket(req, trustedProxies = DEFAULT_TRUSTED_PROXIES) {
  const remote = req.socket?.remoteAddress || '';
  return trustedProxies.has(remote);
}

/**
 * Extracts client IP safely:
 * - Only trusts proxy headers when `trustProxy === true` AND socket remoteAddress is a trusted proxy.
 * - Uses `X-Real-IP` (set by nginx `proxy_set_header X-Real-IP $remote_addr;`) or rightmost `X-Forwarded-For`.
 * - Validates extracted IP with `net.isIP()`.
 */
export function getClientIp(req, trustProxy, trustedProxies = DEFAULT_TRUSTED_PROXIES) {
  const remote = (req.socket?.remoteAddress || 'unknown').slice(0, 64);
  if (trustProxy && isTrustedProxySocket(req, trustedProxies)) {
    const xRealIp = req.headers['x-real-ip'];
    if (typeof xRealIp === 'string') {
      const cand = xRealIp.trim();
      if (net.isIP(cand) !== 0) return cand;
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') {
      const parts = xff
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      // Take the rightmost IP appended by our trusted reverse proxy
      for (let i = parts.length - 1; i >= 0; i--) {
        if (net.isIP(parts[i]) !== 0) return parts[i];
      }
    }
  }
  return remote;
}

/**
 * Bounded in-memory sliding-window rate limiter with:
 * - Separate `isBlocked(key)` (read-only) and `record(key)` / `check(key)` for lockout before auth.
 * - Expired-entry pruning + LRU ordering so active attackers cannot evict their own lockouts.
 */
export class RateLimiter {
  constructor({ windowMs, maxRequests, maxTrackedKeys = 10_000 }) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.maxTrackedKeys = maxTrackedKeys;
    this.buckets = new Map();
    this._sweepTimer = setInterval(() => this.pruneExpired(), Math.min(windowMs, 5 * 60 * 1000));
    this._sweepTimer.unref();
  }

  destroy() {
    clearInterval(this._sweepTimer);
  }

  pruneExpired(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [k, list] of this.buckets) {
      const active = list.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(k);
      } else if (active.length !== list.length) {
        this.buckets.set(k, active);
      }
    }
  }

  _getFresh(key, now) {
    const cutoff = now - this.windowMs;
    const prev = this.buckets.get(key);
    if (!prev) return [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.buckets.delete(key);
      return [];
    }
    // Refresh LRU order
    this.buckets.delete(key);
    this.buckets.set(key, active);
    return active;
  }

  /** Read-only check: returns whether `key` is already at or above limit without consuming a slot. */
  isBlocked(key, now = Date.now()) {
    const active = this._getFresh(key, now);
    if (active.length >= this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((active[0] + this.windowMs - now) / 1000));
      return { blocked: true, retryAfterSec };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  /** Records an event for `key` (e.g., failed auth attempt) and returns updated block status. */
  record(key, now = Date.now()) {
    const active = this._getFresh(key, now);
    if (active.length === 0 && this.buckets.size >= this.maxTrackedKeys) {
      this.pruneExpired(now);
      if (this.buckets.size >= this.maxTrackedKeys) {
        // Evict oldest non-blocked key first so blocked attackers stay locked out
        let evicted = false;
        for (const [k, list] of this.buckets) {
          if (list.length < this.maxRequests) {
            this.buckets.delete(k);
            evicted = true;
            break;
          }
        }
        if (!evicted) {
          const oldest = this.buckets.keys().next().value;
          if (oldest !== undefined) this.buckets.delete(oldest);
        }
      }
    }
    active.push(now);
    this.buckets.delete(key);
    this.buckets.set(key, active);

    if (active.length >= this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((active[0] + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  /** Atomic check + record for regular rate-limited endpoints. */
  check(key, now = Date.now()) {
    const status = this.isBlocked(key, now);
    if (status.blocked) {
      return { allowed: false, retryAfterSec: status.retryAfterSec };
    }
    this.record(key, now);
    return { allowed: true, retryAfterSec: 0 };
  }
}

/**
 * Standard security headers applied to every response.
 */
export function applySecurityHeaders(res, { mode = 'api' } = {}) {
  let csp;
  if (mode === 'static') {
    csp = [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "worker-src 'self'",
      "style-src 'self'",
      "style-src-attr 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ');
  } else if (mode === 'screenshot') {
    csp = "default-src 'none'; sandbox";
  } else {
    csp = "default-src 'none'; frame-ancestors 'none'";
  }

  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (mode !== 'static') {
    res.setHeader('Cache-Control', 'no-store');
  }
}

/**
 * Strips C0 controls, C1 controls (\u0080-\u009F), DEL, and Unicode BiDi overrides.
 * For single-line fields, also strips CR/LF/tabs to eliminate log/terminal injection.
 */
export function sanitizeText(str, { multiline = false } = {}) {
  if (typeof str !== 'string') return '';
  let clean = str.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g,
    '',
  );
  if (multiline) {
    clean = clean.replace(/\r\n?/g, '\n');
  } else {
    clean = clean.replace(/[\r\n\t]+/g, ' ');
  }
  return clean.trim();
}
