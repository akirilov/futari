---
name: futari-solver-audit
description: >-
  Checklist and invariant playbook for modifying Futari's Rust engine (ev, scoring,
  shanten, yaku_odds, sim, rules, tile), WASM bridge (mahjong-wasm), Classic Mode
  isolation, or TypeScript solver mirrors (riichiAnalysis, modeCapabilities, types).
  Use before editing or reviewing any mahjong math, EV DP, scoring, or rule changes.
---

# Futari Solver & Classic Isolation Audit Playbook

## 1. Sibling Engine Sweep (Mandatory)

Whenever you change a rule, mechanic (Kita, Ankan, Double Riichi, Furiten, Tegawari, Dama), or scoring detail, inspect **all** sibling implementations:

1. `crates/mahjong-core/src/ev/` (analyze, solver DP, dama DP, explain breakdown)
2. `crates/mahjong-core/src/scoring.rs` (standard, Chiitoitsu, Kokushi, unknown-indicator EV)
3. `crates/mahjong-core/src/yaku_odds/` (compatibility, heuristic, Monte Carlo rollout)
4. `crates/mahjong-core/src/sim.rs` (deal, continuation wall, COM simulation, detailed analysis)
5. `crates/mahjong-wasm/src/lib.rs` (input validation, clamping, serialization)
6. `apps/web/src/engine/` (`riichiAnalysis.ts`, `modeCapabilities.ts`, `handUtils.ts`, `types.ts` mirror formulas)

## 2. Mathematical Invariants to Verify & Lock in Tests

- **Accounting identity:** `Win% × AvgWin − ExpectedRiichiStick == EV` (in both `analyze_discards` and `explain_discard_yaku`).
- **Dominance / Monotonicity:**
  - `Optimal Dama EV >= Pure Dama EV` (allowing future Riichi cannot lower optimal EV).
  - Deeper tegawari budget `>=` shallower budget on optimal EV (within cache truncation bounds).
  - Unpenalized / non-furiten EV `>=` furiten-penalized EV.
- **Probability conservation:** All wait/yaku/outcome breakdown weights are finite, non-negative, and conserve total `win_prob` / `tenpai_prob`.
- **Single-step hazard accounting:** Immediate Rinshan draws (Kita / Ankan) have zero opponent turns before the Rinshan draw; same-turn Kita rerolls must not multiply opponent cutoff twice; Kita / Ankan in Riichi cancel Ippatsu.
- **Classic (`EvModel::Solo`) Bit-for-Bit Isolation:** Randomizing *all* `realistic_*` fields under `EvModel::Solo` must yield bit-for-bit identical results across `analyze_discards_full`, `evaluate_riichi_decision_full`, `explain_discard_yaku_with_pure_dama`, and `estimate_yaku_odds`.

## 3. Verification Checklist

1. Run `cargo test --release --locked` and `cargo clippy --workspace --all-targets --locked -- -D warnings`.
2. Add permanent regression tests for every bug fix or counterintuitive hand discovered.
3. Rebuild WASM (`apps/web/src/wasm`) and run `npm run test:diff` (`scripts/diff-test-scoring.mjs`) whenever scoring changes.
4. Update `docs/STATISTICAL_METHODOLOGY.md` whenever solver models or calibration constants change.
