//! Common-Random-Numbers (CRN) Monte Carlo estimator for target-yaku completion probabilities.
//!
//! Submodule layout:
//! - [`compatibility`]: Static closed-hand yaku compatibility rules and win-target matching.
//! - [`heuristic`]: Target-aware discard evaluation (`ChasePlan`, `chasing_heuristic`) and tenpai inspection.
//! - [`rollout`]: CRN wall construction, single-hand rollout simulation, and two-phase `estimate_yaku_odds`.
//! - `tests`: Compatibility, Sanma, and rollout calibration tests.

mod compatibility;
mod heuristic;
mod rollout;
#[cfg(test)]
mod tests;

pub use compatibility::check_yaku_compatibility;
pub use rollout::estimate_yaku_odds;

use crate::ev::EvOptions;
use crate::rules::Rules;
use crate::scoring::Yaku;
use crate::tile::Tile;
use serde::{Deserialize, Serialize};

pub(super) const DEFAULT_SIMULATIONS: u32 = 3_000;
pub(super) const MIN_SIMULATIONS: u32 = 200;
pub(super) const MAX_SIMULATIONS: u32 = 15_000;

fn default_simulations() -> u32 {
    DEFAULT_SIMULATIONS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuOddsRequest {
    pub hand14: Vec<Tile>,
    pub target_yaku: Vec<Yaku>,
    pub dora_indicators: Vec<u8>,
    pub visible_outside: Vec<u8>,
    pub visible_akadora: u8,
    #[serde(default)]
    pub discarded_kinds: Vec<u8>,
    pub turn: u8,
    #[serde(default)]
    pub kita_dora: u8,
    pub rules: Rules,
    #[serde(default)]
    pub options: EvOptions,
    #[serde(default = "default_simulations")]
    pub simulations: u32,
    /// When true, player passes on backup wins that lack the target yaku and keeps chasing.
    #[serde(default)]
    pub strict_target_only: bool,
    #[serde(default)]
    pub seed: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuDiscardCandidate {
    pub discard: Tile,
    pub target_win_prob: f64,
    pub total_ev: f64,
    pub strict_ev: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YakuOddsResult {
    pub incompatible: bool,
    /// Machine-readable incompatibility reason key (localized in UI).
    pub incompatible_reason: Option<String>,
    pub simulations: u32,
    pub target_win_prob: f64,
    pub target_tenpai_prob: f64,
    pub target_avg_score: f64,
    pub target_avg_han: f64,
    /// Expected score counting ONLY wins that achieve all selected target yaku.
    pub strict_ev: f64,
    /// Monte Carlo standard error (±1σ) of `strict_ev`.
    #[serde(default)]
    pub strict_ev_std_err: f64,
    /// Total win probability including backup wins (equals target_win_prob when strict_target_only).
    pub total_win_prob: f64,
    /// Expected score including backup wins (equals strict_ev when strict_target_only).
    pub total_ev: f64,
    /// Monte Carlo standard error (±1σ) of `total_ev`.
    #[serde(default)]
    pub total_ev_std_err: f64,
    pub best_discard: Option<Tile>,
    pub best_discard_target_prob: f64,
    pub candidate_discards: Vec<YakuDiscardCandidate>,
}
