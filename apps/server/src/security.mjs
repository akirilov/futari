/**
 * Security primitives for Futari's internal HTTP server (`apps/server`).
 *
 * Covers:
 * - Structural image verification (PNG, JPEG SOF/SOS, WebP VP8/VP8L/VP8X) with
 *   decompression-bomb dimension caps (`MAX_IMAGE_DIM = 16384`).
 * - Constant-time Bearer token verification (SHA-256 + `timingSafeEqual`).
 * - Safe path resolution & reverse-proxy socket/IP validation (with `::ffff:` normalization).
 * - Bounded sliding-window `RateLimiter` with non-blocked-first LRU eviction.
 * - Strict CSP / response security headers and C0/C1/BiDi text sanitization.
 */

import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';

export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const SCREENSHOT_FILENAME_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_[0-2]\.(png|jpg|webp)$/;

const MAX_IMAGE_DIM = 16384;

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function isValidImageDim(width, height) {
  return width > 0 && height > 0 && width <= MAX_IMAGE_DIM && height <= MAX_IMAGE_DIM;
}

/**
 * Walks JPEG marker segments from SOI (`FF D8`) through SOS (`FF DA`) to verify
 * structural integrity and enforce `MAX_IMAGE_DIM` on the SOF frame header.
 */
function parseSafeJpeg(buf) {
  if (buf.length < 24) return false;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return false;

  let pos = 2;
  let hasSof = false;
  let hasSos = false;
  const endLimit = buf.length - 2; // Trailing EOI (FF D9)

  while (pos < endLimit) {
    if (buf[pos] !== 0xff) return false;
    while (pos < endLimit && buf[pos] === 0xff) pos += 1;
    if (pos >= endLimit) return false;

    const marker = buf[pos];
    pos += 1;

    // Standalone markers without payload length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9) return false; // Premature EOI before SOS

    if (pos + 2 > endLimit) return false;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > endLimit) return false;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 7) return false;
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      if (!isValidImageDim(width, height)) return false;
      hasSof = true;
    } else if (marker === 0xda) {
      // Start of Scan: entropy-coded scan data runs until trailing EOI (FF D9).
      hasSos = true;
      break;
    }

    pos += segLen;
  }

  return hasSof && hasSos;
}

/** Validates a `VP8 ` bitstream chunk at `dataStart..dataEnd` and returns its dimensions. */
function parseVp8BitstreamDims(buf, dataStart, chunkSize) {
  if (chunkSize < 10 || dataStart + 10 > buf.length) return null;
  // Bit 0 of frame tag must be 0 for a keyframe; start code 9D 01 2A at +3..+5
  if ((buf[dataStart] & 1) !== 0) return null;
  if (buf[dataStart + 3] !== 0x9d || buf[dataStart + 4] !== 0x01 || buf[dataStart + 5] !== 0x2a) {
    return null;
  }
  return {
    width: buf.readUInt16LE(dataStart + 6) & 0x3fff,
    height: buf.readUInt16LE(dataStart + 8) & 0x3fff,
  };
}

/** Validates a `VP8L` bitstream chunk at `dataStart..dataEnd` and returns its dimensions. */
function parseVp8lBitstreamDims(buf, dataStart, chunkSize) {
  if (chunkSize < 5 || dataStart + 5 > buf.length || buf[dataStart] !== 0x2f) return null;
  const bits = buf.readUInt32LE(dataStart + 1);
  return {
    width: (bits & 0x3fff) + 1,
    height: ((bits >>> 14) & 0x3fff) + 1,
  };
}

/**
 * Validates WebP RIFF container length, full RIFF chunk structure (no trailing payload),
 * presence of image bitstream data, and canvas/frame dimensions from lossy (`VP8 `),
 * lossless (`VP8L`), or extended (`VP8X`) containers.
 */
