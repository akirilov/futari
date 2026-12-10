# Futari — Modern Solo Riichi Mahjong Trainer

**Futari** (*"your partner in Mahjong learning"*) is a cleanroom, cross-platform solo Riichi Mahjong trainer inspired by Ara's classic *Hitori Mahjong Renshuki (一人麻雀練習機)*.

- **Cleanroom & MIT-licensed:** Built from scratch in Rust + WebAssembly + React/TypeScript using CC0 vector tile art (`FluffyStuff/riichi-mahjong-tiles`) and programmatically generated shanten lookup tables (zero copied code or `.bin` files).
- **Rule Presets:** **Mahjong Soul (Jantama)** (default), **Tenhou**, and **Classic HMR (v1.52)**, plus granular toggles for every rule.
- **Full Feature Parity + Modern Upgrades:**
  - All 4 practice modes: **Normal (136)**, **Chinitsu (36)**, **Honitsu (64)**, **Kokushi (52)**.
  - Exact analytical EV engine (0–3 shanten vectorized DP, exact 5-bucket hypergeometric uradora, **What to Discard?**, **Assist Mode** badges, **Deep Tegawari**, and **Riichi vs. Dama Judgment**).
  - **Turn-by-Turn Hand Review & Persistent Run History:** Every finished hand saves its full per-turn log locally in IndexedDB; review any run turn-by-turn with mistake jumps (`[` / `]`), `YOU` vs `BEST` tile callouts, **"Analyze All Turns"** (even for hands played with Assist OFF), and **"Play From This Turn"**.
  - Visual 37-tile **Hand Editor**, MPSZ & legacy `.hmr` import, Undo/Redo, and **Spoiler-Free Quiz Links**.
  - **6-Tab Detailed Analysis** (Overview, Shanten progression, Winning Yaku, Winning Score, Tile Analysis, Detailed Yaku Analysis) + **COM Batch Simulation** benchmarks + JSON/CSV export.
  - **Built-In Feedback / Bug Report Form:** Accepts text + up to 3 PNG/JPEG/WebP screenshots (drag-and-drop or `Ctrl+V` paste) via a hardened internal HTTP server (`apps/server`) with a token-gated Admin Feedback Inbox and CLI review tool.
  - **English-first with Extensible Language Packs:** Drag-and-drop runtime `.json` packs, Translator Debug Mode with missing-key template export, and decoupled Mahjong terminology presets (*Romaji* / *Translated English* / *Kanji*) with interactive glossary tooltips.

---

## Local Development (Windows, Linux, macOS)

### Prerequisites
- **Rust** (stable toolchain + `wasm32-unknown-unknown` target)
- **`wasm-pack`** or **`wasm-bindgen-cli` 0.2.130**
- **Node.js 20+** (LTS)

### Quick Start
```bash
# 1. Add WASM target
rustup target add wasm32-unknown-unknown

# 2. Install dependencies
npm --prefix apps/web install
npm --prefix apps/server install

# 3. Download CC0 SVG tile assets (already committed under apps/web/public/tiles/)
npm run download:tiles

# 4. Build the Rust/WASM solver
npm run build:wasm

# 5. Start the frontend dev server (hot reload at http://localhost:5173)
npm run dev

# Optional: in a second terminal, run the backend server on http://127.0.0.1:8080
# (Vite automatically proxies /api/* to 127.0.0.1:8080 in dev mode)
FUTARI_ADMIN_TOKEN=$(openssl rand -hex 32) npm run start
```

> **Windows PowerShell note:** Use `npm.cmd` instead of `npm` if PowerShell script execution policy blocks `npm.ps1`.

### Testing & Validation
```bash
npm run test:rust       # Rust shanten, scoring, exact EV & Monte Carlo convergence tests
npm run test:web        # Frontend Vitest suite (i18n schema, security, CSV escaping, quiz codec)
npm run test:server     # Production HTTP server & upload/auth security regression tests
npm run test:diff       # Differential scoring check against MIT @kobalab/majiang-core
npm run validate:i18n   # Validate all language packs under locales/
npm run build           # Full production WASM + Vite PWA build
```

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
