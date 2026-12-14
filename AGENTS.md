# Futari Agent Guide

Futari is a cleanroom open-source solo Riichi Mahjong trainer:
- `crates/mahjong-core/`: Pure Rust shanten, scoring, DP EV solver (`ev`), Monte Carlo yaku odds (`yaku_odds`), and simulation (`sim`).
- `crates/mahjong-wasm/`: `wasm-bindgen` bridge exposing validated JSON/JS entry points.
- `apps/web/`: React 19 + TypeScript + Vite PWA frontend with Comlink Web Workers, Dexie IndexedDB, and EN/JA i18n.
- `apps/server/`: Minimal Node ESM static + feedback-quarantine HTTP server (`server.mjs`, `security.mjs`, `storage.mjs`).
- `locales/{en,ja}/`: Bundled translation packs (`common`, `mahjong`, `yaku`, `glossary`, `terms`).

## Toolchain & Container Rule

This host does not require local `cargo`, `rustc`, `node`, `npm`, or `ruff` installs — run builds, tests, and linters via rootless `podman` with `--userns=keep-id` and ephemeral caches in `/tmp` (`-e HOME=/tmp -e CARGO_TARGET_DIR=/tmp/target -e RUFF_CACHE_DIR=/tmp/.ruff_cache`). Never use `pkexec docker` or leave `nobody:nobody`-owned files in the repo. Load the `futari-dev-containers` skill for exact tested commands.

## Non-Negotiable Invariants

1. **Rust Safety & Determinism:** `unsafe_code = "forbid"` workspace-wide; zero `.unwrap()` or `.expect()` in production Rust code (outside `#[cfg(test)]`). Keep `Cargo.lock` committed and builds `--locked`.
2. **Classic vs. Realistic Isolation:** `EvModel::Solo` (Classic) must never read `realistic_*` parameters or leak Realistic-only mechanics (such as Ankan or `-1,000` Riichi stick cost). Use `modeCapabilities.ts` on the frontend as the single source of truth for mode-gated features.
3. **Solver Parity:** When changing EV math, scoring, rules, Kita, Ankan, or furiten, sweep all sibling paths: `ev` (analyze, riichi/dama DP, explain), `scoring`, `yaku_odds`, `sim`, `mahjong-wasm`, and frontend mirror helpers (`types.ts` / `riichiAnalysis.ts`). Load `futari-solver-audit`.
4. **Sibling Views & i18n:** When changing hand state, rules, or EV breakdowns, keep `PlayView`, `DiscardTablePanel`, `HandReviewView`, `HandEditorView`, `RiichiJudgmentModal`, popovers, and Share/Quiz URLs in sync. Maintain 100% EN/JA key parity with zero hardcoded user-facing English strings. Load `futari-ui-i18n`.
5. **Code Comments:** Every module gets a concise top-of-file header explaining its role and invariants; public APIs (especially all `#[wasm_bindgen]` exports) get doc comments; non-obvious math, bit-packing, and security boundaries get explanatory inline comments.
6. **Version Sync & Running Changelog:** As soon as work starts past a pushed/released version, open the next patch/minor version with a running entry in `apps/web/src/data/changelog.ts` and keep version numbers synced across `package.json`, `package-lock.json`, `apps/web/package.json`, `apps/web/package-lock.json`, and `apps/web/src/data/changelog.ts`. Append to that running entry as changes land until pushed, and load `futari-release` before shipping.
