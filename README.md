# Futari — Modern Solo Riichi Mahjong Trainer

**Futari** (*"your partner in Mahjong learning"*) is a cleanroom, cross-platform solo Riichi Mahjong trainer inspired by Ara's classic *Hitori Mahjong Renshuki (一人麻雀練習機)*.

- **Zero proprietary code or copied lookup tables:** Built from scratch in Rust + WebAssembly + TypeScript (MIT License) using CC0 vector tile art (`FluffyStuff/riichi-mahjong-tiles`).
- **Rule Presets:** **Mahjong Soul (Jantama)** (default), **Tenhou**, and **Classic HMR (v1.52)**, plus granular toggles for every rule.
- **Full Feature Parity + Modern Upgrades:**
  - All 4 practice modes: **Normal (136)**, **Chinitsu (36)**, **Honitsu (64)**, **Kokushi (52)**.
  - Exact analytical EV engine (0–3 shanten vectorized DP, exact 5-bucket hypergeometric uradora, **What to Discard?**, **Assist Mode** badges, **Deep Tegawari**, and **Riichi vs. Dama Judgment**).
  - Visual 37-tile **Hand Editor**, MPSZ & legacy `.hmr` import, Undo/Redo, and **Spoiler-Free Quiz Links**.
  - **6-Tab Detailed Analysis** (Overview, Shanten progression, Winning Yaku, Winning Score, Tile Analysis, Detailed Yaku Analysis) + **Blunder Review** + **COM Batch Simulation** benchmarks.
  - **English-first with Extensible Language Packs:** Drag-and-drop runtime `.json` packs, Translator Debug Mode with missing-key template export, and decoupled Mahjong terminology presets (*Romaji* / *Translated English* / *Kanji*) with interactive glossary tooltips.

---

## Cross-Platform Setup (Windows, Linux, macOS)

### Prerequisites
- **Rust** (stable toolchain + `wasm32-unknown-unknown` target)
- **`wasm-pack`** or **`wasm-bindgen-cli`** matching `crates/mahjong-wasm`
- **Node.js 20+** (LTS)

### Quick Start
```bash
# 1. Add WASM target
rustup target add wasm32-unknown-unknown

# 2. Install web dependencies
npm --prefix apps/web install

# 3. Download CC0 SVG tile assets (if not already present)
npm run download:tiles

# 4. Build the Rust/WASM solver
npm run build:wasm

# 5. Start the dev server
npm run dev
```

### Testing & Validation
```bash
npm run test:rust       # Rust shanten, scoring, exact EV & Monte Carlo convergence tests
npm run test:web        # Frontend Vitest suite (i18n schema, quiz codec)
npm run validate:i18n   # Validate all language packs under locales/
npm run build           # Full production WASM + Vite PWA build
```

---

## Contributing a Language Pack

1. Open **Settings & Packs → Download Starter Pack Template** in Futari (or copy `locales/en/`).
2. Edit `manifest.json` (`id`, `bcp47`, `nativeName`, `englishName`, `dir`) and translate strings in `common.json`, `mahjong.json`, `yaku.json`, and optional `glossary.json` / `terms/`.
3. **Test live without rebuilding:** Drop your `.json` pack directly into **Settings & Packs → Import External Language Pack** and enable **Translator Debug Mode** to check completion percentage.
4. To bundle your pack permanently, place your folder under `locales/<bcp47>/` and run `npm run validate:i18n`.
