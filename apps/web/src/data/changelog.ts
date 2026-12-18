/**
 * Structured release history and version metadata (`APP_VERSION`, `CHANGELOG`).
 * Keep `APP_VERSION` synchronized with root `package.json` and `apps/web/package.json`.
 */

export interface ChangelogRelease {
  version: string;
  date: string;
  title?: string;
  /**
   * Optional override for automatic "What's New" modal popups on boot.
   * Defaults to `major.length > 0` when omitted.
   */
  notify?: boolean;
  major: string[];
  minor: string[];
  bugfixes: string[];
}

export const APP_VERSION = '1.0.0';

/** Fallback version assumed for returning users whose settings predate changelog tracking. */
export const LEGACY_PREVIOUS_VERSION = '0.2.0';

/**
 * Releases ordered newest-first.
 * Bump `APP_VERSION` and prepend a new entry here whenever releasing updates.
 */
export const CHANGELOG_RELEASES: ChangelogRelease[] = [
  {
    version: '1.0.0',
    date: '2026-12-17',
    title: '4P & 3P (Sanma) Riichi Engine, Table-Aware Coach, Open-Call EV & Log Review Branching',
    major: [
      'Added full 4-Player and 3-Player (Sanma) vs. COM Riichi Mahjong Table (`Table4pView`) with an instant 4P | 3P toggle powered by a deterministic Rust/WASM state machine (`game4p.rs`) enforcing exact Mahjong Soul / Tenhou rules: Chii (4P), Pon, Daiminkan, Ankan, Kakan, 3P Kita extraction with configurable Chankan Ron, exact 3P Tsumo-loss & 108-tile wall conservation, Rinshan, kuikae restrictions, temporary & Riichi furiten, Double Ron / atamahane, Pao (Daisangen/Daisuushii), abortive draws, Nagashi Mangan, renchan, tobi, and Shaa-nyuu.',
      'Added independent `vs. COM` starting wind progression (`Tonpuu | Hanchan | Random | Fixed`) and score modes (`Standard | Simulated | Custom`) backed by a fast Houou-calibrated preceding-round score simulator (`simulate_preceding_rounds`), plus a full **4P / 3P Table Position Editor** inside `Hand Editor` (and `Log Review` "Edit Position") supporting open melds, per-seat rivers with Riichi/called markers, 3P Kita, scores with auto-balance, call-window setups, ongoing match/previous-round preservation, `#t4=...` Position & Spoiler-Free Quiz URLs, and text/JSON import-export.',
      'Upgraded `vs. COM` and `Log Review` with a shared full-parity `TableCoachPanel` featuring all Solo EV Trainer analytics (Grades `☆/◎/○/△/×/－`, EV loss, Furiten badges, per-candidate Riichi vs. Dama / Pure Dama comparisons, Kita & Ankan rows, Open EV parentheticals, interactive `AvgWinPopover`, `TenpaiWaitPopover`, `UkeirePopover`, and `MoveComparisonPopover` divergence diffs) PLUS table-aware EV weighting (higher Ron likelihood on unique seat wind / jikaze and Riichi genbutsu waits, live dora/middle fold discounts, and active opponent cutoff hazard) and Houou Bayesian Deal-In % / Push-Fold / Call Judgment.',
      'Added Open-Meld Scoring & Houou-Calibrated Open-Call EV Solver (`meld.rs`, `ev/open.rs`): evaluates open hands (1–4 called melds) and Chii/Pon/Daiminkan call vs. pass EV with multi-meld hand-shrinkage defense penalties across future call transitions, bounded same-shanten open tegawari (Honitsu/Toitoi/Dora pivots on both calls and draws), and match-aware Dealer `renchan` continuation equity (`+1,000`/win in 4P, `+1,200` in 3P; suppressed on All-Last `agari-yame`), while displaying call-enabled Open EV, Win %, Tenpai %, and pure Avg Win in parentheses inside "What to Discard?" (Realistic mode; Classic Solo remains 100% isolated).',
      'Added 4P & 3P Log Review & What-If Branching (`LogReviewView`, `log.rs`): strictly client-side importer for MJAI JSONL (including 3P `nukidora`), Tenhou JSON (`tenhou.net/6` / Mahjong Soul converters), and Tenhou `.mjlog` XML with turn-by-turn replay, genuine 4P & 3P demo rounds, Fog of War mode, full `TableCoachPanel` + divergence popover, one-click "Play Out From Here (vs. COM)" branching, and 40-trial empirical rollout comparisons.',
      'Added 4P / 3P Realistic Self-Play Benchmark tab in COM Simulation reporting per-seat Win %, Deal-In %, Riichi %, Call %, Draw %, Avg Win Score, and Avg Win Turn, with one-click inspection of recorded MJAI sample rounds in Log Review.',
    ],
    minor: [
      'Clarified top-level navigation to distinguish Solo Trainer (`一人練習`), vs. COM (`対局 (COM)`), and Log Review (`牌譜検討`), and exposed configurable 4P/3P table match rules (start/return scores, 3P noten bappu, 3P Kita Chankan, Kuitan, Double Ron, Kuikae, Abortive Draws, Nagashi Mangan) in Settings synced with Mahjong Soul & Tenhou presets.',
      'Added automatic MJAI round recording & IndexedDB match history (`db.tableGames`) for `vs. COM` 4P/3P games (including live continuous persistence of partially-played in-progress games): matches appear immediately under "My Played Games (vs. COM)" at the top of Log Review (with `In Progress` status badge, one-click Review, MJAI `.jsonl` export, Delete, and a shortcut to Solo Trainer hands in Detailed Analysis), plus a direct "Review in Log Review" button on both the `vs. COM` toolbar and Round Over banner.',
      'Upgraded the 4P/3P Bayesian safety engine (`safety.rs`) and `TableCoachPanel` with Houou-calibrated **Early Sotogawa (外側)** safety reads (first-row pre-Riichi `2/3/4` and `6/7/8` outer discounts with turn decay and the empirical early-`5` exception), visible inline safety strategy tags (`Genbutsu`, `2×Suji`, `Suji`, `Sotogawa`, `Kabe`, `1-Ch`, `½-Suji`, `Musuji`), and risk-adjusted Net EV (deducting immediate deal-in loss from discard rankings & grades under active threats).',
      'Added full Solo-parity keyboard shortcuts to `vs. COM` (`H` toggle Coach panel, `R`/`↑` arm Riichi, `K` extract 3P Kita, `Space` Tsumogiri / Next Round, `Enter` Tsumo / Ron / Next Round, `Esc` cancel Riichi / Pass call, `1–9, 0, -, =, Backspace` quick discards with `Shift` for quick Riichi) and `H` Coach toggle in `Log Review`.',
      'Unified the `vs. COM` and `Log Review` UI and solver options with `Solo Trainer`: matching 7/5 layout with compact toolbar above the signature green felt table (`.futari-table`), persistent bottom action bar (`What to Discard?` on-demand deep `≤3`-shanten reveal, `Riichi (↑)`, `Kita (K)`, `Tsumo`, `Copy MPSZ`), shared Assist & EV Controls row (`Auto-Assist (A)`, `≤ 0/1/2/3-shanten`, `Deep Tegawari`, `Furiten`, `Ron`, `Cutoff`) wired through `get_4p_coach_analysis_js` and `explain_4p_coach_yaku_js`, `←/→/↓` tile cursor, `Z` Auto-Honor, floating hand-tile grade & Furiten (`F`) badges, and an always-mounted sticky `What to Discard? — EV` right panel with matching clean grade glyphs (`☆/◎/○/△/×/－`, `S{n}`), red EV loss, and `Hide Hints (H)` toggle that never shifts table width.',
      'Audited and documented all Phase 1–5 statistical parameters, table-aware EV weighting, and published Tenhou Houou provenance in `docs/STATISTICAL_METHODOLOGY.md` and `docs/data/houou_reference_stats.json`, with 100% EN/JA localization parity.',
    ],
    bugfixes: [
      'Fixed `RoundPhase::RoundOver` WASM/Serde struct tagging so Tsumo, Ron, Exhaustive Draw, and Abortive Draw outcomes round-trip losslessly into the Round Over banner and Next Round transition, and fixed `Option::None` -> `undefined` Riichi badge checks and light-theme contrast across 4P/3P views.',
      'Fixed horizontal scrollbar across the player hand rack in `vs. COM` (`Table4pView`) by adopting `PlayView`’s responsive fluid `TileView size="fill"` layout across desktop, tablet, and mobile viewports.',
      'Fixed `SafetyCategory` enum mismatch (`absolute_safe` / `moderate_safe` / `risky`) between Rust `safety.rs` and TypeScript UI badges so Genbutsu (`0% Safe`), Suji, and Sotogawa tiles color-code properly in emerald/teal/sky instead of falling through to red.',
    ],
  },
  {
    version: '0.6.20',
    date: '2026-12-16',
    title: 'Zero-Bounce EV Panel, Contained Scroll & Smarter PWA Update Detection',
    major: [],
    minor: [],
    bugfixes: [
      'Fixed vertical bounce in the Play and Hand Review EV panel headers while recomputing: placed the heading and action control ("Hide Hints" / "Realistic · Classic") on a dedicated non-wrapping top row above a full-width fixed-height status line, kept the previous status summary dimmed during refresh with an inline spinner next to the heading so the header never wraps or changes line count.',
      'Contained the side-by-side (`xl:`) EV breakdown panel height within the viewport (`xl:max-h-[calc(100dvh-6.75rem)]`) with internal scrolling (`xl:overflow-y-auto`, `scrollbar-gutter: stable`) and `xl:items-start` grid alignment so growing/shrinking discard lists or Tenpai Riichi/Dama cards no longer toggle full-page scrollbars or scroll the hand/river off screen, and removed the spurious 4px horizontal scrollbar caused by negative right margin (`-mx-1`) on wrapped `UkeirePopover` buttons in the rightmost table column.',
      'Fixed false-positive "A new version of Futari is ready." banners after manual or hard browser refreshes: stamped a shared build identifier (`sw-build-id.js`) so hard-refreshed tabs already running the waiting Service Worker build suppress the banner, and auto-promoted newly installed waiting Service Workers within 4s of a sole-tab manual reload without flashing the banner (while keeping multi-tab sessions safe).',
    ],
  },
  {
    version: '0.6.19',
    date: '2026-12-16',
    title: 'Scroll Stability on Discard & Instant Tile Face Rendering',
    major: [],
    minor: [],
    bugfixes: [
      'Fixed page scroll jumping and vertical scrollbar flicker when discarding a tile on wide side-by-side layouts (PlayView and HandReviewView): retained previous EV table rows dimmed and non-interactive while the next turn recomputes, locked panel min-height on side-by-side layouts, disabled CSS scroll anchoring on mutating EV rows, and enabled `scrollbar-gutter: stable` globally.',
      'Prioritized hand and newly drawn tile SVG rendering by preloading and pre-decoding all 39 SVGs of the active tile set in memory, setting `fetchPriority="high"` / `decoding="sync"` on hand tiles (and low/async on tiny table preview icons), and adding HTTP caching (`public, max-age=86400`) for `/tiles/` assets.',
    ],
  },
  {
    version: '0.6.18',
    date: '2026-12-15',
    title: 'Hand Review Divergence Comparison Pill & Ukeire Diff',
    major: [],
    minor: [
      'Added a non-optimal move comparison pill to Hand Review showing inline EV, Win %, Tenpai %, and Avg Win deltas (Your Move − Optimal); hovering or clicking opens a side-by-side comparison popover with stacked Blue (Optimal) vs. Red (Your Move) Yaku and Tenpai Wait bar charts plus a Combined Ukeire tile diff with color-coded borders for Optimal-only, Your-Move-only, and shared draws.',
    ],
    bugfixes: [],
  },
  {
    version: '0.6.17',
    date: '2026-12-14',
    title: 'Reliable PWA Update Banner & Reload Flow',
    major: [],
    minor: [],
    bugfixes: [
      'Fixed the "A new version of Futari is ready." PWA update banner getting stuck or failing to clear after clicking Reload (especially on first-visit/hard-refreshed uncontrolled tabs or after background `sw-migrate.js` activations) by replacing `workbox-window` with a deterministic Service Worker update manager (`swUpdate.ts`), showing a disabled "Reloading…" state while activating, and adding a safety reload fallback.',
      'Fixed manual browser refreshes (`Cmd+R` / Refresh) reloading back into the old Service Worker and immediately re-showing the update banner by promoting waiting updates on single-client unloads while keeping multi-tab sessions intact.',
      'Inlined the Workbox runtime into `sw.js` for synchronous top-level `SKIP_WAITING` listener registration and tightened server `Cache-Control: no-cache, no-store, must-revalidate` headers on `sw.js` and `sw-migrate.js`.',
    ],
  },
  {
    version: '0.6.16',
    date: '2026-12-14',
    title: 'Post-Riichi Ankan Review & Same-Shanten Tegawari Fix',
    major: [],
    minor: [
      'Added post-Riichi Closed Kan (Okuri-kan) evaluation and EV-loss display to Hand Review and Detailed Analysis, showing whether declaring or passing on a legal Riichi Ankan was optimal along with the exact EV difference.',
    ],
    bugfixes: [
      'Fixed a tegawari solver bug where shanten-advancing draws at 1- and 2-shanten forced an immediate shanten advance (locking into weak penchan/kanchan shapes) instead of also evaluating same-shanten shape swaps and furiten-aware refusal (tsumogiri); mirrored the exact policy in `explain.rs` so yaku/wait popovers stay in sync.',
      'Fixed a tegawari budget monotonicity gap in standard mode so 1-shanten hands receive a budget of 2 (`B_1 >= B_2 + 1`), preventing backtracked 2-shanten discards from out-searching optimal 1-shanten discards, and prevented terminal/honor-shedding swaps toward Tanyao from being pruned.',
    ],
  },
  {
    version: '0.6.15',
    date: '2026-12-14',
    title: 'Classic Mode Parity, EV Engine Fixes, Full EN/JA Localization & Hardening',
    major: [],
    minor: [
      'Enforced strict Classic Solo (HMR) compatibility across Play, Hand Editor, Hand Review, and COM Simulation: Classic Solo now hides Realistic-only features (Closed Kan, Furiten badges, and Riichi vs. Dama split cards) and automatically deals a fresh hand if switching mid-hand with locked Ankans.',
      'Completed full English and Japanese localization across all remaining modals, tooltips, error states, and validation messages (821/821 keys with automated static key verification), and improved Light-theme contrast and mobile layouts.',
      'Switched PWA updates to prompt-based reloads (with automatic legacy Service Worker migration) so active sessions never lose cached Web Workers mid-hand.',
    ],
    bugfixes: [
      'Fixed core EV solver & Yaku Odds math edge cases: discarding a red five (`0m`/`0p`/`0s`) no longer counts that red five as still redrawable from the wall, karaten 1-/2-shanten hands with tegawari budget no longer return `0.0` EV prematurely, furiten DP cache keys no longer collide on quads/chiitoitsu, and `[Haitei|Houtei, Ippatsu]` Yaku Odds no longer return `0.0%`.',
      'Fixed post-Riichi Undo jumping straight back to the last pre-Riichi turn instead of being hijacked by 170ms Auto-Tsumogiri, prevented Quiz Mode URLs from polluting player stats, and cleared stale Quiz grading banners on subsequent moves.',
      'Fixed broken `Ukeire` hover metadata tooltip, Hand Editor Light-theme missing-dora slot contrast, modal `Escape` key layering inside Hand Review, and `rustfmt` CI check.',
      'Hardened server HTTP/multipart/WebP image validation, reverse-proxy trust checks, and reproducible dependency lockfiles (`Cargo.lock`, pinned `wasm-bindgen-cli`).',
    ],
  },
  {
    version: '0.6.14',
    date: '2026-12-13',
    title: 'Pure Dama Comparison, Synced Popovers & Tanki Dama DP Fix',
    major: [],
    minor: [
      'Added Pure Dama evaluation (never declares Riichi while still taking free tenpai wait/yaku upgrades) alongside Optimal Dama: displays a conditional Pure Dama breakdown line with `-EV` / `±0 EV` deltas inside the DAMA card (Play, Hand Review, and Riichi? modal) whenever Optimal Dama uses future Riichi, plus a synced `Optimal` / `Pure Dama` toggle pill inside the dual-bar `Avg Win` and `Tenpai %` popovers.',
      'Added `-EV` deltas below `pts` on non-best stances across the Play, Hand Review, and Riichi? modal comparison cards.',
    ],
    bugfixes: [
      'Fixed a `60,000`-state cache-overflow and `riichi_cache`-poisoning bug in `eval_dama_dp` on tanki tenpai hands by bounding tenpai-to-tenpai swaps to `MAX_DAMA_TEGAWARI_DEPTH = 2` with separate static-Dama and Riichi caches (fixing inflated Riichi rates on early-turn tankis and speeding up Dama DP evaluation ~19×).',
      'Fixed table/card popovers (`Avg Win`, `Tenpai %`, `Ukeire`) so toggling inside a hovered popover closes cleanly on mouseleave and opening any popover automatically closes previously open/pinned popovers.',
    ],
  },
  {
    version: '0.6.13',
    date: '2026-12-12',
    title: 'Dynamic Dama Tegawari Breakdown & Dual-Bar Riichi vs. Dama Popovers',
    major: [],
    minor: [
      'Upgraded `Avg Win` and `Tenpai %` popovers on tenpai rows across Play and Hand Review to stack color-coded red (Riichi) and blue (Dama) bars and percentages side-by-side for instant visual comparison without switching tabs, and made the `Avg` value inside the `RIICHI` and `DAMA` comparison cards directly hoverable.',
    ],
    bugfixes: [
      "Upgraded `explain_discard_yaku` for tenpai Dama hands to propagate the full dynamic `eval_dama_dp` tenpai-tegawari policy (instead of static Dama), so Dama `Avg Win` popovers match the table's gross Avg Win and Dama `Tenpai %` popovers display both initial and tegawari-upgraded waits.",
    ],
  },
  {
    version: '0.6.12',
    date: '2026-12-12',
    title: 'Riichi vs. Dama Breakdown Clarity & Gross Dama Avg Win Fix',
    major: [],
    minor: [
      'Upgraded the Play view "What to Discard?" Riichi vs. Dama comparison strip into side-by-side cards showing each stance\'s EV, Win %, gross Avg Win, and expected Riichi stick cost (also added expected Riichi stick cost to Hand Review and the Riichi? modal so `Win% × Avg − Stick = EV` is transparent at a glance).',
    ],
    bugfixes: [
      'Fixed `dama_avg_win_score` in `evaluate_riichi_decision_full` dividing net EV instead of gross EV when a Dama line transitions into a future tegawari Riichi, aligning Dama and Riichi Avg Win on the same gross winning-score basis.',
    ],
  },
  {
    version: '0.6.11',
    date: '2026-12-12',
    title: 'Hand Review Outcome Step & Hand Editor Polish',
    major: [],
    minor: [
      'Added a final Outcome (`WIN` / `DRAW`) step at the end of the Turn-by-Turn Hand Review timeline (also reachable by clicking the header win/draw pill) displaying the completed winning hand with highlighted `TSUMO` tile, revealed Uradora indicators, full discard river, scored Yaku/Dora breakdown, and decision review recap (plus multi-dora, Ankan, and Kita display on regular review turns).',
      'Hand Editor now lets you click to remove the last remaining Dora Indicator (leaving a dashed required `+` slot and automatically switching the tile palette to Dora Indicators) so replacing a single dora is 2 clicks instead of adding a second dora first.',
    ],
    bugfixes: [
      'Fixed Hand Editor blocking Ankan additions when the standing hand was full (14 tiles) or already held 1–3 copies of that tile: locking an Ankan now succeeds immediately (pulling any matching copies out of the hand into the quad), displays an amber `Remove N tile(s)` badge when the hand temporarily exceeds `14 − 3 × Ankans`, and enforces the exact hand size at launch/share.',
    ],
  },
  {
    version: '0.6.10',
    date: '2026-12-12',
    title: 'Hoverable Tenpai % Likely Waits Popover',
    major: [],
    minor: [
      'Made the "Tenpai %" column hoverable/tappable across both Play ("What to Discard?") and Turn-by-Turn Hand Review (for Discards, 3P Kita, and Ankan rows): opens a popover showing the exact likely tenpai wait shapes in probability order (P(wait | tenpai)), average remaining unseen outs, and furiten indicators — making tegawari and wait-quality trade-offs immediately visible.',
    ],
    bugfixes: [],
  },
  {
    version: '0.6.9',
    date: '2026-12-12',
    title: 'Hand Editor Ankan & Multiple Open Dora Support',
    major: [],
    minor: [
      'Added full Ankan (0–4 locked quads) and multiple open Dora indicator (1–5) support to the Hand Editor: add Ankans directly from the tile palette or one-click promote any 4-of-a-kind in hand, with dynamic standing hand capacity (14 − 3 × Ankans), required kandora indicator slots (at least 1 + Ankans), and 4-copy/red-5 validation.',
      'Enabled sharing and loading positions with locked Ankans (`ak=`) and multiple open Dora indicators (`d=`) across Hand Editor, Play, and Turn-by-Turn Hand Review (including opponent-Kan extra open dora independent of player Ankans).',
    ],
    bugfixes: [
      'Fixed a Rinshan Tsumo scoring edge case in Play mode where a Turn-1 Riichi-Ankan could check `riichiTurn === 1` instead of `riichiIsDouble` when scoring Double Riichi.',
    ],
  },
  {
    version: '0.6.8',
    date: '2026-12-12',
    title: 'Hand Editor Wind Pickers & Tegawari Dominance Fix',
    major: [],
    minor: [
      'Added Round Wind and Seat Wind pickers to the Hand Editor (initialized from the live Play state, automatically clamping Seat Wind in 3P Sanma, and included when launching to Play or sharing Position / Quiz URLs).',
    ],
    bugfixes: [
      'Fixed a tegawari budget asymmetry in the EV DP solver where a 3-shanten pair-breaking backtrack (e.g. cutting 4s instead of a guest wind on 377m11346p44789s3z) could artificially receive a deeper future shape-improvement horizon than a 2-shanten discard. Unified root and shanten-advance tegawari budgets across both the EV solver and Yaku Breakdown to preserve monotone dominance (also fixing the 1-shanten sibling case and reducing Deep Tegawari states by ~35% on 2-shanten hands).',
    ],
  },
  {
    version: '0.6.7',
    date: '2026-12-12',
    title: 'River Turn Jump, Back/Forward Controls & Japanese i18n Polish',
    major: [],
    minor: [
      'Play mode now lets you click any played discard in the river to jump straight back to that turn, and adds Back / Forward turn buttons flanking the Turn counter (plus a labeled Redo button) with Forward automatically disabled when at the latest turn.',
    ],
    bugfixes: [
      'Fixed untranslated English labels across Japanese UI mode — including Hand Review ("Turn X — EV Breakdown", optimal/mistake verdicts, Riichi vs. Dama cards, and discard river headers), Play EV & completion banners, Detailed Analysis tables/filters, Settings calibration options, and COM Simulation thresholds.',
      'Fixed stale shanten display when undoing or redoing across Riichi-locked or completed turns in Play mode.',
    ],
  },
  {
    version: '0.6.6',
    date: '2026-12-12',
    title: 'Hoverable Avg Win Yaku Breakdown & Double Riichi Indicators',
    major: [],
    minor: [
      'Made the "Avg Win" column hoverable/tappable in both Play ("What to Discard?") and Turn-by-Turn Hand Review (also added the Avg Win column to Hand Review): opens a popover listing the exact likely winning yaku in probability order (P(yaku | win)), average Han, and average Dora / Red 5 / Uradora / Kita counts for any Discard, 3P Kita, or Ankan row.',
      'Added distinct "D. Riichi" ("W立直") indicators across Play, Riichi vs. Dama judgment, EV discard tables, Quiz feedback, and Turn-by-Turn Hand Review whenever Turn-1 Double Riichi is eligible or declared.',
      'Hand Editor now snapshots the current live Play state (including turns taken, discards, drawn tile, Kita, and 4P/3P mode) whenever opened, leaves Play untouched if you switch back without clicking "Analyze / Play This Hand", and automatically infers the Turn counter from the discard count.',
    ],
    bugfixes: [
      'Fixed Double Riichi rule eligibility across Play, EV analysis, Riichi vs. Dama judgment, Yaku Breakdown, COM Simulation, and "What are the odds...?": calling 3P Kita or Ankan on Turn 1 prior to declaring Riichi now properly disqualifies Double Riichi (falling back to regular Riichi), while post-Riichi Kita/Okuri-kan preserves an already-declared Double Riichi.',
    ],
  },
  {
    version: '0.6.5',
    date: '2026-12-12',
    title: 'Matching Favicon & PWA App Icons',
    major: [],
    minor: [
      'Updated the browser favicon (`favicon.ico` / `favicon.svg`) and PWA app icons (`icon-192.png` / `icon-512.png`) to match the emerald 二 header logo.',
    ],
    bugfixes: [],
  },
  {
    version: '0.6.4',
    date: '2026-12-12',
    title: 'Deep Tegawari Speedup, Preemptible Analysis Worker & Favicon',
    major: [],
    minor: [
      'Memoized tenpai leaf evaluations inside the Rust/WASM EV DP solver (`tenpai_cache`) and pruned strictly downgrading outer 2-step tegawari branches, speeding up Deep Tegawari by ~6×–40× and standard EV analysis by ~3×–4×.',
      'Split WASM execution into a non-blocking interactive worker (dealing, shanten, ukeire, scoring, Yaku Odds) and a preemptible analysis worker that immediately cancels stale in-flight DP jobs whenever you discard, start a new hand, or toggle Deep Tegawari off.',
    ],
    bugfixes: [
      'Added `/favicon.ico`, `/favicon.svg`, and PWA PNG icons (`icon-192.png`, `icon-512.png`) to eliminate `/favicon.ico` 404 console errors.',
      'Fixed slow Deep Tegawari analyses queuing up in the single Web Worker and continuing to stall gameplay even after turning Deep Tegawari off.',
    ],
  },
  {
    version: '0.6.3',
    date: '2026-12-11',
    title: 'Future-Tenpai Dama EV & Yaku Odds Parity Improvements',
    major: [],
    minor: [
      'Upgraded the Realistic-mode analytical DP solver (4P & 3P) so future tenpai branches—as well as 3P Kita and Ankan tenpai continuations—automatically choose the higher EV of Riichi vs. static Dama (with exact per-branch Riichi stick tracking for accurate Avg Win scores), fixing late-turn EV undervaluation on turns 12–17 and on high-value hands such as Chinitsu, Honitsu, Yakuhai, and Tanyao.',
      'Added Monte Carlo sampling uncertainty (±1σ standard error) and an explanatory tooltip to the "What are the odds...?" Chasing EV card, and tightened Phase 1 root-discard screening with true Common Random Numbers across wall shuffles and opponent rolls.',
    ],
    bugfixes: [
      'Synced all active Kandora indicators and exact table max_turns from Play View into the "What are the odds...?" modal.',
    ],
  },
  {
    version: '0.6.2',
    date: '2026-12-11',
    title: 'Realistic Yaku Odds Calibration & Quiet Patch Updates',
    major: [],
    minor: [
      'Limited automatic "What\'s New" update popups to major releases (or releases explicitly marked for notification). Bugfixes and minor updates stay silent on boot, remain viewable anytime in Settings / About → Changelog, and bundle automatically underneath the next major announcement.',
    ],
    bugfixes: [
      'Fixed Realistic-mode EV inflation in "What are the odds...?": rollouts now deduct the 1,000-pt Riichi declaration stick on non-winning Riichi hands and apply Houou tile-class wait_ron_weight multipliers to opponent Ron hazards (matching the main analytical EV solver).',
    ],
  },
  {
    version: '0.6.1',
    date: '2026-12-11',
    title: 'Background Auto-Analyze, DP Cache Cap & Hand Review Reliability',
    major: [],
    minor: [
      'Cleaned up the Play toolbar into three orthogonal controls: Players (4P | 3P), Deck Mode (Normal | Chinitsu | Honitsu | Kokushi), and Analysis Engine (Realistic | Classic)—automatically enforcing Classic analysis on reduced-deck drills while preserving your Realistic preference when returning to Normal mode.',
      'Decoupled background EV precomputation from live visual hints: "Auto-Analyze (A)" controls whether the EV engine runs automatically, while "Hide Hints / Show Hints (H)" toggles tile grade badges, Okuri-kan EV spoilers, and the "What to Discard?" EV table/summary together—letting you challenge yourself with hints off while getting instant post-hand feedback and zero-delay peeks.',
      "Added a local Classic ↔ Realistic (4P/3P) engine switcher inside Turn-by-Turn Hand Review so you can compare any recorded hand under either engine without altering your Play mode, and persisted each saved hand's original EV model (Classic vs. Realistic).",
      'Added a collapsible "Advanced Engine / Performance" section in Settings & Packs with a persisted DP State Cap selector (100k Mobile, 300k Default, 500k Deep, and 1M Desktop Ultra) and raised the WASM solver cap to 1,000,000 states.',
    ],
    bugfixes: [
      'Fixed Hand Review for 3P Sanma Kita (北) and Closed Kan (Ankan) turns: Review now renders Kita and Ankan rows directly in the EV Breakdown table, tracks per-turn Kita counts and visible Kita tiles, highlights Kita/Ankan when optimal (preventing a discard from being marked best while showing -EV loss), and preserves 3P Sanma & Kita counts in shared Review URLs.',
      'Fixed Hand Review defaulting to Realistic mode when reviewing Classic, Chinitsu, Honitsu, or Kokushi hands played while Realistic mode was active.',
      'Fixed a race condition when starting a second hand under Random/Tonpuu/Hanchan wind progression where the previous finished hand could be re-saved under the new deal and overwrite "Review Hand" / "Last Run" with the prior hand.',
      'Hardened all hand-loading, Replay, and "Play From This Turn" paths: synced 4P/3P mode, winds, red-5 dora indicators, and locked Ankans when loading recorded hands, forced clean Hand Review remounts per record, cleared "Last Run" when profile history is cleared, and guarded in-flight discard/Kita/Ankan awaits against rapid Next Hand switches.',
    ],
  },
  {
    version: '0.6.0',
    date: '2026-12-11',
    title: 'Closed Kan (Ankan / 暗槓) Support & Exact Kandora/Uradora EV',
    major: [
      'Closed Kan (Ankan / 暗槓) Support (4P & 3P): declare Ankan on any 4-of-a-kind via the Ankan button or N hotkey to flip a new Kandora indicator immediately, draw a dead-wall Rinshan tile (+1 han Rinshan Kaihou), lock the closed quad meld beside your hand, score closed Kan fu (+16/+32) and Sankantsu/Suukantsu, and reveal all Kan-uradora indicators on Riichi wins.',
      'Exact Hypergeometric Kandora & Uradora EV: "What to Discard?" ranks Ankan directly alongside discards (and 3P Kita) using exact multivariate hypergeometric expectation over all unknown bonus indicators (1 unflipped Kandora on Dama; 1 Kandora + D+1 Uradora on Riichi), plus Riichi Okuri-kan prompts with strict Tenhou/Mahjong Soul wait & decomposition invariance checks.',
    ],
    minor: [
      'Added a toggleable "Closed Kan (Ankan)" rule option in Settings & Packs (ON by default for Mahjong Soul & Tenhou presets, OFF for Classic HMR v1.52 parity), plus COM Simulation Ankan support and full Quiz Mode & Hand Review grading for Ankan decisions.',
      'Documented the Ankan hypergeometric Kandora/Uradora EV model and Realistic-mode opponent Kandora caveat in docs/STATISTICAL_METHODOLOGY.md.',
      'Hand Editor UX upgrades: added an inline 4P | 3P toggle (auto-trimming 2m–8m tiles when switching to 3P), persistent draft hand state when switching between Editor and Play, a prominent "Clear Hand" button, and one-click clipboard "Paste" + Enter-to-load MPSZ input.',
      'Added a "Share Position" button to Play mode and Hand Editor to copy an unlocked analysis URL alongside "Share Quiz Link".',
      'Kept the Realistic Mode Calibration card title in Settings consistent across 4P and 3P (with the active 4P/3P calibration shown in the summary line).',
    ],
    bugfixes: [],
  },
  {
    version: '0.5.2',
    date: '2026-12-11',
    major: [],
    minor: [],
    bugfixes: [
      'Corrected the Dora / Uradora indicator labels in Play View, Hand Review, and "What are the odds...?" to accurately say "Dora Indicator" and "Uradora Indicator" (matching the Hand Editor and the actual indicator tiles displayed).',
    ],
  },
  {
    version: '0.5.1',
    date: '2026-12-11',
    major: [],
    minor: [
      'Added toggleable 4P Oya / Ko Calibration in Realistic Mode (default ON): applies mean-preserving Houou seat asymmetry for tighter opponent folding against Dealer Riichi (Oya k=1.9 / Ko k=2.3) and seat-adjusted opponent-win cutoff (Oya 0.90× / Ko 1.033×).',
      'Decluttered Realistic Mode controls: made the Realistic calibration card in Settings collapsible (collapsed by default with live effective-k summary), switched opponent draw selectors to named Defense presets, and moved k tuning out of the Play action bar.',
      'Archived curated Tenhou Houou 4P/3P reference statistics and Oya vs. Ko EV sensitivity measurements in docs/data/houou_reference_stats.json and linked them from docs/STATISTICAL_METHODOLOGY.md.',
    ],
    bugfixes: [
      'Clarified the Classic Modes Furiten EV Penalty label and help text in Settings to explicitly list the solo Tsumo-only modes it applies to (Classic, Chinitsu, Honitsu, Kokushi).',
      'Fixed Spoiler-Free Quiz Mode so players can now declare Riichi (button, ↑ key, right-click, or hold) and extract Kita (北) in 3P Sanma, with exact EV grading of your chosen action (Discard, Riichi, Dama, or Kita) and preserved Kita counts in shared Quiz URLs and Hand Editor.',
    ],
  },
  {
    version: '0.5.0',
    date: '2026-12-11',
    title: '3-Player Mahjong (Sanma), Kita EV & Realistic Calibration Upgrades',
    major: [
      '3-Player Mahjong (Sanma / 三人麻雀): added a 4P | 3P segmented toggle right beside the Play mode pills with full 108-tile wall rules (2m–8m removed, 0p/0s red fives, 1m→9m dora wrap, Tsumo-loss payouts, 3-seat E/S/W Tonpuu & Hanchan progression, Pinzu Chinitsu/Honitsu drills, 3P Hand Editor palette, and separate 4P/3P analytics & COM benchmarks).',
      'Full Kita (北抜き) Support & Exact EV Solver: extract North tiles via the Kita 北 button or K hotkey for +1 dora and a free dead-wall replacement draw (with Rinshan Kaihou +1 han, 3z dora/uradora stacking, and auto-Kita during Riichi). "What to Discard?" ranks Kita (北) directly against all discards and models future Kita draws recursively across the DP.',
      'Realistic Mode Statistical Upgrades (4P & 3P): added Houou tile-class Ron weighting (inner simples 0.80× up to terminals 1.35×, value honors 1.45×, and guest winds 1.75×; toggleable in Settings), 1,000-pt Riichi declaration stick risk (-1,000 × (1 − P(win))), and 3P Houou 2-opponent calibration (k_riichi=1.8, k_dama=2.3, 3P cutoff curve).',
    ],
    minor: [
      'Added an "Other / Situational" category to "What are the odds...?" covering Riichi, Double Riichi, Ippatsu, Menzen Tsumo, Haitei, and Houtei, plus automatic Sanshoku Doujun conflict detection in 3P.',
      'Published docs/STATISTICAL_METHODOLOGY.md documenting all Realistic 4P and 3P formulas, Tenhou Houou target metrics, and inline code provenance.',
      'Updated the About page with the open-source GitHub repository link, and added Google Style Guides, ESLint/Prettier/Clippy/Ruff checks, and GitHub Actions CI.',
      'Removed the Black & Gold tile set in favor of Obsidian Black.',
    ],
    bugfixes: [
      'Updated the Z auto-discard-honor hotkey to skip North (4z) when 3P Kita is enabled.',
      'Hardened server upload handling, CSP headers, and error/validation edge cases discovered during the open-source audit.',
    ],
  },
  {
    version: '0.4.0',
    date: '2026-12-11',
    title: 'Tile Sets, Japanese UI & Yaku Odds Calculator',
    major: [
      '6 Alternate Tile Sets & 6 Tile Backs: switch tile face graphics (Classic Ivory, Obsidian Black, Vintage Bone, Midnight Jade, Sakura Blossom, Colorblind Safe) and tile back colors independently of your table theme in Settings, alongside a quick Corner Indices selector.',
      'Full Built-in Japanese (日本語) Language Support: complete Japanese localization across the entire interface (including Japanese yaku names and glossary tooltips) with a compact EN / 日本語 toggle in the top header bar.',
      '"What are the odds...?" Yaku Chasing Calculator: click "Odds?" on the table to pick any target yaku or multi-yaku combo and live-calculate your Target Win %, Tenpai %, Average Value, Chasing EV vs. normal optimal EV, and Best Chasing Discard via Rust/WASM guided rollouts.',
    ],
    minor: [
      'Reordered Play mode pills so Realistic (4P) is first, and renamed "Normal (136)" to "Classic (136)".',
      'Corner indices now default to All Tiles for new users, with Authentic (Off) and Characters & Honors one click away.',
      'Updated the Kokushi (52) mode tooltip to highlight pivoting between Kokushi Musou and pairs/triplets Yakuman or Honroutou.',
      'Added keyboard shortcut "A" to toggle Assist Mode on the fly.',
    ],
    bugfixes: [
      'Localized mode labels in Detailed Analysis Run History so Classic mode no longer displays raw "normal".',
    ],
  },
  {
    version: '0.3.0',
    date: '2026-12-11',
    title: 'Wind Progression, Review Riichi/Dama & Editor Polish',
    major: [
      'Round & Seat Wind Progression Modes: play full Tonpuu (E1–E4) or Hanchan (E1–S4) sessions with authentic seat rotation and end-of-game summaries, or use Random mode (now the default for new sessions) to roll fresh winds on every hand.',
      'Riichi vs. Dama EV Judgment in both "What to Discard?" and Turn-by-Turn Hand Review: tenpai candidates now show Riichi/Dama recommendations and compare exact Riichi vs. Dama EV side-by-side.',
      'Realistic (4P) Houou EV mode is now the default practice mode for new sessions.',
    ],
    minor: [
      'Hover over (or tap +N on) any row’s Ukeire in "What to Discard?" or Hand Review to pop out the full, untruncated ukeire list with exact remaining tile counts.',
      'Hand Editor now keeps the last tile added (and the 14th tile of pasted/shared hands) in the Draw slot with a Draw badge and a quick Clear button.',
      'Added this "What’s New" Changelog popup when Futari updates, with a Settings toggle and on-demand history viewer.',
      'Saved hand records now store the Round and Seat winds played so Hand Review always analyzes under the exact original winds.',
    ],
    bugfixes: [
      'Fixed EV loss summaries displaying "-0 EV" or "0 EV loss" when Assist Mode is turned off; they now clearly indicate EV analysis is disabled or not yet run.',
      'Fixed Hand Review "Analyze All Turns" re-analyzing already-analyzed turns and miscounting unanalyzable 4+-shanten turns.',
      'Fixed mobile Hand Review tiles rendering too small on narrow viewports.',
    ],
  },
  {
    version: '0.2.0',
    date: '2026-12-10',
    title: 'Realistic 4P (Houou) EV, Armed Riichi & Furiten Badges',
    major: [
      'Realistic 4P (Tenhou Houou) EV mode modeling closed-Ron scoring, Riichi/Dama opponent draw factors, unbroken Ippatsu rate, Tsumo-only furiten waits, and opponent-win round cutoff.',
      'Interactive Table & Seat Wind badge and picker modal that updates EV and scoring immediately without resetting your hand.',
      'Toggleable armed Riichi via the Riichi (↑) button, ↑ key + tile, and mobile long-hold, with valid tenpai discard highlighting.',
    ],
    minor: [
      'Exact DP furiten probability tracking with F / F XX% badges on tiles and in EV breakdown tables.',
      'Extended Quiz & Position share links (preserving discards, mode, EV model, and winds) plus Copy MPSZ / Share buttons in Hand Review.',
      'Added an About page with project info, AI disclaimer, and support link.',
    ],
    bugfixes: [
      'Fixed Deep Tegawari toggle, live EV option updates, and Assist Mode shanten threshold clamping.',
      'Fixed glossary tooltips being clipped behind the toolbar or table container.',
      'Fixed undo + replay creating duplicate entries in Run History.',
    ],
  },
  {
    version: '0.1.0',
    date: '2026-12-09',
    title: 'Initial Open Beta Release',
    major: [
      'Solo Riichi Mahjong trainer powered by a client-side Rust/WASM exact analytical EV solver.',
      'Turn-by-Turn Hand Review with mistake navigation, Detailed Analysis, COM Batch Simulation, Hand Editor, and Community Language Pack support.',
    ],
    minor: [
      'Responsive 14-tile hand layout (single-row scaling on desktop/tablet and 7×2 wrap on narrow mobile screens).',
      'Built-in Feedback form with screenshot upload support.',
    ],
    bugfixes: [],
  },
];

