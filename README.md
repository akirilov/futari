# Futari — Modern Solo Riichi Mahjong Trainer

**Futari** (*"your partner in Mahjong learning"*) is a cleanroom, open-source, cross-platform solo Riichi Mahjong trainer inspired by Ara's classic *Hitori Mahjong Renshuki (一人麻雀練習機)*.

- **Cleanroom & MIT-licensed:** Built from scratch in Rust + WebAssembly + React/TypeScript using CC0 vector tile art (`FluffyStuff/riichi-mahjong-tiles`) and programmatically generated shanten lookup tables (zero copied code or `.bin` files).
- **Rule Presets & Wind Progression:** **Mahjong Soul (Jantama)** (default), **Tenhou**, and **Classic HMR (v1.52)**, granular rule toggles, **4-Player (`4P`) & 3-Player Sanma (`3P`, 108-tile wall + Kita `北抜き` + Tsumo-loss)** toggle, plus **Fixed**, **Random**, **Tonpuu (`E1–E4` / `E1–E3`)**, and **Hanchan (`E1–S4` / `E1–S3`)** wind progression modes.
- **Full Feature Parity + Modern Upgrades:**
  - **4 Deck Modes × 2 Analysis Engines × 4P/3P:** **Normal (136 / 108)** with **Realistic (Tenhou Houou)** (default) or **Classic (Solo)** EV engine, plus reduced-deck drills: **Chinitsu (36)**, **Honitsu (64)**, and **Kokushi (52)**.
  - **Exact Analytical EV Engine:** 0–3 shanten vectorized DP, exact 5-bucket hypergeometric uradora/kandora, **3P Kita (`北抜き`) + Closed Kan (`Ankan`) + Rinshan Kaihou EV**, Houou tile-class Ron weighting & 1,000-pt Riichi stick risk, **What to Discard?** with hoverable ukeire, **Avg Win yaku**, and **Tenpai wait** popovers (including **Optimal Dama** vs. **Pure Dama**), background **Auto-Analyze (`A`)** + **Hide/Show Hints (`H`)**, **Deep Tegawari**, furiten probability tracking, and **Riichi vs. Dama Judgment**. See **[docs/STATISTICAL_METHODOLOGY.md](docs/STATISTICAL_METHODOLOGY.md)** for full statistical methodology and sources.
  - **"What are the odds...?" Yaku Chasing Calculator:** Guided Rust/WASM Monte Carlo solver to estimate win %, tenpai %, average value, chasing EV vs. optimal play, and best chasing discard for any yaku or multi-yaku combination.
  - **6 Tile Sets & 6 Tile Backs:** Classic Ivory, Obsidian Black, Vintage Bone, Midnight Jade, Sakura Blossom, and Colorblind Safe, paired with independent tile back colors and corner index toggles.
  - **English & Full Built-in Japanese (`日本語`) UI:** Instant `EN / 日本語` header toggle, 100% localized UI/yaku/glossary, drag-and-drop external `.json` language packs, Translator Debug Mode, and decoupled terminology presets (*Romaji* / *Translated English* / *Kanji*).
  - **Turn-by-Turn Hand Review & Persistent Run History:** Per-turn IndexedDB logs with mistake jumps (`[` / `]`), Riichi vs. Dama review callouts, **"Analyze All Turns"**, and **"Play From This Turn"**.
  - **Visual 37-Tile Hand Editor** (with Ankan, multi-dora, winds & 3P Kita), MPSZ & legacy `.hmr` import, Undo/Redo, **Spoiler-Free Quiz Links**, **7-Tab Detailed Analysis**, **COM Batch Simulation**, and a hardened **Feedback / Bug Report** server (`apps/server`).

---

## Local Development (Windows, Linux, macOS)

### Prerequisites
- **Rust** (stable toolchain + `wasm32-unknown-unknown` target)
- **`wasm-pack`** or **`wasm-bindgen-cli` 0.2.130**
- **Node.js 22+** (LTS)
- **Python 3.11+** & **Ruff** (optional, for `scripts/*.py`)

### Quick Start
```bash
# 1. Add WASM target
rustup target add wasm32-unknown-unknown

# 2. Install workspace, web, and server dependencies
npm install
npm --prefix apps/web install
npm --prefix apps/server install

# 3. Build the Rust/WASM solver
npm run build:wasm

# 4. Start the frontend dev server (hot reload at http://localhost:5173)
npm run dev

# Optional: in a second terminal, run the backend server on http://127.0.0.1:8080
# (Vite automatically proxies /api/* to 127.0.0.1:8080 in dev mode)
FUTARI_ADMIN_TOKEN=$(openssl rand -hex 32) npm run start
```

> **Windows PowerShell note:** Use `npm.cmd` instead of `npm` if PowerShell script execution policy blocks `npm.ps1`.

### Testing, Linting & Validation
```bash
npm run lint            # ESLint (TS/TSX/MJS) + Rust Clippy + Ruff (Python) + i18n check
npm run format:check    # Prettier + rustfmt + ruff format checks
npm run test:rust       # Rust shanten, scoring, exact EV, yaku odds & Monte Carlo tests
npm run test:web        # Frontend Vitest suite (i18n parity, schema, CSV escaping, quiz codec)
npm run test:server     # Production HTTP server & upload/auth security regression tests
npm run test:diff       # Differential scoring check against MIT @kobalab/majiang-core
npm run validate:i18n   # Validate all language packs under locales/
npm run build           # Full production WASM + Vite PWA build (+ non-blocking update check)
npm run check:updates   # Check npm & crates.io for newer direct dependency versions
```

See **[docs/STYLE_GUIDE.md](docs/STYLE_GUIDE.md)** and **[CONTRIBUTING.md](CONTRIBUTING.md)** for coding standards (Google Style Guides across TypeScript, JavaScript, Rust, and 2-space Python).

---

## Production Deployment (Internal HTTP Behind Nginx)

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for complete production instructions covering:
- **Docker Compose** (`Dockerfile` + `docker-compose.yml` + `.env.example`, multi-stage build, non-root runtime, read-only rootfs, port `8080` exposed for local or remote/Tailscale nginx)
- **Bare-Metal Linux + systemd** (`deploy/futari.service`, hardened unit)
- **Nginx Reverse Proxy** (`deploy/nginx-futari.conf`, internal HTTP proxy to port `8080`, 18 MB upload cap, `X-Real-IP` forwarding)
- **Reviewing Feedback & Screenshots** (in-browser Admin Feedback Inbox or `npm run review:feedback`)

---

## Contributing a Language Pack

1. Open **Settings & Packs → Download Starter Pack Template** in Futari (or copy `locales/en/`).
2. Edit `manifest.json` (`id`, `bcp47`, `nativeName`, `englishName`, `dir`) and translate strings in `common.json`, `mahjong.json`, `yaku.json`, and optional `glossary.json` / `terms/`.
3. **Test live without rebuilding:** Drop your `.json` pack directly into **Settings & Packs → Import External Language Pack** and enable **Translator Debug Mode** to check completion percentage.
4. To bundle your pack permanently, place your folder under `locales/<bcp47>/` and run `npm run validate:i18n`.
