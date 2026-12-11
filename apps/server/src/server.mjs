import crypto from 'node:crypto';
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      req.resume();
      const err = new Error(message);
      err.statusCode = statusCode;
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

function parseMultipartFeedback(req) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'] || '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_TOTAL_BODY_BYTES) {
      const err = new Error('Payload too large (max 16 MB)');
      err.statusCode = 413;
      reject(err);
      return;
    }

    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: {
          files: MAX_FILES,
          fileSize: MAX_FILE_BYTES,
          fields: 20,
          fieldSize: 16 * 1024,
          parts: 25,
          headerPairs: 100,
        },
      });
    } catch {
      const err = new Error('Invalid multipart/form-data header');
      err.statusCode = 400;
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
      req.resume();
      const err = new Error(message);
      err.statusCode = statusCode;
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
      if (info.valueTruncated) {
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

export function createFutariServer(options = {}) {
  const distDir = path.resolve(options.distDir || process.env.FUTARI_DIST_DIR || DEFAULT_DIST_DIR);
  const dataDir = path.resolve(options.dataDir || process.env.FUTARI_DATA_DIR || DEFAULT_DATA_DIR);
  const adminToken = options.adminToken ?? process.env.FUTARI_ADMIN_TOKEN ?? '';
  const trustProxy =
    options.trustProxy ??
    (process.env.FUTARI_TRUST_PROXY === 'true' || process.env.FUTARI_TRUST_PROXY === '1');

  const rawStorageMb = Number(options.maxStorageMb ?? process.env.FUTARI_MAX_STORAGE_MB ?? '250');
  const maxStorageMb = Number.isFinite(rawStorageMb) ? Math.max(10, rawStorageMb) : 250;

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
  let cachedRealDistDir = null;

  async function getRealDistDir() {
    if (!cachedRealDistDir) {
      cachedRealDistDir = await fs.realpath(distDir);
    }
    return cachedRealDistDir;
  }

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
    // Reject dotfiles (both Unix and Windows separators)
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
    const realBase = await getRealDistDir();
    const realFile = await fs.realpath(candidate);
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

    applySecurityHeaders(res, { mode: 'static' });
    res.setHeader('Content-Type', mime);
    res.setHeader(
      'Cache-Control',
      isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    );

    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', stat.size);
      res.writeHead(200);
      res.end();
      return;
    }

    const buf = await fs.readFile(realFile);
    res.setHeader('Content-Length', buf.length);
    res.writeHead(200);
    res.end(buf);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const rawUrl = req.url || '/';
      // Reject non-origin-form or protocol-relative URLs (blocks reverse-proxy ACL bypass)
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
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

      const pathname = url.pathname;
      const method = req.method || 'GET';

      // Minimal health check endpoint (no sensitive config disclosure)
      if (pathname === '/api/health' && method === 'GET') {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      // Public Feedback Submission
      if (pathname === '/api/feedback' && method === 'POST') {
        applySecurityHeaders(res, { mode: 'api' });

        // Reject cross-site fetch metadata when present
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          sendJson(res, 403, { error: 'Cross-site feedback submission rejected' });
          return;
        }

        // Enforce same-origin when Origin header is present
        const origin = req.headers.origin;
        const canTrustHostHeader = trustProxy && isTrustedProxySocket(req, trustedProxies);
        const rawHost = canTrustHostHeader
          ? String(req.headers['x-forwarded-host'] || req.headers.host || '')
              .split(',')[0]
              .trim()
          : String(req.headers.host || '').trim();

        if (origin && rawHost) {
          try {
            const originHost = new URL(origin).host.toLowerCase();
            if (originHost !== rawHost.toLowerCase()) {
              sendJson(res, 403, { error: 'Cross-origin feedback submission rejected' });
              return;
            }
          } catch {
            sendJson(res, 400, { error: 'Invalid Origin header' });
            return;
          }
        }

        const ip = getClientIp(req, trustProxy, trustedProxies);
        const rate = feedbackLimiter.check(ip);
        if (!rate.allowed) {
          res.setHeader('Retry-After', String(rate.retryAfterSec));
          sendJson(res, 429, {
            error: `Too many feedback submissions. Please try again in ${rate.retryAfterSec}s.`,
          });
          return;
        }

        const ct = String(req.headers['content-type'] || '');
        if (!ct.toLowerCase().startsWith('multipart/form-data')) {
          sendJson(res, 415, { error: 'Expected multipart/form-data' });
          return;
        }

        if (inFlightUploads >= MAX_CONCURRENT_UPLOADS) {
          res.setHeader('Retry-After', '5');
          sendJson(res, 503, { error: 'Server busy processing uploads. Please retry shortly.' });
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
        return;
      }

      // Admin Feedback Review API (Fail-closed unless FUTARI_ADMIN_TOKEN >= 16 chars)
      if (pathname.startsWith('/api/admin/')) {
        applySecurityHeaders(res, { mode: 'api' });

        if (!adminToken || adminToken.length < 16) {
          sendJson(res, 503, {
            error: 'Admin API is disabled. Configure FUTARI_ADMIN_TOKEN (>= 16 chars).',
          });
          return;
        }

        // CRITICAL: Check brute-force lockout BEFORE verifying token!
        const ip = getClientIp(req, trustProxy, trustedProxies);
        const lockState = adminAuthFailLimiter.isBlocked(ip);
        if (lockState.blocked) {
          res.setHeader('Retry-After', String(lockState.retryAfterSec));
          sendJson(res, 429, { error: 'Too many failed admin authentication attempts' });
          return;
        }

        if (!verifyAdminToken(adminToken, req.headers.authorization)) {
          const rec = adminAuthFailLimiter.record(ip);
          console.warn(`[futari-server] Failed admin auth attempt from ${ip}`);
          if (!rec.allowed) {
            res.setHeader('Retry-After', String(rec.retryAfterSec));
            sendJson(res, 429, { error: 'Too many failed admin authentication attempts' });
            return;
          }
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        // GET /api/admin/feedback
        if (pathname === '/api/admin/feedback' && method === 'GET') {
          const statusFilter = url.searchParams.get('status') || undefined;
          if (statusFilter && !FEEDBACK_STATUSES.includes(statusFilter)) {
            sendJson(res, 400, { error: 'Invalid status filter' });
            return;
          }
          const limit = Number(url.searchParams.get('limit') || '200');
          const offset = Number(url.searchParams.get('offset') || '0');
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
            sendJson(res, 400, { error: 'Invalid report ID' });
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
        return;
      }

      if (pathname.startsWith('/api/')) {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 404, { error: 'API route not found' });
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        applySecurityHeaders(res, { mode: 'api' });
        sendJson(res, 405, { error: 'Method not allowed' });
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
        sendJson(res, status, { error: message });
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
  const port = Number(process.env.PORT || '8080');
  const { server, store } = createFutariServer();

  await store.init();
  server.listen(port, host, () => {
    console.log(
      `[futari-server] Listening on http://${host}:${port} (internal HTTP for reverse proxy)`,
    );
    console.log(`[futari-server] Feedback store: ${store.baseDir}`);
  });

  const shutdown = () => {
    console.log('[futari-server] Shutting down gracefully...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
