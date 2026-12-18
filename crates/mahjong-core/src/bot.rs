//! Pluggable 4-player Riichi Mahjong bot policies (`FastBot`, `HououAnalyticalBot`) and
//! deterministic 4-player round/match simulation runners.
//!
//! Architecture & invariants:
//! - Every bot implements [`BotPolicy`] and receives ONLY public table state + its own seat's
//!   closed hand via [`RoundState`] (strict information hiding: opponents' hidden hands and
//!   unseen wall tiles are never inspected).
//! - Every action returned by a bot is guaranteed to belong to `legal_turn_actions` or
//!   `legal_call_actions` (validated by `RoundState::apply_turn_action` / `resolve_calls`).
//! - [`HououAnalyticalBot`] delegates offense, Riichi judgment, Riichi Okuri-kan, open-hand
//!   continuation, and Chii/Pon/Daiminkan call judgment directly to Phase 1's analytical EV
//!   solvers (`ev/analyze.rs`, `ev/dama_dp.rs`, `ev/open.rs`) and delegates defense/folding
//!   directly to Phase 2's [`HououBayesianSafetyModel`] and [`evaluate_push_fold`] (`safety.rs`).
//! - [`FastBot`] provides a sub-millisecond ukeire + Bayesian-safety policy for fast 500+ round
//!   fuzzing, soak tests, and casual table opponents.

use crate::ev::{
    analyze_discards_full, evaluate_call_decision, evaluate_open_hand,
    evaluate_riichi_ankan_decision, evaluate_riichi_decision_full, CallEvalOptions, EvModel,
    EvOptions,
};
use crate::game4p::{
    build_safety_context, CallAction, MatchLength, MatchState, RoundOutcome, RoundPhase,
    RoundState, TurnAction, Wall136,
};
use crate::meld::{CallFrom, CalledMeld};
use crate::rules::{Rules, Wind};
use crate::safety::{
    evaluate_push_fold, HououBayesianSafetyModel, PushCandidateInput, PushFoldVerdict, SafetyModel,
};
use crate::shanten::{shanten_with_melds, ukeire_with_melds};
use crate::tile::{
    indicator_to_dora_for, is_dragon, is_honor, is_terminal_or_honor, tile_rank, tile_suit,
    HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER,
};
use serde::{Deserialize, Serialize};

/// Selector for built-in 4P bot implementations (serializable for WASM & UI presets).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotKind {
    /// Sub-millisecond ukeire + Bayesian safety heuristic bot (casual / high-throughput fuzzing).
    Fast,
    /// Analytical Houou EV + Open-EV + Bayesian Push/Fold bot (default strong 4P opponent).
    HououAnalytical,
}

/// Configuration knobs for [`HououAnalyticalBot`] DP search budgets.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct BotConfig {
    /// Maximum DP states for closed-hand discard analysis (`analyze_discards_full`).
    pub max_dp_states: usize,
    /// Maximum DP states for open-hand & call evaluation (`evaluate_open_hand` / `evaluate_call_decision`).
    pub max_open_states: usize,
    /// Maximum shanten at which full EV DP runs (higher shanten uses fast ukeire + tile-value).
    pub max_ev_shanten: i8,
}

impl Default for BotConfig {
    fn default() -> Self {
        Self {
            max_dp_states: 4_000,
            max_open_states: 3_000,
            max_ev_shanten: 2,
        }
    }
}

impl BotConfig {
    /// Deeper budget for interactive live 4P table play (~5–15 ms per analytical turn).
    pub fn strong() -> Self {
        Self {
            max_dp_states: 12_000,
            max_open_states: 8_000,
            max_ev_shanten: 2,
        }
    }
}

/// Pluggable 4-player decision policy interface (supports analytical, heuristic, or future ONNX bots).
pub trait BotPolicy {
    /// Human-readable bot identifier.
    fn name(&self) -> &'static str;

    /// Chooses a legal [`TurnAction`] for `seat` when `state.phase == AwaitingTurnAction { seat, .. }`.
    fn choose_turn_action(&mut self, state: &RoundState, seat: u8) -> TurnAction;

    /// Chooses a legal [`CallAction`] for `seat` when `state.phase == AwaitingCalls { .. }`.
    fn choose_call_action(&mut self, state: &RoundState, seat: u8) -> CallAction;
}

/// Fast `< 0.1 ms`/turn ukeire + tile-value + Bayesian-safety folding bot.
#[derive(Debug, Clone, Default)]
pub struct FastBot {
    safety: HououBayesianSafetyModel,
}

impl FastBot {
    pub fn new() -> Self {
        Self {
            safety: HououBayesianSafetyModel,
        }
    }
}

