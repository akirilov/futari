/**
 * Builds `crates/mahjong-wasm` to WebAssembly and emits ESM JS/WASM bindings into
 * `apps/web/src/wasm/` using `wasm-pack` if installed, or `cargo build --locked` +
 * `wasm-bindgen` otherwise.
 *
 * Usage:
 *   npm run build:wasm
 *
 * Exit codes:
 *   0  WASM bindings built cleanly.
 *   >0 Cargo / wasm-pack / wasm-bindgen failure.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const wasmCrateDir = path.join(rootDir, 'crates', 'mahjong-wasm');
const outDir = path.join(rootDir, 'apps', 'web', 'src', 'wasm');

const cargoBinDir = path.join(os.homedir(), '.cargo', 'bin');
const childEnv = {
  ...process.env,
  PATH: `${cargoBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
};

function resolveBin(name) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  const cargoBin = path.join(cargoBinDir, name + ext);
  if (fs.existsSync(cargoBin)) return cargoBin;
  return name;
}

fs.mkdirSync(outDir, { recursive: true });

const wasmPack = resolveBin('wasm-pack');
const checkPack = spawnSync(wasmPack, ['--version'], { stdio: 'pipe', env: childEnv });

if (checkPack.status === 0) {
  console.log('[futari] Building WASM with wasm-pack...');
  const res = spawnSync(
    wasmPack,
    ['build', wasmCrateDir, '--target', 'web', '--release', '--out-dir', outDir, '--', '--locked'],
    {
      stdio: 'inherit',
      cwd: rootDir,
      env: childEnv,
    },
  );
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
  console.log('[futari] WASM build complete -> apps/web/src/wasm');
  process.exit(0);
}

// Fallback: cargo build + wasm-bindgen
const cargo = resolveBin('cargo');
const wasmBindgen = resolveBin('wasm-bindgen');

console.log('[futari] wasm-pack not found; falling back to cargo + wasm-bindgen...');
const buildRes = spawnSync(
  cargo,
  ['build', '-p', 'mahjong-wasm', '--target', 'wasm32-unknown-unknown', '--release', '--locked'],
  {
    stdio: 'inherit',
    cwd: rootDir,
    env: childEnv,
  },
);
if (buildRes.status !== 0) {
  process.exit(buildRes.status ?? 1);
}

const targetBase = process.env.CARGO_TARGET_DIR || path.join(rootDir, 'target');
const wasmFile = path.join(targetBase, 'wasm32-unknown-unknown', 'release', 'mahjong_wasm.wasm');
const bgRes = spawnSync(
  wasmBindgen,
  [wasmFile, '--target', 'web', '--out-dir', outDir, '--out-name', 'mahjong_wasm'],
  { stdio: 'inherit', cwd: rootDir, env: childEnv },
);
if (bgRes.error && bgRes.error.code === 'ENOENT') {
  console.error(
    '[futari] Neither wasm-pack nor wasm-bindgen was found. Install wasm-pack or wasm-bindgen-cli.',
  );
  process.exit(1);
}
if (bgRes.status !== 0) {
  console.error(`[futari] wasm-bindgen failed with exit code ${bgRes.status ?? 1}.`);
  process.exit(bgRes.status ?? 1);
}

console.log('[futari] WASM build complete -> apps/web/src/wasm');
