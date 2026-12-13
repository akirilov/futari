/**
 * Quarantined on-disk feedback persistence for Futari (`apps/server`).
 *
 * On-disk layout under `<dataDir>/feedback/`:
 * - `reports/<uuid>.json`          (`0o600`, written atomically via temp + rename)
 * - `uploads/<uuid>_<idx>.<ext>`   (`0o600`, verified PNG/JPEG/WebP screenshots)
 *
 * Invariants:
 * - Directories are created with `0o700`, files with `0o600`, and every read/write verifies
 *   non-symlink regular files inside canonicalized base directories.
 * - Disk quota (`maxStorageBytes`) and report count (`maxReports`) are reserved synchronously
 *   before awaiting I/O to eliminate TOCTOU races.
 * - Per-ID async locks serialize `updateStatus` and `deleteReport` on the same report ID.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  safeResolveInside,
  sanitizeText,
  SCREENSHOT_FILENAME_RE,
  UUID_V4_RE,
} from './security.mjs';

const FEEDBACK_CATEGORIES = new Set(['bug', 'feature', 'ev_scoring', 'translation', 'other']);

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

/**
 * Verifies `filePath` is a non-symlink regular file whose canonical realpath remains inside `realBase`.
 */
async function assertRegularFileNotSymlink(filePath, realBase) {
  const lst = await fs.lstat(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) return null;
  const realTarget = await fs.realpath(filePath);
  const rel = path.relative(realBase, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { realTarget, size: lst.size };
}

/**
 * Manages quarantined feedback JSON reports and screenshot uploads with bounded quota enforcement.
 */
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
    this._initPromise = null;
    this._realReportsDir = null;
    this._realUploadsDir = null;
    this._cachedUsageBytes = 0;
    this._pendingReservedBytes = 0;
    this._reportCount = 0;
    this._pendingReports = 0;
    this._idLocks = new Map();
  }

  /** Ensures storage directories exist and initializes usage counters (safe for concurrent callers). */
  async init() {
    if (this._initialized) return;
    if (!this._initPromise) {
      this._initPromise = (async () => {
        await fs.mkdir(this.reportsDir, { recursive: true, mode: 0o700 });
        await fs.mkdir(this.uploadsDir, { recursive: true, mode: 0o700 });
        this._realReportsDir = await fs.realpath(this.reportsDir);
        this._realUploadsDir = await fs.realpath(this.uploadsDir);
        await this._recomputeUsage();
        this._initialized = true;
      })().finally(() => {
        if (!this._initialized) {
          this._initPromise = null;
        }
      });
    }
    await this._initPromise;
  }

  /** Serializes mutating operations (`updateStatus` / `deleteReport`) targeting the same report ID. */
  async _withIdLock(id, fn) {
    const prev = this._idLocks.get(id) ?? Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this._idLocks.set(id, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._idLocks.get(id) === chained) {
        this._idLocks.delete(id);
      }
    }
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

  /** Returns the current total bytes stored across reports and screenshots. */
  async getTotalDiskUsageBytes() {
    await this.init();
    return this._cachedUsageBytes;
  }

  /** Atomically writes verified screenshots and report JSON, enforcing storage and count quotas. */
  async createReport({ fields, screenshots, clientIpHash, userAgent }) {
    await this.init();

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

    const reportPath = safeResolveInside(this.reportsDir, `${id}.json`);
    const tmpPath = safeResolveInside(
      this.reportsDir,
      `${id}.json.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );

    let activeUploadTmp = null;
    try {
      for (let i = 0; i < screenshots.length; i++) {
        const sc = screenshots[i];
        const meta = screenshotMeta[i];
        const dest = safeResolveInside(this.uploadsDir, meta.filename);
        const uploadTmp = safeResolveInside(
          this.uploadsDir,
          `${meta.filename}.${crypto.randomBytes(6).toString('hex')}.tmp`,
        );
        if (!dest || !uploadTmp) throw new Error('Invalid screenshot path');
        activeUploadTmp = uploadTmp;
        await fs.writeFile(uploadTmp, sc.buffer, { mode: 0o600, flag: 'wx' });
        await fs.rename(uploadTmp, dest);
        activeUploadTmp = null;
        savedScreenshots.push(meta);
      }

      if (!reportPath || !tmpPath) throw new Error('Invalid report path');
      // Atomic temp-write + rename prevents truncated/corrupt JSON files on ENOSPC or crash
      await fs.writeFile(tmpPath, serialized, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      await fs.rename(tmpPath, reportPath);

      this._cachedUsageBytes += incomingBytes;
      this._reportCount += 1;
      return record;
    } catch (err) {
      if (activeUploadTmp) await fs.unlink(activeUploadTmp).catch(() => {});
      if (tmpPath) await fs.unlink(tmpPath).catch(() => {});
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

  /** Lists reports sorted newest-first, optionally filtered by status and paginated. */
  async listReports({ status, limit = 200, offset = 0 } = {}) {
    await this.init();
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
        const verified = await assertRegularFileNotSymlink(filePath, this._realReportsDir);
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
    const truncOffset = Number.isFinite(offset) ? Math.trunc(offset) : 0;
    const truncLimit = Number.isFinite(limit) ? Math.trunc(limit) : 200;
    const safeOffset = Math.max(0, truncOffset);
    const safeLimit = Math.max(1, Math.min(500, truncLimit));
    return reports.slice(safeOffset, safeOffset + safeLimit);
  }

  /** Atomically updates a report's triage status under a per-ID lock. */
  async updateStatus(id, status) {
    await this.init();
    if (!UUID_V4_RE.test(id) || !FEEDBACK_STATUSES.includes(status)) return null;
    return this._withIdLock(id, async () => {
      const p = safeResolveInside(this.reportsDir, `${id}.json`);
      if (!p) return null;
      const verified = await assertRegularFileNotSymlink(p, this._realReportsDir).catch(() => null);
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
    });
  }

  /**
   * Deletes a report JSON and any associated screenshots under a per-ID lock.
   * Also deletes corrupted/unparseable report JSON files so they cannot lock up disk quota.
   */
  async deleteReport(id) {
    await this.init();
    if (!UUID_V4_RE.test(id)) return false;
    return this._withIdLock(id, async () => {
      const p = safeResolveInside(this.reportsDir, `${id}.json`);
      if (!p) return false;
      const verified = await assertRegularFileNotSymlink(p, this._realReportsDir).catch(() => null);
      if (!verified) return false;

      let screenshots = [];
      try {
        const report = JSON.parse(await fs.readFile(verified.realTarget, 'utf8'));
        if (Array.isArray(report?.screenshots)) {
          screenshots = report.screenshots;
        }
      } catch {
        // Corrupt report JSON: still unlink the report file and best-effort remove matching uploads
        const uploadEntries = await fs.readdir(this.uploadsDir).catch(() => []);
        screenshots = uploadEntries
          .filter((name) => name.startsWith(`${id}_`) && SCREENSHOT_FILENAME_RE.test(name))
          .map((filename) => ({ filename }));
      }

      let freedBytes = 0;
      for (const s of screenshots) {
        if (
          typeof s?.filename === 'string' &&
          SCREENSHOT_FILENAME_RE.test(s.filename) &&
          s.filename.startsWith(`${id}_`)
        ) {
          const sp = safeResolveInside(this.uploadsDir, s.filename);
          if (sp) {
            const sv = await assertRegularFileNotSymlink(sp, this._realUploadsDir).catch(
              () => null,
            );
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
    });
  }

  /** Reads a quarantined screenshot belonging strictly to `reportId` (prevents cross-report IDOR). */
  async readScreenshot(reportId, filename) {
    await this.init();
    if (!UUID_V4_RE.test(reportId) || !SCREENSHOT_FILENAME_RE.test(filename)) return null;
    if (!filename.startsWith(`${reportId}_`)) return null;

    const sp = safeResolveInside(this.uploadsDir, filename);
    if (!sp) return null;
    try {
      const verified = await assertRegularFileNotSymlink(sp, this._realUploadsDir);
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