function parseSafeWebp(buf) {
  if (buf.length < 25) return false;
  const riffSize = buf.readUInt32LE(4);
  if (riffSize + 8 !== buf.length) return false;

  const fourCC = buf.toString('ascii', 12, 16);
  const chunkSize = buf.readUInt32LE(16);
  const paddedChunkEnd = 20 + chunkSize + (chunkSize & 1);
  if (paddedChunkEnd > buf.length) return false;

  if (fourCC === 'VP8 ') {
    if (paddedChunkEnd !== buf.length) return false;
    const dims = parseVp8BitstreamDims(buf, 20, chunkSize);
    return Boolean(dims && isValidImageDim(dims.width, dims.height));
  }

  if (fourCC === 'VP8L') {
    if (paddedChunkEnd !== buf.length) return false;
    const dims = parseVp8lBitstreamDims(buf, 20, chunkSize);
    return Boolean(dims && isValidImageDim(dims.width, dims.height));
  }

  if (fourCC === 'VP8X') {
    if (buf.length < 30 || chunkSize !== 10) return false;
    const canvasW = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const canvasH = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    if (!isValidImageDim(canvasW, canvasH)) return false;

    const hasAnimationFlag = (buf[20] & 0x02) !== 0;
    let pos = paddedChunkEnd;
    let hasImageChunk = false;
    let sawAnim = false;
    while (pos + 8 <= buf.length) {
      const subFourCC = buf.toString('ascii', pos, pos + 4);
      const subSize = buf.readUInt32LE(pos + 4);
      const subDataStart = pos + 8;
      const subEnd = subDataStart + subSize + (subSize & 1);
      if (subEnd > buf.length) return false;

      if (subFourCC === 'VP8 ') {
        const dims = parseVp8BitstreamDims(buf, subDataStart, subSize);
        if (!dims || !isValidImageDim(dims.width, dims.height)) return false;
        hasImageChunk = true;
      } else if (subFourCC === 'VP8L') {
        const dims = parseVp8lBitstreamDims(buf, subDataStart, subSize);
        if (!dims || !isValidImageDim(dims.width, dims.height)) return false;
        hasImageChunk = true;
      } else if (subFourCC === 'ANIM') {
        if (subSize !== 6) return false;
        sawAnim = true;
      } else if (subFourCC === 'ANMF') {
        if (!hasAnimationFlag || !sawAnim || subSize < 16) return false;
        const frameW =
          1 +
          (buf[subDataStart + 6] | (buf[subDataStart + 7] << 8) | (buf[subDataStart + 8] << 16));
        const frameH =
          1 +
          (buf[subDataStart + 9] | (buf[subDataStart + 10] << 8) | (buf[subDataStart + 11] << 16));
        if (!isValidImageDim(frameW, frameH)) return false;
        hasImageChunk = true;
      } else if (
        subFourCC !== 'ICCP' &&
        subFourCC !== 'ALPH' &&
        subFourCC !== 'EXIF' &&
        subFourCC !== 'XMP '
      ) {
        return false;
      }
      pos = subEnd;
    }
    return pos === buf.length && hasImageChunk;
  }

  return false;
}

/**
 * Walks PNG chunks from `IHDR` through `IEND` to verify structural integrity,
 * require at least one `IDAT` image chunk, and enforce `MAX_IMAGE_DIM`.
 */
function parseSafePng(buf) {
  // Minimum PNG: 8 sig + 25 IHDR + 12 IEND = 45 bytes
  if (buf.length < 45) return false;
  if (buf.readUInt32BE(8) !== 13 || buf.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!isValidImageDim(width, height)) return false;

  let pos = 8;
  let hasIdat = false;
  let sawIend = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const nextPos = pos + 12 + len;
    if (nextPos > buf.length) return false;
    if (type === 'IDAT') {
      hasIdat = true;
    } else if (type === 'IEND') {
      if (len !== 0 || nextPos !== buf.length) return false;
      const iend = Buffer.from('0000000049454e44ae426082', 'hex');
      if (!buf.subarray(pos, nextPos).equals(iend)) return false;
      sawIend = true;
      break;
    }
    pos = nextPos;
  }
  return hasIdat && sawIend;
}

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
 * Blocks SVG, HTML, GIF, decompression bombs (>16384px across all three formats),
 * and trivial magic-byte polyglots.
 */
export function detectSafeImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;

  // PNG: 8-byte signature + valid chunk chain (IHDR <= 16384px, >= 1 IDAT, exact IEND)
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
    return parseSafePng(buf) ? { ext: 'png', mime: 'image/png' } : null;
  }

  // JPEG: SOI + valid marker chain through SOF (<= 16384px) & SOS + trailing EOI
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[3] >= 0xc0 && buf[3] <= 0xfe) {
    return parseSafeJpeg(buf) ? { ext: 'jpg', mime: 'image/jpeg' } : null;
  }

  // WebP: RIFF <size> WEBP + VP8 / VP8L / VP8X header with sane dimensions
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
    return parseSafeWebp(buf) ? { ext: 'webp', mime: 'image/webp' } : null;
  }

  return null;
}

/**
 * Constant-time Bearer token verification using SHA-256 digests (prevents timing and length leaks).
 * Trims both `expectedToken` (guards against trailing `\r`/whitespace in `.env`) and `provided`.
 */
