---
name: futari-dev-containers
description: >-
  Run Rust tests, Clippy, Rustfmt, WASM builds, Vite/Vitest frontend builds and tests,
  Node server tests, ESLint/Prettier, Ruff, differential scoring tests, and local container
  rebuilds inside rootless Podman without host toolchains. Use whenever building, linting,
  formatting, testing, or running Futari locally.
---

# Futari Rootless Podman Dev Commands

Always pass `--userns=keep-id` and direct caches to `/tmp` so mounted repo files remain owned by the host user and no `.ruff_cache/` or `target/` artifacts pollute the workspace.

## Rust (`crates/mahjong-core`, `crates/mahjong-wasm`)

Use `rust:1-slim-bookworm` (or `rust:1-bookworm`):

```bash
# Release unit tests
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  -e HOME=/tmp -e CARGO_TARGET_DIR=/tmp/target \
  rust:1-slim-bookworm cargo test --release --locked

# Clippy & rustfmt checks
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  -e HOME=/tmp -e CARGO_TARGET_DIR=/tmp/target \
  rust:1-slim-bookworm bash -c "rustup component add rustfmt clippy && cargo fmt --all -- --check && cargo clippy --workspace --all-targets --locked -- -D warnings"
```

## WASM Rebuild (`apps/web/src/wasm`)

Keep `wasm-bindgen-cli` version pinned to match `crates/mahjong-wasm/Cargo.toml` (`=0.2.130`):

```bash
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  -e HOME=/tmp -e CARGO_TARGET_DIR=/tmp/target \
  rust:1-slim-bookworm sh -c "\
    rustup target add wasm32-unknown-unknown && \
    cargo install wasm-bindgen-cli --version 0.2.130 --locked && \
    cargo build -p mahjong-wasm --target wasm32-unknown-unknown --release --locked && \
    mkdir -p apps/web/src/wasm && \
    wasm-bindgen /tmp/target/wasm32-unknown-unknown/release/mahjong_wasm.wasm \
      --target web --out-dir apps/web/src/wasm --out-name mahjong_wasm"
```

## Web Frontend, Server, Lint & i18n (`node:22-slim`)

```bash
# Vitest, Server tests, i18n validation, ESLint, Prettier, Production build
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  -e HOME=/tmp \
  node:22-slim sh -c "\
    npm run test:web && \
    npm run test:server && \
    npm run validate:i18n && \
    npm run lint:js && \
    npm run format:check:js && \
    npm --prefix apps/web run build"

# Differential scoring check against @kobalab/majiang-core (requires apps/web/src/wasm)
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  -e HOME=/tmp node:22-slim npm run test:diff

# Non-blocking outdated-dependency check
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  -e HOME=/tmp node:22-slim npm run check:updates
```

## Python (`scripts/generate-tile-sets.py`)

```bash
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  ghcr.io/astral-sh/ruff:latest check --no-cache scripts
podman run --rm --userns=keep-id -v "$(pwd)":/src -w /src \
  ghcr.io/astral-sh/ruff:latest format --check --no-cache scripts
```

## Rebuild & Restart Local Container

Always use the standard Compose service on port `8080` (`http://localhost:8080`) for live testing and browser verification instead of spinning up ad-hoc servers on alternate ports:

```bash
podman compose -f docker-compose.yml up -d --build
```
