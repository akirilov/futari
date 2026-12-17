//! Discard safety & push/fold judgment engine powered by deterministic rules (`genbutsu`,
//! 4th-tile `kabe`, dead honors) and a Tenhou Houou-calibrated slot-level Bayesian deal-in model.
//!
//! Architecture:
//! - Defines the [`SafetyModel`] trait so future neural/ONNX evaluators can plug in cleanly
//!   without modifying the 4P game state machine, bots, or UI.
//! - [`HououBayesianSafetyModel`] runs in `< 1 ms` with zero external weights and produces
//!   human-readable explanation tags (e.g., `"Genbutsu"`, `"Double Suji"`, `"One-Chance"`,
//!   `"4th-tile Kabe"`, `"Live Honor"`, `"Non-Suji (6/18 suji left)"`).
//!
//! Provenance of statistical constants (all audited in `docs/STATISTICAL_METHODOLOGY.md` and
//! `docs/data/houou_reference_stats.json`):
//! - `[Published Houou]` Riichi wait shape prior: `~59%` ryanmen/sanmenchan, `~41%` narrow waits
//!   (NPMahjong / chienshyong Tenhou Houou log analysis).
//! - `[Published Houou]` Honor deal-in rates vs. Riichi by visible copies (`kire`):
//!   `0` unseen (`3` visible) = `0.0%`, `1` unseen (`2` visible) = `0.45%`,
//!   `2` unseen (`1` visible) = `2.55%`, `3` unseen (`0` visible / live) = `5.55%`
//!   (Miinin / *Statistical Mahjong* / gimite Houou tables).
//! - `[Published Houou]` Suited tile deal-in anchors vs. Riichi (mid-game ~12 live suji):
//!   musuji `1/9 = 6.3%`, `2/8 = 7.5%`, `3/7 = 9.9%`, `4/5/6 = 11.9%`, katasuji `4/5/6 = 8.55%`,
//!   double-suji `4/5/6 = 2.95%`, suji `2/8 = 4.5%`, suji `3/7 = 5.4%`, one-chance `~7.6%`,
//!   no-chance/kabe `~3.0%` (kobalab / Miinin / *Modern Mahjong Theory*).
//! - `[Published Houou]` Open-hand tenpai probability by turn & call count (NPMahjong 2016–2020):
//!   Turn 6 (`15.8% / 40.9% / 83.4%`), Turn 8 (`26.8% / 53.3% / 88.5%`),
//!   Turn 12 (`45.8% / 69.0% / 91.9%`).
//! - `[Published Houou]` Average winning payouts: Ko Riichi `6,650`, Oya Riichi `9,500`,
//!   Ko Open `3,788`, Oya Open `5,682`.

use crate::meld::CalledMeld;
use crate::rules::Rules;
use crate::tile::{
    indicator_to_dora_for, is_dragon, is_honor, tile_rank, tile_suit, NUM_TILES, TILE_5M, TILE_5P,
    TILE_5S,
};
use serde::{Deserialize, Serialize};

/// `[Published Houou]` Fraction of Riichi hands waiting on a ryanmen (or sanmenchan) shape.
pub const HOUOU_RIICHI_RYANMEN_SHARE: f64 = 0.59;

/// `[Published Houou]` Reference mid-game remaining live suji count (out of 18 in 4P) at which
/// published average musuji deal-in rates (`6.3% / 7.5% / 9.9% / 11.9%`) are measured.
pub const HOUOU_BASELINE_LIVE_SUJI_4P: f64 = 12.0;

/// `[Published Houou]` Honor deal-in probability vs. Riichi indexed by copies already visible
/// on the table (`0 = shonpai/live`, `1 = 1-kire`, `2 = 2-kire/tanki-only`, `3+ = dead`).
pub const HOUOU_HONOR_DEAL_IN_BY_VISIBLE: [f64; 4] = [0.0555, 0.0255, 0.0045, 0.0];

/// `[Published Houou]` Non-ryanmen (kanchan / penchan / shanpon / tanki) baseline deal-in rate
/// vs. Riichi by suit rank (`0..9` => `1..=9`), anchored to published Houou suji & double-suji
/// tables (`1/9 = 2.6%`, `2/8 = 4.3%`, `3/7 = 5.2%`, `4/5/6 = 3.0%`).
pub const HOUOU_NON_RYANMEN_BASE_BY_RANK: [f64; 9] = [
    0.026, 0.043, 0.052, 0.030, 0.030, 0.030, 0.052, 0.043, 0.026,
];

/// `[Published Houou]` Early Sotogawa (外側 — outer tiles outside a first-row `2/3/4` or `6/7/8`
/// discard before Riichi) discount multipliers calibrated to Tenhou Houou Sotogawa tables
/// (NPMahjong / Miinin / *Path of Houou*):
/// - Turns 1–4 (`river_idx < 4`): strong shape-elimination signal (`0.55×` ryanmen, `0.75×` narrow).
/// - Turns 5–6 (`river_idx 4..6`): decaying late-first-row signal (`0.72×` ryanmen, `0.86×` narrow).
/// - Early `5` is intentionally excluded due to empirical Chanta/ura-suji behavior.
pub const HOUOU_SOTOGAWA_EARLY_RYANMEN_MULT: f64 = 0.55;
pub const HOUOU_SOTOGAWA_EARLY_NON_RYANMEN_MULT: f64 = 0.75;
pub const HOUOU_SOTOGAWA_MID_RYANMEN_MULT: f64 = 0.72;
pub const HOUOU_SOTOGAWA_MID_NON_RYANMEN_MULT: f64 = 0.86;

/// `[Published Houou]` Non-dealer / Dealer average winning payouts (pts) for Riichi & Open hands.
pub const HOUOU_KO_RIICHI_AVG_COST: f64 = 6_650.0;
pub const HOUOU_OYA_RIICHI_AVG_COST: f64 = 9_500.0;
pub const HOUOU_KO_OPEN_AVG_COST: f64 = 3_788.0;
pub const HOUOU_OYA_OPEN_AVG_COST: f64 = 5_682.0;

/// `[Published Houou]` Open-hand tenpai probability anchor table by `(turn, open_melds 1..=3)`.
/// Columns: `[Turn 1, Turn 6, Turn 8, Turn 12, Turn 18]` (Turns 6/8/12 are directly published
/// NPMahjong Houou 2016–2020 figures; Turn 1 and Turn 18 are boundary endpoints).
const OPEN_TENPAI_TURNS: [f64; 5] = [1.0, 6.0, 8.0, 12.0, 18.0];
const OPEN_TENPAI_1_CALL: [f64; 5] = [0.020, 0.158, 0.268, 0.458, 0.620];
const OPEN_TENPAI_2_CALLS: [f64; 5] = [0.120, 0.409, 0.533, 0.690, 0.800];
const OPEN_TENPAI_3_CALLS: [f64; 5] = [0.550, 0.834, 0.885, 0.919, 0.950];

/// A single discard in an opponent's river, preserving `tedashi` and `riichi` metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RiverDiscard {
    pub kind: u8,
    #[serde(default)]
    pub is_red: bool,
    /// True if discarded from hand (`tedashi`); false if `tsumogiri`.
    #[serde(default)]
    pub is_tedashi: bool,
    /// True if this tile was the opponent's Riichi declaration discard.
    #[serde(default)]
    pub is_riichi_decl: bool,
}

/// Publicly visible state of a single opponent used for threat & deal-in evaluation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpponentPublicState {
    /// Seat index (`0..4` in 4P, `0..3` in 3P).
    pub seat: u8,
    pub is_dealer: bool,
    pub is_riichi: bool,
    /// Turn number (`1..=18`) when Riichi was declared, if `is_riichi == true`.
    pub riichi_turn: Option<u8>,
    /// Opponent's own river discards in chronological order.
    pub river: Vec<RiverDiscard>,
    /// Bitmask (`0..34`) of all tiles discarded by ANY player AFTER this opponent declared Riichi
    /// (and therefore permanent `genbutsu` against their Riichi due to Riichi furiten), plus
    /// any same-turn missed-Ron passes.
    pub post_riichi_passed_mask: u64,
    /// Opponent's visible called melds (`Chi`, `Pon`, `Daiminkan`, `Kakan`, `Ankan`).
    pub melds: Vec<CalledMeld>,
}