export function verifyAdminToken(expectedToken, authHeader) {
  if (typeof expectedToken !== 'string') return false;
  const trimmedExpected = expectedToken.trim();
  if (trimmedExpected.length < 16) return false;
  if (typeof authHeader !== 'string') return false;

  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  if (!provided) return false;

  const hExpected = crypto.createHash('sha256').update(trimmedExpected, 'utf8').digest();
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

/**
 * Normalizes IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1` -> `127.0.0.1`) so proxy allowlists
 * match dual-stack Node sockets reliably.
 */
export function normalizeIp(ip) {
  if (typeof ip !== 'string') return '';
  const trimmed = ip.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

const DEFAULT_TRUSTED_PROXIES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Returns true if the TCP socket peer address belongs to `trustedProxies` (normalizing `::ffff:`).
 */
export function isTrustedProxySocket(req, trustedProxies = DEFAULT_TRUSTED_PROXIES) {
  const remote = req.socket?.remoteAddress || '';
  if (!remote) return false;
  if (trustedProxies.has(remote)) return true;
  const normalized = normalizeIp(remote);
  if (trustedProxies.has(normalized)) return true;
  for (const entry of trustedProxies) {
    if (normalizeIp(entry) === normalized) return true;
  }
  return false;
}

/**
 * Extracts client IP safely:
 * - Only trusts proxy headers when `trustProxy === true` AND socket remoteAddress is a trusted proxy.
 * - Uses `X-Real-IP` (set by nginx `proxy_set_header X-Real-IP $remote_addr;`) or rightmost `X-Forwarded-For`.
 * - Validates extracted IP with `net.isIP()`.
 */
export function getClientIp(req, trustProxy, trustedProxies = DEFAULT_TRUSTED_PROXIES) {
  const remote = normalizeIp((req.socket?.remoteAddress || 'unknown').slice(0, 64));
  if (trustProxy && isTrustedProxySocket(req, trustedProxies)) {
    const xRealIp = req.headers['x-real-ip'];
    if (typeof xRealIp === 'string') {
      const cand = normalizeIp(xRealIp.trim());
      if (net.isIP(cand) !== 0) return cand;
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') {
      const parts = xff
        .split(',')
        .map((s) => normalizeIp(s.trim()))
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
    return active;
  }

  _ensureCapacity(now) {
    if (this.buckets.size < this.maxTrackedKeys) return;
    this.pruneExpired(now);
    if (this.buckets.size < this.maxTrackedKeys) return;
    // Evict oldest non-blocked key first so blocked attackers stay locked out
    for (const [k, list] of this.buckets) {
      if (list.length < this.maxRequests) {
        this.buckets.delete(k);
        return;
      }
    }
    const oldest = this.buckets.keys().next().value;
    if (oldest !== undefined) this.buckets.delete(oldest);
  }

  /** Read-only check: returns whether `key` is already at or above limit without consuming a slot. */
  isBlocked(key, now = Date.now()) {
    const active = this._getFresh(key, now);
    if (active.length > 0) {
      this.buckets.delete(key);
      this.buckets.set(key, active);
    }
    if (active.length >= this.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((active[0] + this.windowMs - now) / 1000));
      return { blocked: true, retryAfterSec };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  /** Records an event for `key` (e.g., failed auth attempt) and returns updated block status. */
  record(key, now = Date.now()) {
    const active = this._getFresh(key, now);
    if (active.length === 0) {
      this._ensureCapacity(now);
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

  /** Single-pass check + record for regular rate-limited endpoints. */
  check(key, now = Date.now()) {
    const active = this._getFresh(key, now);
    if (active.length >= this.maxRequests) {
      this.buckets.delete(key);
      this.buckets.set(key, active);
      const retryAfterSec = Math.max(1, Math.ceil((active[0] + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    if (active.length === 0) {
      this._ensureCapacity(now);
    }
    active.push(now);
    this.buckets.delete(key);
    this.buckets.set(key, active);
    return { allowed: true, retryAfterSec: 0 };
  }
}

/**
 * Standard security headers applied to every response.
 *
 * CSP rationale for `mode: 'static'`:
 * - `'wasm-unsafe-eval'` is required by WebAssembly instantiation of `mahjong_wasm`.
 * - `style-src-attr 'unsafe-inline'` allows React inline `style={{ ... }}` attributes while
 *   blocking `<style>` tags (`style-src 'self'`) and all inline scripts (`script-src 'self'`).
 * - `img-src 'self' data: blob:` permits tile SVGs, canvas exports, and quarantined `blob:` previews.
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
