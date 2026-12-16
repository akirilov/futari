/**
 * Minimal internal HTTP server for Futari (static SPA bundle + quarantined feedback API).
 *
 * Trust boundaries & deployment assumptions:
 * - Intended to run behind a TLS-terminating reverse proxy (e.g., nginx) on localhost or a
 *   private interface. Proxy headers (`X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Host`) are
 *   honored ONLY when `FUTARI_TRUST_PROXY=true` AND the TCP peer is in `FUTARI_TRUSTED_PROXIES`.
 * - `POST /api/feedback` is public, rate-limited, same-origin checked, honeypot-protected, and
 *   streams multipart image uploads through structural PNG/JPEG/WebP validation into `FeedbackStore`.
 * - `/api/admin/*` fails closed (`503`) unless `FUTARI_ADMIN_TOKEN` is >= 16 characters, and
 *   checks per-IP brute-force lockouts BEFORE token verification.
 * - Client IP hashes use an ephemeral per-process random salt (`ipHashSalt`) so raw IPs are
 *   never stored on disk.
 *
 * Environment variables:
 *   HOST, PORT, FUTARI_DIST_DIR, FUTARI_DATA_DIR, FUTARI_ADMIN_TOKEN,
 *   FUTARI_TRUST_PROXY, FUTARI_TRUSTED_PROXIES, FUTARI_MAX_STORAGE_MB
 */

import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Busboy from 'busboy';
import {
  applySecurityHeaders,
  detectSafeImageType,
  getClientIp,
  hasValidImagePrefix,
  isTrustedProxySocket,
  RateLimiter,
  safeResolveInside,
  SCREENSHOT_FILENAME_RE,
  UUID_V4_RE,
  verifyAdminToken,
} from './security.mjs';
import { FEEDBACK_STATUSES, FeedbackStore, validateFeedbackFields } from './storage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_DIR = path.resolve(__dirname, '..', '..', 'web', 'dist');
const DEFAULT_DATA_DIR = path.resolve(__dirname, '..', 'data');

const MAX_FILES = 3;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per screenshot
const MAX_TOTAL_BODY_BYTES = 16 * 1024 * 1024; // 16 MB total multipart request
const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KB for admin JSON PATCH
const MAX_STATIC_FILE_BYTES = 32 * 1024 * 1024; // 32 MB static asset safety guard
const MAX_CONCURRENT_UPLOADS = 4;

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function sendJson(res, statusCode, payload, { closeConnection = false, req = null } = {}) {
  const hasPendingBody =
    Boolean(req) &&
    !req.complete &&
    (Boolean(req.headers['transfer-encoding']) ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0'));
  const shouldClose = closeConnection || hasPendingBody;
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  };
  if (shouldClose) {
    headers.Connection = 'close';
  }
  res.writeHead(statusCode, headers);
  if (shouldClose && req) {
    res.once('finish', () => {
      req.destroy();
    });
  }
  res.end(body);
}

/**
 * Reads and parses a size-bounded JSON request body (used for admin `PATCH` requests).
 */
async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      err.closeConnection = statusCode === 413;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        chunks.length = 0;
        fail(413, 'Request body too large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', () => fail(400, 'Request stream error'));
    req.on('close', () => {
      if (!req.complete) fail(499, 'Client closed connection');
    });
  });
}

/**
 * Streams a `multipart/form-data` feedback submission through a 16 MB total byte cap,
 * Busboy field/file limits, early 12-byte magic-header checks, and full structural image validation.
 * Rejections mark `err.closeConnection = true` so the caller closes keep-alive sockets cleanly.
 */
