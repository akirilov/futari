import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  detectSafeImageType,
  getClientIp,
  isTrustedProxySocket,
  RateLimiter,
  sanitizeText,
  verifyAdminToken,
} from '../src/security.mjs';
import { createFutariServer } from '../src/server.mjs';
import { FeedbackStore } from '../src/storage.mjs';

// Minimal valid 1x1 PNG bytes (with valid IHDR + IEND)
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

// Minimal structurally valid 1x1 JPEG (SOI + SOF0 1x1 + SOS + EOI)
const VALID_JPEG = Buffer.from([
  0xff,
  0xd8, // SOI
  0xff,
  0xc0,
  0x00,
  0x0b,
  0x08,
  0x00,
  0x01,
  0x00,
  0x01,
  0x01,
  0x01,
  0x11,
  0x00, // SOF0 1x1
  0xff,
  0xda,
  0x00,
  0x08,
  0x01,
  0x01,
  0x00,
  0x00,
  0x3f,
  0x00, // SOS
  0x00, // dummy scan byte
  0xff,
  0xd9, // EOI
]);

// Decompression-bomb JPEG declaring 65535x65535 in SOF0
const BOMB_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0xff, 0xff, 0xff, 0xff, 0x01, 0x01, 0x11, 0x00, 0xff,
  0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
]);

// Minimal valid 1x1 VP8L WebP (RIFF <size> WEBP VP8L <chunkSize> 0x2f <packed dims=0,0>)
const VALID_WEBP_VP8L = Buffer.from([
  0x52,
  0x49,
  0x46,
  0x46,
  0x12,
  0x00,
  0x00,
  0x00, // RIFF, size=18 (total=26)
  0x57,
  0x45,
  0x42,
  0x50, // WEBP
  0x56,
  0x50,
  0x38,
  0x4c, // VP8L
  0x06,
  0x00,
  0x00,
  0x00, // chunk size = 6
  0x2f,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00, // 1x1 lossless
]);

// VP8X WebP declaring 20000x1 (exceeds MAX_IMAGE_DIM=16384)
const BOMB_WEBP_VP8X = Buffer.from([
  0x52,
  0x49,
  0x46,
  0x46,
  0x16,
  0x00,
  0x00,
  0x00, // RIFF, size=22 (total=30)
  0x57,
  0x45,
  0x42,
  0x50, // WEBP
  0x56,
  0x50,
  0x38,
  0x58, // VP8X
  0x0a,
  0x00,
  0x00,
  0x00, // chunk size = 10
  0x00,
  0x00,
  0x00,
  0x00, // flags
  0x1f,
  0x4e,
  0x00, // width-1 = 19999 -> width=20000
  0x00,
  0x00,
  0x00, // height-1 = 0 -> height=1
]);

const FAKE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const JPEG_POLYGLOT = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('<script>alert(1)</script>'),
]);

function rawHttpRequest(port, rawPath, headers = {}, body = null, method = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: rawPath,
        method: method || (body ? 'POST' : 'GET'),
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Futari Security Primitives Unit Suite', () => {
  it('validates PNG, JPEG (SOF/SOS), and WebP (VP8L/VP8X) and rejects decompression bombs', () => {
    assert.deepEqual(detectSafeImageType(VALID_PNG), { ext: 'png', mime: 'image/png' });
    assert.deepEqual(detectSafeImageType(VALID_JPEG), { ext: 'jpg', mime: 'image/jpeg' });
    assert.deepEqual(detectSafeImageType(VALID_WEBP_VP8L), { ext: 'webp', mime: 'image/webp' });

    assert.equal(detectSafeImageType(BOMB_JPEG), null);
    assert.equal(detectSafeImageType(BOMB_WEBP_VP8X), null);
    assert.equal(detectSafeImageType(FAKE_SVG), null);
    assert.equal(detectSafeImageType(JPEG_POLYGLOT), null);
  });

  it('normalizes ::ffff: IPv4-mapped IPv6 proxy sockets and trims expected admin token', () => {
    const trusted = new Set(['127.0.0.1', '172.18.0.1']);
    assert.equal(
      isTrustedProxySocket({ socket: { remoteAddress: '::ffff:172.18.0.1' } }, trusted),
      true,
    );
    assert.equal(isTrustedProxySocket({ socket: { remoteAddress: '10.0.0.5' } }, trusted), false);

    const trustedReq = {
      socket: { remoteAddress: '::ffff:172.18.0.1' },
      headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' },
    };
    assert.equal(getClientIp(trustedReq, true, trusted), '203.0.113.9');
    assert.equal(getClientIp(trustedReq, false, trusted), '172.18.0.1');

    assert.equal(
      verifyAdminToken('super-secret-token-1234\r\n', 'Bearer super-secret-token-1234'),
      true,
    );
  });

  it('strips C0/C1/BiDi controls and preserves non-blocked-first LRU eviction in RateLimiter', () => {
    assert.equal(sanitizeText('hi\u202E\u0007\nthere'), 'hi there');
    const limiter = new RateLimiter({ windowMs: 60_000, maxRequests: 2, maxTrackedKeys: 2 });
    try {
      assert.equal(limiter.check('attacker', 1000).allowed, true);
      assert.equal(limiter.check('attacker', 1001).allowed, true);
      assert.equal(limiter.check('attacker', 1002).allowed, false); // blocked
      assert.equal(limiter.check('normal', 1003).allowed, true);
      // Adding 3rd key should evict 'normal' (non-blocked), keeping 'attacker' locked out
      assert.equal(limiter.check('third', 1004).allowed, true);
      assert.equal(limiter.isBlocked('attacker', 1005).blocked, true);
    } finally {
      limiter.destroy();
    }
  });
});