impl BotPolicy for FastBot {
    fn name(&self) -> &'static str {
        "FastBot"
    }

    fn choose_turn_action(&mut self, state: &RoundState, seat: u8) -> TurnAction {
        let legal = state.legal_turn_actions(seat);
        if legal.is_empty() {
            return TurnAction::Discard {
                tile: Tile::normal(0),
                declare_riichi: false,
            };
        }

        // 1. Always take Tsumo!
        if legal.contains(&TurnAction::Tsumo) {
            return TurnAction::Tsumo;
        }

        let st = &state.seats[seat as usize];
        let locked = st.melds.len() as u8;
        let cur_sh = shanten_with_melds(&st.hand.counts, locked);

        // 2. Kyuushu Kyuuhai on very weak hands (shanten >= 4)
        if cur_sh >= 4 && legal.contains(&TurnAction::KyuushuKyuuhai) {
            return TurnAction::KyuushuKyuuhai;
        }

        // 3. Under Riichi: extract drawn Kita in 3P when safe, otherwise tsumogiri
        if st.is_riichi() {
            if legal.contains(&TurnAction::Kita) {
                let opps = state.opponent_public_states(seat);
                if !state.rules.sanma_kita_chankan || !opps.iter().any(|o| o.is_riichi) {
                    return TurnAction::Kita;
                }
            }
            for &act in &legal {
                if matches!(act, TurnAction::Discard { .. }) {
                    return act;
                }
            }
            return legal[0];
        }

        let rules = state.rules_for_seat(seat);
        let dora_inds = state.wall.dora_indicators();
        let opps = state.opponent_public_states(seat);
        let safety_ctx = build_safety_context(state, seat, &opps, &dora_inds, &rules);
        let any_opp_riichi = opps.iter().any(|o| o.is_riichi);
        let high_open_threat = opps.iter().any(|o| {
            o.melds.iter().filter(|m| m.is_open()).count() >= 2 && state.current_turn() >= 9
        });

        // 3.5. 3P Kita extraction when no opponent Riichi threatens Chankan
        if legal.contains(&TurnAction::Kita) && (!any_opp_riichi || !rules.sanma_kita_chankan) {
            return TurnAction::Kita;
        }

        // 4. Fold cleanly against active Riichi/high-open threat when far from tenpai
        let should_fold = (any_opp_riichi
            && (cur_sh >= 2 || (cur_sh == 1 && state.current_turn() >= 11)))
            || (high_open_threat && cur_sh >= 3);

        if should_fold {
            if let Some(safe_act) = pick_safest_discard(&legal, &self.safety, &safety_ctx) {
                return safe_act;
            }
        }

        // 5. Pick highest ukeire / lowest shanten discard (preferring non-dora / non-red / lower danger)
        let (vis_with_hand, _, _) = state.visibility_for_seat(seat);
        let best_disc = pick_fast_offensive_discard(
            st,
            &legal,
            &vis_with_hand,
            &dora_inds,
            &rules,
            any_opp_riichi.then_some((&self.safety, &safety_ctx)),
        );

        // 6. If the chosen discard enters closed tenpai with live waits, declare Riichi when legal
        if let TurnAction::Discard { tile, .. } = best_disc {
            let riichi_variant = TurnAction::Discard {
                tile,
                declare_riichi: true,
            };
            if legal.contains(&riichi_variant) {
                let mut h13 = st.hand;
                let _ = h13.remove_tile(tile);
                let wall = remaining_wall_from_visible(&vis_with_hand, rules.sanma);
                let uk = ukeire_with_melds(&h13.counts, &wall, locked);
                if uk.total_count >= 2 {
                    return riichi_variant;
                }
            }
        }

        best_disc
    }

    fn choose_call_action(&mut self, state: &RoundState, seat: u8) -> CallAction {
        let legal = state.legal_call_actions(seat);
        if legal.contains(&CallAction::Ron) {
            return CallAction::Ron;
        }
        if legal.len() <= 1 {
            return CallAction::Pass;
        }

        let st = &state.seats[seat as usize];
        let opps = state.opponent_public_states(seat);
        // Never open into an active opponent Riichi unless reaching tenpai immediately
        let any_opp_riichi = opps.iter().any(|o| o.is_riichi);
        let rules = state.rules_for_seat(seat);
        let dora_inds = state.wall.dora_indicators();
        let (vis_with_hand, _, _) = state.visibility_for_seat(seat);
        let wall = remaining_wall_from_visible(&vis_with_hand, rules.sanma);

        let cur_locked = st.melds.len() as u8;
        let cur_sh = shanten_with_melds(&st.hand.counts, cur_locked);
        if cur_sh > 2 {
            return CallAction::Pass;
        }
        if any_opp_riichi && cur_sh > 1 {
            return CallAction::Pass;
        }

        let offered_tile = match state.phase {
            RoundPhase::AwaitingCalls { tile, .. } => tile,
            _ => return CallAction::Pass,
        };

        let mut best_call = CallAction::Pass;
        let mut best_score = 0i32;

        for &act in &legal {
            let meld = match act {
                CallAction::Pon { meld } | CallAction::Chi { meld } => meld,
                // FastBot avoids speculative Daiminkan (gives away Kandora & loses closed flexibility)
                _ => continue,
            };
            let mut next_hand = st.hand;
            remove_meld_hand_tiles(&mut next_hand, meld, offered_tile);
            let mut next_melds = st.melds.clone();
            next_melds.push(meld);
            let next_locked = next_melds.len() as u8;
            let forbid = meld.kuikae_forbidden_mask(rules.kuikae_allowed);

            // Evaluate best post-call discard
            let mut best_after_sh = 8i8;
            let mut best_after_uk = 0u8;
            for k in 0..NUM_TILES {
                if next_hand.counts[k] == 0 || (forbid & (1u64 << k)) != 0 {
                    continue;
                }
                let mut h_after = next_hand;
                let _ = h_after.remove_tile(Tile::normal(k as u8));
                let sh = shanten_with_melds(&h_after.counts, next_locked);
                if sh < best_after_sh {
                    best_after_sh = sh;
                    best_after_uk =
                        ukeire_with_melds(&h_after.counts, &wall, next_locked).total_count;
                } else if sh == best_after_sh {
                    let uk = ukeire_with_melds(&h_after.counts, &wall, next_locked).total_count;
                    if uk > best_after_uk {
                        best_after_uk = uk;
                    }
                }
            }

            // Require strict shanten improvement (or tenpai entry) AND plausible open yaku
            if best_after_sh >= cur_sh {
                continue;
            }
            if any_opp_riichi && best_after_sh > 0 {
                continue;
            }
            if !has_plausible_open_yaku(&next_hand, &next_melds, &rules) {
                continue;
            }

            // Prefer Yakuhai Pon, Tanyao/Flush tenpai entries, and higher post-call ukeire
            let dora_bonus =
                (count_hand_dora(&next_hand, &next_melds, &dora_inds, &rules) as i32) * 15;
            let tenpai_bonus = if best_after_sh == 0 { 60 } else { 0 };
            let yakuhai_bonus = if is_yakuhai_meld(&meld, &rules) {
                45
            } else {
                0
            };
            let score = tenpai_bonus + yakuhai_bonus + dora_bonus + (best_after_uk as i32);
            if score > best_score {
                best_score = score;
                best_call = act;
            }
        }

        best_call
    }
}

/// Flagship Phase 3 solver-powered 4-player bot combining Phase 1 analytical EV / Open-EV
/// with Phase 2 Houou Bayesian Discard Safety & Push/Fold judgment.
#[derive(Debug, Clone)]
pub struct HououAnalyticalBot {
    pub config: BotConfig,
    safety: HououBayesianSafetyModel,
}

impl Default for HououAnalyticalBot {
    fn default() -> Self {
        Self::new(BotConfig::default())
    }
}

impl HououAnalyticalBot {
    pub fn new(config: BotConfig) -> Self {
        Self {
            config,
            safety: HououBayesianSafetyModel,
        }
    }

    fn ev_options_for(&self, _rules: &Rules) -> EvOptions {
        EvOptions {
            ev_model: EvModel::Realistic4p,
            max_ev_shanten: self.config.max_ev_shanten,
            max_cache_states: self.config.max_dp_states,
            evaluate_backtrack_at_root: false,
            compute_open_ev: false,
            ..EvOptions::default()
        }
    }

    fn call_options(&self) -> CallEvalOptions {
        CallEvalOptions {
            max_open_shanten: self.config.max_ev_shanten,
            max_open_states: self.config.max_open_states,
            defense_penalty_override: None,
        }
    }
}