/// Complete table visibility context passed to [`SafetyModel`].
#[derive(Debug, Clone)]
pub struct TableSafetyContext<'a> {
    /// Current table turn (`1..=18`).
    pub turn: u8,
    /// True if the evaluating player is Dealer (Oya) — affects Tsumo share paid on fold.
    pub self_is_dealer: bool,
    /// Total visible counts of each tile kind (`0..34`) across all rivers, melds, dora indicators,
    /// AND the player's own hand (used for exact kabe / one-chance / dead-honor counts).
    pub visible_counts: [u8; NUM_TILES],
    /// Visible counts on the table ONLY (rivers + melds + dora indicators, excluding player's hand),
    /// used for honor `kire` (`0/1/2/3` discarded) lookups.
    pub table_visible_counts: [u8; NUM_TILES],
    /// Visible dora indicator tile kinds (`0..34`).
    pub dora_indicators: &'a [u8],
    /// Active opponents to defend against (1–3 opponents).
    pub opponents: &'a [OpponentPublicState],
    pub rules: &'a Rules,
}

/// Detected flush direction (`Honitsu` / `Chinitsu`) of an open opponent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlushBias {
    /// Target suit (`0 = man`, `1 = pin`, `2 = sou`).
    pub suit: u8,
    /// True if honors are also live (Honitsu); false if pure Chinitsu.
    pub includes_honors: bool,
    /// Confidence in `[0.0, 1.0]`.
    pub strength_pct: u8,
}

/// Estimated threat state of one opponent.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpponentThreat {
    pub seat: u8,
    pub is_dealer: bool,
    pub is_riichi: bool,
    pub open_melds_count: u8,
    /// Estimated probability (`0.0..=1.0`) that this opponent is currently tenpai.
    pub tenpai_prob: f64,
    /// Expected deal-in payout (pts) if we Ron into this opponent.
    pub expected_win_cost: f64,
    /// Number of remaining live ryanmen suji against this opponent (`0..=18` in 4P, `0..=12` in 3P).
    pub live_suji_count: u8,
    /// Total ryanmen suji in this ruleset (`18` in 4P, `12` in 3P).
    pub total_suji_count: u8,
    /// Optional detected flush (`Honitsu` / `Chinitsu`) bias.
    pub flush_bias: Option<FlushBias>,
}

/// Coarse visual safety classification for UI badges & coaching.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyCategory {
    /// 0% deal-in (Genbutsu or 4th dead honor).
    AbsoluteSafe,
    /// Very low risk (`< 3.5%`, e.g., 2-kire honor, double suji, 4th-tile kabe).
    VerySafe,
    /// Moderate-low risk (`3.5%..7.0%`, e.g., suji terminal/middle, 1-kire honor).
    ModerateSafe,
    /// Elevated risk (`7.0%..11.0%`, e.g., one-chance, katasuji, musuji 1/9/2/8).
    Risky,
    /// High danger (`>= 11.0%`, e.g., musuji 4/5/6, late-game musuji, dora musuji, flush suit).
    Dangerous,
}

impl SafetyCategory {
    #[inline]
    pub fn from_prob(prob: f64) -> Self {
        if prob <= 1e-6 {
            SafetyCategory::AbsoluteSafe
        } else if prob < 0.035 {
            SafetyCategory::VerySafe
        } else if prob < 0.070 {
            SafetyCategory::ModerateSafe
        } else if prob < 0.110 {
            SafetyCategory::Risky
        } else {
            SafetyCategory::Dangerous
        }
    }
}

/// Per-tile safety breakdown against all active threats.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TileSafety {
    pub tile_kind: u8,
    /// Combined probability (`0.0..=1.0`) of dealing in to at least one opponent on this discard
    /// (weighted by each opponent's `tenpai_prob`).
    pub deal_in_prob: f64,
    /// Conditional deal-in probability against the single scariest opponent assuming they are tenpai.
    pub max_threat_cond_prob: f64,
    /// Expected immediate point loss (`sum_p tenpai_prob_p * cond_prob_p * expected_cost_p`).
    pub expected_loss: f64,
    pub category: SafetyCategory,
    /// Human-readable diagnostic reasons explaining the score.
    pub reasons: Vec<String>,
}

/// Input offensive candidate passed to [`evaluate_push_fold`] (typically from `analyze_discards_full`
/// or `evaluate_open_hand`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PushCandidateInput {
    pub discard_kind: u8,
    pub shanten_after: i8,
    pub offense_ev: f64,
    pub win_prob: f64,
}

/// High-level push/fold recommendation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PushFoldVerdict {
    Push,
    Fold,
    Borderline,
}

/// Per-discard push vs. fold evaluation row.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushDiscardEval {
    pub discard_kind: u8,
    pub shanten_after: i8,
    pub offense_ev: f64,
    pub immediate_deal_in_prob: f64,
    pub immediate_loss: f64,
    pub future_push_loss: f64,
    pub net_push_ev: f64,
    pub safety: TileSafety,
}

/// Complete push/fold decision report comparing best Push discard vs. best Betaori (Fold) discard.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushFoldResult {
    pub verdict: PushFoldVerdict,
    pub best_push_discard: u8,
    pub best_push_ev: f64,
    pub best_fold_discard: u8,
    pub best_fold_ev: f64,
    /// `best_push_ev - best_fold_ev` (positive favors pushing; negative favors folding).
    pub ev_diff: f64,
    pub threats: Vec<OpponentThreat>,
    pub candidates: Vec<PushDiscardEval>,
}

/// Extensible trait for discard safety & opponent threat modeling.
///
/// [`HououBayesianSafetyModel`] provides the default pure-Rust `<1ms` implementation; future
/// neural/ONNX evaluators can implement this trait with identical inputs and outputs.
pub trait SafetyModel {
    fn assess_opponent_threat(
        &self,
        opp: &OpponentPublicState,
        ctx: &TableSafetyContext<'_>,
    ) -> OpponentThreat;

    fn evaluate_tile_vs_opponent(
        &self,
        tile_kind: u8,
        opp: &OpponentPublicState,
        threat: &OpponentThreat,
        ctx: &TableSafetyContext<'_>,
    ) -> (f64, Vec<String>);

    fn evaluate_tile_safety(&self, tile_kind: u8, ctx: &TableSafetyContext<'_>) -> TileSafety {
        let mut no_deal_in_prob = 1.0f64;
        let mut expected_loss = 0.0f64;
        let mut max_cond_prob = 0.0f64;
        let mut best_reasons: Vec<String> = Vec::new();
        let mut best_loss_contrib = -1.0f64;

        for opp in ctx.opponents {
            let threat = self.assess_opponent_threat(opp, ctx);
            if threat.tenpai_prob <= 1e-6 {
                continue;
            }
            let (cond_prob, reasons) = self.evaluate_tile_vs_opponent(tile_kind, opp, &threat, ctx);
            let eff_prob = (threat.tenpai_prob * cond_prob).clamp(0.0, 1.0);
            no_deal_in_prob *= 1.0 - eff_prob;
            let loss_contrib = eff_prob * threat.expected_win_cost;
            expected_loss += loss_contrib;
            if cond_prob > max_cond_prob {
                max_cond_prob = cond_prob;
            }
            if loss_contrib > best_loss_contrib || (best_reasons.is_empty() && !reasons.is_empty())
            {
                best_loss_contrib = loss_contrib;
                best_reasons = reasons;
            }
        }

        let deal_in_prob = (1.0 - no_deal_in_prob).clamp(0.0, 1.0);
        if best_reasons.is_empty() {
            best_reasons.push("No active threats".to_string());
        }

        TileSafety {
            tile_kind,
            deal_in_prob,
            max_threat_cond_prob: max_cond_prob,
            expected_loss,
            category: SafetyCategory::from_prob(deal_in_prob),
            reasons: best_reasons,
        }
    }
}

/// Default Tenhou Houou-calibrated slot-level Bayesian safety & push/fold model.
#[derive(Debug, Clone, Copy, Default)]
pub struct HououBayesianSafetyModel;

