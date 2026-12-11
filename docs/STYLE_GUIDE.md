# Futari Coding Style Guide

Futari follows the **Google Style Guides** across all languages in this repository, enforced automatically by formatters, linters, and GitHub Actions CI.

---

## 1. TypeScript & React TSX (`apps/web/src/**`)

Reference: [Google TypeScript Style Guide](https://google.github.io/styleguide/tsguide.html)

- **Formatting (Prettier):** 2-space indentation, single quotes (`'`), semicolons (`;`), trailing commas (`all`), `printWidth: 100`, LF line endings.
- **Declarations & Mutability:**
  - Always use `const` by default; use `let` only when reassignment is required. Never use `var`.
  - Prefer `interface` for object shapes and `type` for unions/aliases.
  - Prefer named exports over default exports (except where required by framework entrypoints).
- **Type Safety:**
  - Strict mode enabled (`strict: true`, `noUnusedLocals: true`, `noUnusedParameters: true`, `noFallthroughCasesInSwitch: true`).
  - Avoid `any`; use `unknown` + narrowing or Zod validation at untrusted boundaries.
  - Always use `import type` / `type` specifiers for type-only imports (`@typescript-eslint/consistent-type-imports`).
  - Never leave Promises silently floating — `await`, `return`, or explicitly mark intentional fire-and-forget calls with `void`.
- **Naming:**
  - `PascalCase`: Types, interfaces, enums, React components.
  - `camelCase`: Variables, functions, parameters, hooks (`use*`).
  - `UPPER_SNAKE_CASE`: Module-level immutable constants.
- **Control Flow & React Hygiene:**
  - Always use strict equality (`===`, `!==`) and curly braces on multi-line control blocks (`curly`).
  - Follow all React 19 Hooks rules (`react-hooks/rules-of-hooks`, `react-hooks/exhaustive-deps`).
  - Never call another state setter inside a React state updater callback (`setState((prev) => ...)` must remain pure).
- **Documentation:** Use JSDoc (`/** ... */`) on exported helpers, non-obvious invariants, and engine/storage contracts.

---

## 2. JavaScript ESM (`apps/server/**`, `scripts/*.mjs`)

Reference: [Google JavaScript Style Guide](https://google.github.io/styleguide/jsguide.html)

- **Formatting (Prettier):** 2-space indentation, single quotes, semicolons, trailing commas (`all`), `printWidth: 100`.
- **Module Hygiene:**
  - Use ES modules (`.mjs`) with explicit `node:` prefixes for built-in modules (`import fs from 'node:fs/promises';`).
  - Always use `const` / `let` (no `var`), strict equality (`===`), and explicit error handling.
- **Security Boundaries (`apps/server/`):**
  - Validate and sanitize all external input before length/range checks.
  - Use `Object.create(null)` for untrusted key maps and guard against prototype keys (`__proto__`, `constructor`, `prototype`).
  - Use constant-time digest comparison (`crypto.timingSafeEqual`) for secrets and `safeResolveInside` + `realpath` for filesystem paths.

---

## 3. Rust (`crates/mahjong-core`, `crates/mahjong-wasm`)

Reference: [Google Rust Style Guide](https://google.github.io/comprehensive-rust/) & [Rust API Guidelines](https://rust-lang.github.io/api-guidelines/)

- **Formatting (`rustfmt.toml`):** `edition = "2021"`, `max_width = 100`. Run `cargo fmt --all`.
- **Safety:** `unsafe_code = "forbid"` is enforced at the Cargo workspace level — Futari's solver is 100% safe Rust.
- **Linting (Clippy):** Workspace lints deny `dbg_macro` and warn on `clippy::all`, `todo`, `unimplemented`, and `unwrap_used` in non-test code. CI runs `cargo clippy --workspace --all-targets -- -D warnings`.
- **Error Handling:** Return `Result<T, E>` or `Option<T>` in library code; reserve `.unwrap()` / `.expect()` for `#[cfg(test)]` modules or statically proven invariants.
- **Documentation:** Add `///` doc comments on all `pub` modules, structs, enums, constants, and functions.

---

## 4. Python (`scripts/*.py`)

Reference: [Google Python Style Guide](https://google.github.io/styleguide/pyguide.html)

- **Formatting & Linting (Ruff via `pyproject.toml`):**
  - **2-space indentation** (`indent-width = 2`), `line-length = 80`, single quotes (`'`), LF line endings.
  - Full type annotations on all functions (`from pathlib import Path`, `TypedDict`, etc.).
  - **Google-style docstrings** (`Args:`, `Returns:`, `Raises:`) enforced via Ruff `D` rules (`pydocstyle.convention = "google"`).
  - Never use `assert` for runtime input/environment validation (stripped under `python -O`); raise explicit exceptions (`ValueError`, `RuntimeError`).

---

## Enforcement Commands

```bash
# Check everything (CI equivalent)
npm run lint
npm run format:check
npm run test:rust
npm run test:web
npm run test:server

# Auto-format Rust + TS/JS/JSON + Python
npm run format
```