impl BotPolicy for HououAnalyticalBot {
    fn name(&self) -> &'static str {
        "HououAnalyticalBot"
    }

    fn choose_turn_action(&mut self, state: &RoundState, seat: u8) -> TurnAction {
        let legal = state.legal_turn_actions(seat);
        if legal.is_empty() {
            return TurnAction::Discard {
                tile: Tile::normal(0),
                declare_riichi: false,
            };
        }

        // 1. Always take Tsumo!
        if legal.contains(&TurnAction::Tsumo) {
            return TurnAction::Tsumo;
        }

        let st = &state.seats[seat as usize];
        let locked = st.melds.len() as u8;
        let cur_sh = shanten_with_melds(&st.hand.counts, locked);

        // 2. Kyuushu Kyuuhai on weak non-dealer hands (shanten >= 4) or hopeless dealer hands (>= 5)
        if legal.contains(&TurnAction::KyuushuKyuuhai)
            && (cur_sh >= 5 || (cur_sh >= 4 && seat != state.dealer))
        {
            return TurnAction::KyuushuKyuuhai;
        }

        let rules = state.rules_for_seat(seat);
        let kita_dora = if rules.kita_enabled() {
            st.kita_dora()
        } else {
            0
        };
        let dora_inds = state.wall.dora_indicators();
        let (vis_outside, vis_aka) = state.visible_outside_own_hand_and_melds(seat);
        let discarded_mask = st.discarded_mask();
        let turn = state.current_turn();
        let ev_opts = state.build_table_ev_options(seat, self.ev_options_for(&rules));

        // 3. Under Riichi: extract drawn Kita in 3P when safe, consult `evaluate_riichi_ankan_decision`, else Tsumogiri
        if st.is_riichi() {
            if legal.contains(&TurnAction::Kita) {
                let opps = state.opponent_public_states(seat);
                if !rules.sanma_kita_chankan || !opps.iter().any(|o| o.is_riichi) {
                    return TurnAction::Kita;
                }
            }
            if let Some(drawn) = st.last_draw {
                let kan_act = TurnAction::Ankan { kind: drawn.kind };
                if legal.contains(&kan_act) {
                    let mut closed13 = st.hand;
                    if closed13.remove_tile(drawn).is_ok() {
                        let ankans: Vec<u8> = st
                            .melds
                            .iter()
                            .filter_map(|m| match *m {
                                CalledMeld::Ankan { tile, .. } => Some(tile),
                                _ => None,
                            })
                            .collect();
                        let res = evaluate_riichi_ankan_decision(
                            &closed13,
                            drawn.kind,
                            drawn.is_red,
                            &dora_inds,
                            &vis_outside,
                            vis_aka,
                            discarded_mask,
                            turn,
                            kita_dora,
                            &ankans,
                            st.is_double_riichi,
                            &rules,
                            &ev_opts,
                        );
                        if res.recommend_ankan {
                            return kan_act;
                        }
                    }
                }
            }
            for &act in &legal {
                if matches!(act, TurnAction::Discard { .. }) {
                    return act;
                }
            }
            return legal[0];
        }

        let opps = state.opponent_public_states(seat);
        let safety_ctx = build_safety_context(state, seat, &opps, &dora_inds, &rules);
        let threats: Vec<_> = opps
            .iter()
            .map(|o| self.safety.assess_opponent_threat(o, &safety_ctx))
            .collect();
        let has_active_threat = threats.iter().any(|t| t.is_riichi || t.tenpai_prob >= 0.45);

        let (vis_with_hand, _, _) = state.visibility_for_seat(seat);

        // 4. Closed hand (`!st.is_open()`) -> Phase 1 `analyze_discards_full` + Phase 2 `evaluate_push_fold`
        if !st.is_open() {
            let ankans: Vec<u8> = st
                .melds
                .iter()
                .filter_map(|m| match *m {
                    CalledMeld::Ankan { tile, .. } => Some(tile),
                    _ => None,
                })
                .collect();

            if cur_sh <= self.config.max_ev_shanten {
                let analysis = analyze_discards_full(
                    &st.hand,
                    &dora_inds,
                    &vis_outside,
                    vis_aka,
                    discarded_mask,
                    turn,
                    kita_dora,
                    &ankans,
                    &rules,
                    &ev_opts,
                    None,
                );

                // Check 3P Kita extraction when EV matches/beats best discard (and safe against Chankan)
                let best_disc_ev = analysis
                    .candidates
                    .first()
                    .map(|c| c.expected_score)
                    .unwrap_or(0.0);
                if legal.contains(&TurnAction::Kita)
                    && (!has_active_threat || !rules.sanma_kita_chankan)
                {
                    if let Some(ref kita_cand) = analysis.kita_candidate {
                        if kita_cand.ev_computed && kita_cand.expected_score >= best_disc_ev - 25.0
                        {
                            return TurnAction::Kita;
                        }
                    }
                }

                // Check closed Ankan if no opponent is threatening and EV strictly beats best discard
                if !has_active_threat {
                    if let Some(best_kan) = analysis.ankan_candidates.first() {
                        let act = TurnAction::Ankan {
                            kind: best_kan.tile.kind,
                        };
                        if best_kan.ev_computed
                            && best_kan.expected_score > best_disc_ev + 50.0
                            && legal.contains(&act)
                        {
                            return act;
                        }
                    }
                }

                // Integrate Phase 2 Push/Fold when any threat is active
                let chosen_tile = if has_active_threat {
                    let push_inputs: Vec<PushCandidateInput> = analysis
                        .candidates
                        .iter()
                        .filter(|c| {
                            legal.contains(&TurnAction::Discard {
                                tile: c.discard,
                                declare_riichi: false,
                            })
                        })
                        .map(|c| PushCandidateInput {
                            discard_kind: c.discard.kind,
                            shanten_after: c.shanten,
                            offense_ev: if c.ev_computed { c.expected_score } else { 0.0 },
                            win_prob: if c.ev_computed { c.win_prob } else { 0.0 },
                        })
                        .collect();

                    if !push_inputs.is_empty() {
                        let pf = evaluate_push_fold(&self.safety, &push_inputs, &safety_ctx);
                        let target_kind = match pf.verdict {
                            PushFoldVerdict::Fold => pf.best_fold_discard,
                            PushFoldVerdict::Push => pf.best_push_discard,
                            PushFoldVerdict::Borderline => {
                                if pf.ev_diff >= 0.0 {
                                    pf.best_push_discard
                                } else {
                                    pf.best_fold_discard
                                }
                            }
                        };
                        find_legal_discard_of_kind(&legal, target_kind)
                    } else {
                        None
                    }
                } else {
                    analysis.candidates.iter().find_map(|c| {
                        let act = TurnAction::Discard {
                            tile: c.discard,
                            declare_riichi: false,
                        };
                        legal.contains(&act).then_some(c.discard)
                    })
                };

                if let Some(tile) = chosen_tile {
                    // If chosen discard leaves closed tenpai and Riichi is legal, consult Phase 1 Riichi DP!
                    let riichi_act = TurnAction::Discard {
                        tile,
                        declare_riichi: true,
                    };
                    if legal.contains(&riichi_act) {
                        let mut h13 = st.hand;
                        let _ = h13.remove_tile(tile);
                        let riichi_res = evaluate_riichi_decision_full(
                            &h13,
                            &dora_inds,
                            &vis_outside,
                            vis_aka,
                            discarded_mask | (1u64 << tile.kind),
                            turn,
                            kita_dora,
                            &ankans,
                            &rules,
                            &ev_opts,
                        );
                        if riichi_res.recommend_riichi {
                            return riichi_act;
                        }
                    }
                    return TurnAction::Discard {
                        tile,
                        declare_riichi: false,
                    };
                }
            } else {
                // High shanten (>= 3): extract safe Kita in 3P, fold cleanly against threats, else fast discard
                if legal.contains(&TurnAction::Kita)
                    && (!has_active_threat || !rules.sanma_kita_chankan)
                {
                    return TurnAction::Kita;
                }
                if has_active_threat {
                    let any_riichi = threats.iter().any(|t| t.is_riichi);
                    if any_riichi || cur_sh >= 4 {
                        if let Some(safe) = pick_safest_discard(&legal, &self.safety, &safety_ctx) {
                            return safe;
                        }
                    }
                }
                return pick_fast_offensive_discard(
                    st,
                    &legal,
                    &vis_with_hand,
                    &dora_inds,
                    &rules,
                    has_active_threat.then_some((&self.safety, &safety_ctx)),
                );
            }
        }

        // 5. Open hand (`st.is_open()`) -> Phase 1 `evaluate_open_hand` + Phase 2 `evaluate_push_fold`
        if legal.contains(&TurnAction::Kita) && (!has_active_threat || !rules.sanma_kita_chankan) {
            return TurnAction::Kita;
        }
        let call_opts = self.call_options();
        let mut push_inputs: Vec<PushCandidateInput> = Vec::new();
        let mut best_open_tile: Option<Tile> = None;
        let mut best_open_ev = f64::NEG_INFINITY;
        let mut best_open_sh = 8i8;
        let mut best_open_uk = 0u8;
        let wall = remaining_wall_from_visible(&vis_with_hand, rules.sanma);

        // Deduplicate discards by (kind, is_red) from `legal`
        for &act in &legal {
            let tile = match act {
                TurnAction::Discard {
                    tile,
                    declare_riichi: false,
                } => tile,
                _ => continue,
            };
            let mut h_after = st.hand;
            let _ = h_after.remove_tile(tile);
            let sh_after = shanten_with_melds(&h_after.counts, locked);

            let (ev_val, wp_val) = if sh_after <= 1 {
                let mut vis_after = vis_outside;
                vis_after[tile.kind as usize] =
                    vis_after[tile.kind as usize].saturating_add(1).min(4);
                let vis_aka_after = vis_aka | tile.akadora_bit();
                let summary = evaluate_open_hand(
                    &h_after,
                    &st.melds,
                    &dora_inds,
                    &vis_after,
                    vis_aka_after,
                    discarded_mask | (1u64 << tile.kind),
                    turn,
                    kita_dora,
                    &rules,
                    &ev_opts,
                    &call_opts,
                    None,
                );
                if summary.ev_computed {
                    (summary.expected_score, summary.win_prob)
                } else {
                    (0.0, 0.0)
                }
            } else {
                (0.0, 0.0)
            };

            let uk = ukeire_with_melds(&h_after.counts, &wall, locked).total_count;
            push_inputs.push(PushCandidateInput {
                discard_kind: tile.kind,
                shanten_after: sh_after,
                offense_ev: ev_val,
                win_prob: wp_val,
            });

            let is_better = if sh_after <= 1 && best_open_sh <= 1 {
                ev_val > best_open_ev + 1e-6
                    || ((ev_val - best_open_ev).abs() <= 1e-6
                        && (sh_after < best_open_sh
                            || (sh_after == best_open_sh && uk > best_open_uk)))
            } else if sh_after <= 1 {
                true
            } else if best_open_sh <= 1 {
                false
            } else {
                sh_after < best_open_sh || (sh_after == best_open_sh && uk > best_open_uk)
            };
            if is_better {
                best_open_tile = Some(tile);
                best_open_ev = ev_val;
                best_open_sh = sh_after;
                best_open_uk = uk;
            }
        }

        if has_active_threat && !push_inputs.is_empty() {
            let pf = evaluate_push_fold(&self.safety, &push_inputs, &safety_ctx);
            let target_kind = match pf.verdict {
                PushFoldVerdict::Fold => pf.best_fold_discard,
                PushFoldVerdict::Push => pf.best_push_discard,
                PushFoldVerdict::Borderline => {
                    if pf.ev_diff >= 0.0 {
                        pf.best_push_discard
                    } else {
                        pf.best_fold_discard
                    }
                }
            };
            if let Some(tile) = find_legal_discard_of_kind(&legal, target_kind) {
                return TurnAction::Discard {
                    tile,
                    declare_riichi: false,
                };
            }
        }

        if let Some(tile) = best_open_tile {
            return TurnAction::Discard {
                tile,
                declare_riichi: false,
            };
        }

        pick_fast_offensive_discard(st, &legal, &vis_with_hand, &dora_inds, &rules, None)
    }

    fn choose_call_action(&mut self, state: &RoundState, seat: u8) -> CallAction {
        let legal = state.legal_call_actions(seat);
        if legal.contains(&CallAction::Ron) {
            return CallAction::Ron;
        }
        if legal.len() <= 1 {
            return CallAction::Pass;
        }

        let (discarder, offered_tile, is_chankan) = match state.phase {
            RoundPhase::AwaitingCalls {
                discarder,
                tile,
                is_chankan,
                ..
            } => (discarder, tile, is_chankan),
            _ => return CallAction::Pass,
        };
        if is_chankan {
            return CallAction::Pass;
        }

        let st = &state.seats[seat as usize];
        let locked = st.melds.len() as u8;
        let cur_sh = shanten_with_melds(&st.hand.counts, locked);
        if cur_sh > self.config.max_ev_shanten {
            return CallAction::Pass;
        }

        let opps = state.opponent_public_states(seat);
        let any_opp_riichi = opps.iter().any(|o| o.is_riichi);
        // Against opponent Riichi, do not open unless we are already at 1-shanten or tenpai
        if any_opp_riichi && cur_sh >= 2 {
            return CallAction::Pass;
        }

        let rules = state.rules_for_seat(seat);
        let kita_dora = if rules.kita_enabled() {
            st.kita_dora()
        } else {
            0
        };
        let dora_inds = state.wall.dora_indicators();
        // `evaluate_call_decision` expects `visible_outside` EXCLUDING `offered_tile`
        let (mut vis_outside, mut vis_aka) = state.visible_outside_own_hand_and_melds(seat);
        let ok = offered_tile.kind as usize;
        if ok < NUM_TILES {
            vis_outside[ok] = vis_outside[ok].saturating_sub(1);
        }
        if offered_tile.is_red {
            vis_aka &= !offered_tile.akadora_bit();
        }

        let n = state.player_count();
        let delta = (discarder + n - seat) % n;
        let from_seat = if n == 3 {
            match delta {
                1 => CallFrom::Shimocha,
                _ => CallFrom::Kamicha,
            }
        } else {
            CallFrom::from_relative_4p(delta)
        };
        let ev_opts = state.build_table_ev_options(seat, self.ev_options_for(&rules));
        let call_opts = self.call_options();

        let decision = evaluate_call_decision(
            &st.hand,
            &st.melds,
            offered_tile,
            from_seat,
            &dora_inds,
            &vis_outside,
            vis_aka,
            st.discarded_mask(),
            state.current_turn(),
            kita_dora,
            &rules,
            &ev_opts,
            &call_opts,
            None,
        );

        if !decision.recommend_call {
            return CallAction::Pass;
        }
        let Some(best_idx) = decision.best_option_index else {
            return CallAction::Pass;
        };
        let Some(opt) = decision.options.get(best_idx) else {
            return CallAction::Pass;
        };

        // Against opponent Riichi, verify the post-call discard's immediate safety loss doesn't erase EV gain
        if any_opp_riichi {
            if opt.shanten_after > 0 {
                return CallAction::Pass;
            }
            if let Some(disc) = opt.discard {
                let safety_ctx = build_safety_context(state, seat, &opps, &dora_inds, &rules);
                let disc_safety = self.safety.evaluate_tile_safety(disc.kind, &safety_ctx);
                if opt.net_ev - disc_safety.expected_loss <= decision.pass_ev {
                    return CallAction::Pass;
                }
            }
        }

        let chosen = match opt.meld {
            CalledMeld::Chi { .. } => CallAction::Chi { meld: opt.meld },
            CalledMeld::Pon { .. } => CallAction::Pon { meld: opt.meld },
            CalledMeld::Daiminkan { .. } => CallAction::Daiminkan { meld: opt.meld },
            _ => CallAction::Pass,
        };
        if legal.contains(&chosen) {
            chosen
        } else {
            CallAction::Pass
        }
    }
}