function parseMultipartFeedback(req) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'] || '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_TOTAL_BODY_BYTES) {
      const err = new Error('Payload too large (max 16 MB)');
      err.statusCode = 413;
      err.closeConnection = true;
      reject(err);
      return;
    }

    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: {
          files: MAX_FILES,
          // Busboy@1.6 fires `limit` at `===` rather than `>`, so allow +1 and enforce `>` below
          fileSize: MAX_FILE_BYTES + 1,
          fields: 20,
          fieldSize: 16 * 1024 + 1,
          parts: 25,
          headerPairs: 100,
        },
      });
    } catch {
      const err = new Error('Invalid multipart/form-data header');
      err.statusCode = 400;
      err.closeConnection = true;
      reject(err);
      return;
    }

    const rawFields = Object.create(null);
    const files = [];
    const activeStreams = new Set();
    let totalReceived = 0;
    let settled = false;

    const byteLimiter = new Transform({
      transform(chunk, _enc, cb) {
        totalReceived += chunk.length;
        if (totalReceived > MAX_TOTAL_BODY_BYTES) {
          cb(Object.assign(new Error('Payload too large (max 16 MB)'), { statusCode: 413 }));
          return;
        }
        cb(null, chunk);
      },
    });

    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      req.unpipe(byteLimiter);
      byteLimiter.unpipe(busboy);
      for (const s of activeStreams) {
        s.destroy();
      }
      activeStreams.clear();
      byteLimiter.destroy();
      busboy.destroy();
      req.pause();
      const err = new Error(message);
      err.statusCode = statusCode;
      err.closeConnection = true;
      reject(err);
    };

    byteLimiter.on('error', (err) => {
      fail(err?.statusCode || 413, err?.message || 'Payload too large');
    });

    req.on('error', () => fail(400, 'Upload connection error'));
    req.on('close', () => {
      if (!req.complete) fail(499, 'Client aborted upload');
    });

    busboy.on('field', (name, value, info) => {
      if (settled) return;
      if (info.valueTruncated || Buffer.byteLength(value, 'utf8') > 16 * 1024) {
        fail(400, `Field "${String(name).slice(0, 64)}" exceeds size limit`);
        return;
      }
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') return;
      rawFields[name] = value;
    });

    busboy.on('file', (fieldname, fileStream) => {
      // CRITICAL: always attach error listener first so truncated uploads never crash Node!
      fileStream.on('error', () => {
        activeStreams.delete(fileStream);
        fail(400, 'Malformed or truncated multipart upload');
      });

      if (settled || fieldname !== 'screenshots') {
        fileStream.resume();
        return;
      }

      activeStreams.add(fileStream);
      const chunks = [];
      let receivedLen = 0;
      let prefixVerified = false;
      let truncated = false;

      fileStream.on('data', (chunk) => {
        if (settled) {
          chunks.length = 0;
          fileStream.resume();
          return;
        }
        chunks.push(chunk);
        receivedLen += chunk.length;
        if (receivedLen > MAX_FILE_BYTES) {
          truncated = true;
          chunks.length = 0;
          activeStreams.delete(fileStream);
          fail(413, 'Screenshot exceeds 5 MB limit');
          return;
        }

        // Early magic-byte rejection as soon as first 12+ bytes arrive
        if (!prefixVerified && receivedLen >= 12) {
          const head = Buffer.concat(chunks, Math.min(receivedLen, 32));
          if (!hasValidImagePrefix(head)) {
            chunks.length = 0;
            activeStreams.delete(fileStream);
            fail(
              415,
              'Unsupported image format. Only PNG, JPEG, and WebP screenshots are accepted.',
            );
            return;
          }
          prefixVerified = true;
        }
      });

      fileStream.on('limit', () => {
        truncated = true;
        chunks.length = 0;
        activeStreams.delete(fileStream);
        fail(413, 'Screenshot exceeds 5 MB limit');
      });

      fileStream.on('end', () => {
        activeStreams.delete(fileStream);
        if (settled || truncated) return;
        const buffer = Buffer.concat(chunks);
        chunks.length = 0;
        if (buffer.length === 0) return;

        const detected = detectSafeImageType(buffer);
        if (!detected) {
          fail(
            415,
            'Unsupported or malformed image. Only valid PNG, JPEG, and WebP screenshots are accepted.',
          );
          return;
        }
        files.push({
          buffer,
          ext: detected.ext,
          mime: detected.mime,
        });
      });
    });

    busboy.on('filesLimit', () => fail(400, `Too many files (maximum ${MAX_FILES} screenshots)`));
    busboy.on('fieldsLimit', () => fail(400, 'Too many form fields'));
    busboy.on('partsLimit', () => fail(400, 'Too many multipart parts'));
    busboy.on('error', () => fail(400, 'Malformed multipart upload'));

    busboy.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve({ rawFields, files });
    });

    req.pipe(byteLimiter).pipe(busboy);
  });
}

