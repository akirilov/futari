/**
 * CLI utility to inspect quarantined feedback reports on disk with terminal-safe text sanitization.
 *
 * Usage:
 *   node scripts/review-feedback.mjs [--status=open|reviewed|resolved]
 *
 * Environment variables:
 *   FUTARI_DATA_DIR  Directory containing `feedback/reports` and `feedback/uploads`
 *                    (defaults to `apps/server/data`).
 *
 * Exit codes:
 *   0  Printed matching reports (or none found).
 *   1  Unexpected filesystem error.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeText, SCREENSHOT_FILENAME_RE, UUID_V4_RE } from '../apps/server/src/security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(
  process.env.FUTARI_DATA_DIR || path.join(__dirname, '..', 'apps', 'server', 'data'),
);
const reportsDir = path.join(dataDir, 'feedback', 'reports');
const uploadsDir = path.join(dataDir, 'feedback', 'uploads');

const statusFilter = process.argv.find((a) => a.startsWith('--status='))?.split('=')[1];

async function main() {
  let entries;
  try {
    entries = await fs.readdir(reportsDir, { withFileTypes: true });
  } catch {
    console.log(`[futari] No feedback reports directory found at ${reportsDir}`);
    return;
  }

  const reports = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const id = ent.name.slice(0, -5);
    if (!UUID_V4_RE.test(id)) continue;
    try {
      const data = JSON.parse(await fs.readFile(path.join(reportsDir, ent.name), 'utf8'));
      if (statusFilter && data.status !== statusFilter) continue;
      reports.push(data);
    } catch {
      // ignore corrupted entry
    }
  }

  reports.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

  if (reports.length === 0) {
    console.log('[futari] No matching feedback reports.');
    return;
  }

  console.log(`\n=== Futari Feedback Reports (${reports.length}) ===\n`);
  for (const r of reports) {
    const st = sanitizeText(String(r.status || 'open')).toUpperCase();
    const cat = sanitizeText(String(r.category || 'other'));
    const rid = sanitizeText(String(r.id || ''));
    const title = sanitizeText(String(r.title || ''));
    const desc = sanitizeText(String(r.description || ''), { multiline: true });
    console.log(`[${st}] ${sanitizeText(String(r.createdAt || ''))} | ${cat} | ${rid}`);
    console.log(`  Title:   ${title}`);
    console.log(`  Message: ${desc.replace(/\n/g, '\n           ')}`);
    if (r.contact) console.log(`  Contact: ${sanitizeText(String(r.contact))}`);
    if (r.context && typeof r.context === 'object') {
      console.log(`  Context: ${sanitizeText(JSON.stringify(r.context))}`);
    }
    if (Array.isArray(r.screenshots) && r.screenshots.length > 0) {
      console.log(`  Screenshots (${r.screenshots.length}):`);
      for (const s of r.screenshots) {
        if (typeof s?.filename === 'string' && SCREENSHOT_FILENAME_RE.test(s.filename)) {
          console.log(
            `    - ${path.join(uploadsDir, s.filename)} (${Math.round(Number(s.size || 0) / 1024)} KB)`,
          );
        }
      }
    }
    console.log('');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