/// Instantiates a boxed [`BotPolicy`] for `kind`.
pub fn make_bot(kind: BotKind, config: BotConfig) -> Box<dyn BotPolicy> {
    match kind {
        BotKind::Fast => Box::new(FastBot::new()),
        BotKind::HououAnalytical => Box::new(HououAnalyticalBot::new(config)),
    }
}

/// Executes a single phase step (`AwaitingTurnAction` or `AwaitingCalls`) of `round` using `bots`.
/// Returns `Ok(true)` if the round is still active, or `Ok(false)` if `RoundOver`.
pub fn step_round_with_bots(
    round: &mut RoundState,
    bots: &mut [&mut dyn BotPolicy; 4],
) -> Result<bool, String> {
    match round.phase {
        RoundPhase::AwaitingTurnAction { seat, .. } => {
            let act = bots[seat as usize].choose_turn_action(round, seat);
            round.apply_turn_action(seat, act)?;
            Ok(!matches!(round.phase, RoundPhase::RoundOver { .. }))
        }
        RoundPhase::AwaitingCalls { discarder, .. } => {
            let mut actions = [CallAction::Pass; 4];
            for s in 0..round.player_count() {
                if s != discarder && round.legal_call_actions(s).len() > 1 {
                    actions[s as usize] = bots[s as usize].choose_call_action(round, s);
                }
            }
            round.resolve_calls(actions)?;
            Ok(!matches!(round.phase, RoundPhase::RoundOver { .. }))
        }
        RoundPhase::RoundOver { .. } => Ok(false),
    }
}

