# Contributing to Futari

Thank you for your interest in contributing to **Futari**! Issues, bug reports, feature requests, language packs, and pull requests are all welcome.

## Ways to Contribute

- **Report a bug or suggest a feature:** Open an issue on [GitHub Issues](https://github.com/akirilov/futari/issues) or use the in-app **Feedback** form.
- **Submit a Pull Request:** Fork the repository, create a feature branch, and open a PR against `main`.
- **Add or improve a Language Pack:** See the [Contributing a Language Pack](README.md#contributing-a-language-pack) section in `README.md`.

## Development Setup

### Prerequisites
- **Rust** stable toolchain + `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`)
- **`wasm-pack`** or **`wasm-bindgen-cli` 0.2.130**
- **Node.js 22+** (LTS)
- **Python 3.11+** + **Ruff** (optional, only needed if editing `scripts/*.py`)

### Install & Run
```bash
npm install
npm --prefix apps/web install
npm --prefix apps/server install
npm run build:wasm
npm run dev
```

## Coding Style & Quality Checks

Futari follows the **Google Style Guides** for TypeScript, JavaScript, Rust, and Python (2-space indentation across all languages). See **[docs/STYLE_GUIDE.md](docs/STYLE_GUIDE.md)** for full details.

Before opening a PR, please run:

```bash
# Formatting & linters
npm run format:check
npm run lint

# Test suites
npm run test:rust
npm run test:web
npm run test:server
npm run validate:i18n

# Full production build
npm run build
```

## Pull Request Guidelines

- Keep PRs focused on a single bugfix, feature, or refactor.
- Add or update unit tests for solver changes (`crates/mahjong-core`), server changes (`apps/server/test`), or i18n/codec changes (`apps/web/src/__tests__`).
- Keep `locales/en/` and `locales/ja/` at 100% key parity when adding UI strings (`npm run validate:i18n` and `npm run test:web` verify this automatically).
- All GitHub Actions CI checks (Rust fmt/clippy/tests, ESLint, Prettier, Vitest, Server tests, Ruff, WASM + Web build) must pass.
