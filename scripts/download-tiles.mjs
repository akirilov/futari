/**
 * Downloads CC0 Riichi Mahjong tile SVGs (Regular & Black sets) from
 * `FluffyStuff/riichi-mahjong-tiles` into `apps/web/public/tiles/`.
 *
 * Enforces per-request timeouts, size caps, and static checks rejecting active
 * SVG content (`<script>`, inline event handlers, `<foreignObject>`, `javascript:`).
 *
 * Usage:
 *   npm run download:tiles
 *
 * Exit codes:
 *   0  All tile SVGs present or downloaded cleanly.
 *   1  Network, size, or SVG safety check failure.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tilesDir = path.resolve(__dirname, '..', 'apps', 'web', 'public', 'tiles');

const BASE_URL = 'https://raw.githubusercontent.com/FluffyStuff/riichi-mahjong-tiles/master';
const FETCH_TIMEOUT_MS = 15_000;
const ACTIVE_SVG_RE = /<script\b|<foreignObject\b|\bon[a-z]+\s*=|javascript:/i;

const TILE_FILES = [
  'Man1.svg',
  'Man2.svg',
  'Man3.svg',
  'Man4.svg',
  'Man5.svg',
  'Man5-Dora.svg',
  'Man6.svg',
  'Man7.svg',
  'Man8.svg',
  'Man9.svg',
  'Pin1.svg',
  'Pin2.svg',
  'Pin3.svg',
  'Pin4.svg',
  'Pin5.svg',
  'Pin5-Dora.svg',
  'Pin6.svg',
  'Pin7.svg',
  'Pin8.svg',
  'Pin9.svg',
  'Sou1.svg',
  'Sou2.svg',
  'Sou3.svg',
  'Sou4.svg',
  'Sou5.svg',
  'Sou5-Dora.svg',
  'Sou6.svg',
  'Sou7.svg',
  'Sou8.svg',
  'Sou9.svg',
  'Ton.svg',
  'Nan.svg',
  'Shaa.svg',
  'Pei.svg',
  'Haku.svg',
  'Hatsu.svg',
  'Chun.svg',
  'Front.svg',
  'Back.svg',
];

const MAX_SVG_BYTES = 256 * 1024;

async function downloadVariant(variant) {
  const dir = path.join(tilesDir, variant.toLowerCase());
  fs.mkdirSync(dir, { recursive: true });

  await Promise.all(
    TILE_FILES.map(async (file) => {
      const dest = path.join(dir, file);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 200) {
        return;
      }
      const url = `${BASE_URL}/${variant}/${file}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        throw new Error(`Failed to fetch ${url}: ${res.status}`);
      }
      const svg = await res.text();
      if (Buffer.byteLength(svg, 'utf8') > MAX_SVG_BYTES) {
        throw new Error(`Unexpectedly large SVG (${file})`);
      }
      const trimmed = svg.trimStart();
      if (!trimmed.startsWith('<?xml') && !trimmed.startsWith('<svg')) {
        throw new Error(`Invalid SVG payload for ${file}`);
      }
      if (ACTIVE_SVG_RE.test(svg)) {
        throw new Error(`Rejected active SVG content in ${file}`);
      }
      fs.writeFileSync(dest, svg, 'utf8');
    }),
  );
  console.log(`[tiles] Downloaded ${TILE_FILES.length} CC0 SVGs (${variant}) -> ${dir}`);
}

async function main() {
  fs.mkdirSync(tilesDir, { recursive: true });
  const licRes = await fetch(`${BASE_URL}/LICENSE.md`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (licRes.ok) {
    fs.writeFileSync(path.join(tilesDir, 'LICENSE-CC0.md'), await licRes.text(), 'utf8');
  }
  await downloadVariant('Regular');
  await downloadVariant('Black');
}

main().catch((err) => {
  console.error('[tiles] Download failed:', err);
  process.exit(1);
});
