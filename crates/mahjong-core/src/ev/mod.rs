//! Analytical dynamic-programming EV solver, Riichi vs. Dama / Pure Dama evaluator,
//! 3P Kita & Closed Kan (Ankan) evaluators, and exact DP-propagated yaku/wait explanations.
//!
//! Submodule layout:
//! - [`calibration`]: Houou 4P/3P calibration constants, cutoff hazards, competing-risks split,
//!   and compile-time [`EvModelConfig`] isolating Classic Solo from Realistic parameters.
//! - [`furiten`]: Tenpai / 1-shanten furiten detection, relevant wait masks, and tegawari budgets.
//! - [`solver`]: Core `EvSolver` DP engine, tenpai closed-form/hazard solver, and cache management.
//! - [`analyze`]: Root discard, Kita, and Ankan evaluation (`analyze_discards*`).
//! - [`dama_dp`]: Dynamic Dama / Pure Dama tenpai DP and Riichi / Riichi-Ankan judgment APIs.
//! - [`open`]: Open-hand DP EV solver (`evaluate_open_hand`) and call judgment (`evaluate_call_decision`).
//! - [`explain`]: Exact DP-propagated yaku and wait breakdown (`explain_discard_yaku*`).
//! - `tests`: Comprehensive unit and mathematical-invariant regression test suite.
//!
//! Cache key bit-layouts:
//! - `tenpai_cache`: `hand.to_u128_key((kita_dora & 0x07) | (is_furiten << 4))`
//! - `cache` (non-tenpai DP): `(hand.to_u128_key((tegawari_budget & 0x0F) | ((kita_dora & 0x07) << 4)), mask_key)`
//! - `dama_cache`: `(hand.to_u128_key((rem & 0x1F) | ((tegawari_depth & 0x03) << 5)), mask_key, (kita_dora & 0x07) | (fur_horizon << 3))`

mod analyze;
mod calibration;
mod dama_dp;
mod explain;
mod furiten;
mod open;
mod solver;
#[cfg(test)]
mod tests;

pub use analyze::{analyze_discards, analyze_discards_full, analyze_discards_with_kita};
pub use calibration::{
    effective_cutoff_hazard, effective_realistic_k_riichi, furiten_penalty_ratio,
    houou_opponent_cutoff_hazard, houou_sanma_opponent_cutoff_hazard, wait_ron_weight,
    DEFAULT_FURITEN_K, DEFAULT_REALISTIC_IPPATSU_KEEP, DEFAULT_REALISTIC_K_DAMA,
    DEFAULT_REALISTIC_K_RIICHI, KO_CUTOFF_SCALE, KO_K_RIICHI_OPP_SCALE, OYA_CUTOFF_SCALE,
    OYA_K_RIICHI_OPP_SCALE, RIICHI_STICK_COST,
};
pub use dama_dp::{
    evaluate_riichi_ankan_decision, evaluate_riichi_decision, evaluate_riichi_decision_full,
    evaluate_riichi_decision_with_kita,
};
pub use explain::{
    explain_discard_yaku, explain_discard_yaku_with_pure_dama, DiscardYakuBreakdown,
    ExplainActionKind, WaitBreakdownItem, YakuBreakdownItem,
};
pub use furiten::{is_tenpai_furiten, is_tenpai_furiten_with_melds};
pub use open::{
    effective_k_open, enumerate_legal_calls, evaluate_call_decision, evaluate_open_hand,
    marginal_call_defense_penalty, CallDecisionResult, CallEvalOptions, CallOptionAnalysis,
    OpenEvalSummary, DEFAULT_MAX_OPEN_SHANTEN, DEFAULT_MAX_OPEN_STATES,
    DEFAULT_OPEN_CALL_SHRINKAGE_PENALTY, HOUOU_OPEN_TENPAI_PROB_T8,
    HOUOU_OPEN_TO_RIICHI_VALUE_RATIO,
};

use crate::tile::Tile;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

pub(super) const ALL_TILES_MASK: u64 = (1u64 << crate::tile::NUM_TILES) - 1;

pub(super) type TurnEvalArray = [TurnEval; MAX_TURNS_CAP + 1];
pub(super) type DamaCache = FxHashMap<(u128, u64, u16), (f64, f64, f64)>;
pub(super) type TenpaiVecCache = FxHashMap<(u128, u64), TurnEvalArray>;