/// Piecewise-linear interpolation on a 5-point turn table.
#[inline]
fn interp_turn_table(turn: u8, values: &[f64; 5]) -> f64 {
    let t = (turn.clamp(1, 18)) as f64;
    for i in 0..4 {
        if t <= OPEN_TENPAI_TURNS[i + 1] {
            let x0 = OPEN_TENPAI_TURNS[i];
            let x1 = OPEN_TENPAI_TURNS[i + 1];
            let frac = ((t - x0) / (x1 - x0)).clamp(0.0, 1.0);
            return values[i] + frac * (values[i + 1] - values[i]);
        }
    }
    values[4]
}

/// Builds the 34-bit genbutsu mask for an opponent (every tile in their own river OR passed
/// after their Riichi declaration).
#[inline]
pub fn opponent_genbutsu_mask(opp: &OpponentPublicState) -> u64 {
    let mut mask = opp.post_riichi_passed_mask;
    for d in &opp.river {
        if (d.kind as usize) < NUM_TILES {
            mask |= 1u64 << d.kind;
        }
    }
    mask
}

/// Evaluates whether a single ryanmen suji `(low_kind, high_kind)` (`high = low + 3`, same suit)
/// is live, one-chance, or dead/blocked against an opponent with `genbutsu_mask` and table
/// `visible_counts`.
///
/// Returns a weight in `{0.0, 0.5, 1.0}`:
/// - `0.0`: either endpoint is genbutsu (suji passed), OR all 4 copies of an interior connecting
///   tile (`low + 1` or `low + 2`) are visible (`4th-tile kabe` makes the ryanmen shape impossible).
/// - `0.5`: 3 copies of either interior connecting tile are visible (`one-chance`).
/// - `1.0`: live suji.
#[inline]
fn suji_pair_weight(
    low_kind: usize,
    genbutsu_mask: u64,
    visible_counts: &[u8; NUM_TILES],
    rules: &Rules,
) -> f64 {
    let high_kind = low_kind + 3;
    let mid1 = low_kind + 1;
    let mid2 = low_kind + 2;
    if !rules.allows_kind(low_kind)
        || !rules.allows_kind(high_kind)
        || !rules.allows_kind(mid1)
        || !rules.allows_kind(mid2)
    {
        return 0.0;
    }
    // If either suji endpoint is genbutsu, this ryanmen wait is impossible (furiten)
    if (genbutsu_mask & ((1u64 << low_kind) | (1u64 << high_kind))) != 0 {
        return 0.0;
    }
    // Ryanmen waiting on `low` and `high` requires holding both `mid1` and `mid2`.
    let m1_vis = visible_counts[mid1];
    let m2_vis = visible_counts[mid2];
    if m1_vis >= 4 || m2_vis >= 4 {
        return 0.0; // 4th-tile kabe (no-chance)
    }
    if m1_vis == 3 || m2_vis == 3 {
        return 0.5; // One-chance
    }
    1.0
}

/// Counts `(effective_live_suji_weight, discrete_live_suji_count, total_suji_count)` across all
/// valid suits (`18` suji in 4P, `12` in 3P Sanma).
fn count_live_suji(
    genbutsu_mask: u64,
    visible_counts: &[u8; NUM_TILES],
    rules: &Rules,
) -> (f64, u8, u8) {
    let mut eff_sum = 0.0f64;
    let mut live_cnt = 0u8;
    let mut total_cnt = 0u8;
    for suit in 0..3usize {
        let base = suit * 9;
        for r in 0..6usize {
            let low = base + r;
            if !rules.allows_kind(low) || !rules.allows_kind(low + 3) {
                continue;
            }
            total_cnt += 1;
            let w = suji_pair_weight(low, genbutsu_mask, visible_counts, rules);
            if w > 0.0 {
                eff_sum += w;
                live_cnt += 1;
            }
        }
    }
    (eff_sum, live_cnt, total_cnt)
}

/// Detects whether an open opponent's melds & river strongly indicate a `Honitsu` or `Chinitsu` flush.
fn detect_flush_bias(opp: &OpponentPublicState) -> Option<FlushBias> {
    let open_melds: Vec<&CalledMeld> = opp.melds.iter().filter(|m| m.is_open()).collect();
    if open_melds.is_empty() {
        return None;
    }

    let mut meld_suits = [0u8; 3];
    let mut meld_honors = 0u8;
    for m in &open_melds {
        let k = m.base_kind() as usize;
        if is_honor(k) {
            meld_honors += 1;
        } else {
            meld_suits[tile_suit(k)] += 1;
        }
    }

    let active_suits: Vec<usize> = (0..3).filter(|&s| meld_suits[s] > 0).collect();
    if active_suits.len() > 1 {
        return None; // Already showed melds from 2+ suits -> cannot be flush
    }

    // Count river discards per suit to spot heavy off-suit dumping
    let mut river_suits = [0u8; 3];
    let mut river_honors = 0u8;
    for d in &opp.river {
        let k = d.kind as usize;
        if k >= NUM_TILES {
            continue;
        }
        if is_honor(k) {
            river_honors += 1;
        } else {
            river_suits[tile_suit(k)] += 1;
        }
    }

    let target_suit = if active_suits.len() == 1 {
        active_suits[0]
    } else {
        // Only honor melds so far -> pick suit with fewest discards if the other two have >= 4 total
        let mut best_s = 0usize;
        for s in 1..3 {
            if river_suits[s] < river_suits[best_s] {
                best_s = s;
            }
        }
        let off_sum: u8 = (0..3)
            .filter(|&s| s != best_s)
            .map(|s| river_suits[s])
            .sum();
        if off_sum < 4 || river_suits[best_s] > 1 {
            return None;
        }
        best_s
    };

    let off_river: u8 = (0..3)
        .filter(|&s| s != target_suit)
        .map(|s| river_suits[s])
        .sum();
    let on_river = river_suits[target_suit];

    // Require strong flush signature: >= 2 melds in target suit/honors + minimal target-suit discards
    let matching_melds = meld_suits[target_suit] + meld_honors;
    if matching_melds >= 2 && off_river >= 3 && on_river <= 1 {
        let includes_honors = meld_honors > 0 || river_honors <= 2;
        let strength = if matching_melds >= 3 || off_river >= 6 {
            85u8
        } else {
            65u8
        };
        return Some(FlushBias {
            suit: target_suit as u8,
            includes_honors,
            strength_pct: strength,
        });
    }
    None
}

/// Formats a suited tile kind (`0..27`) concisely (e.g., `"3m"`, `"6s"`) for safety reason tags.
#[inline]
fn short_suited_label(kind: usize) -> String {
    let suit_ch = match tile_suit(kind) {
        0 => 'm',
        1 => 'p',
        _ => 's',
    };
    format!("{}{}", tile_rank(kind) + 1, suit_ch)
}

/// Detects whether suited tile `tile_kind` (`0..27`) qualifies as **Early Sotogawa (外側)**
/// against `opp`: strictly outside a first-row (`turns 1..=6`, pre-Riichi, non-declaration)
/// discard of `2/3/4` (low side -> protects `1..rank`) or `6/7/8` (high side -> protects
/// `rank..9`). Early `5` is intentionally excluded per published Houou empirical data.
///
/// Returns `Some((anchor_turn_1based, anchor_kind, ryanmen_mult, non_ryanmen_mult))` for the
/// earliest (strongest) qualifying discard in the opponent's first row.
fn detect_early_sotogawa(
    tile_kind: usize,
    opp: &OpponentPublicState,
    rules: &Rules,
) -> Option<(u8, usize, f64, f64)> {
    if is_honor(tile_kind) || !rules.allows_kind(tile_kind) {
        return None;
    }
    let suit = tile_suit(tile_kind);
    let rank = tile_rank(tile_kind);
    // Only outer tiles (`1/2/3` or `7/8/9`) can be Sotogawa; middle `4/5/6` cannot.
    if (3..=5).contains(&rank) {
        return None;
    }

    for (idx, d) in opp.river.iter().enumerate().take(6) {
        let turn_1based = (idx as u8) + 1;
        // Riichi declaration tile and post-Riichi discards never count as early Sotogawa
        if d.is_riichi_decl || opp.riichi_turn.is_some_and(|rt| turn_1based >= rt) {
            continue;
        }
        let dk = d.kind as usize;
        if dk >= NUM_TILES || is_honor(dk) || tile_suit(dk) != suit {
            continue;
        }
        let r_d = tile_rank(dk);
        let qualifies = if rank <= 2 {
            // Low-side Sotogawa: early `2` -> `1`; early `3` -> `1/2`; early `4` -> `1/2/3`
            r_d > rank && r_d <= 3
        } else {
            // High-side Sotogawa: early `8` -> `9`; early `7` -> `8/9`; early `6` -> `7/8/9`
            r_d < rank && r_d >= 5
        };
        if qualifies {
            let (rm_mult, nrm_mult) = if idx < 4 {
                (
                    HOUOU_SOTOGAWA_EARLY_RYANMEN_MULT,
                    HOUOU_SOTOGAWA_EARLY_NON_RYANMEN_MULT,
                )
            } else {
                (
                    HOUOU_SOTOGAWA_MID_RYANMEN_MULT,
                    HOUOU_SOTOGAWA_MID_NON_RYANMEN_MULT,
                )
            };
            return Some((turn_1based, dk, rm_mult, nrm_mult));
        }
    }
    None
}