/// Plays `round` to completion with `bots`, returning the final [`RoundOutcome`].
pub fn play_round_to_completion(
    round: &mut RoundState,
    bots: &mut [&mut dyn BotPolicy; 4],
) -> Result<RoundOutcome, String> {
    // Hard safety cap against any impossible infinite loop (max ~140 draws + calls => < 400 steps)
    for _ in 0..1_000 {
        if let RoundPhase::RoundOver { ref outcome } = round.phase {
            return Ok(outcome.clone());
        }
        step_round_with_bots(round, bots)?;
    }
    Err("Round exceeded maximum step bound (1000)".to_string())
}

/// Aggregate Houou-comparable benchmark report from 4-player or 3-player self-play rounds/matches.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Sim4pReport {
    /// Active player count (`4` for 4P, `3` for 3P Sanma; defaults to `4` when 0).
    #[serde(default)]
    pub player_count: u8,
    pub rounds_played: u32,
    pub matches_played: u32,
    pub wins: u32,
    pub tsumo_wins: u32,
    pub ron_wins: u32,
    pub double_rons: u32,
    pub exhaustive_draws: u32,
    pub abortive_draws: u32,
    pub nagashi_mangan_count: u32,
    pub riichi_declarations: u32,
    pub open_call_seat_rounds: u32,
    pub deal_in_count: u32,
    pub total_win_points: u64,
    pub total_deal_in_points: u64,
    pub total_win_turns: u64,
    pub placement_counts: [u32; 4],
    pub seat_score_totals: [i64; 4],
}

impl Sim4pReport {
    #[inline]
    fn effective_players(&self) -> f64 {
        if self.player_count == 3 {
            3.0
        } else {
            4.0
        }
    }

    /// Per-seat win rate (`wins / (N * rounds_played)`), comparable to Houou `~22.5%` (4P).
    pub fn win_rate_per_seat(&self) -> f64 {
        if self.rounds_played == 0 {
            0.0
        } else {
            (self.wins as f64) / (self.effective_players() * self.rounds_played as f64)
        }
    }

    /// Per-seat deal-in rate (`deal_in_count / (N * rounds_played)`), comparable to Houou `~12.0%` (4P).
    pub fn deal_in_rate_per_seat(&self) -> f64 {
        if self.rounds_played == 0 {
            0.0
        } else {
            (self.deal_in_count as f64) / (self.effective_players() * self.rounds_played as f64)
        }
    }

    /// Per-seat Riichi rate (`riichi_declarations / (N * rounds_played)`), comparable to Houou `~18.5%` (4P).
    pub fn riichi_rate_per_seat(&self) -> f64 {
        if self.rounds_played == 0 {
            0.0
        } else {
            (self.riichi_declarations as f64)
                / (self.effective_players() * self.rounds_played as f64)
        }
    }

    /// Per-seat open-call rate (`open_call_seat_rounds / (N * rounds_played)`), comparable to Houou `~33%` (4P).
    pub fn call_rate_per_seat(&self) -> f64 {
        if self.rounds_played == 0 {
            0.0
        } else {
            (self.open_call_seat_rounds as f64)
                / (self.effective_players() * self.rounds_played as f64)
        }
    }

    /// Round draw rate (`(exhaustive_draws + abortive_draws) / rounds_played`), comparable to Houou `~15%`.
    pub fn draw_rate(&self) -> f64 {
        if self.rounds_played == 0 {
            0.0
        } else {
            ((self.exhaustive_draws + self.abortive_draws) as f64) / (self.rounds_played as f64)
        }
    }

    /// Average winning hand score (pts), comparable to Houou `~6,300 pts`.
    pub fn avg_win_score(&self) -> f64 {
        if self.wins == 0 {
            0.0
        } else {
            (self.total_win_points as f64) / (self.wins as f64)
        }
    }

    /// Average winning turn (`1..=18`), comparable to Houou `~11.8`.
    pub fn avg_win_turn(&self) -> f64 {
        if self.wins == 0 {
            0.0
        } else {
            (self.total_win_turns as f64) / (self.wins as f64)
        }
    }

    fn record_round(&mut self, round: &RoundState, outcome: &RoundOutcome) {
        let n = round.player_count();
        self.player_count = n;
        self.rounds_played += 1;
        for st in &round.seats[..(n as usize)] {
            if st.is_riichi() {
                self.riichi_declarations += 1;
            }
            if st.is_open() {
                self.open_call_seat_rounds += 1;
            }
        }
        let win_turn = round.current_turn() as u64;
        match outcome {
            RoundOutcome::Tsumo { score, .. } => {
                self.wins += 1;
                self.tsumo_wins += 1;
                self.total_win_points += score.points as u64;
                self.total_win_turns += win_turn;
            }
            RoundOutcome::Ron { winners, .. } => {
                if winners.len() >= 2 {
                    self.double_rons += 1;
                }
                self.deal_in_count += 1;
                for rw in winners {
                    self.wins += 1;
                    self.ron_wins += 1;
                    self.total_win_points += rw.score.points as u64;
                    self.total_deal_in_points += rw.score.points as u64;
                    self.total_win_turns += win_turn;
                }
            }
            RoundOutcome::ExhaustiveDraw { nagashi_seats, .. } => {
                self.exhaustive_draws += 1;
                if nagashi_seats.iter().any(|&b| b) {
                    self.nagashi_mangan_count += 1;
                }
            }
            RoundOutcome::AbortiveDraw { .. } => {
                self.abortive_draws += 1;
            }
        }
    }
}

