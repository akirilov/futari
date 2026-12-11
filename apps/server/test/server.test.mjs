import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createFutariServer } from '../src/server.mjs';

// Minimal valid 1x1 PNG bytes (with valid IHDR + IEND)
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const FAKE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const JPEG_POLYGLOT = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('<script>alert(1)</script>'),
]);

function rawHttpRequest(port, rawPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method: body ? 'POST' : 'GET', headers },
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

describe('Futari Production Server & Security Regression Suite', () => {
  let tmpDir;
  let distDir;
  let dataDir;
  let server;
  let port;
  let baseUrl;
  const adminToken = 'test-super-secret-admin-token-123456';

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'futari-srv-test-'));
    distDir = path.join(tmpDir, 'dist');
    dataDir = path.join(tmpDir, 'data');
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body>Futari</body></html>',
    );
    await fs.writeFile(path.join(distDir, '.env'), 'SECRET=1');

    const created = createFutariServer({
      distDir,
      dataDir,
      adminToken,
      trustProxy: false,
      feedbackRateLimit: 20,
      adminFailRateLimit: 3,
      maxStorageMb: 'not-a-number', // Verify NaN fails safe!
    });
    await created.store.init();
    assert.ok(Number.isFinite(created.store.maxStorageBytes));
    assert.ok(created.store.maxStorageBytes >= 10 * 1024 * 1024);

    server = created.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves static HTML with strict CSP and blocks traversal, Windows backslash dotfiles, and // ACL bypass', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(
      res.headers.get('content-security-policy') || '',
      /style-src-attr 'unsafe-inline'/,
    );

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
      VALID_PNG.subarray(0, 20), // Missing closing boundary!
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

    // Server must still be alive!
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const hJson = await health.json();
    assert.equal(hJson.status, 'ok');
    assert.equal('adminConfigured' in hJson, false);
  });

  it('accepts valid PNG feedback, serves screenshot with attachment + sandbox CSP, and handles PATCH null safely', async () => {
    const form = new FormData();
    form.append('category', 'bug');
    form.append('title', 'Test tile bug');
    form.append('description', 'Reproduced on turn 5 with red 5p.');
    form.append('context', JSON.stringify({ route: 'play', mode: 'normal' }));
    form.append('screenshots', new Blob([VALID_PNG], { type: 'image/png' }), 'shot.png');

    const postRes = await fetch(`${baseUrl}/api/feedback`, { method: 'POST', body: form });
    assert.equal(postRes.status, 201);
    const created = await postRes.json();
    assert.ok(created.id);

    const listRes = await fetch(`${baseUrl}/api/admin/feedback`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.reports.length, 1);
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

  it('[M-1 & M-4] rejects spoofed SVG, JPEG polyglots, X-Forwarded-Host bypass, and cross-site fetches', async () => {
    for (const badBuf of [FAKE_SVG, JPEG_POLYGLOT]) {
      const form = new FormData();
      form.append('category', 'bug');
      form.append('title', 'Bad image');
      form.append('description', 'Uploading invalid image payload');
      form.append('screenshots', new Blob([badBuf], { type: 'image/png' }), 'evil.png');
      const res = await fetch(`${baseUrl}/api/feedback`, { method: 'POST', body: form });
      assert.equal(res.status, 415);
    }

    // Spoofed X-Forwarded-Host must NOT bypass Origin check when trustProxy=false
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

  it('[H-1] locks out admin brute-force BEFORE checking valid token', async () => {
    // 3 failed guesses trigger lockout (adminFailRateLimit = 3)
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${baseUrl}/api/admin/feedback`, {
        headers: { Authorization: 'Bearer wrong-token-value-123456' },
      });
      assert.ok(r.status === 401 || r.status === 429);
    }
    // Now even the VALID token must be blocked with 429!
    const blocked = await fetch(`${baseUrl}/api/admin/feedback`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get('retry-after'));
  });
});