/// Checks if `tile_kind` is a visible dora tile or a red-five-capable 5-tile (when akadora ON).
#[inline]
fn is_dora_tile(tile_kind: usize, dora_indicators: &[u8], sanma: bool) -> bool {
    dora_indicators.iter().any(|&ind| {
        (ind as usize) < NUM_TILES && indicator_to_dora_for(ind as usize, sanma) == tile_kind
    })
}

impl SafetyModel for HououBayesianSafetyModel {
    fn assess_opponent_threat(
        &self,
        opp: &OpponentPublicState,
        ctx: &TableSafetyContext<'_>,
    ) -> OpponentThreat {
        let genbutsu = opponent_genbutsu_mask(opp);
        let (_, live_suji_count, total_suji_count) =
            count_live_suji(genbutsu, &ctx.visible_counts, ctx.rules);
        let open_melds_count = opp.melds.iter().filter(|m| m.is_open()).count() as u8;
        let flush_bias = detect_flush_bias(opp);

        // 1. Estimate opponent tenpai probability
        let tenpai_prob = if opp.is_riichi {
            1.0
        } else if open_melds_count > 0 {
            let base = match open_melds_count {
                1 => interp_turn_table(ctx.turn, &OPEN_TENPAI_1_CALL),
                2 => interp_turn_table(ctx.turn, &OPEN_TENPAI_2_CALLS),
                3 => interp_turn_table(ctx.turn, &OPEN_TENPAI_3_CALLS),
                _ => 0.96,
            };
            // Recent tedashi bursts after calls slightly raise tenpai likelihood (clamped cleanly)
            let recent_tedashi = opp
                .river
                .iter()
                .rev()
                .take(3)
                .filter(|d| d.is_tedashi)
                .count();
            let adj = if recent_tedashi >= 2 { 1.05 } else { 1.0 };
            (base * adj).clamp(0.0, 0.98)
        } else {
            // Closed non-Riichi opponent: low silent Dama tenpai prior growing in late game
            let t = ctx.turn.clamp(1, 18) as f64;
            if t <= 5.0 {
                0.01
            } else if t <= 10.0 {
                0.01 + (t - 5.0) * 0.008 // up to 5% at turn 10
            } else {
                0.05 + (t - 10.0) * 0.010 // up to 13% at turn 18
            }
        };

        // 2. Estimate expected deal-in cost (pts) from published Houou baselines
        let mut expected_win_cost = if opp.is_riichi {
            let base = if opp.is_dealer {
                HOUOU_OYA_RIICHI_AVG_COST
            } else {
                HOUOU_KO_RIICHI_AVG_COST
            };
            // Early Riichi (turn <= 6) averages slightly higher due to longer Ippatsu/value upside;
            // extra visible kandora indicators also scale average Riichi cost up.
            let extra_dora_inds = ctx.dora_indicators.len().saturating_sub(1) as f64;
            let turn_mult = if opp.riichi_turn.is_some_and(|rt| rt <= 6) {
                1.06
            } else {
                1.0
            };
            base * turn_mult * (1.0 + 0.12 * extra_dora_inds)
        } else if open_melds_count > 0 {
            let base = if opp.is_dealer {
                HOUOU_OYA_OPEN_AVG_COST
            } else {
                HOUOU_KO_OPEN_AVG_COST
            };
            // Visible dora + akadora inside opponent's called melds sharply raise open payout
            let visible_meld_dora: u8 = opp.melds.iter().fold(0u8, |acc, m| {
                acc.saturating_add(m.dora_hits(ctx.dora_indicators, ctx.rules.sanma))
                    .saturating_add(if ctx.rules.akadora {
                        m.akadora_count()
                    } else {
                        0
                    })
            });
            let dora_mult = 1.0 + 0.35 * (visible_meld_dora.min(4) as f64);
            let mut cost = base * dora_mult;
            if let Some(fb) = flush_bias {
                // Visible Honitsu/Chinitsu open hand threatens Mangan+ (`7700–8000` Ko, `11600–12000` Oya)
                let mangan_floor = if opp.is_dealer { 11_600.0 } else { 7_700.0 };
                let blend = (fb.strength_pct as f64) / 100.0;
                cost = cost.max(base * (1.0 - blend) + mangan_floor * blend);
            }
            let cap = if opp.is_dealer { 18_000.0 } else { 12_000.0 };
            cost.min(cap)
        } else {
            // Silent Dama average (between open and Riichi)
            if opp.is_dealer {
                7_800.0
            } else {
                5_200.0
            }
        };

        // Sanity bound
        expected_win_cost = expected_win_cost.clamp(1_000.0, 24_000.0);

        OpponentThreat {
            seat: opp.seat,
            is_dealer: opp.is_dealer,
            is_riichi: opp.is_riichi,
            open_melds_count,
            tenpai_prob,
            expected_win_cost,
            live_suji_count,
            total_suji_count,
            flush_bias,
        }
    }