/// Maximum turns supported by fixed-size TurnVec arrays (index 0..=MAX_TURNS_CAP).
pub const MAX_TURNS_CAP: usize = 24;

/// Assist rating badges matching Ara's Hitori Mahjong Renshuki exact EV ratio thresholds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistGrade {
    /// Optimal discard (100%, or within floating-point epsilon) — `☆`
    Optimal,
    /// >= 90% of optimal EV — `◎`
    Excellent,
    /// 80%..90% of optimal EV — `○`
    Good,
    /// 70%..80% of optimal EV — `△`
    Fair,
    /// 60%..70% of optimal EV — `×`
    Poor,
    /// <= 60% of optimal EV — `－`
    Blunder,
}

impl AssistGrade {
    pub fn from_ratio(ev: f64, best_ev: f64) -> Self {
        if best_ev <= 1e-6 {
            return AssistGrade::Optimal;
        }
        let ratio = ev / best_ev;
        if ratio >= 0.9999 {
            AssistGrade::Optimal
        } else if ratio >= 0.90 {
            AssistGrade::Excellent
        } else if ratio >= 0.80 {
            AssistGrade::Good
        } else if ratio >= 0.70 {
            AssistGrade::Fair
        } else if ratio >= 0.60 {
            AssistGrade::Poor
        } else {
            AssistGrade::Blunder
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(super) struct TurnEval {
    pub(super) tenpai_prob: f32,
    pub(super) win_prob: f32,
    pub(super) expected_score: f32,
    /// Unconditional probability of reaching tenpai in a furiten state along optimal EV play.
    pub(super) furiten_tenpai_prob: f32,
    /// Expected forfeited Riichi deposit stick cost (`1000 * P(riichi_and_no_win)`) in closed
    /// `EvSolver`, or expected cumulative future open-call defense shrinkage cost in `OpenEvSolver`
    /// (where Riichi is never declared). Zero for Classic Solo mode and for Realistic Dama branches.
    pub(super) riichi_stick_cost: f32,
}

/// Controls which EV calculation model is used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvModel {
    /// Classic solo Tsumo-only EV (with optional saturation-aware furiten penalty).
    #[default]
    Solo,
    /// Realistic 4-player (Tenhou Houou) Tsumo + Ron + Ippatsu + natural furiten + cutoff model.
    #[serde(rename = "realistic_4p", alias = "realistic4p")]
    Realistic4p,
}

/// Controls whether furiten tenpai branches are penalized in Solo EV calculations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FuritenMode {
    /// Classic solo Tsumo-only EV (furiten ignored).
    #[default]
    Ignore,
    /// Penalize furiten tenpai branches using saturation-aware `p / (1 - (1 - p)^k)`.
    Penalize,
}

const fn default_furiten_k() -> f64 {
    DEFAULT_FURITEN_K
}

const fn default_true() -> bool {
    true
}

const fn default_realistic_k_riichi() -> f64 {
    DEFAULT_REALISTIC_K_RIICHI
}

const fn default_realistic_k_dama() -> f64 {
    DEFAULT_REALISTIC_K_DAMA
}

const fn default_realistic_ippatsu_keep() -> f64 {
    DEFAULT_REALISTIC_IPPATSU_KEEP
}

mod serde_opt_f64_34 {
    use crate::tile::NUM_TILES;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S>(val: &Option<[f64; NUM_TILES]>, s: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match val {
            Some(arr) => arr.as_slice().serialize(s),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D>(d: D) -> Result<Option<[f64; NUM_TILES]>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let opt = Option::<Vec<f64>>::deserialize(d)?;
        match opt {
            None => Ok(None),
            Some(v) => {
                let mut arr = [1.0f64; NUM_TILES];
                for (i, &x) in v.iter().take(NUM_TILES).enumerate() {
                    arr[i] = if x.is_finite() {
                        x.clamp(0.1, 4.0)
                    } else {
                        1.0
                    };
                }
                Ok(Some(arr))
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvOptions {
    /// Allow evaluating shanten-increasing discards at root (always true for What-to-Discard;
    /// can be false for fast AI play).
    pub evaluate_backtrack_at_root: bool,
    /// Allow deep multi-step tegawari (budget 2 at root 1-shanten, budget 1 at root 2-shanten
    /// carried across `2 -> 1`; slower, deeper analysis).
    pub allow_tegawari: bool,
    /// Allow fast 1-step same-shanten shape improvement at root 1- and 2-shanten hands (e.g. `24m + 5m -> 45m`).
    #[serde(default)]
    pub improve_1shanten: bool,
    /// Maximum shanten of a 13-tile post-discard hand to run full analytical EV on (default 3).
    /// Hands above this threshold still return exact shanten & ukeire instantaneously.
    pub max_ev_shanten: i8,
    /// Hard cap on DP cache states to protect browser memory on extreme hands.
    pub max_cache_states: usize,
    /// Solo vs. Realistic 4P (Houou) EV model.
    #[serde(default)]
    pub ev_model: EvModel,
    /// Solo mode: whether to penalize furiten tenpai branches in EV.
    #[serde(default)]
    pub furiten_mode: FuritenMode,
    /// Solo mode: effective draw multiplier `k` (`1.5..=4.0`, default `3.0`) for saturation-aware furiten penalty.
    #[serde(default = "default_furiten_k")]
    pub furiten_k: f64,
    /// Realistic 4P: enforce furiten (furiten tenpai waits become Tsumo-only, `r = 0`).
    #[serde(default = "default_true")]
    pub realistic_furiten: bool,
    /// Realistic 4P: model opponent Ron discards with exact closed-Ron scoring (no free Menzen Tsumo).
    #[serde(default = "default_true")]
    pub realistic_ron: bool,
    /// Realistic 4P: apply Tenhou Houou opponent-win round cutoff hazard per turn.
    #[serde(default = "default_true")]
    pub realistic_cutoff: bool,
    /// Realistic 4P: effective draw factor on Riichi (default `2.2` ≈ 45% Tsumo / 55% Ron).
    #[serde(default = "default_realistic_k_riichi")]
    pub realistic_k_riichi: f64,
    /// Realistic 4P: effective draw factor on Dama (default `3.0` ≈ 33% Tsumo / 67% Ron).
    #[serde(default = "default_realistic_k_dama")]
    pub realistic_k_dama: f64,
    /// Realistic mode: fraction of turn-1 Riichi wins that keep Ippatsu unbroken by calls (default `0.85`).
    #[serde(default = "default_realistic_ippatsu_keep")]
    pub realistic_ippatsu_keep: f64,
    /// Realistic mode: weight per-tile Ron rate by Houou wait-tile class (`4–6` lower, `1/9` & honors higher).
    #[serde(default = "default_true")]
    pub realistic_wait_weights: bool,
    /// Realistic 4P mode: apply Houou Oya vs. Ko `k_riichi` and opponent-cutoff seat calibration.
    #[serde(default = "default_true")]
    pub realistic_seat_adjustments: bool,
    /// Realistic mode: also compute call-enabled open-hand EV stats (`open_*` fields) alongside
    /// closed-hand EV on every discard candidate (never enabled in Classic Solo mode).
    #[serde(default)]
    pub compute_open_ev: bool,
    /// Optional per-tile live table Ron-likelihood multiplier (`0..34`, `1.0` = neutral) used by
    /// 4P/3P table Coach & bots to factor live jikaze vs. bakaze/dragons, genbutsu-to-Riichi wait
    /// boosts, and live dora/honor folding directly into EV (ignored in Classic Solo mode).
    #[serde(default, with = "serde_opt_f64_34")]
    pub table_ron_weights: Option<[f64; crate::tile::NUM_TILES]>,
    /// Optional live-table per-turn opponent cutoff hazard bonus (`0.0` in Solo mode) reflecting
    /// active opponent Riichi or multi-call threats already on the table (ignored in Classic Solo).
    #[serde(default)]
    pub table_cutoff_bonus: f64,
    /// Optional match-aware Dealer `renchan` continuation equity bonus (pts/win, `0.0` in Solo
    /// mode and Classic Solo) applied on live 4P/3P tables when the Dealer retains dealership on a
    /// win (`+1,000` in 4P / `+1,200` in 3P; `0.0` for non-dealers or All-Last sole-1st `agari-yame`).
    /// Included in DP `expected_score` decisions while keeping `avg_win_score` strictly equal to
    /// the pure winning hand score.
    #[serde(default)]
    pub table_renchan_bonus: f64,
    /// Crate-internal override allowing the Solo COM batch simulator (`sim.rs`) to evaluate
    /// Ankan under Mahjong Soul / Tenhou presets without incurring Realistic Riichi-stick penalties.
    /// Never exposed to serde/WASM callers so player Classic Solo remains strictly HMR-faithful.
    #[serde(skip)]
    pub(crate) com_solo_ankan: bool,
}

impl Default for EvOptions {
    fn default() -> Self {
        Self {
            evaluate_backtrack_at_root: true,
            allow_tegawari: false,
            improve_1shanten: false,
            max_ev_shanten: 3,
            max_cache_states: 350_000,
            ev_model: EvModel::Solo,
            furiten_mode: FuritenMode::Ignore,
            furiten_k: DEFAULT_FURITEN_K,
            realistic_furiten: true,
            realistic_ron: true,
            realistic_cutoff: true,
            realistic_k_riichi: DEFAULT_REALISTIC_K_RIICHI,
            realistic_k_dama: DEFAULT_REALISTIC_K_DAMA,
            realistic_ippatsu_keep: DEFAULT_REALISTIC_IPPATSU_KEEP,
            realistic_wait_weights: true,
            realistic_seat_adjustments: true,
            compute_open_ev: false,
            table_ron_weights: None,
            table_cutoff_bonus: 0.0,
            table_renchan_bonus: 0.0,
            com_solo_ankan: false,
        }
    }
}

/// Analysis of calling Kita (北抜き — North wind extraction) from a 14-tile 3P hand.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KitaAnalysis {
    pub shanten: i8,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
}

/// Analysis of calling Closed Kan (Ankan / 暗槓) on a 4-of-a-kind tile kind.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnkanAnalysis {
    pub tile: Tile,
    pub shanten: i8,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
}

/// Evaluation of Riichi Okuri-kan (Ankan after drawing the 4th tile while Riichi-locked).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiichiAnkanDecisionResult {
    pub can_ankan: bool,
    pub ankan_ev: f64,
    pub ankan_win_prob: f64,
    pub tsumogiri_ev: f64,
    pub tsumogiri_win_prob: f64,
    pub recommend_ankan: bool,
    pub ev_diff: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscardAnalysis {
    pub discard: Tile,
    pub shanten: i8,
    pub ukeire_tiles: Vec<u8>,
    pub ukeire_count: u8,
    pub is_furiten: bool,
    /// Conditional probability (0.0..=1.0) that optimal tenpai paths from this discard end in furiten.
    pub furiten_prob: f64,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
    /// Optional call-enabled open-hand EV metrics (computed when `options.compute_open_ev` is
    /// enabled in Realistic mode and `shanten <= DEFAULT_MAX_OPEN_SHANTEN`).
    #[serde(default)]
    pub open_ev_computed: bool,
    #[serde(default)]
    pub open_expected_score: f64,
    #[serde(default)]
    pub open_win_prob: f64,
    #[serde(default)]
    pub open_tenpai_prob: f64,
    #[serde(default)]
    pub open_avg_win_score: f64,
    /// Expected cumulative future open-call defense shrinkage cost subtracted from `open_expected_score`.
    #[serde(default)]
    pub open_call_defense_cost: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandAnalysisResult {
    pub current_shanten: i8,
    pub turn: u8,
    pub max_turns: u8,
    pub best_ev: f64,
    pub candidates: Vec<DiscardAnalysis>,
    /// Optional 3P Kita (北抜き) action evaluation when holding North (`4z`) with Kita enabled.
    #[serde(default)]
    pub kita_candidate: Option<KitaAnalysis>,
    /// Optional Closed Kan (Ankan / 暗槓) action evaluations for each 4-of-a-kind held in hand.
    #[serde(default)]
    pub ankan_candidates: Vec<AnkanAnalysis>,
    pub states_visited: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiichiDecisionResult {
    pub is_tenpai: bool,
    pub is_furiten: bool,
    pub riichi_ev: f64,
    pub riichi_win_prob: f64,
    pub riichi_avg_win_score: f64,
    #[serde(default)]
    pub riichi_stick_cost: f64,
    pub dama_ev: f64,
    pub dama_win_prob: f64,
    pub dama_avg_win_score: f64,
    #[serde(default)]
    pub dama_stick_cost: f64,
    #[serde(default)]
    pub pure_dama_ev: f64,
    #[serde(default)]
    pub pure_dama_win_prob: f64,
    #[serde(default)]
    pub pure_dama_avg_win_score: f64,
    pub recommend_riichi: bool,
    pub ev_diff: f64,
}