/**
 * Extracts the expected `Host` for same-origin verification, honoring the rightmost
 * `X-Forwarded-Host` entry only when the peer socket is a trusted reverse proxy.
 */
function resolveExpectedHost(req, trustProxy, trustedProxies) {
  const canTrustHostHeader = trustProxy && isTrustedProxySocket(req, trustedProxies);
  if (canTrustHostHeader && typeof req.headers['x-forwarded-host'] === 'string') {
    const parts = req.headers['x-forwarded-host']
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  return String(req.headers.host || '').trim();
}

/**
 * Creates Futari's HTTP server and attached `FeedbackStore` instance (exported for testing).
 */
export function createFutariServer(options = {}) {
  const distDir = path.resolve(options.distDir || process.env.FUTARI_DIST_DIR || DEFAULT_DIST_DIR);
  const dataDir = path.resolve(options.dataDir || process.env.FUTARI_DATA_DIR || DEFAULT_DATA_DIR);
  const adminToken = (options.adminToken ?? process.env.FUTARI_ADMIN_TOKEN ?? '').trim();
  const trustProxy =
    options.trustProxy ??
    (process.env.FUTARI_TRUST_PROXY === 'true' || process.env.FUTARI_TRUST_PROXY === '1');

  const storageRaw = options.maxStorageMb ?? process.env.FUTARI_MAX_STORAGE_MB;
  const parsedStorageMb =
    storageRaw === undefined || storageRaw === null || String(storageRaw).trim() === ''
      ? 250
      : Number(storageRaw);
  const maxStorageMb = Number.isFinite(parsedStorageMb) ? Math.max(10, parsedStorageMb) : 250;

  const rawProxies = options.trustedProxies ?? process.env.FUTARI_TRUSTED_PROXIES;
  const trustedProxies = rawProxies
    ? new Set(
        (Array.isArray(rawProxies) ? rawProxies : String(rawProxies).split(','))
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

  const ipHashSalt = crypto.randomBytes(16).toString('hex');

  const store = new FeedbackStore(dataDir, {
    maxStorageBytes: maxStorageMb * 1024 * 1024,
  });

  const feedbackLimiter = new RateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: options.feedbackRateLimit ?? 5,
  });
  const adminAuthFailLimiter = new RateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: options.adminFailRateLimit ?? 20,
  });

  let inFlightUploads = 0;

  async function getRealDistDir() {
    return fs.realpath(distDir);
  }

  /** Serves static assets from `distDir` via streams with dotfile, traversal, and symlink guards. */
  async function serveStaticFile(req, res, pathname) {
    if (pathname.includes('\0') || pathname.includes('\\')) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 400, { error: 'Invalid path' });
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 400, { error: 'Malformed URL encoding' });
      return;
    }

    if (decoded.includes('\0') || decoded.includes('\\')) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 400, { error: 'Invalid path' });
      return;
    }

    const relPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    if (relPath.split(/[/\\]/).some((seg) => seg.startsWith('.'))) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    let candidate = safeResolveInside(distDir, relPath);
    if (!candidate) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    let stat;
    try {
      stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        candidate = safeResolveInside(candidate, 'index.html');
        stat = candidate ? await fs.stat(candidate) : null;
      }
      if (stat && !stat.isFile()) {
        stat = null;
      }
    } catch {
      stat = null;
    }

    // SPA fallback for client routes (only if path has no file extension)
    if (!stat && !path.extname(relPath)) {
      candidate = safeResolveInside(distDir, 'index.html');
      try {
        stat = candidate ? await fs.stat(candidate) : null;
        if (stat && !stat.isFile()) stat = null;
      } catch {
        stat = null;
      }
    }

    if (!stat || !candidate) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    // Verify canonical realpath stays inside distDir (blocks symlink escape)
    let realFile;
    let realBase;
    try {
      realBase = await getRealDistDir();
      realFile = await fs.realpath(candidate);
    } catch {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const relReal = path.relative(realBase, realFile).replace(/\\/g, '/');
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    if (stat.size > MAX_STATIC_FILE_BYTES) {
      applySecurityHeaders(res, { mode: 'api' });
      sendJson(res, 500, { error: 'Static asset exceeds size limit' });
      return;
    }

    const ext = path.extname(realFile).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
    const isHashedAsset = relReal.startsWith('assets/');
    const isTileSvg = relReal.startsWith('tiles/');
    // Service Worker scripts must never be served stale from browser/proxy HTTP caches.
    const isServiceWorkerScript =
      relReal === 'sw.js' || relReal === 'sw-migrate.js' || relReal === 'sw-build-id.js';
    const cacheControl = isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : isServiceWorkerScript
        ? 'no-cache, no-store, must-revalidate'
        : isTileSvg
          ? 'public, max-age=86400'
          : 'no-cache';

    applySecurityHeaders(res, { mode: 'static' });
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Content-Length', stat.size);

    if (req.method === 'HEAD') {
      res.writeHead(200);
      res.end();
      return;
    }

    await new Promise((resolve, reject) => {
      const stream = createReadStream(realFile);
      stream.on('error', (err) => {
        if (!res.headersSent) {
          reject(err);
        } else {
          res.destroy();
          resolve();
        }
      });
      res.on('close', () => {
        stream.destroy();
        resolve();
      });
      res.on('finish', resolve);
      res.writeHead(200);
      stream.pipe(res);
    });
  }

  /** Handles `POST /api/feedback` multipart submissions. */
  async function handleFeedbackPost(req, res) {
    applySecurityHeaders(res, { mode: 'api' });

    if (req.headers['sec-fetch-site'] === 'cross-site') {
      sendJson(res, 403, { error: 'Cross-site feedback submission rejected' }, { req });
      return;
    }

    const origin = req.headers.origin;
    const rawHost = resolveExpectedHost(req, trustProxy, trustedProxies);
    if (origin && rawHost) {
      try {
        const originUrl = new URL(origin);
        const originHost = originUrl.host.toLowerCase();
        const expectedHost = new URL(`${originUrl.protocol}//${rawHost}`).host.toLowerCase();
        if (originHost !== expectedHost) {
          sendJson(res, 403, { error: 'Cross-origin feedback submission rejected' }, { req });
          return;
        }
      } catch {
        sendJson(res, 400, { error: 'Invalid Origin header' }, { req });
        return;
      }
    }

    // Validate Content-Type & concurrency capacity BEFORE consuming a rate-limit slot
    const ct = String(req.headers['content-type'] || '');
    if (!ct.toLowerCase().startsWith('multipart/form-data')) {
      sendJson(res, 415, { error: 'Expected multipart/form-data' }, { req });
      return;
    }

    if (inFlightUploads >= MAX_CONCURRENT_UPLOADS) {
      res.setHeader('Retry-After', '5');
      sendJson(
        res,
        503,
        { error: 'Server busy processing uploads. Please retry shortly.' },
        { req },
      );
      return;
    }

    const ip = getClientIp(req, trustProxy, trustedProxies);
    const rate = feedbackLimiter.check(ip);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      sendJson(
        res,
        429,
        {
          error: `Too many feedback submissions. Please try again in ${rate.retryAfterSec}s.`,
        },
        { req },
      );
      return;
    }

    inFlightUploads += 1;
    let parsed;
    try {
      parsed = await parseMultipartFeedback(req);
    } finally {
      inFlightUploads -= 1;
    }

    const { rawFields, files } = parsed;

    let parsedContext;
    if (rawFields.context) {
      try {
        parsedContext = JSON.parse(rawFields.context);
      } catch {
        sendJson(res, 400, { error: 'Invalid context JSON' });
        return;
      }
    }

    const validated = validateFeedbackFields({
      category: rawFields.category,
      title: rawFields.title,
      description: rawFields.description,
      contact: rawFields.contact ?? '',
      website: rawFields.website ?? '',
      context: parsedContext,
    });

    if (!validated.ok) {
      sendJson(res, 400, {
        error: 'Invalid feedback fields',
        details: validated.errors,
      });
      return;
    }

    // Silent honeypot discard (returns 201 without storing spam)
    if (validated.data.website && validated.data.website.length > 0) {
      sendJson(res, 201, { id: crypto.randomUUID(), saved: true });
      return;
    }

    const clientIpHash = crypto
      .createHmac('sha256', ipHashSalt)
      .update(ip)
      .digest('hex')
      .slice(0, 16);

    const created = await store.createReport({
      fields: validated.data,
      screenshots: files,
      clientIpHash,
      userAgent: String(req.headers['user-agent'] || ''),
    });

    sendJson(res, 201, {
      id: created.id,
      createdAt: created.createdAt,
      screenshots: created.screenshots.length,
    });
  }

  /** Handles authenticated `/api/admin/*` feedback triage endpoints. */
  async function handleAdminRequest(req, res, url, pathname, method) {
    applySecurityHeaders(res, { mode: 'api' });

    if (!adminToken || adminToken.length < 16) {
      sendJson(
        res,
        503,
        {
          error: 'Admin API is disabled. Configure FUTARI_ADMIN_TOKEN (>= 16 chars).',
        },
        { req },
      );
      return;
    }

    // Check brute-force lockout BEFORE verifying token
    const ip = getClientIp(req, trustProxy, trustedProxies);
    const lockState = adminAuthFailLimiter.isBlocked(ip);
    if (lockState.blocked) {
      res.setHeader('Retry-After', String(lockState.retryAfterSec));
      sendJson(res, 429, { error: 'Too many failed admin authentication attempts' }, { req });
      return;
    }

    if (!verifyAdminToken(adminToken, req.headers.authorization)) {
      const rec = adminAuthFailLimiter.record(ip);
      console.warn(`[futari-server] Failed admin auth attempt from ${ip}`);
      if (!rec.allowed) {
        res.setHeader('Retry-After', String(rec.retryAfterSec));
        sendJson(res, 429, { error: 'Too many failed admin authentication attempts' }, { req });
        return;
      }
      sendJson(res, 401, { error: 'Unauthorized' }, { req });
      return;
    }

    // GET /api/admin/feedback
    if (pathname === '/api/admin/feedback' && method === 'GET') {
      const statusFilter = url.searchParams.get('status') || undefined;
      if (statusFilter && !FEEDBACK_STATUSES.includes(statusFilter)) {
        sendJson(res, 400, { error: 'Invalid status filter' });
        return;
      }
      const limitParam = url.searchParams.get('limit');
      const offsetParam = url.searchParams.get('offset');
      const limit = limitParam !== null ? Number(limitParam) : 200;
      const offset = offsetParam !== null ? Number(offsetParam) : 0;
      const reports = await store.listReports({ status: statusFilter, limit, offset });
      const diskBytes = await store.getTotalDiskUsageBytes();
      sendJson(res, 200, { reports, diskBytes });
      return;
    }

    // GET /api/admin/feedback/:id/screenshot/:filename
    const shotMatch = pathname.match(/^\/api\/admin\/feedback\/([^/]+)\/screenshot\/([^/]+)$/);
    if (shotMatch && method === 'GET') {
      const [, reportId, filename] = shotMatch;
      if (!UUID_V4_RE.test(reportId) || !SCREENSHOT_FILENAME_RE.test(filename)) {
        sendJson(res, 400, { error: 'Invalid screenshot identifier' });
        return;
      }
      const file = await store.readScreenshot(reportId, filename);
      if (!file) {
        sendJson(res, 404, { error: 'Screenshot not found' });
        return;
      }
      applySecurityHeaders(res, { mode: 'screenshot' });
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': file.buffer.length,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Cache-Control': 'private, no-store',
      });
      res.end(file.buffer);
      return;
    }

    // PATCH or DELETE /api/admin/feedback/:id
    const itemMatch = pathname.match(/^\/api\/admin\/feedback\/([^/]+)$/);
    if (itemMatch) {
      const reportId = itemMatch[1];
      if (!UUID_V4_RE.test(reportId)) {
        sendJson(res, 400, { error: 'Invalid report ID' }, { req });
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || !FEEDBACK_STATUSES.includes(body.status)) {
          sendJson(res, 400, { error: 'Status must be open, reviewed, or resolved' });
          return;
        }
        const updated = await store.updateStatus(reportId, body.status);
        if (!updated) {
          sendJson(res, 404, { error: 'Report not found' });
          return;
        }
        sendJson(res, 200, { report: updated });
        return;
      }
      if (method === 'DELETE') {
        const deleted = await store.deleteReport(reportId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Report not found' });
          return;
        }
        sendJson(res, 200, { deleted: true });
        return;
      }
    }

    sendJson(res, 404, { error: 'Admin endpoint not found' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const rawUrl = req.url || '/';
      const hasControlChar = [...rawUrl].some((ch) => {
        const code = ch.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      });
      // Reject non-origin-form, protocol-relative, backslash (`/\host/...`), or control-char URLs
      // (blocks WHATWG URL host-override reverse-proxy ACL bypasses).
      if (
        !rawUrl.startsWith('/') ||
        rawUrl.startsWith('//') ||
        rawUrl.includes('\\') ||
        hasControlChar
      ) {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
      }

      let url;
      try {
        url = new URL(rawUrl, 'http://localhost');
      } catch {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 400, { error: 'Malformed request URL' });
        return;
      }
      if (url.origin !== 'http://localhost') {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
      }

      const pathname = url.pathname;
      const method = req.method || 'GET';

      // Minimal health check endpoint (supports GET and HEAD, no config disclosure)
      if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
        applySecurityHeaders(res, { mode: 'api' });
        if (method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end();
        } else {
          sendJson(res, 200, { status: 'ok' });
        }
        return;
      }

      if (pathname === '/api/feedback' && method === 'POST') {
        await handleFeedbackPost(req, res);
        return;
      }

      if (pathname.startsWith('/api/admin/')) {
        await handleAdminRequest(req, res, url, pathname, method);
        return;
      }

      if (pathname.startsWith('/api/')) {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 404, { error: 'API route not found' }, { req });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        applySecurityHeaders(res, { mode: 'api' });
        res.setHeader('Allow', 'GET, HEAD');
        sendJson(res, 405, { error: 'Method not allowed' }, { req });
        return;
      }

      await serveStaticFile(req, res, pathname);
    } catch (err) {
      const status = err?.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
      if (status >= 500) {
        console.error('[futari-server] Internal error:', err);
      }
      if (!res.headersSent) {
        applySecurityHeaders(res, { mode: 'api' });
        const message = status >= 500 ? 'Internal server error' : err.message || 'Bad request';
        sendJson(
          res,
          status,
          { error: message },
          { closeConnection: Boolean(err?.closeConnection), req },
        );
      } else {
        res.destroy();
      }
    }
  });

  // Harden HTTP timeouts & connection limits against Slowloris / hanging sockets
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxConnections = 256;

  server.on('close', () => {
    feedbackLimiter.destroy();
    adminAuthFailLimiter.destroy();
  });

  return { server, store };
}

// Direct CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1';
  const rawPort = process.env.PORT || '8080';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[futari-server] Invalid PORT "${rawPort}": expected integer 1..65535`);
    process.exit(1);
  }

  const { server, store } = createFutariServer();

  await store.init();
  server.listen(port, host, () => {
    console.log(
      `[futari-server] Listening on http://${host}:${port} (internal HTTP for reverse proxy)`,
    );
    console.log(`[futari-server] Feedback store: ${store.baseDir}`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[futari-server] Shutting down gracefully...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