    fn evaluate_tile_vs_opponent(
        &self,
        tile_kind: u8,
        opp: &OpponentPublicState,
        threat: &OpponentThreat,
        ctx: &TableSafetyContext<'_>,
    ) -> (f64, Vec<String>) {
        let k = tile_kind as usize;
        if k >= NUM_TILES || !ctx.rules.allows_kind(k) {
            return (0.0, vec!["Out of wall".to_string()]);
        }

        let genbutsu = opponent_genbutsu_mask(opp);

        // 1. Exact deterministic safety: Genbutsu (0.0%)
        if (genbutsu & (1u64 << k)) != 0 {
            return (
                0.0,
                vec!["Genbutsu (in river / passed after Riichi)".to_string()],
            );
        }

        let mut reasons: Vec<String> = Vec::new();
        let total_vis = ctx.visible_counts[k];
        let table_vis = ctx.table_visible_counts[k];

        // 2. Honor tiles (1z..7z): purely Tanki or Shanpon (0 ryanmen/kanchan/penchan)
        if is_honor(k) {
            // If all 4 copies are accounted for across table + our own hand, opponent holds 0 copies!
            if total_vis >= 4 {
                return (0.0, vec!["Dead honor (all 4 copies visible)".to_string()]);
            }
            // Use max(table_vis, total_vis - 1) so holding 2+ copies in hand also eliminates shanpon
            let eff_kire = table_vis.max(total_vis.saturating_sub(1)).min(3) as usize;
            let mut prob = HOUOU_HONOR_DEAL_IN_BY_VISIBLE[eff_kire];
            match eff_kire {
                3 => reasons.push("Dead honor (3 already on table)".to_string()),
                2 => reasons.push("2-visible honor (tanki-only)".to_string()),
                1 => reasons.push("1-visible honor (tanki/shanpon)".to_string()),
                _ => reasons.push("Live honor (0 visible — shonpai)".to_string()),
            }

            // Yakuhai honors (dragons, round wind, or opponent's wind) are kept for pairs/shanpon more often
            let is_value_honor =
                is_dragon(k) || k == ctx.rules.round_wind.tile_kind() || (opp.is_dealer && k == 27);
            if is_value_honor && eff_kire < 2 {
                prob *= 1.15;
                reasons.push("Value honor (Yakuhai)".to_string());
            } else if !is_value_honor && eff_kire == 0 {
                prob *= 0.85;
            }

            if let Some(fb) = threat.flush_bias {
                if fb.includes_honors {
                    prob *= 1.35;
                    reasons.push("Honitsu flush target honor".to_string());
                } else {
                    prob *= 0.25;
                    reasons.push("Off-suit vs. Chinitsu".to_string());
                }
            }

            if is_dora_tile(k, ctx.dora_indicators, ctx.rules.sanma) && prob > 0.0 {
                prob *= 1.20;
                reasons.push("Dora tile".to_string());
            }

            return (prob.clamp(0.0, 0.50), reasons);
        }

        // 3. Suited tiles (1..9 in Man/Pin/Sou): Slot-level Bayesian Ryanmen + Non-Ryanmen model
        let suit = tile_suit(k);
        let rank = tile_rank(k); // 0..9
        let (eff_live_suji, live_suji_cnt, total_suji_cnt) =
            count_live_suji(genbutsu, &ctx.visible_counts, ctx.rules);

        // Determine the ryanmen suji slots that wait on `k`:
        // - Low-wait suji `(k, k + 3)` exists when `rank <= 5` (e.g., 1 waits on 2-3, 4 waits on 5-6)
        // - High-wait suji `(k - 3, k)` exists when `rank >= 3` (e.g., 4 waits on 2-3, 9 waits on 7-8)
        let low_suji_w = if rank <= 5 {
            suji_pair_weight(k, genbutsu, &ctx.visible_counts, ctx.rules)
        } else {
            0.0
        };
        let high_suji_w = if rank >= 3 {
            suji_pair_weight(k - 3, genbutsu, &ctx.visible_counts, ctx.rules)
        } else {
            0.0
        };
        let tile_ryanmen_slots = low_suji_w + high_suji_w;

        // Remaining-suji Bayesian renormalization:
        // Total ryanmen wait probability mass (`0.59`) distributes across `eff_live_suji` remaining
        // suji (floored at 2.5 to avoid exploding to 100% on single-suji edge cases).
        let denom_suji = eff_live_suji.max(2.5);
        // Scale for 3P Sanma (`12` suji vs `18` in 4P) automatically via `denom_suji`!
        let per_suji_ryanmen_prob = (HOUOU_RIICHI_RYANMEN_SHARE / denom_suji).min(0.28);
        // For double-musuji 4/5/6 (2 live sides), slight sub-additivity (`0.90x`) since an opponent
        // typically holds one ryanmen wait (not both sides of the same tile simultaneously).
        let ryanmen_prob = if tile_ryanmen_slots > 1.0 {
            per_suji_ryanmen_prob * tile_ryanmen_slots * 0.90
        } else {
            per_suji_ryanmen_prob * tile_ryanmen_slots
        };

        // Non-ryanmen (kanchan / penchan / shanpon / tanki) component:
        // Starts from published Houou per-rank baseline, scaled by how many non-ryanmen shapes
        // remain physically possible given 4th-tile kabe & tile visibility.
        let mut non_ryanmen_prob = HOUOU_NON_RYANMEN_BASE_BY_RANK[rank];

        // Scale non-ryanmen slightly up as live suji shrink late-game (narrow waits also concentrate)
        let baseline_suji = if ctx.rules.sanma {
            HOUOU_BASELINE_LIVE_SUJI_4P * (12.0 / 18.0)
        } else {
            HOUOU_BASELINE_LIVE_SUJI_4P
        };
        let late_renorm = (baseline_suji / denom_suji).clamp(0.75, 1.85);
        non_ryanmen_prob *= 0.5 + 0.5 * late_renorm;

        // Check kabe blocking of kanchan/penchan shapes on `k`:
        let mut kabe_blocked = false;
        let mut one_chance_hit = false;
        if rank == 0 && ctx.visible_counts[k + 1] >= 4 {
            // 4x `2` blocks both ryanmen (2-3) and penchan -> 1 can only be tanki/shanpon!
            kabe_blocked = true;
            non_ryanmen_prob *= 0.65;
        } else if rank == 8 && ctx.visible_counts[k - 1] >= 4 {
            // 4x `8` blocks both ryanmen (7-8) and penchan -> 9 can only be tanki/shanpon!
            kabe_blocked = true;
            non_ryanmen_prob *= 0.65;
        } else if (rank == 1 && ctx.visible_counts[k + 1] >= 4)
            || (rank == 7 && ctx.visible_counts[k - 1] >= 4)
        {
            // 4x `3` blocks ryanmen (3-4) and kanchan (1-3) on `2`
            kabe_blocked = true;
            non_ryanmen_prob *= 0.55;
        } else if (1..=7).contains(&rank)
            && (ctx.visible_counts[k - 1] >= 4 || ctx.visible_counts[k + 1] >= 4)
        {
            // Adjacent 4-tile wall eliminates kanchan & one ryanmen direction
            kabe_blocked = true;
            non_ryanmen_prob *= 0.65;
        }
        if (low_suji_w - 0.5).abs() < 1e-6 || (high_suji_w - 0.5).abs() < 1e-6 {
            one_chance_hit = true;
        }

        // If all 4 copies of `k` are already visible (we hold the 4th), tanki/shanpon are impossible
        if total_vis >= 4 {
            non_ryanmen_prob *= 0.60;
        }

        // Early Sotogawa (外側): outer tile outside an early first-row `2/3/4` or `6/7/8` discard
        let sotogawa_hit = detect_early_sotogawa(k, opp, ctx.rules);
        let mut eff_ryanmen_prob = ryanmen_prob;
        if let Some((_, _, rm_mult, nrm_mult)) = sotogawa_hit {
            eff_ryanmen_prob *= rm_mult;
            non_ryanmen_prob *= nrm_mult;
        }

        let mut prob = eff_ryanmen_prob + non_ryanmen_prob;

        // Classify primary human-readable safety reason
        let is_middle = (3..=5).contains(&rank);
        if is_middle && low_suji_w == 0.0 && high_suji_w == 0.0 {
            reasons.push(if kabe_blocked {
                "Double Suji / Kabe (no ryanmen)".to_string()
            } else {
                "Double Suji (both sides passed)".to_string()
            });
        } else if !is_middle && tile_ryanmen_slots == 0.0 {
            reasons.push(if kabe_blocked {
                "4th-tile Kabe (no-chance)".to_string()
            } else if rank == 0 || rank == 8 {
                "Suji terminal (tanki/shanpon only)".to_string()
            } else {
                "Suji tile (ryanmen blocked)".to_string()
            });
        } else if is_middle && tile_ryanmen_slots <= 1.0 {
            reasons.push(if one_chance_hit {
                format!(
                    "Half-Suji / One-Chance ({}/{} suji left)",
                    live_suji_cnt, total_suji_cnt
                )
            } else {
                format!("Half-Suji ({}/{} suji left)", live_suji_cnt, total_suji_cnt)
            });
        } else if one_chance_hit {
            reasons.push(format!(
                "One-Chance ({}/{} suji left)",
                live_suji_cnt, total_suji_cnt
            ));
        } else if sotogawa_hit.is_none() {
            reasons.push(format!(
                "Non-Suji ({}/{} suji left)",
                live_suji_cnt, total_suji_cnt
            ));
        }

        if let Some((soto_turn, anchor_kind, _, _)) = sotogawa_hit {
            reasons.push(format!(
                "Early Sotogawa (outside T{} {})",
                soto_turn,
                short_suited_label(anchor_kind)
            ));
        }

        // Dora / red-5 danger multiplier (opponents retain shapes around dora & red 5)
        let is_dora = is_dora_tile(k, ctx.dora_indicators, ctx.rules.sanma);
        let is_five = matches!(k, TILE_5M | TILE_5P | TILE_5S);
        if is_dora {
            prob *= 1.18;
            reasons.push("Dora tile".to_string());
        } else if ctx.rules.akadora && is_five && tile_ryanmen_slots > 0.0 {
            prob *= 1.05;
        }

        // Flush bias modulation for open flush threats
        if let Some(fb) = threat.flush_bias {
            let strength = (fb.strength_pct as f64) / 100.0;
            if suit == fb.suit as usize {
                // Target suit of a flush carries concentrated wait mass (~1.75x when strong)
                prob *= 1.0 + 0.75 * strength;
                reasons.push("Flush target suit".to_string());
            } else {
                // Off-suit tile against a confirmed flush is nearly safe
                prob *= (1.0 - 0.80 * strength).max(0.10);
                reasons.push("Off-suit vs. flush".to_string());
            }
        }

        (prob.clamp(0.0, 0.55), reasons)
    }
}

