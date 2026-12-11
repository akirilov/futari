import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  safeResolveInside,
  sanitizeText,
  SCREENSHOT_FILENAME_RE,
  UUID_V4_RE,
} from './security.mjs';

export const FEEDBACK_CATEGORIES = new Set([
  'bug',
  'feature',
  'ev_scoring',
  'translation',
  'other',
]);

export const FEEDBACK_STATUSES = ['open', 'reviewed', 'resolved'];

const CONTEXT_ALLOWED_KEYS = {
  route: 40,
  preset: 40,
  mode: 40,
  language: 32,
  terminology: 32,
  theme: 32,
  viewport: 32,
  handMpsz: 64,
  appVersion: 32,
};

/**
 * Zero-dependency strict feedback validator.
 * Sanitizes and trims inputs BEFORE checking length constraints so whitespace/control strings
 * cannot bypass `min` checks.
 */
export function validateFeedbackFields(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['Missing fields'] };
  }

  const category = sanitizeText(String(raw.category ?? ''));
  if (!FEEDBACK_CATEGORIES.has(category)) {
    errors.push('category: must be one of bug, feature, ev_scoring, translation, other');
  }

  const title = sanitizeText(String(raw.title ?? ''));
  if (title.length < 3 || title.length > 120) {
    errors.push('title: must be 3..120 characters');
  }

  const description = sanitizeText(String(raw.description ?? ''), { multiline: true });
  if (description.length < 5 || description.length > 4000) {
    errors.push('description: must be 5..4000 characters');
  }

  const contact = sanitizeText(String(raw.contact ?? ''));
  if (contact.length > 120) {
    errors.push('contact: must be <= 120 characters');
  }

  const website = sanitizeText(String(raw.website ?? ''));
  if (website.length > 120) {
    errors.push('website: invalid');
  }

  let context = null;
  if (raw.context !== undefined && raw.context !== null) {
    if (typeof raw.context !== 'object' || Array.isArray(raw.context)) {
      errors.push('context: must be a plain object');
    } else {
      context = Object.create(null);
      for (const [k, maxLen] of Object.entries(CONTEXT_ALLOWED_KEYS)) {
        if (Object.hasOwn(raw.context, k) && raw.context[k] !== undefined) {
          if (typeof raw.context[k] !== 'string') {
            errors.push(`context.${k}: must be a string`);
            continue;
          }
          const cleaned = sanitizeText(raw.context[k]);
          if (cleaned.length > maxLen) {
            errors.push(`context.${k}: must be <= ${maxLen} characters`);
            continue;
          }
          context[k] = cleaned;
        }
      }
      context = { ...context };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    data: { category, title, description, contact, website, context },
  };
}