/// Simulates `num_rounds` independent 4P or 3P (Sanma) rounds with identical bots of `bot_kind`.
pub fn simulate_4p_rounds(
    num_rounds: u32,
    rules: Rules,
    base_seed: u64,
    bot_kind: BotKind,
    config: BotConfig,
) -> Result<Sim4pReport, String> {
    let mut b0 = make_bot(bot_kind, config);
    let mut b1 = make_bot(bot_kind, config);
    let mut b2 = make_bot(bot_kind, config);
    let mut b3 = make_bot(bot_kind, config);
    let n = rules.player_count();
    let start_pts = rules.starting_score();
    let mut report = Sim4pReport {
        player_count: n,
        ..Sim4pReport::default()
    };

    for i in 0..num_rounds {
        let seed = mix_seed(base_seed, i as u64);
        let wall = Wall136::from_seed_for(seed, &rules);
        let dealer = (i % (n as u32)) as u8;
        let round_wind = if (i / (n as u32)).is_multiple_of(2) {
            Wind::East
        } else {
            Wind::South
        };
        let mut round = RoundState::new(
            round_wind,
            dealer,
            dealer,
            0,
            0,
            [start_pts; 4],
            rules,
            wall,
        );
        let mut refs: [&mut dyn BotPolicy; 4] =
            [b0.as_mut(), b1.as_mut(), b2.as_mut(), b3.as_mut()];
        let outcome = play_round_to_completion(&mut round, &mut refs)?;
        report.record_round(&round, &outcome);
    }

    Ok(report)
}

/// Simulates `num_matches` full 4P or 3P (Sanma) matches (`EastOnly` or `Hanchan`) with `bot_kind`.
pub fn simulate_4p_matches(
    num_matches: u32,
    length: MatchLength,
    rules: Rules,
    base_seed: u64,
    bot_kind: BotKind,
    config: BotConfig,
) -> Result<Sim4pReport, String> {
    let mut b0 = make_bot(bot_kind, config);
    let mut b1 = make_bot(bot_kind, config);
    let mut b2 = make_bot(bot_kind, config);
    let mut b3 = make_bot(bot_kind, config);
    let n = rules.player_count() as usize;
    let mut report = Sim4pReport {
        player_count: rules.player_count(),
        ..Sim4pReport::default()
    };

    for m in 0..num_matches {
        let seed = mix_seed(base_seed, (m as u64).wrapping_mul(10_007));
        let mut ms = MatchState::new(length, rules, seed);
        while !ms.match_over {
            let mut refs: [&mut dyn BotPolicy; 4] =
                [b0.as_mut(), b1.as_mut(), b2.as_mut(), b3.as_mut()];
            let outcome = play_round_to_completion(&mut ms.round, &mut refs)?;
            report.record_round(&ms.round, &outcome);
            ms.advance_after_round()?;
        }
        report.matches_played += 1;
        let ranks = ms.ranks();
        for s in 0..n {
            let r_idx = (ranks[s].saturating_sub(1) as usize).min(3);
            if s == 0 {
                report.placement_counts[r_idx] += 1;
            }
            report.seat_score_totals[s] += ms.scores[s] as i64;
        }
    }

    Ok(report)
}

// ============================================================================
// Internal helper utilities (deterministic, panic-free)
// ============================================================================