/// Evaluates Push vs. Fold (`Betaori`) across all candidate discards using `model`.
///
/// Accounting (both push EV and fold EV are evaluated on the same zero-baseline round-EV scale):
/// - `net_push_ev(d) = offense_ev(d) - immediate_loss(d) - future_push_loss(d) - passive_loss_if_no_win(d)`
/// - `best_fold_ev = -immediate_loss(d_safe) - passive_loss_on_fold`
///
/// Both sides include expected opponent Tsumo payment shares and exhaustive-draw noten penalties
/// when you do not win, so `ev_diff = best_push_ev - best_fold_ev` is exact marginal EV.
pub fn evaluate_push_fold<M: SafetyModel>(
    model: &M,
    candidates: &[PushCandidateInput],
    ctx: &TableSafetyContext<'_>,
) -> PushFoldResult {
    let threats: Vec<OpponentThreat> = ctx
        .opponents
        .iter()
        .map(|opp| model.assess_opponent_threat(opp, ctx))
        .collect();

    let turns_left = (ctx.rules.effective_max_turns().saturating_sub(ctx.turn)) as f64;

    // Estimate passive loss when folding (noten penalty + opponent Tsumo share we pay if they Tsumo).
    // Uses published Houou ~50% Riichi win rate (~45% Tsumo share => ~22.5% opponent Tsumo rate),
    // scaled by remaining turn fraction and each threat's tenpai_prob.
    let turn_frac = (turns_left / 10.0).clamp(0.10, 1.0);
    let mut opp_tsumo_loss_on_fold = 0.0f64;
    let mut active_threat_prob_sum = 0.0f64;
    for th in &threats {
        if th.tenpai_prob <= 0.05 {
            continue;
        }
        active_threat_prob_sum += th.tenpai_prob;
        let opp_tsumo_prob = if th.is_riichi {
            0.225 * turn_frac
        } else {
            0.14 * th.tenpai_prob * turn_frac
        };
        // Exact Mahjong Tsumo payment share borne by us:
        // - If opponent is Dealer: all non-dealers pay 1/3 each (1/2 in 3P)
        // - If opponent is Non-Dealer: Dealer pays 1/2 (2/3 in 3P), other non-dealers pay 1/4 (1/3 in 3P)
        let my_share = if ctx.rules.sanma {
            if th.is_dealer {
                0.5
            } else if ctx.self_is_dealer {
                2.0 / 3.0
            } else {
                1.0 / 3.0
            }
        } else if th.is_dealer {
            1.0 / 3.0
        } else if ctx.self_is_dealer {
            0.5
        } else {
            0.25
        };
        opp_tsumo_loss_on_fold += opp_tsumo_prob * th.expected_win_cost * my_share;
    }

    // Expected noten bappu penalty on exhaustive draw (~15% draw rate * ~1500 pts when threat is tenpai)
    let noten_penalty = if active_threat_prob_sum > 0.25 {
        let p_draw = (0.16 * (1.0 - 0.35 * turn_frac)).clamp(0.05, 0.30);
        p_draw * 1_500.0 * active_threat_prob_sum.min(1.0)
    } else {
        0.0
    };
    let passive_loss_on_fold = opp_tsumo_loss_on_fold + noten_penalty;

    // Average cost of pushing one future dangerous tile against active threats (used for shanten >= 1)
    let avg_future_tile_loss: f64 = threats
        .iter()
        .map(|th| {
            let typical_tile_risk = if th.is_riichi { 0.085 } else { 0.060 };
            th.tenpai_prob * typical_tile_risk * th.expected_win_cost
        })
        .sum();

    let mut evals: Vec<PushDiscardEval> = Vec::with_capacity(candidates.len());
    for cand in candidates {
        let safety = model.evaluate_tile_safety(cand.discard_kind, ctx);
        let immediate_loss = safety.expected_loss;

        // Expected future pushes required when pushing a non-tenpai hand:
        // - Tenpai (0-shanten): 0 future non-tenpai pushes (already tenpai; Riichi/Dama tsumogiri risk
        //   is proportional to remaining non-win turns, ~0.85x avg tile loss over remaining turns).
        // - 1-shanten: ~2.0 future pushes needed before reaching tenpai & winning.
        // - 2-shanten: ~3.5 future pushes needed.
        // - 3+ shanten: ~4.5 future pushes needed.
        let future_push_factor = match cand.shanten_after {
            s if s <= 0 => 0.75 * turn_frac * (1.0 - cand.win_prob).clamp(0.0, 1.0),
            1 => 2.0 * turn_frac,
            2 => 3.5 * turn_frac,
            _ => 4.5 * turn_frac,
        };
        let future_push_loss = avg_future_tile_loss * future_push_factor;

        // When pushing, we avoid passive opponent-Tsumo & noten losses whenever we win (`1 - win_prob`),
        // and even at 0-shanten if we draw out we collect tenpai bappu instead of paying noten!
        let push_noten_adj = if cand.shanten_after <= 0 {
            0.0 // Tenpai collects bappu rather than paying noten
        } else {
            noten_penalty * (1.0 - cand.win_prob).clamp(0.0, 1.0)
        };
        let push_passive_loss =
            opp_tsumo_loss_on_fold * (1.0 - cand.win_prob).clamp(0.0, 1.0) + push_noten_adj;

        let net_push_ev = cand.offense_ev - immediate_loss - future_push_loss - push_passive_loss;

        evals.push(PushDiscardEval {
            discard_kind: cand.discard_kind,
            shanten_after: cand.shanten_after,
            offense_ev: cand.offense_ev,
            immediate_deal_in_prob: safety.deal_in_prob,
            immediate_loss,
            future_push_loss,
            net_push_ev,
            safety,
        });
    }

    // Best Push candidate (highest `net_push_ev`)
    let best_push = evals.iter().max_by(|a, b| {
        a.net_push_ev
            .partial_cmp(&b.net_push_ev)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // Best Fold (Betaori) candidate: lowest `immediate_loss`, tie-breaking by lowest `deal_in_prob`
    // and then higher `offense_ev` (keep flexible hand if tied on safety).
    let best_fold = evals.iter().min_by(|a, b| {
        a.immediate_loss
            .partial_cmp(&b.immediate_loss)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.immediate_deal_in_prob
                    .partial_cmp(&b.immediate_deal_in_prob)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                b.offense_ev
                    .partial_cmp(&a.offense_ev)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    let (best_push_discard, best_push_ev) = best_push
        .map(|p| (p.discard_kind, p.net_push_ev))
        .unwrap_or((0, 0.0));
    let (best_fold_discard, best_fold_ev) = best_fold
        .map(|f| (f.discard_kind, -f.immediate_loss - passive_loss_on_fold))
        .unwrap_or((0, -passive_loss_on_fold));

    let ev_diff = best_push_ev - best_fold_ev;
    let verdict = if ev_diff > 150.0 {
        PushFoldVerdict::Push
    } else if ev_diff < -150.0 {
        PushFoldVerdict::Fold
    } else {
        PushFoldVerdict::Borderline
    };

    PushFoldResult {
        verdict,
        best_push_discard,
        best_push_ev,
        best_fold_discard,
        best_fold_ev,
        ev_diff,
        threats,
        candidates: evals,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::meld::CallFrom;
    use crate::rules::Wind;
    use crate::tile::{TILE_1M, TILE_5M, TILE_9M, TILE_EAST, TILE_NORTH, TILE_WHITE};

    fn make_riichi_opponent(
        seat: u8,
        is_dealer: bool,
        river_kinds: &[u8],
        post_riichi_passed_mask: u64,
    ) -> OpponentPublicState {
        let len = river_kinds.len();
        OpponentPublicState {
            seat,
            is_dealer,
            is_riichi: true,
            riichi_turn: Some(len.max(1) as u8),
            river: river_kinds
                .iter()
                .enumerate()
                .map(|(i, &k)| RiverDiscard {
                    kind: k,
                    is_red: false,
                    is_tedashi: true,
                    is_riichi_decl: i + 1 == len,
                })
                .collect(),
            post_riichi_passed_mask,
            melds: Vec::new(),
        }
    }

    #[test]
    fn test_genbutsu_dead_honor_and_kabe_ordering() {
        let rules = Rules::mahjong_soul();
        let model = HououBayesianSafetyModel;
        // Opponent declared Riichi after discarding 4m (3), 1p (9), 7p (15), 2s (19), 5s (22), 8s (25)
        // Post-Riichi passed tile: 9s (26)
        let opp = make_riichi_opponent(1, false, &[3, 9, 15, 19, 22, 25], 1u64 << 26);

        let mut vis = [0u8; NUM_TILES];
        let mut table_vis = [0u8; NUM_TILES];
        for &k in &[3usize, 9, 15, 19, 22, 25, 26] {
            vis[k] = 1;
            table_vis[k] = 1;
        }
        // Make 2m (1) a 4th-tile kabe (all 4 visible) -> 1m (0) is no-chance!
        vis[1] = 4;
        table_vis[1] = 4;
        // Make North (30) a dead honor (3 on table + 1 in hand = 4)
        vis[TILE_NORTH] = 4;
        table_vis[TILE_NORTH] = 3;
        // Make White dragon (31) live shonpai (0 on table, 1 in hand)
        vis[TILE_WHITE] = 1;
        table_vis[TILE_WHITE] = 0;

        let ctx = TableSafetyContext {
            turn: 9,
            self_is_dealer: false,
            visible_counts: vis,
            table_visible_counts: table_vis,
            dora_indicators: &[0], // dora = 2m
            opponents: &[opp],
            rules: &rules,
        };

        // 1. Genbutsu in river (4m = 3) and post-Riichi passed tile (9s = 26) -> exact 0%
        let s_gen_river = model.evaluate_tile_safety(3, &ctx);
        assert_eq!(s_gen_river.deal_in_prob, 0.0);
        assert_eq!(s_gen_river.category, SafetyCategory::AbsoluteSafe);

        let s_gen_post = model.evaluate_tile_safety(26, &ctx);
        assert_eq!(s_gen_post.deal_in_prob, 0.0);
        assert_eq!(s_gen_post.category, SafetyCategory::AbsoluteSafe);

        // 2. Dead honor (all 4 copies visible) -> exact 0%
        let s_dead_hon = model.evaluate_tile_safety(TILE_NORTH as u8, &ctx);
        assert_eq!(s_dead_hon.deal_in_prob, 0.0);

        // 3. Double-suji 4p (12, since BOTH 1p=9 and 7p=15 are passed) is much safer than musuji 5m (4)
        let s_double_suji = model.evaluate_tile_safety(12, &ctx); // 4p
        let s_musuji_5m = model.evaluate_tile_safety(TILE_5M as u8, &ctx); // 5m (neither 2m nor 8m passed, wait 2m is kabe!)
        let s_musuji_5p = model.evaluate_tile_safety(13, &ctx); // 5p (neither 2p nor 8p passed)
        assert!(
            s_double_suji.deal_in_prob < 0.04,
            "Double suji 4p should be < 4%, got {:.4}",
            s_double_suji.deal_in_prob
        );
        assert!(
            s_double_suji.deal_in_prob < s_musuji_5p.deal_in_prob,
            "Double suji 4p ({:.4}) must be safer than musuji 5p ({:.4})",
            s_double_suji.deal_in_prob,
            s_musuji_5p.deal_in_prob
        );

        // 4. 4th-tile kabe 1m (0, blocked by 4x 2m AND suji to 4m) is safer than musuji 9m (8)
        let s_kabe_1m = model.evaluate_tile_safety(TILE_1M as u8, &ctx);
        let s_musuji_9m = model.evaluate_tile_safety(TILE_9M as u8, &ctx);
        assert!(
            s_kabe_1m.deal_in_prob < s_musuji_9m.deal_in_prob,
            "Kabe+suji 1m ({:.4}) must be safer than musuji 9m ({:.4})",
            s_kabe_1m.deal_in_prob,
            s_musuji_9m.deal_in_prob
        );

        // 5. Live value honor (White dragon shonpai) is riskier than double-suji 4p
        let s_live_haku = model.evaluate_tile_safety(TILE_WHITE as u8, &ctx);
        assert!(
            s_live_haku.deal_in_prob > s_double_suji.deal_in_prob,
            "Live shonpai Haku ({:.4}) must be riskier than double-suji 4p ({:.4})",
            s_live_haku.deal_in_prob,
            s_double_suji.deal_in_prob
        );

        // Verify 5m with 2m kabe still has 5-8m live so it sits between double-suji and double-musuji 5p
        assert!(s_musuji_5m.deal_in_prob > s_double_suji.deal_in_prob);
    }

    #[test]
    fn test_remaining_suji_renormalization_increases_musuji_danger() {
        let rules = Rules::mahjong_soul();
        let model = HououBayesianSafetyModel;

        // Early Riichi: only 2 suji passed (16 live suji remaining)
        let early_opp = make_riichi_opponent(1, false, &[0, 9], 0);
        let early_ctx = TableSafetyContext {
            turn: 5,
            self_is_dealer: false,
            visible_counts: [0u8; NUM_TILES],
            table_visible_counts: [0u8; NUM_TILES],
            dora_indicators: &[27],
            opponents: &[early_opp],
            rules: &rules,
        };

        // Late Riichi: 12 suji passed (only 6 live suji remaining; 5m = 4 still unpassed)
        let late_opp = make_riichi_opponent(
            1,
            false,
            &[0, 2, 8, 9, 10, 11, 12, 13, 14, 18, 19, 20],
            (1u64 << 21) | (1u64 << 22) | (1u64 << 23),
        );
        let late_ctx = TableSafetyContext {
            turn: 14,
            self_is_dealer: false,
            visible_counts: [0u8; NUM_TILES],
            table_visible_counts: [0u8; NUM_TILES],
            dora_indicators: &[27],
            opponents: &[late_opp],
            rules: &rules,
        };

        let p_early = model
            .evaluate_tile_safety(TILE_5M as u8, &early_ctx)
            .deal_in_prob;
        let p_late = model
            .evaluate_tile_safety(TILE_5M as u8, &late_ctx)
            .deal_in_prob;
        assert!(
            p_late > p_early * 1.5,
            "Late-game musuji 5m with few live suji ({:.4}) must be far more dangerous than early musuji 5m ({:.4})",
            p_late,
            p_early
        );
    }

    #[test]
    fn test_push_fold_verdicts_cheap_2shanten_folds_vs_mangan_tenpai_pushes() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South;
        let model = HououBayesianSafetyModel;

        // Facing a Dealer Riichi with 4m (3) as genbutsu and 5p (13) as double-musuji
        let dealer_riichi = make_riichi_opponent(0, true, &[3, 18, 26], 0);
        let ctx = TableSafetyContext {
            turn: 10,
            self_is_dealer: false,
            visible_counts: [0u8; NUM_TILES],
            table_visible_counts: [0u8; NUM_TILES],
            dora_indicators: &[12], // 5p is dora!
            opponents: &[dealer_riichi],
            rules: &rules,
        };

        // Scenario A: Cheap 2-shanten hand (offense EV ~350 pts) with genbutsu 4m vs musuji dora 5p -> MUST FOLD
        let cheap_res = evaluate_push_fold(
            &model,
            &[
                PushCandidateInput {
                    discard_kind: 13, // push musuji dora 5p
                    shanten_after: 2,
                    offense_ev: 350.0,
                    win_prob: 0.08,
                },
                PushCandidateInput {
                    discard_kind: 3, // fold genbutsu 4m
                    shanten_after: 3,
                    offense_ev: 80.0,
                    win_prob: 0.02,
                },
            ],
            &ctx,
        );
        assert_eq!(
            cheap_res.verdict,
            PushFoldVerdict::Fold,
            "Cheap 2-shanten hand vs Dealer Riichi must Fold (ev_diff={:.1})",
            cheap_res.ev_diff
        );
        assert_eq!(cheap_res.best_fold_discard, 3);

        // Scenario B: Mangan ryanmen Tenpai (offense EV ~4200 pts, 52% win) pushing normal musuji 2p (10) -> MUST PUSH
        let mangan_res = evaluate_push_fold(
            &model,
            &[
                PushCandidateInput {
                    discard_kind: 10, // push 2p into Mangan tenpai
                    shanten_after: 0,
                    offense_ev: 4_200.0,
                    win_prob: 0.52,
                },
                PushCandidateInput {
                    discard_kind: 3, // break tenpai to fold genbutsu 4m
                    shanten_after: 1,
                    offense_ev: 200.0,
                    win_prob: 0.04,
                },
            ],
            &ctx,
        );
        assert_eq!(
            mangan_res.verdict,
            PushFoldVerdict::Push,
            "Mangan ryanmen Tenpai vs Dealer Riichi must Push (ev_diff={:.1})",
            mangan_res.ev_diff
        );
        assert_eq!(mangan_res.best_push_discard, 10);
    }

    #[test]
    fn test_open_flush_opponent_boosts_target_suit_and_lowers_off_suit() {
        let rules = Rules::mahjong_soul();
        let model = HououBayesianSafetyModel;

        // Open opponent showing 2 Manzu melds + East Pon, dumping Pinzu & Souzu in river -> Manzu Honitsu!
        let flush_opp = OpponentPublicState {
            seat: 2,
            is_dealer: false,
            is_riichi: false,
            riichi_turn: None,
            river: [9u8, 12, 16, 19, 23, 25]
                .iter()
                .map(|&k| RiverDiscard {
                    kind: k,
                    is_red: false,
                    is_tedashi: true,
                    is_riichi_decl: false,
                })
                .collect(),
            post_riichi_passed_mask: 0,
            melds: vec![
                CalledMeld::Pon {
                    tile: TILE_EAST as u8,
                    from: CallFrom::Kamicha,
                    red_count: 0,
                },
                CalledMeld::Pon {
                    tile: 1, // 2m
                    from: CallFrom::Toimen,
                    red_count: 0,
                },
                CalledMeld::Pon {
                    tile: 7, // 8m
                    from: CallFrom::Shimocha,
                    red_count: 0,
                },
            ],
        };

        let ctx = TableSafetyContext {
            turn: 9,
            self_is_dealer: false,
            visible_counts: [0u8; NUM_TILES],
            table_visible_counts: [0u8; NUM_TILES],
            dora_indicators: &[0],
            opponents: &[flush_opp],
            rules: &rules,
        };

        let threat = model.assess_opponent_threat(&ctx.opponents[0], &ctx);
        assert!(threat.flush_bias.is_some(), "Must detect Manzu Honitsu");
        assert_eq!(threat.flush_bias.unwrap().suit, 0);
        assert!(
            threat.tenpai_prob > 0.85,
            "3-call open opponent at turn 9 must have >85% tenpai prob, got {:.3}",
            threat.tenpai_prob
        );
        assert!(
            threat.expected_win_cost >= 7_000.0,
            "Honitsu flush threat must be priced near Mangan, got {:.0}",
            threat.expected_win_cost
        );

        let s_man = model.evaluate_tile_safety(TILE_5M as u8, &ctx); // 5m (target suit)
        let s_pin = model.evaluate_tile_safety(13, &ctx); // 5p (off-suit)
        assert!(
            s_man.deal_in_prob > s_pin.deal_in_prob * 3.0,
            "Flush suit 5m ({:.4}) must be vastly more dangerous than off-suit 5p ({:.4})",
            s_man.deal_in_prob,
            s_pin.deal_in_prob
        );
    }

    #[test]
    fn test_early_sotogawa_reduces_deal_in_and_respects_turn_decay_and_early_5_exception() {
        let rules = Rules::mahjong_soul();
        let model = HououBayesianSafetyModel;
        // Opponent 1 river:
        // T1: 4m (3) -> low sotogawa for 1m/2m/3m (1m also suji!)
        // T2: 6s (23) -> high sotogawa for 7s/8s/9s (9s also suji!)
        // T3: East (27)
        // T4: South (28)
        // T5: 3p (11) -> late-row-1 sotogawa for 1p/2p (weaker than T1/T2, both musuji!)
        // T6: West (29)
        // T7: North (30)
        // T8 (Riichi decl): 7m (6) -> row-2 + Riichi decl MUST NOT trigger sotogawa for 8m/9m
        let opp = make_riichi_opponent(1, false, &[3, 23, 27, 28, 11, 29, 30, 6], 0);
        let mut vis = [0u8; NUM_TILES];
        for d in &opp.river {
            vis[d.kind as usize] = 1;
        }
        let ctx = TableSafetyContext {
            turn: 9,
            self_is_dealer: false,
            visible_counts: vis,
            table_visible_counts: vis,
            dora_indicators: &[31], // White -> Green dora (neutral for suits)
            opponents: &[opp],
            rules: &rules,
        };

        let s_2m = model.evaluate_tile_safety(1, &ctx); // Musuji + T1 4m sotogawa (strong)
        let s_2p = model.evaluate_tile_safety(10, &ctx); // Musuji + T5 3p sotogawa (mid)
        let s_2s = model.evaluate_tile_safety(19, &ctx); // Raw musuji 2s (no sotogawa)
        let s_8s = model.evaluate_tile_safety(25, &ctx); // Musuji + T2 6s high-side sotogawa (strong)
        let s_8m = model.evaluate_tile_safety(7, &ctx); // Outside T8 Riichi-decl 7m (NO sotogawa)
        let s_1m = model.evaluate_tile_safety(0, &ctx); // Suji + T1 4m sotogawa
        let s_4m = model.evaluate_tile_safety(3, &ctx); // Genbutsu

        assert_eq!(s_4m.deal_in_prob, 0.0);
        assert!(
            s_2m.reasons.iter().any(|r| r.contains("Early Sotogawa")),
            "2m outside T1 4m must carry Early Sotogawa reason: {:?}",
            s_2m.reasons
        );
        assert!(
            s_8s.reasons.iter().any(|r| r.contains("Early Sotogawa")),
            "8s outside T2 6s must carry Early Sotogawa reason: {:?}",
            s_8s.reasons
        );
        assert!(
            !s_8m.reasons.iter().any(|r| r.contains("Sotogawa")),
            "8m outside T8 Riichi declaration 7m must NOT trigger Sotogawa: {:?}",
            s_8m.reasons
        );
        // Monotonic ladder: Genbutsu < Suji+Sotogawa 1m < T1 Sotogawa 2m < T5 Sotogawa 2p < Raw Musuji 2s
        assert!(
            s_4m.deal_in_prob < s_1m.deal_in_prob
                && s_1m.deal_in_prob < s_2m.deal_in_prob
                && s_2m.deal_in_prob < s_2p.deal_in_prob
                && s_2p.deal_in_prob < s_2s.deal_in_prob,
            "Safety ladder violated: gen={:.4}, 1m={:.4}, 2m={:.4}, 2p={:.4}, 2s={:.4}",
            s_4m.deal_in_prob,
            s_1m.deal_in_prob,
            s_2m.deal_in_prob,
            s_2p.deal_in_prob,
            s_2s.deal_in_prob
        );
        // High-side symmetry: T2 6s sotogawa 8s strictly safer than raw musuji 8m
        assert!(
            s_8s.deal_in_prob < s_8m.deal_in_prob,
            "High-side sotogawa 8s ({:.4}) must be safer than non-sotogawa 8m ({:.4})",
            s_8s.deal_in_prob,
            s_8m.deal_in_prob
        );

        // Opponent 2: Early 5p (T1) MUST NOT trigger Sotogawa for 1p or 9p (Chanta/ura-suji exception)
        let opp_early5 = make_riichi_opponent(2, false, &[13, 27, 28, 29, 30, 32], 0);
        let ctx_early5 = TableSafetyContext {
            turn: 7,
            self_is_dealer: false,
            visible_counts: [0u8; NUM_TILES],
            table_visible_counts: [0u8; NUM_TILES],
            dora_indicators: &[31],
            opponents: &[opp_early5],
            rules: &rules,
        };
        let s_1p_e5 = model.evaluate_tile_safety(9, &ctx_early5);
        let s_9p_e5 = model.evaluate_tile_safety(17, &ctx_early5);
        assert!(
            !s_1p_e5.reasons.iter().any(|r| r.contains("Sotogawa"))
                && !s_9p_e5.reasons.iter().any(|r| r.contains("Sotogawa")),
            "Early 5p must NOT trigger Sotogawa on 1p/9p: 1p={:?}, 9p={:?}",
            s_1p_e5.reasons,
            s_9p_e5.reasons
        );
    }
}