async function assertRegularFileNotSymlink(filePath, baseDir) {
  const lst = await fs.lstat(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) return null;
  const realBase = await fs.realpath(baseDir);
  const realTarget = await fs.realpath(filePath);
  const rel = path.relative(realBase, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { realTarget, size: lst.size };
}

export class FeedbackStore {
  constructor(dataDir, { maxStorageBytes = 250 * 1024 * 1024, maxReports = 5000 } = {}) {
    this.baseDir = path.resolve(dataDir, 'feedback');
    this.reportsDir = path.join(this.baseDir, 'reports');
    this.uploadsDir = path.join(this.baseDir, 'uploads');
    this.maxStorageBytes = Number.isFinite(maxStorageBytes)
      ? Math.max(10 * 1024 * 1024, maxStorageBytes)
      : 250 * 1024 * 1024;
    this.maxReports = Number.isFinite(maxReports) ? Math.max(10, maxReports) : 5000;

    // Atomic in-process accounting to prevent quota TOCTOU races and O(N) stat DoS
    this._initialized = false;
    this._cachedUsageBytes = 0;
    this._pendingReservedBytes = 0;
    this._reportCount = 0;
    this._pendingReports = 0;
  }

  async init() {
    await fs.mkdir(this.reportsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
    await this._recomputeUsage();
    this._initialized = true;
  }

  async _recomputeUsage() {
    let total = 0;
    let count = 0;
    for (const [dir, isReports] of [
      [this.reportsDir, true],
      [this.uploadsDir, false],
    ]) {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        try {
          const st = await fs.lstat(path.join(dir, ent.name));
          if (!st.isFile() || st.isSymbolicLink()) continue;
          total += st.size;
          if (isReports && ent.name.endsWith('.json')) count += 1;
        } catch {
          // ignore concurrent removal
        }
      }
    }
    this._cachedUsageBytes = total;
    this._reportCount = count;
  }

  async getTotalDiskUsageBytes() {
    if (!this._initialized) await this.init();
    return this._cachedUsageBytes;
  }

  async createReport({ fields, screenshots, clientIpHash, userAgent }) {
    if (!this._initialized) await this.init();

    const id = crypto.randomUUID();
    const savedScreenshots = [];

    const screenshotMeta = screenshots.map((sc, i) => ({
      filename: `${id}_${i}.${sc.ext}`,
      mime: sc.mime,
      size: sc.buffer.length,
    }));

    const record = {
      id,
      createdAt: new Date().toISOString(),
      status: 'open',
      category: fields.category,
      title: fields.title,
      description: fields.description,
      contact: fields.contact || '',
      context: fields.context ?? null,
      screenshots: screenshotMeta,
      meta: {
        clientIpHash,
        userAgent: sanitizeText((userAgent || '').slice(0, 200)),
      },
    };

    const serialized = JSON.stringify(record, null, 2);
    const jsonBytes = Buffer.byteLength(serialized, 'utf8');
    const shotBytes = screenshots.reduce((acc, s) => acc + s.buffer.length, 0);
    const incomingBytes = jsonBytes + shotBytes;

    // Synchronous quota & count reservation before any `await` (eliminates TOCTOU race!)
    if (this._reportCount + this._pendingReports + 1 > this.maxReports) {
      const err = new Error('Feedback report limit reached');
      err.statusCode = 507;
      throw err;
    }
    if (
      this._cachedUsageBytes + this._pendingReservedBytes + incomingBytes >
      this.maxStorageBytes
    ) {
      const err = new Error('Feedback storage quota exceeded');
      err.statusCode = 507;
      throw err;
    }

    this._pendingReservedBytes += incomingBytes;
    this._pendingReports += 1;

    try {
      for (let i = 0; i < screenshots.length; i++) {
        const sc = screenshots[i];
        const meta = screenshotMeta[i];
        const dest = safeResolveInside(this.uploadsDir, meta.filename);
        if (!dest) throw new Error('Invalid screenshot path');
        await fs.writeFile(dest, sc.buffer, { mode: 0o600, flag: 'wx' });
        savedScreenshots.push(meta);
      }

      const reportPath = safeResolveInside(this.reportsDir, `${id}.json`);
      if (!reportPath) throw new Error('Invalid report path');
      await fs.writeFile(reportPath, serialized, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });

      this._cachedUsageBytes += incomingBytes;
      this._reportCount += 1;
      return record;
    } catch (err) {
      for (const s of savedScreenshots) {
        const p = safeResolveInside(this.uploadsDir, s.filename);
        if (p) await fs.unlink(p).catch(() => {});
      }
      throw err;
    } finally {
      this._pendingReservedBytes -= incomingBytes;
      this._pendingReports -= 1;
    }
  }

  async listReports({ status, limit = 200, offset = 0 } = {}) {
    if (!this._initialized) await this.init();
    let entries;
    try {
      entries = await fs.readdir(this.reportsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const reports = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const id = ent.name.slice(0, -5);
      if (!UUID_V4_RE.test(id)) continue;
      const filePath = safeResolveInside(this.reportsDir, ent.name);
      if (!filePath) continue;
      try {
        const verified = await assertRegularFileNotSymlink(filePath, this.reportsDir);
        if (!verified) continue;
        const raw = await fs.readFile(verified.realTarget, 'utf8');
        const parsed = JSON.parse(raw);
        if (status && parsed.status !== status) continue;
        reports.push(parsed);
      } catch {
        // skip corrupted file
      }
    }

    reports.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const safeOffset = Math.max(0, Math.trunc(offset) || 0);
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit) || 200));
    return reports.slice(safeOffset, safeOffset + safeLimit);
  }

  async getReport(id) {
    if (!UUID_V4_RE.test(id)) return null;
    const p = safeResolveInside(this.reportsDir, `${id}.json`);
    if (!p) return null;
    try {
      const verified = await assertRegularFileNotSymlink(p, this.reportsDir);
      if (!verified) return null;
      const raw = await fs.readFile(verified.realTarget, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async updateStatus(id, status) {
    if (!UUID_V4_RE.test(id) || !FEEDBACK_STATUSES.includes(status)) return null;
    const p = safeResolveInside(this.reportsDir, `${id}.json`);
    if (!p) return null;
    const verified = await assertRegularFileNotSymlink(p, this.reportsDir).catch(() => null);
    if (!verified) return null;

    let report;
    try {
      report = JSON.parse(await fs.readFile(verified.realTarget, 'utf8'));
    } catch {
      return null;
    }
    report.status = status;
    report.updatedAt = new Date().toISOString();

    const serialized = JSON.stringify(report, null, 2);
    const newSize = Buffer.byteLength(serialized, 'utf8');
    // Atomic write-to-temp + rename prevents truncation/corruption on crash
    const tmpName = `${id}.json.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = safeResolveInside(this.reportsDir, tmpName);
    if (!tmpPath) return null;
    try {
      await fs.writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await fs.rename(tmpPath, verified.realTarget);
      this._cachedUsageBytes = Math.max(0, this._cachedUsageBytes - verified.size + newSize);
      return report;
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async deleteReport(id) {
    if (!UUID_V4_RE.test(id)) return false;
    const p = safeResolveInside(this.reportsDir, `${id}.json`);
    if (!p) return false;
    const verified = await assertRegularFileNotSymlink(p, this.reportsDir).catch(() => null);
    if (!verified) return false;

    let report;
    try {
      report = JSON.parse(await fs.readFile(verified.realTarget, 'utf8'));
    } catch {
      return false;
    }

    let freedBytes = 0;
    for (const s of report.screenshots || []) {
      if (
        typeof s?.filename === 'string' &&
        SCREENSHOT_FILENAME_RE.test(s.filename) &&
        s.filename.startsWith(`${id}_`)
      ) {
        const sp = safeResolveInside(this.uploadsDir, s.filename);
        if (sp) {
          const sv = await assertRegularFileNotSymlink(sp, this.uploadsDir).catch(() => null);
          if (sv) {
            const unlinked = await fs
              .unlink(sv.realTarget)
              .then(() => true)
              .catch(() => false);
            if (unlinked) freedBytes += sv.size;
          }
        }
      }
    }
    const reportDeleted = await fs
      .unlink(verified.realTarget)
      .then(() => true)
      .catch(() => false);
    if (!reportDeleted) {
      this._cachedUsageBytes = Math.max(0, this._cachedUsageBytes - freedBytes);
      return false;
    }
    freedBytes += verified.size;
    this._cachedUsageBytes = Math.max(0, this._cachedUsageBytes - freedBytes);
    this._reportCount = Math.max(0, this._reportCount - 1);
    return true;
  }

  async readScreenshot(reportId, filename) {
    if (!UUID_V4_RE.test(reportId) || !SCREENSHOT_FILENAME_RE.test(filename)) return null;
    if (!filename.startsWith(`${reportId}_`)) return null;

    const sp = safeResolveInside(this.uploadsDir, filename);
    if (!sp) return null;
    try {
      const verified = await assertRegularFileNotSymlink(sp, this.uploadsDir);
      if (!verified) return null;
      const buffer = await fs.readFile(verified.realTarget);
      const ext = filename.split('.').pop();
      const mime = ext === 'png' ? 'image/png' : ext === 'jpg' ? 'image/jpeg' : 'image/webp';
      return { buffer, mime, filename };
    } catch {
      return null;
    }
  }
}
