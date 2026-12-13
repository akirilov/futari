#!/usr/bin/env node
/**
 * Non-blocking dependency freshness check for Futari's reproducible builds.
 *
 * Compares locked direct dependencies in npm (`package-lock.json` across root,
 * `apps/web`, and `apps/server`) and Rust (`Cargo.lock` for direct dependencies
 * declared in `Cargo.toml` / `crates/* /Cargo.toml`) against the npm and crates.io
 * registries. Prints an advisory warning when newer versions exist so contributors
 * remember to refresh lockfiles without breaking reproducible or offline builds.
 *
 * Usage:
 *   node scripts/check-updates.mjs [--strict]
 *
 * Environment variables:
 *   FUTARI_SKIP_UPDATE_CHECK=1  Skip all network checks and exit 0 immediately.
 *   CI=true                     Skip network checks automatically in CI/Docker.
 *
 * Exit codes:
 *   0  Always (non-blocking), unless `--strict` is passed and updates exist.
 *   1  Only when `--strict` is passed and outdated dependencies were found.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const TIMEOUT_MS = 4000;
const STRICT = process.argv.includes('--strict');

if (process.env.FUTARI_SKIP_UPDATE_CHECK === '1' || process.env.CI === 'true') {
  process.exit(0);
}

/**
 * Run `npm outdated --json` for a workspace package directory.
 * Returns `{ updates, offline }` where `updates` is a list of `{ name, current, latest }`.
 */
async function checkNpmDir(label, relDir) {
  const cwd = path.join(ROOT_DIR, relDir);
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    const { stdout } = await execFileAsync(npmBin, ['outdated', '--json'], {
      cwd,
      timeout: TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      shell: process.platform === 'win32',
    });
    const parsed = parseNpmOutdated(stdout);
    return { label, updates: parsed.updates, offline: parsed.offline };
  } catch (err) {
    // `npm outdated` exits with code 1 whenever at least one package is outdated
    // (or prints `{"error": ...}` when offline/unreachable).
    if (err && typeof err.stdout === 'string' && err.stdout.trim().startsWith('{')) {
      const parsed = parseNpmOutdated(err.stdout);
      return { label, updates: parsed.updates, offline: parsed.offline };
    }
    return { label, updates: [], offline: true };
  }
}

function parseNpmOutdated(stdout) {
  if (!stdout || !stdout.trim()) return { updates: [], offline: false };
  try {
    const parsed = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || parsed.error) {
      return { updates: [], offline: true };
    }
    const updates = [];
    for (const [name, info] of Object.entries(parsed)) {
      if (!info || typeof info !== 'object') continue;
      const current = info.current || info.wanted;
      const latest = info.latest;
      if (current && latest && current !== latest) {
        updates.push({ name, current, latest });
      }
    }
    return { updates, offline: false };
  } catch {
    return { updates: [], offline: true };
  }
}

/**
 * Parse direct dependency crate names from Cargo.toml files and map them to their
 * locked versions in `Cargo.lock`.
 */
async function collectDirectCargoDeps() {
  const cargoTomls = [
    path.join(ROOT_DIR, 'Cargo.toml'),
    path.join(ROOT_DIR, 'crates/mahjong-core/Cargo.toml'),
    path.join(ROOT_DIR, 'crates/mahjong-wasm/Cargo.toml'),
  ];
  const directNames = new Set();
  for (const tomlPath of cargoTomls) {
    let text;
    try {
      text = await fs.readFile(tomlPath, 'utf8');
    } catch {
      continue;
    }
    let inDeps = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        inDeps =
          /^\[(workspace\.)?(dev-|build-)?dependencies(\.|$|\])/.test(line) &&
          !line.includes('mahjong-core');
        continue;
      }
      if (!inDeps) continue;
      const match = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
      if (match && match[1] !== 'mahjong-core') {
        directNames.add(match[1]);
      }
    }
  }

  let lockText;
  try {
    lockText = await fs.readFile(path.join(ROOT_DIR, 'Cargo.lock'), 'utf8');
  } catch {
    return [];
  }

  // Extract locked versions for each direct crate from Cargo.lock [[package]] blocks.
  const lockedVersions = new Map();
  const blocks = lockText.split('[[package]]').slice(1);
  for (const block of blocks) {
    const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(block);
    const verMatch = /^version\s*=\s*"([^"]+)"/m.exec(block);
    if (nameMatch && verMatch && directNames.has(nameMatch[1])) {
      lockedVersions.set(nameMatch[1], verMatch[1]);
    }
  }

  return [...lockedVersions.entries()].map(([name, current]) => ({ name, current }));
}

async function checkCargoUpdates() {
  const deps = await collectDirectCargoDeps();
  if (deps.length === 0) return { label: 'cargo', updates: [], offline: false };

  let offline = false;
  const updates = [];
  await Promise.all(
    deps.map(async ({ name, current }) => {
      try {
        const res = await fetch(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, {
          headers: { 'User-Agent': 'futari-update-check (https://github.com/akirilov/futari)' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) return;
        const data = await res.json();
        const latest = data?.crate?.max_stable_version || data?.crate?.newest_version;
        if (latest && latest !== current) {
          updates.push({ name, current, latest });
        }
      } catch {
        offline = true;
      }
    }),
  );

  updates.sort((a, b) => a.name.localeCompare(b.name));
  return { label: 'cargo', updates, offline };
}

async function main() {
  const results = await Promise.all([
    checkNpmDir('npm (root)', '.'),
    checkNpmDir('npm (apps/web)', 'apps/web'),
    checkNpmDir('npm (apps/server)', 'apps/server'),
    checkCargoUpdates(),
  ]);

  const anyOffline = results.some((r) => r.offline);
  const withUpdates = results.filter((r) => r.updates.length > 0);

  if (withUpdates.length === 0) {
    if (anyOffline) {
      console.log(
        '[futari] Skipping full dependency update check (offline or registry unreachable).',
      );
    } else {
      console.log('[futari] All locked direct npm & Cargo dependencies are up to date.');
    }
    return;
  }

  console.warn(
    '\n[futari] Built using locked versions, but newer dependency updates are available:',
  );
  for (const group of withUpdates) {
    const items = group.updates.map((u) => `${u.name} ${u.current} -> ${u.latest}`).join(', ');
    console.warn(`  - ${group.label}: ${items}`);
  }
  console.warn(
    '  To upgrade, update package.json / Cargo.toml, refresh lockfiles (npm update / cargo update), and re-run tests.\n',
  );

  if (STRICT) {
    process.exit(1);
  }
}

main().catch(() => {
  // Never block a build on advisory update-check errors.
});