#[inline]
const fn mix_seed(base: u64, idx: u64) -> u64 {
    let mut x = base.wrapping_add(idx.wrapping_mul(0x9E37_79B9_7F4A_7C15));
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

#[inline]
fn remaining_wall_from_visible(vis_with_hand: &[u8; NUM_TILES], sanma: bool) -> [u8; NUM_TILES] {
    let mut wall = [0u8; NUM_TILES];
    for (k, &v) in vis_with_hand.iter().enumerate() {
        if sanma && (1..=7).contains(&k) {
            wall[k] = 0;
        } else {
            wall[k] = 4u8.saturating_sub(v);
        }
    }
    wall
}

fn find_legal_discard_of_kind(legal: &[TurnAction], kind: u8) -> Option<Tile> {
    // Prefer discarding non-red copy if both normal 5 and red 5 are legal
    let mut fallback: Option<Tile> = None;
    for &act in legal {
        if let TurnAction::Discard {
            tile,
            declare_riichi: false,
        } = act
        {
            if tile.kind == kind {
                if !tile.is_red {
                    return Some(tile);
                }
                fallback = Some(tile);
            }
        }
    }
    fallback
}

fn pick_safest_discard(
    legal: &[TurnAction],
    model: &HououBayesianSafetyModel,
    ctx: &crate::safety::TableSafetyContext<'_>,
) -> Option<TurnAction> {
    let mut best: Option<(f64, bool, u8, TurnAction)> = None;
    for &act in legal {
        let tile = match act {
            TurnAction::Discard {
                tile,
                declare_riichi: false,
            } => tile,
            _ => continue,
        };
        let eval = model.evaluate_tile_safety(tile.kind, ctx);
        // Primary: minimize expected deal-in loss; Secondary: avoid throwing red 5; Tertiary: tie-break order
        let better = match best {
            None => true,
            Some((best_loss, best_red, best_k, _)) => {
                eval.expected_loss < best_loss - 1e-6
                    || ((eval.expected_loss - best_loss).abs() <= 1e-6
                        && ((!tile.is_red && best_red)
                            || (tile.is_red == best_red && tile.kind < best_k)))
            }
        };
        if better {
            best = Some((eval.expected_loss, tile.is_red, tile.kind, act));
        }
    }
    best.map(|(_, _, _, a)| a)
}

fn pick_fast_offensive_discard(
    st: &crate::game4p::SeatState,
    legal: &[TurnAction],
    vis_with_hand: &[u8; NUM_TILES],
    dora_inds: &[u8],
    rules: &Rules,
    safety_opt: Option<(
        &HououBayesianSafetyModel,
        &crate::safety::TableSafetyContext<'_>,
    )>,
) -> TurnAction {
    let wall = remaining_wall_from_visible(vis_with_hand, rules.sanma);
    let locked = st.melds.len() as u8;
    let mut best_act = legal[0];
    let mut best_sh = 99i8;
    let mut best_score = f64::NEG_INFINITY;

    for &act in legal {
        let tile = match act {
            TurnAction::Discard {
                tile,
                declare_riichi: false,
            } => tile,
            _ => continue,
        };
        let mut h_after = st.hand;
        let _ = h_after.remove_tile(tile);
        let sh = shanten_with_melds(&h_after.counts, locked);
        let uk = ukeire_with_melds(&h_after.counts, &wall, locked).total_count as f64;
        // Penalize discarding dora, red 5, yakuhai pair, or dangerous tiles under threat
        let mut penalty = 0.0f64;
        if tile.is_red {
            penalty += 12.0;
        }
        let dora_hits: u8 = dora_inds
            .iter()
            .filter(|&&ind| {
                (ind as usize) < NUM_TILES
                    && indicator_to_dora_for(ind as usize, rules.sanma) == tile.kind as usize
            })
            .count() as u8;
        penalty += (dora_hits as f64) * 10.0;
        // Prefer discarding isolated terminals/honors over connected middle tiles on ties
        let k = tile.kind as usize;
        if !is_honor(k) {
            let r = tile_rank(k);
            let centrality = 4.0 - ((r as f64) - 4.0).abs();
            penalty += centrality * 0.4;
        } else if is_yakuhai_kind(k, rules) && st.hand.counts[k] >= 2 {
            penalty += 6.0;
        }
        if let Some((model, ctx)) = safety_opt {
            let s = model.evaluate_tile_safety(tile.kind, ctx);
            penalty += s.expected_loss / 80.0;
        }
        let tie_pos = TIE_BREAK_ORDER
            .iter()
            .position(|&x| usize::from(x) == k)
            .unwrap_or(NUM_TILES) as f64;
        let score = uk - penalty - tie_pos * 1e-4;

        if sh < best_sh || (sh == best_sh && score > best_score) {
            best_sh = sh;
            best_score = score;
            best_act = act;
        }
    }
    best_act
}

fn remove_meld_hand_tiles(hand: &mut HandCounts, meld: CalledMeld, offered: Tile) {
    match meld {
        CalledMeld::Pon {
            tile, red_count, ..
        } => {
            let hand_reds = red_count.saturating_sub(u8::from(offered.is_red));
            if hand_reds > 0 {
                let _ = hand.remove_tile(Tile::new(tile, true));
                let _ = hand.remove_tile(Tile::normal(tile));
            } else {
                let _ = hand.remove_tile(Tile::normal(tile));
                let _ = hand.remove_tile(Tile::normal(tile));
            }
        }
        CalledMeld::Chi {
            start,
            called_tile,
            red_mask,
        } => {
            for off in 0..3u8 {
                let tk = start + off;
                if tk == called_tile.kind {
                    continue;
                }
                let is_red = (red_mask & (1u8 << off)) != 0;
                let _ = hand.remove_tile(Tile::new(tk, is_red));
            }
        }
        _ => {}
    }
}

#[inline]
fn is_yakuhai_kind(k: usize, rules: &Rules) -> bool {
    is_dragon(k) || k == rules.round_wind.tile_kind() || k == rules.seat_wind.tile_kind()
}

#[inline]
fn is_yakuhai_meld(meld: &CalledMeld, rules: &Rules) -> bool {
    meld.is_triplet_or_kan() && is_yakuhai_kind(meld.base_kind() as usize, rules)
}

fn has_plausible_open_yaku(hand: &HandCounts, melds: &[CalledMeld], rules: &Rules) -> bool {
    // 1. Existing Yakuhai meld or Yakuhai triplet/pair in hand
    if melds.iter().any(|m| is_yakuhai_meld(m, rules)) {
        return true;
    }
    for (k, &cnt) in hand.counts.iter().enumerate().skip(27) {
        if is_yakuhai_kind(k, rules) && cnt >= 2 {
            return true;
        }
    }
    // 2. Kuitan (All Simples) if allowed and all melds are simple + <= 1 terminal/honor in closed hand
    if rules.kuitan {
        let melds_simple = melds.iter().all(|m| match *m {
            CalledMeld::Chi { start, .. } => {
                let r = tile_rank(start as usize);
                (1..=5).contains(&r)
            }
            _ => !is_terminal_or_honor(m.base_kind() as usize),
        });
        if melds_simple {
            let term_honors: u8 = (0..NUM_TILES)
                .filter(|&k| is_terminal_or_honor(k))
                .map(|k| hand.counts[k])
                .sum();
            if term_honors <= 2 {
                return true;
            }
        }
    }
    // 3. Honitsu / Chinitsu (at least 10 tiles in one suit + honors)
    let mut suit_counts = [0u8; 3];
    let mut honor_count = 0u8;
    for (k, &c) in hand.counts.iter().enumerate() {
        if c == 0 {
            continue;
        }
        if is_honor(k) {
            honor_count += c;
        } else {
            suit_counts[tile_suit(k)] += c;
        }
    }
    for m in melds {
        let bk = m.base_kind() as usize;
        if is_honor(bk) {
            honor_count += 3;
        } else {
            suit_counts[tile_suit(bk)] += 3;
        }
    }
    if suit_counts.iter().any(|&sc| sc + honor_count >= 11) {
        return true;
    }
    // 4. Toitoi (at least 3 triplet/kan melds or pairs)
    let triplet_melds = melds.iter().filter(|m| m.is_triplet_or_kan()).count();
    let pairs_in_hand = hand.counts.iter().filter(|&&c| c >= 2).count();
    melds.iter().all(|m| m.is_triplet_or_kan()) && (triplet_melds + pairs_in_hand >= 4)
}

fn count_hand_dora(hand: &HandCounts, melds: &[CalledMeld], dora_inds: &[u8], rules: &Rules) -> u8 {
    let mut d =
        crate::scoring::count_dora_for_with_melds(&hand.counts, melds, dora_inds, rules.sanma, 0);
    if rules.akadora {
        d = d.saturating_add(hand.akadora_count());
        for m in melds {
            d = d.saturating_add(m.akadora_count());
        }
    }
    d
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::game4p::{STARTING_SCORE_3P, STARTING_SCORE_4P, WALL_SIZE_3P};

    #[test]
    fn test_500_rounds_fuzz_invariants_tile_and_point_conservation() {
        let rules = Rules::mahjong_soul();
        let mut b0 = FastBot::new();
        let mut b1 = FastBot::new();
        let mut b2 = FastBot::new();
        let mut b3 = FastBot::new();
        let mut report = Sim4pReport::default();

        for i in 0..500u32 {
            let seed = mix_seed(20_260_401, i as u64);
            let wall = Wall136::from_seed(seed, rules.akadora);
            let dealer = (i % 4) as u8;
            let mut round = RoundState::new(
                Wind::East,
                dealer,
                dealer,
                0,
                0,
                [STARTING_SCORE_4P; 4],
                rules,
                wall,
            );
            assert_eq!(round.total_accounted_tiles(), 136);
            assert_eq!(round.total_table_points(), 100_000);

            let mut steps = 0u32;
            while !matches!(round.phase, RoundPhase::RoundOver { .. }) {
                let mut refs: [&mut dyn BotPolicy; 4] = [&mut b0, &mut b1, &mut b2, &mut b3];
                step_round_with_bots(&mut round, &mut refs)
                    .expect("FastBot must only take valid legal actions");
                steps += 1;
                assert!(steps < 800, "Round {i} exceeded step bound");
                assert_eq!(
                    round.total_accounted_tiles(),
                    136,
                    "136-tile conservation violated on round {i} step {steps}"
                );
                assert_eq!(
                    round.total_table_points(),
                    100_000,
                    "100,000-pt conservation violated on round {i} step {steps}"
                );
            }

            if let RoundPhase::RoundOver { ref outcome } = round.phase {
                report.record_round(&round, outcome);
            }
        }

        assert_eq!(report.rounds_played, 500);
        assert!(
            report.wins > 250,
            "Expected > 250 wins in 500 rounds, got {}",
            report.wins
        );
        assert!(report.tsumo_wins > 40);
        assert!(report.ron_wins > 100);
        assert!(report.exhaustive_draws > 10);
        assert!(report.riichi_declarations > 100);
        assert!(report.open_call_seat_rounds > 100);
    }

    #[test]
    fn test_full_hanchan_matches_conservation_and_completion() {
        let rules = Rules::mahjong_soul();
        let report = simulate_4p_matches(
            12,
            MatchLength::Hanchan,
            rules,
            777_777,
            BotKind::Fast,
            BotConfig::default(),
        )
        .expect("12 Hanchan matches must complete cleanly");

        assert_eq!(report.matches_played, 12);
        assert!(report.rounds_played >= 96);
        assert_eq!(report.placement_counts.iter().sum::<u32>(), 12);
        // Total points across all 4 seats over 12 matches must be exactly 12 * 100,000 = 1,200,000
        let total_pts: i64 = report.seat_score_totals.iter().sum();
        assert_eq!(total_pts, 12 * 100_000);
    }

    #[test]
    fn test_houou_analytical_bot_self_play_benchmark() {
        let rules = Rules::mahjong_soul();
        let cfg = BotConfig {
            max_dp_states: 2_000,
            max_open_states: 1_500,
            max_ev_shanten: 2,
        };
        let report = simulate_4p_rounds(16, rules, 424_242, BotKind::HououAnalytical, cfg)
            .expect("HououAnalyticalBot 16-round self-play must complete cleanly");

        assert_eq!(report.rounds_played, 16);
        assert!(
            report.wins >= 6,
            "Expected >= 6 wins in 16 rounds, got {}",
            report.wins
        );
        assert!(
            report.riichi_declarations >= 2,
            "Expected Riichi declarations from HououAnalyticalBot"
        );
        assert!(
            report.avg_win_score() > 2_000.0,
            "Expected realistic win scores, got {}",
            report.avg_win_score()
        );
    }

    #[test]
    fn test_houou_analytical_bot_folds_weak_hand_against_dealer_riichi() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(99, true);
        let mut round =
            RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall);
        // Seat 0 (Dealer) is in Riichi with 9m in their river (exact genbutsu!)
        round.seats[0].riichi_turn = Some(6);
        round.seats[0].river.push(crate::game4p::RiverTile {
            tile: Tile::normal(8), // 9m
            is_tedashi: true,
            is_riichi: true,
            was_called: false,
        });
        // Seat 1 is in mid-game (already made prior discards, so Kyuushu Kyuuhai is not legal)
        // and holds a weak 4-shanten hand with 9m (genbutsu) and dangerous 5p (musuji)
        round.seats[1].river.push(crate::game4p::RiverTile {
            tile: Tile::normal(27), // 1z
            is_tedashi: true,
            is_riichi: false,
            was_called: false,
        });
        round.seats[1].hand = HandCounts::from_mpsz("149m158p269s12457z").unwrap();
        round.seats[1].last_draw = Some(Tile::normal(13)); // 5p
        round.phase = RoundPhase::AwaitingTurnAction {
            seat: 1,
            after_rinshan: false,
            after_call: false,
        };

        let mut bot = HououAnalyticalBot::default();
        let act = bot.choose_turn_action(&round, 1);
        match act {
            TurnAction::Discard {
                tile,
                declare_riichi: false,
            } => {
                // Must choose the exact 0% genbutsu 9m (kind 8) rather than pushing dangerous 5p!
                assert_eq!(
                    tile.kind, 8,
                    "Expected HououAnalyticalBot to fold with genbutsu 9m, got kind {}",
                    tile.kind
                );
            }
            other => panic!("Expected Discard action, got {:?}", other),
        }

        // Conversely, 13-wait Kokushi Musou tenpai (32,000-pt Yakuman) MUST push 5p against Dealer Riichi!
        round.seats[1].hand = HandCounts::from_mpsz("19m159p19s1234567z").unwrap();
        round.seats[1].last_draw = Some(Tile::normal(13)); // 5p
        let act_kokushi = bot.choose_turn_action(&round, 1);
        match act_kokushi {
            TurnAction::Discard { tile, .. } => {
                assert_eq!(
                    tile.kind, 13,
                    "Expected HououAnalyticalBot to push 5p for 13-wait Kokushi tenpai, got kind {}",
                    tile.kind
                );
            }
            other => panic!("Expected Discard action for Kokushi push, got {:?}", other),
        }
    }

    #[test]
    fn test_500_rounds_3p_sanma_fuzz_invariants_tile_and_point_conservation() {
        let mut rules = Rules::mahjong_soul();
        rules.sanma = true;
        rules.sanma_kita = true;
        rules.sanma_kita_chankan = true;
        let mut b0 = FastBot::new();
        let mut b1 = FastBot::new();
        let mut b2 = FastBot::new();
        let mut b3 = FastBot::new();
        let mut report = Sim4pReport::default();
        let mut total_kitas = 0usize;

        for i in 0..500u32 {
            let seed = mix_seed(30_260_401, i as u64);
            let wall = Wall136::from_seed_for(seed, &rules);
            let dealer = (i % 3) as u8;
            let mut round = RoundState::new(
                Wind::East,
                dealer,
                dealer,
                0,
                0,
                [STARTING_SCORE_3P; 4],
                rules,
                wall,
            );
            assert_eq!(round.total_accounted_tiles(), WALL_SIZE_3P);
            assert_eq!(round.total_table_points(), 3 * STARTING_SCORE_3P);

            let mut steps = 0u32;
            while !matches!(round.phase, RoundPhase::RoundOver { .. }) {
                let mut refs: [&mut dyn BotPolicy; 4] = [&mut b0, &mut b1, &mut b2, &mut b3];
                step_round_with_bots(&mut round, &mut refs)
                    .expect("FastBot 3P must only take valid legal actions");
                steps += 1;
                assert!(steps < 800, "3P Round {i} exceeded step bound");
                assert_eq!(
                    round.total_accounted_tiles(),
                    WALL_SIZE_3P,
                    "108-tile conservation violated on 3P round {i} step {steps}"
                );
                assert_eq!(
                    round.total_table_points(),
                    3 * STARTING_SCORE_3P,
                    "105,000-pt conservation violated on 3P round {i} step {steps}"
                );
            }

            total_kitas += round.seats[..3]
                .iter()
                .map(|s| s.kita_tiles.len())
                .sum::<usize>();
            if let RoundPhase::RoundOver { ref outcome } = round.phase {
                report.record_round(&round, outcome);
            }
        }

        assert_eq!(report.rounds_played, 500);
        assert!(
            report.wins > 300,
            "Expected >300 wins in 500 3P rounds, got {}",
            report.wins
        );
        assert!(
            total_kitas > 400,
            "Expected >400 Kita extractions in 500 3P rounds, got {total_kitas}"
        );
    }

    #[test]
    fn test_full_3p_sanma_hanchan_matches_and_analytical_bot() {
        let mut rules = Rules::mahjong_soul();
        rules.sanma = true;
        rules.sanma_kita = true;
        let report = simulate_4p_matches(
            12,
            MatchLength::Hanchan,
            rules,
            888_888,
            BotKind::Fast,
            BotConfig::default(),
        )
        .expect("12 3P Hanchan matches must complete cleanly");

        assert_eq!(report.matches_played, 12);
        assert_eq!(report.player_count, 3);
        let total_pts: i64 = report.seat_score_totals[..3].iter().sum();
        assert_eq!(total_pts, 12 * 3 * (STARTING_SCORE_3P as i64));

        // Also smoke-test HououAnalyticalBot in 3P Sanma
        let cfg = BotConfig {
            max_dp_states: 2_000,
            max_open_states: 1_500,
            max_ev_shanten: 2,
        };
        let a_rep = simulate_4p_rounds(10, rules, 555_123, BotKind::HououAnalytical, cfg)
            .expect("HououAnalyticalBot 3P 10-round self-play must complete cleanly");
        assert_eq!(a_rep.rounds_played, 10);
        assert!(a_rep.wins >= 4);
    }
}