describe('Futari Production Server & Security Regression Suite', () => {
  let tmpDir;
  let distDir;
  let dataDir;
  let server;
  let store;
  let port;
  let baseUrl;
  const adminToken = 'test-super-secret-admin-token-123456';

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'futari-srv-test-'));
    distDir = path.join(tmpDir, 'dist');
    dataDir = path.join(tmpDir, 'data');
    await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
    await fs.mkdir(path.join(distDir, 'tiles', 'regular'), { recursive: true });
    await fs.writeFile(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body>Futari</body></html>',
    );
    await fs.writeFile(path.join(distDir, 'sw.js'), '// sw');
    await fs.writeFile(path.join(distDir, 'sw-build-id.js'), 'self.__FUTARI_BUILD_ID__ = "test";');
    await fs.writeFile(path.join(distDir, 'sw-migrate.js'), '// sw-migrate');
    await fs.writeFile(path.join(distDir, 'assets', 'app-abc123.js'), 'console.log(1);');
    await fs.writeFile(path.join(distDir, 'tiles', 'regular', 'Man1.svg'), '<svg/>');
    await fs.writeFile(path.join(distDir, '.env'), 'SECRET=1');

    // Create a symlink inside distDir pointing outside distDir to verify escape blocking
    const outsideFile = path.join(tmpDir, 'outside.txt');
    await fs.writeFile(outsideFile, 'TOP_SECRET');
    await fs.symlink(outsideFile, path.join(distDir, 'leak.txt'));

    const created = createFutariServer({
      distDir,
      dataDir,
      adminToken,
      trustProxy: false,
      feedbackRateLimit: 20,
      adminFailRateLimit: 3,
      maxStorageMb: 'not-a-number',
    });
    store = created.store;
    await store.init();
    assert.ok(Number.isFinite(store.maxStorageBytes));
    assert.ok(store.maxStorageBytes >= 10 * 1024 * 1024);

    server = created.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves static HTML with strict CSP, supports HEAD /api/health, and blocks traversal/symlinks', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(
      res.headers.get('content-security-policy') || '',
      /style-src-attr 'unsafe-inline'/,
    );
    assert.equal(res.headers.get('cache-control'), 'no-cache');

    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');

    const swBuildIdRes = await fetch(`${baseUrl}/sw-build-id.js`);
    assert.equal(swBuildIdRes.status, 200);
    assert.equal(swBuildIdRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');

    const swMigrateRes = await fetch(`${baseUrl}/sw-migrate.js`);
    assert.equal(swMigrateRes.status, 200);
    assert.equal(swMigrateRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');

    const hashedAssetRes = await fetch(`${baseUrl}/assets/app-abc123.js`);
    assert.equal(hashedAssetRes.status, 200);
    assert.equal(
      hashedAssetRes.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );

    const tileSvgRes = await fetch(`${baseUrl}/tiles/regular/Man1.svg`);
    assert.equal(tileSvgRes.status, 200);
    assert.equal(tileSvgRes.headers.get('cache-control'), 'public, max-age=86400');

    const headHealth = await rawHttpRequest(port, '/api/health', {}, null, 'HEAD');
    assert.equal(headHealth.status, 200);

    const symlinkLeak = await fetch(`${baseUrl}/leak.txt`);
    assert.equal(symlinkLeak.status, 403);

    const trav = await fetch(`${baseUrl}/..%2f..%2fetc%2fpasswd`);
    assert.ok([400, 403, 404].includes(trav.status));

    const winDot = await rawHttpRequest(port, '/%5c.env');
    assert.equal(winDot.status, 400);
    assert.equal(winDot.headers['x-content-type-options'], 'nosniff');

    const protoRel = await rawHttpRequest(port, '//evil.example/api/admin/feedback');
    assert.equal(protoRel.status, 400);
  });

  it('[C-1] survives truncated multipart file upload without crashing Node', async () => {
    const boundary = '----FutariTruncatedBoundary';
    const truncatedBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="screenshots"; filename="a.png"\r\n` +
          `Content-Type: image/png\r\n\r\n`,
      ),
      VALID_PNG.subarray(0, 20),
    ]);

    const res = await rawHttpRequest(
      port,
      '/api/feedback',
      {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': truncatedBody.length,
      },
      truncatedBody,
    );
    assert.equal(res.status, 400);

    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const hJson = await health.json();
    assert.equal(hJson.status, 'ok');
    assert.equal('adminConfigured' in hJson, false);
  });

  it('accepts valid PNG/JPEG/WebP feedback, blocks cross-report screenshot IDOR, and silently drops honeypot', async () => {
    // Honeypot returns 201 without storing anything
    const spamForm = new FormData();
    spamForm.append('category', 'bug');
    spamForm.append('title', 'Buy cheap tiles');
    spamForm.append('description', 'Spam payload filled honeypot');
    spamForm.append('website', 'https://spam.example');
    const spamRes = await fetch(`${baseUrl}/api/feedback`, { method: 'POST', body: spamForm });
    assert.equal(spamRes.status, 201);

    // Valid report with PNG + JPEG + WebP + XSS text payload (must be stored verbatim as JSON, never executed)
    const form = new FormData();
    form.append('category', 'bug');
    form.append('title', '<img src=x onerror=alert(1)> Test tile bug');
    form.append('description', '<script>alert("xss")</script> Reproduced on turn 5.');
    form.append('context', JSON.stringify({ route: 'play', mode: 'normal' }));
    form.append('screenshots', new Blob([VALID_PNG], { type: 'image/png' }), 'shot.png');
    form.append('screenshots', new Blob([VALID_JPEG], { type: 'image/jpeg' }), 'shot.jpg');
    form.append('screenshots', new Blob([VALID_WEBP_VP8L], { type: 'image/webp' }), 'shot.webp');

    const postRes = await fetch(`${baseUrl}/api/feedback`, { method: 'POST', body: form });
    assert.equal(postRes.status, 201);
    const created = await postRes.json();
    assert.equal(created.screenshots, 3);

    const listRes = await fetch(`${baseUrl}/api/admin/feedback`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    assert.match(listRes.headers.get('content-type') || '', /^application\/json/);
    const list = await listRes.json();
    assert.equal(list.reports.length, 1); // Honeypot was not persisted
    const report = list.reports[0];

    const shotName = report.screenshots[0].filename;
    const shotRes = await fetch(
      `${baseUrl}/api/admin/feedback/${report.id}/screenshot/${shotName}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(shotRes.status, 200);
    assert.equal(shotRes.headers.get('content-type'), 'image/png');
    assert.match(shotRes.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(shotRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

    // Cross-report screenshot IDOR attempt must return 404
    const otherUuid = '11111111-1111-4111-8111-111111111111';
    const idorRes = await fetch(
      `${baseUrl}/api/admin/feedback/${otherUuid}/screenshot/${shotName}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(idorRes.status, 404);

    // PATCH with null must return 400, not 500
    const nullPatch = await fetch(`${baseUrl}/api/admin/feedback/${report.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: 'null',
    });
    assert.equal(nullPatch.status, 400);

    // Valid PATCH + DELETE
    const okPatch = await fetch(`${baseUrl}/api/admin/feedback/${report.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved' }),
    });
    assert.equal(okPatch.status, 200);

    const delRes = await fetch(`${baseUrl}/api/admin/feedback/${report.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delRes.status, 200);
  });

  it('can delete corrupted report JSON files and enforces storage quota (507)', async () => {
    const corruptId = '22222222-2222-4222-8222-222222222222';
    await fs.writeFile(path.join(store.reportsDir, `${corruptId}.json`), '{broken-json');
    const delCorrupt = await store.deleteReport(corruptId);
    assert.equal(delCorrupt, true);

    const tinyStore = new FeedbackStore(path.join(tmpDir, 'tiny'), { maxReports: 10 });
    await tinyStore.init();
    tinyStore.maxReports = 1;
    await tinyStore.createReport({
      fields: { category: 'bug', title: 'First', description: 'First report ok', contact: '' },
      screenshots: [],
      clientIpHash: 'abc',
      userAgent: 'test',
    });
    await assert.rejects(
      () =>
        tinyStore.createReport({
          fields: { category: 'bug', title: 'Second', description: 'Should hit 507', contact: '' },
          screenshots: [],
          clientIpHash: 'abc',
          userAgent: 'test',
        }),
      (err) => err?.statusCode === 507,
    );
  });

  it('[M-1 & M-4] rejects spoofed SVG, polyglots, JPEG/WebP bombs, X-Forwarded-Host bypass, and cross-site fetches', async () => {
    for (const badBuf of [FAKE_SVG, JPEG_POLYGLOT, BOMB_JPEG, BOMB_WEBP_VP8X]) {
      const form = new FormData();
      form.append('category', 'bug');
      form.append('title', 'Bad image');
      form.append('description', 'Uploading invalid image payload');
      form.append('screenshots', new Blob([badBuf], { type: 'image/png' }), 'evil.png');
      const res = await fetch(`${baseUrl}/api/feedback`, { method: 'POST', body: form });
      assert.equal(res.status, 415);
    }

    const form2 = new FormData();
    form2.append('category', 'bug');
    form2.append('title', 'Cross origin');
    form2.append('description', 'Spoofed forwarded host test');
    const xfhRes = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { Origin: 'https://evil.com', 'X-Forwarded-Host': 'evil.com' },
      body: form2,
    });
    assert.equal(xfhRes.status, 403);

    const sfsRes = await fetch(`${baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
      body: form2,
    });
    assert.equal(sfsRes.status, 403);
  });

  it('fails closed with 503 when FUTARI_ADMIN_TOKEN is unset or shorter than 16 chars', async () => {
    const disabled = createFutariServer({
      distDir,
      dataDir: path.join(tmpDir, 'data-disabled'),
      adminToken: 'short',
    });
    await new Promise((resolve) => disabled.server.listen(0, '127.0.0.1', resolve));
    const dPort = disabled.server.address().port;
    try {
      const res = await fetch(`http://127.0.0.1:${dPort}/api/admin/feedback`, {
        headers: { Authorization: 'Bearer short' },
      });
      assert.equal(res.status, 503);
    } finally {
      await new Promise((resolve) => disabled.server.close(resolve));
    }
  });

  it('[H-1] locks out admin brute-force BEFORE checking valid token', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${baseUrl}/api/admin/feedback`, {
        headers: { Authorization: 'Bearer wrong-token-value-123456' },
      });
      assert.ok(r.status === 401 || r.status === 429);
    }
    const blocked = await fetch(`${baseUrl}/api/admin/feedback`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get('retry-after'));
  });

  it('blocks backslash URL reverse-proxy ACL bypass, normalizes ::ffff: client IP, and rejects IDAT-less PNGs', async () => {
    // 1. Raw HTTP request with `/\evil/api/admin/feedback` must be rejected with 400 (never routed to /api/admin/)
    const rawStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/\\evil/api/admin/feedback',
          method: 'GET',
          headers: { Authorization: `Bearer ${adminToken}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawStatus, 400);

    // 2. Fake PNG containing IHDR + IEND but missing IDAT chunk must be rejected
    const fakePngNoIdat = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000049454e44ae426082',
      'hex',
    );
    assert.equal(detectSafeImageType(fakePngNoIdat), null);

    // 3. getClientIp normalizes ::ffff: IPv4-mapped IPv6 addresses for consistent rate-limit buckets
    const fakeReq = {
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-real-ip': '::ffff:203.0.113.5' },
    };
    assert.equal(getClientIp(fakeReq, true), '203.0.113.5');
    assert.equal(
      getClientIp({ socket: { remoteAddress: '::ffff:198.51.100.7' }, headers: {} }, false),
      '198.51.100.7',
    );

    // 4. WebP validator rejects trailing non-RIFF payloads and chunkless VP8X headers,
    //    while accepting valid VP8X + VP8L extended WebP
    const trailingPayload = Buffer.from('<script>alert(1)</script>');
    const webpPolyglot = Buffer.concat([VALID_WEBP_VP8L, trailingPayload]);
    webpPolyglot.writeUInt32LE(webpPolyglot.length - 8, 4);
    assert.equal(detectSafeImageType(webpPolyglot), null);

    const chunklessVp8x = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
      0x58, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    assert.equal(detectSafeImageType(chunklessVp8x), null);

    const validVp8x = Buffer.concat([
      Buffer.from([
        0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
        0x58, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]),
      VALID_WEBP_VP8L.subarray(12),
    ]);
    assert.deepEqual(detectSafeImageType(validVp8x), { ext: 'webp', mime: 'image/webp' });

    // 5. 405 Method Not Allowed emits Allow header (RFC 9110)
    const method405 = await fetch(`${baseUrl}/`, { method: 'PUT' });
    assert.equal(method405.status, 405);
    assert.equal(method405.headers.get('allow'), 'GET, HEAD');
  });
});