/** Compares two numeric semver strings (e.g. "0.3.0" vs "0.2.1"). Returns >0 if a > b, <0 if a < b, 0 if equal. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** Returns all releases strictly newer than `lastSeenVersion`, ordered newest-first. */
export function getReleasesSince(
  lastSeenVersion: string | null | undefined,
  releases: readonly ChangelogRelease[] = CHANGELOG_RELEASES,
): ChangelogRelease[] {
  if (!lastSeenVersion) return [];
  return releases.filter((r) => compareVersions(r.version, lastSeenVersion) > 0);
}

/**
 * Returns whether a single release qualifies to auto-open the "What's New" modal.
 * Explicit `notify` takes precedence; otherwise only releases with `major` items qualify.
 */
export function releaseQualifiesForAutoPopup(release: ChangelogRelease): boolean {
  if (release.notify !== undefined) return release.notify;
  return release.major.length > 0;
}

export interface AutoShowChangelogInput {
  lastSeenVersion: string | null | undefined;
  showChangelogOnUpdate: boolean;
  releases?: readonly ChangelogRelease[];
}

export interface AutoShowChangelogResult {
  shouldShow: boolean;
  unseen: ChangelogRelease[];
}

/**
 * Decides whether to auto-open the "What's New" modal on app boot.
 * Bugfix-only and non-notifying minor releases stay silent (`shouldShow: false`) while
 * returning `unseen` so callers leave `lastSeenVersion` unchanged and batch them into
 * the next qualifying release.
 */
export function shouldAutoShowChangelog({
  lastSeenVersion,
  showChangelogOnUpdate,
  releases = CHANGELOG_RELEASES,
}: AutoShowChangelogInput): AutoShowChangelogResult {
  if (!showChangelogOnUpdate) {
    return { shouldShow: false, unseen: [] };
  }
  const unseen = getReleasesSince(lastSeenVersion, releases);
  if (unseen.length === 0) {
    return { shouldShow: false, unseen: [] };
  }
  const shouldShow = unseen.some(releaseQualifiesForAutoPopup);
  return { shouldShow, unseen };
}
