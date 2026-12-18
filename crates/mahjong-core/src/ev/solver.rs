//! Core dynamic-programming EV solver (`EvSolver`) handling tenpai closed-form / hazard
//! evaluation, non-tenpai recursive draw-and-discard DP, and 3P Kita continuations.

use super::calibration::{
    competing_risks_split, effective_cutoff_hazard, effective_realistic_k_riichi,
    furiten_penalty_ratio, wait_ron_weight, EvModelConfig, RIICHI_STICK_COST,
};
use super::furiten::{
    advance_tegawari_budget, connected_tiles_mask, is_tenpai_furiten_with_melds,
    relevant_wait_mask, yaochuu_count,
};
use super::{EvOptions, FuritenMode, TurnEval, MAX_TURNS_CAP};
use crate::rules::Rules;
use crate::scoring::{
    count_dora_for_with_ankans, expected_score_with_unknown_indicators, pack_ankans, WinContext,
};
use crate::shanten::{shanten_with_melds, ukeire_with_melds};
use crate::tile::{kind_akadora_bit, HandCounts, NUM_TILES, TIE_BREAK_ORDER, TILE_NORTH};
use rustc_hash::FxHashMap;
use std::sync::atomic::{AtomicBool, Ordering};

/// Builds the base unseen pool (excluding visible dora indicators & discards, BEFORE subtracting hand).
pub(super) fn build_base_pool(visible_outside: &[u8; NUM_TILES], rules: &Rules) -> [u8; NUM_TILES] {
    let mut base = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        if rules.allows_kind(k) {
            base[k] = 4u8.saturating_sub(visible_outside[k]);
        }
    }
    base
}

pub(super) struct EvSolver<'a> {
    pub(super) rules: &'a Rules,
    pub(super) options: &'a EvOptions,
    pub(super) model: EvModelConfig,
    pub(super) dora_indicators: &'a [u8],
    pub(super) base_pool: [u8; NUM_TILES],
    /// Bitmask of red fives already visible outside the hand (e.g. dora indicator or discards)
    pub(super) visible_akadora: u8,
    /// Number of Kita (North) tiles already extracted on the table before this search
    pub(super) base_kita_dora: u8,
    /// Locked closed-kan (Ankan) tile kinds (`0..ankan_count`)
    pub(super) locked_ankans: [u8; 4],
    pub(super) ankan_count: u8,
    /// Number of unflipped Kandora indicators pending (`0` normally; `1` when simulating root Ankan)
    pub(super) extra_unknown_kandora: u8,
    pub(super) max_turns: usize,
    pub(super) cache: FxHashMap<(u128, u64), [TurnEval; MAX_TURNS_CAP + 1]>,
    /// Memoized `cur_shanten <= 0` tenpai evaluations keyed by `(hand, kita_dora, is_furiten)`
    /// so repeated transitions into the same tenpai hand across tegawari/DP branches don't
    /// recompute Riichi + Dama + Uradora from scratch.
    pub(super) tenpai_cache: FxHashMap<u128, [TurnEval; MAX_TURNS_CAP + 1]>,
    pub(super) cancel: Option<&'a AtomicBool>,
    pub(super) truncated: bool,
}

impl<'a> EvSolver<'a> {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        rules: &'a Rules,
        options: &'a EvOptions,
        dora_indicators: &'a [u8],
        visible_outside: &[u8; NUM_TILES],
        visible_akadora: u8,
        base_kita_dora: u8,
        ankans: &[u8],
        extra_unknown_kandora: u8,
        cancel: Option<&'a AtomicBool>,
    ) -> Self {
        let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
        let (locked_ankans, ankan_count) = pack_ankans(ankans);
        Self {
            rules,
            options,
            model: EvModelConfig::from_options(options),
            dora_indicators,
            base_pool: build_base_pool(visible_outside, rules),
            visible_akadora,
            base_kita_dora: base_kita_dora.min(4),
            locked_ankans,
            ankan_count,
            extra_unknown_kandora: extra_unknown_kandora.min(1),
            max_turns,
            cache: FxHashMap::default(),
            tenpai_cache: FxHashMap::default(),
            cancel,
            truncated: false,
        }
    }

    #[inline]
    pub(super) fn locked_ankans_slice(&self) -> &[u8] {
        &self.locked_ankans[..self.ankan_count.min(4) as usize]
    }

    #[inline]
    pub(super) fn unknown_riichi_indicators(&self) -> u8 {
        let base_d = (self.dora_indicators.len() as u8).clamp(1, 5);
        let ura = if self.rules.uradora {
            (base_d + self.extra_unknown_kandora).min(5)
        } else {
            0
        };
        (self.extra_unknown_kandora + ura).min(6)
    }

    #[inline]
    pub(super) fn unknown_dama_indicators(&self) -> u8 {
        self.extra_unknown_kandora.min(1)
    }

    #[inline]
    pub(super) fn is_cancelled(&self) -> bool {
        self.cancel.is_some_and(|flag| flag.load(Ordering::Relaxed))
    }

    #[inline]
    pub(super) fn is_realistic(&self) -> bool {
        matches!(self.model, EvModelConfig::Realistic { .. })
    }

    #[inline]
    pub(super) fn ankan_enabled(&self) -> bool {
        // Classic Solo (HMR) never evaluates or recommends Closed Kan (Ankan) for players;
        // crate-internal `com_solo_ankan` allows fast Solo COM benchmarks to exercise Ankan.
        (self.is_realistic() || self.options.com_solo_ankan) && self.rules.ankan_enabled()
    }

    #[inline]
    pub(super) fn tracks_furiten(&self) -> bool {
        match self.model {
            EvModelConfig::Realistic { furiten, .. } => furiten,
            EvModelConfig::ClassicSolo { furiten_mode, .. } => {
                furiten_mode == FuritenMode::Penalize
            }
        }
    }

    #[inline]
    pub(super) fn use_realistic_ron(&self) -> bool {
        matches!(self.model, EvModelConfig::Realistic { ron: true, .. })
    }

    #[inline]
    pub(super) fn use_cutoff(&self) -> bool {
        matches!(self.model, EvModelConfig::Realistic { cutoff: true, .. })
    }

    #[inline]
    pub(super) fn use_wait_weights(&self) -> bool {
        matches!(
            self.model,
            EvModelConfig::Realistic {
                wait_weights: true,
                ..
            }
        )
    }

    #[inline]
    pub(super) fn cutoff_hazard(&self, table_turn: usize) -> f64 {
        match self.model {
            EvModelConfig::Realistic {
                seat_adjustments, ..
            } => {
                let base = effective_cutoff_hazard(table_turn, self.rules, seat_adjustments);
                let bonus = if self.options.table_cutoff_bonus.is_finite() {
                    self.options.table_cutoff_bonus.clamp(0.0, 0.30)
                } else {
                    0.0
                };
                (base + bonus).clamp(0.0, 0.45)
            }
            EvModelConfig::ClassicSolo { .. } => 0.0,
        }
    }

    #[inline]
    pub(super) fn effective_wait_ron_weight(&self, kind: usize) -> f64 {
        let base = wait_ron_weight(kind, self.rules);
        if !self.is_realistic() {
            return 1.0;
        }
        let mult = self
            .options
            .table_ron_weights
            .and_then(|w| w.get(kind).copied())
            .filter(|x| x.is_finite())
            .map(|x| x.clamp(0.1, 4.0))
            .unwrap_or(1.0);
        base * mult
    }

    #[inline]
    pub(super) fn effective_k_riichi(&self) -> f64 {
        match self.model {
            EvModelConfig::Realistic {
                k_riichi,
                seat_adjustments,
                ..
            } => effective_realistic_k_riichi(k_riichi, self.rules, seat_adjustments),
            EvModelConfig::ClassicSolo { furiten_k, .. } => furiten_k,
        }
    }

    #[inline]
    pub(super) fn effective_k_dama(&self) -> f64 {
        match self.model {
            EvModelConfig::Realistic { k_dama, .. } => {
                if self.rules.sanma {
                    (1.0 + (k_dama - 1.0) * (2.0 / 3.0)).clamp(1.0, 3.0)
                } else {
                    k_dama
                }
            }
            EvModelConfig::ClassicSolo { furiten_k, .. } => furiten_k,
        }
    }

    #[inline]
    pub(super) fn ippatsu_keep(&self) -> f64 {
        match self.model {
            EvModelConfig::Realistic { ippatsu_keep, .. } => ippatsu_keep,
            EvModelConfig::ClassicSolo { .. } => 1.0,
        }
    }

    #[inline]
    pub(super) fn renchan_bonus(&self) -> f64 {
        match self.model {
            EvModelConfig::Realistic {
                seat_adjustments: true,
                ..
            } if self.options.table_renchan_bonus.is_finite() => {
                self.options.table_renchan_bonus.clamp(0.0, 3_000.0)
            }
            _ => 0.0,
        }
    }

    /// Splits `rem_c` unseen draws of `kind` into `[(weight, is_red); 2]` if a red five can still be drawn.
    #[inline]
    pub(super) fn red_five_splits(
        &self,
        hand: &HandCounts,
        kind: usize,
        rem_c: u8,
    ) -> [(u8, bool); 2] {
        let aka_bit = kind_akadora_bit(kind);
        let can_draw_red = self.rules.akadora
            && self.rules.allows_akadora(kind)
            && aka_bit != 0
            && (hand.akadora & aka_bit) == 0
            && (self.visible_akadora & aka_bit) == 0;
        if can_draw_red {
            [(1, true), (rem_c.saturating_sub(1), false)]
        } else {
            [(rem_c, false), (0, false)]
        }
    }

    #[inline]
    pub(super) fn wall_for_hand_with_kita(
        &self,
        hand: &HandCounts,
        kita_dora: u8,
    ) -> ([u8; NUM_TILES], u32) {
        let mut wall = [0u8; NUM_TILES];
        let mut total = 0u32;
        let extra_kita = kita_dora.saturating_sub(self.base_kita_dora);
        let ankans = self.locked_ankans_slice();
        for k in 0..NUM_TILES {
            if ankans.iter().any(|&ak| (ak as usize) == k) {
                continue;
            }
            let mut r = self.base_pool[k].saturating_sub(hand.counts[k]);
            if k == TILE_NORTH && extra_kita > 0 {
                r = r.saturating_sub(extra_kita);
            }
            wall[k] = r;
            total += r as u32;
        }
        (wall, total)
    }

    #[inline]
    pub(super) fn wall_for_hand(&self, hand: &HandCounts) -> ([u8; NUM_TILES], u32) {
        self.wall_for_hand_with_kita(hand, self.base_kita_dora)
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under immediate Riichi lock-in
    /// returning **gross** expected winning score (before deducting the 1,000-pt Riichi stick).
    /// Recursively folds in 3P Kita (`4z`) extraction draws with Rinshan Kaihou (at most 4 deep).
    pub(super) fn eval_tenpai_riichi_gross(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        self.eval_tenpai_riichi_gross_inner(
            hand,
            is_turn1_daburi,
            false,
            true,
            discarded_mask,
            kita_dora,
        )
    }

    /// Evaluates an already-active Riichi continuation where Ippatsu is no longer eligible
    /// (e.g., after Tsumogiri, Riichi Okuri-kan, or Kita extraction while Riichi-locked).
    pub(super) fn eval_tenpai_riichi_gross_no_ippatsu(
        &self,
        hand: &HandCounts,
        force_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        self.eval_tenpai_riichi_gross_inner(
            hand,
            false,
            force_daburi,
            false,
            discarded_mask,
            kita_dora,
        )
    }

    pub(super) fn eval_tenpai_riichi_gross_inner(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        force_daburi_all_rem: bool,
        allow_ippatsu: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let is_furiten_now = self.tracks_furiten()
            && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count);
        let fur_tp = if is_furiten_now { 1.0f32 } else { 0.0f32 };
        // At rem_draws == 0, still tenpai (1.0) but 0 draws left to win
        out[0] = TurnEval {
            tenpai_prob: 1.0,
            win_prob: 0.0,
            expected_score: 0.0,
            furiten_tenpai_prob: fur_tp,
            riichi_stick_cost: 0.0,
        };

        let (wall, total_unseen) = self.wall_for_hand_with_kita(hand, kita_dora);
        if total_unseen == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let uk = ukeire_with_melds(&hand.counts, &wall, self.ankan_count);
        if uk.total_count == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let u_total = uk.total_count as f64;
        let inv_u = 1.0 / u_total;
        let use_wait_weights = self.use_wait_weights();

        // Weighted average uradora-expected score over winning tiles for 4 situational combinations:
        // [0] normal, [1] ippatsu, [2] haitei/houtei, [3] ippatsu + haitei/houtei
        let mut avg_tsumo = [0.0f64; 4];
        let mut avg_tsumo_daburi = [0.0f64; 4];
        let mut avg_ron = [0.0f64; 4];
        let mut avg_ron_daburi = [0.0f64; 4];
        let mut u_ron_weighted = 0.0f64;

        let realistic_ron = self.use_realistic_ron();
        let north_is_wait = uk.tiles.iter().any(|ut| ut.kind as usize == TILE_NORTH);
        let can_kita_in_tenpai =
            self.rules.kita_enabled() && !north_is_wait && wall[TILE_NORTH] > 0 && kita_dora < 4;
        let mut avg_rinshan = 0.0f64;
        let mut avg_rinshan_daburi = 0.0f64;

        let compute_daburi = (is_turn1_daburi || force_daburi_all_rem) && self.rules.double_riichi;
        let mut win_counts = hand.counts;
        let mut win_wall = wall;

        for ut in &uk.tiles {
            if self.truncated || self.is_cancelled() {
                break;
            }
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            let ron_w = if use_wait_weights {
                self.effective_wait_ron_weight(c)
            } else {
                1.0
            };
            u_ron_weighted += (rem_c as f64) * ron_w;

            win_counts[c] += 1;
            win_wall[c] -= 1;

            let dora = count_dora_for_with_ankans(
                &win_counts,
                self.locked_ankans_slice(),
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            );
            let unknown_r = self.unknown_riichi_indicators();
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (self.visible_akadora & aka_bit) == 0;

            let branches: [(u8, u8); 2] = if can_draw_red {
                [
                    (1, hand.akadora_count() + 1),
                    (rem_c - 1, hand.akadora_count()),
                ]
            } else {
                [(rem_c, hand.akadora_count()), (0, 0)]
            };

            for &(weight, aka_cnt) in &branches {
                if weight == 0 {
                    continue;
                }
                let p_tile = (weight as f64) * inv_u;
                let w_ron_tile = (weight as f64) * ron_w;
                for mask in 0..4usize {
                    let is_ippatsu = (mask & 1) != 0;
                    let is_haitei = (mask & 2) != 0;
                    let ctx = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: true,
                        is_double_riichi: false,
                        is_ippatsu,
                        is_haitei,
                        is_rinshan: false,
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(ev) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &win_wall,
                        &ctx,
                        self.rules,
                        unknown_r,
                    ) {
                        avg_tsumo[mask] += p_tile * ev;
                    }
                    if realistic_ron {
                        let mut ctx_r = ctx;
                        ctx_r.is_tsumo = false;
                        if let Some(ev_r) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &win_wall,
                            &ctx_r,
                            self.rules,
                            unknown_r,
                        ) {
                            avg_ron[mask] += w_ron_tile * ev_r;
                        }
                    }
                    if compute_daburi {
                        let mut ctx_d = ctx;
                        ctx_d.is_double_riichi = true;
                        if let Some(ev_d) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &win_wall,
                            &ctx_d,
                            self.rules,
                            unknown_r,
                        ) {
                            avg_tsumo_daburi[mask] += p_tile * ev_d;
                        }
                        if realistic_ron {
                            let mut ctx_dr = ctx_d;
                            ctx_dr.is_tsumo = false;
                            if let Some(ev_dr) = expected_score_with_unknown_indicators(
                                &win_counts,
                                &win_wall,
                                &ctx_dr,
                                self.rules,
                                unknown_r,
                            ) {
                                avg_ron_daburi[mask] += w_ron_tile * ev_dr;
                            }
                        }
                    }
                }
                if can_kita_in_tenpai {
                    // Immediate Rinshan Kaihou Tsumo after extracting North (+1 kita_dora, no Ippatsu)
                    let mut rinshan_wall = win_wall;
                    rinshan_wall[TILE_NORTH] = rinshan_wall[TILE_NORTH].saturating_sub(1);
                    let dora_plus = count_dora_for_with_ankans(
                        &win_counts,
                        self.locked_ankans_slice(),
                        self.dora_indicators,
                        self.rules.sanma,
                        kita_dora + 1,
                    );
                    let ctx_rin = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: true,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei: false,
                        is_rinshan: true,
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
                        dora: dora_plus,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora: kita_dora + 1,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(ev_rin) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &rinshan_wall,
                        &ctx_rin,
                        self.rules,
                        unknown_r,
                    ) {
                        avg_rinshan += p_tile * ev_rin;
                    }
                    if compute_daburi {
                        let mut ctx_rin_d = ctx_rin;
                        ctx_rin_d.is_double_riichi = true;
                        if let Some(ev_rin_d) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &rinshan_wall,
                            &ctx_rin_d,
                            self.rules,
                            unknown_r,
                        ) {
                            avg_rinshan_daburi += p_tile * ev_rin_d;
                        }
                    }
                }
            }

            win_counts[c] -= 1;
            win_wall[c] += 1;
        }

        if u_ron_weighted > 1e-9 {
            let inv_ron = 1.0 / u_ron_weighted;
            for mask in 0..4usize {
                avg_ron[mask] *= inv_ron;
                avg_ron_daburi[mask] *= inv_ron;
            }
        }

        // Calling Kita while Riichi-locked cancels Ippatsu on subsequent turns (`allow_ippatsu = false`)
        let kita_next = if can_kita_in_tenpai {
            Some(self.eval_tenpai_riichi_gross_inner(
                hand,
                false,
                force_daburi_all_rem,
                false,
                discarded_mask,
                kita_dora + 1,
            ))
        } else {
            None
        };
        let kita_next_daburi = if can_kita_in_tenpai && is_turn1_daburi && self.rules.double_riichi
        {
            Some(self.eval_tenpai_riichi_gross_inner(
                hand,
                false,
                true,
                false,
                discarded_mask,
                kita_dora + 1,
            ))
        } else {
            None
        };
        let rem_north_f = if can_kita_in_tenpai {
            wall[TILE_NORTH] as f64
        } else {
            0.0
        };

        let is_furiten = is_furiten_now;

        let r_f = total_unseen as f64;
        if self.is_realistic() {
            let k_riichi = self.effective_k_riichi();
            let ron_mult = if !realistic_ron || is_furiten {
                0.0
            } else {
                (k_riichi - 1.0).max(0.0)
            };
            let ippatsu_keep = self.ippatsu_keep();
            let use_cutoff = self.use_cutoff();

            for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
                let use_daburi = self.rules.double_riichi
                    && (force_daburi_all_rem || (is_turn1_daburi && rem + 1 == self.max_turns));
                let k_next_active = if use_daburi {
                    kita_next_daburi.as_ref().or(kita_next.as_ref())
                } else {
                    kita_next.as_ref()
                };
                let s_t_arr = if use_daburi {
                    &avg_tsumo_daburi
                } else {
                    &avg_tsumo
                };
                let s_r_arr = if use_daburi {
                    &avg_ron_daburi
                } else {
                    &avg_ron
                };
                let rinshan_score = if use_daburi {
                    avg_rinshan_daburi
                } else {
                    avg_rinshan
                };

                let mut direct_wp = 0.0f64;
                let mut direct_ev = 0.0f64;
                let mut kita_cont_wp = 0.0f64;
                let mut kita_cont_ev = 0.0f64;
                let mut surv = 1.0f64;

                for j in 1..=rem {
                    let denom_f = if self.rules.tenpai_exact_without_replacement {
                        let d = (total_unseen as isize) - ((j - 1) as isize);
                        if d <= 0 {
                            break;
                        }
                        d as f64
                    } else {
                        r_f
                    };
                    let p_t = (u_total / denom_f).min(1.0);
                    let p_r_unit = (u_ron_weighted / denom_f).min(0.999999);
                    let (p_hit, w_tsumo, w_ron) = competing_risks_split(p_t, p_r_unit, ron_mult);

                    let haitei_bit = if j == rem { 2 } else { 0 };
                    let (score_t, score_r) = if allow_ippatsu && j == 1 {
                        (
                            ippatsu_keep * s_t_arr[haitei_bit | 1]
                                + (1.0 - ippatsu_keep) * s_t_arr[haitei_bit],
                            ippatsu_keep * s_r_arr[haitei_bit | 1]
                                + (1.0 - ippatsu_keep) * s_r_arr[haitei_bit],
                        )
                    } else {
                        (s_t_arr[haitei_bit], s_r_arr[haitei_bit])
                    };

                    let p_j = surv * p_hit;
                    direct_wp += p_j;
                    direct_ev += p_j * (w_tsumo * score_t + w_ron * score_r);

                    let turn_cutoff_surv = if use_cutoff {
                        let table_turn = self.max_turns.saturating_sub(rem) + j;
                        1.0 - self.cutoff_hazard(table_turn)
                    } else {
                        1.0
                    };

                    if j < rem {
                        if let Some(k_next) = k_next_active {
                            let p_not_hit = 1.0 - p_hit;
                            let p_kita_cond = if denom_f > u_total + 1.0 {
                                (rem_north_f / (denom_f - u_total)).min(1.0)
                            } else {
                                0.0
                            };
                            let p_kita_j = surv * p_not_hit * p_kita_cond;
                            if p_kita_j > 1e-12 {
                                let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                                let rem_after = rem - j;
                                let next_e = k_next[rem_after];
                                direct_wp += p_kita_j * p_rinshan;
                                direct_ev += p_kita_j * p_rinshan * rinshan_score;
                                let cont_weight = p_kita_j * (1.0 - p_rinshan) * turn_cutoff_surv;
                                kita_cont_wp += cont_weight * (next_e.win_prob as f64);
                                kita_cont_ev += cont_weight * (next_e.expected_score as f64);
                            }
                            surv *= p_not_hit * (1.0 - p_kita_cond) * turn_cutoff_surv;
                        } else {
                            surv *= (1.0 - p_hit) * turn_cutoff_surv;
                        }
                    } else {
                        surv *= (1.0 - p_hit) * turn_cutoff_surv;
                    }

                    if surv <= 1e-12 {
                        break;
                    }
                }

                if !realistic_ron && is_furiten {
                    let scale = furiten_penalty_ratio(direct_wp, k_riichi);
                    direct_wp *= scale;
                    direct_ev *= scale;
                }

                // Add renchan bonus ONLY on direct wins; `kita_cont_ev` already includes it via recursion.
                let renchan = self.renchan_bonus();
                direct_ev += direct_wp * renchan;

                let win_prob = direct_wp + kita_cont_wp;
                let ev_score = direct_ev + kita_cont_ev;

                *slot = TurnEval {
                    tenpai_prob: 1.0,
                    win_prob: win_prob as f32,
                    expected_score: ev_score as f32,
                    furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
                    riichi_stick_cost: 0.0,
                };
            }

            return out;
        }

        // Classic Solo Tsumo-only mode (with optional saturation-aware furiten penalty)
        let solo_fur_k = self.effective_k_riichi();
        for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
            let use_daburi = self.rules.double_riichi
                && (force_daburi_all_rem || (is_turn1_daburi && rem + 1 == self.max_turns));
            let k_next_active = if use_daburi {
                kita_next_daburi.as_ref().or(kita_next.as_ref())
            } else {
                kita_next.as_ref()
            };
            let scores = if use_daburi {
                &avg_tsumo_daburi
            } else {
                &avg_tsumo
            };
            let rinshan_score = if use_daburi {
                avg_rinshan_daburi
            } else {
                avg_rinshan
            };

            let mut direct_wp = 0.0f64;
            let mut direct_ev = 0.0f64;
            let mut kita_cont_wp = 0.0f64;
            let mut kita_cont_ev = 0.0f64;
            let mut surv = 1.0f64;

            for j in 1..=rem {
                let denom_f = if self.rules.tenpai_exact_without_replacement {
                    let d = (total_unseen as isize) - ((j - 1) as isize);
                    if d <= 0 {
                        break;
                    }
                    d as f64
                } else {
                    r_f
                };
                let p_hit = (u_total / denom_f).min(1.0);
                let p_j = surv * p_hit;
                let mask =
                    (if allow_ippatsu && j == 1 { 1 } else { 0 }) | (if j == rem { 2 } else { 0 });
                direct_wp += p_j;
                direct_ev += p_j * scores[mask];

                if j < rem {
                    if let Some(k_next) = k_next_active {
                        let p_not_hit = 1.0 - p_hit;
                        let p_kita_cond = if denom_f > u_total + 1.0 {
                            (rem_north_f / (denom_f - u_total)).min(1.0)
                        } else {
                            0.0
                        };
                        let p_kita_j = surv * p_not_hit * p_kita_cond;
                        if p_kita_j > 1e-12 {
                            let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                            let rem_after = rem - j;
                            let next_e = k_next[rem_after];
                            direct_wp += p_kita_j * p_rinshan;
                            direct_ev += p_kita_j * p_rinshan * rinshan_score;
                            kita_cont_wp += p_kita_j * (1.0 - p_rinshan) * (next_e.win_prob as f64);
                            kita_cont_ev +=
                                p_kita_j * (1.0 - p_rinshan) * (next_e.expected_score as f64);
                        }
                        surv *= p_not_hit * (1.0 - p_kita_cond);
                    } else {
                        surv *= 1.0 - p_hit;
                    }
                } else {
                    surv *= 1.0 - p_hit;
                }

                if surv <= 1e-12 {
                    break;
                }
            }

            if is_furiten {
                let scale = furiten_penalty_ratio(direct_wp, solo_fur_k);
                direct_wp *= scale;
                direct_ev *= scale;
            }

            let win_prob = direct_wp + kita_cont_wp;
            let ev_score = direct_ev + kita_cont_ev;

            *slot = TurnEval {
                tenpai_prob: 1.0,
                win_prob: win_prob as f32,
                expected_score: ev_score as f32,
                furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
                riichi_stick_cost: 0.0,
            };
        }

        out
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under immediate Riichi lock-in.
    /// In Realistic mode, deducts the 1,000-pt Riichi deposit stick on non-wins (`-1000 * (1 - P(win))`).
    pub(super) fn eval_tenpai_riichi(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out =
            self.eval_tenpai_riichi_gross(hand, is_turn1_daburi, discarded_mask, kita_dora);
        if self.is_realistic() {
            for slot in out.iter_mut().take(self.max_turns + 1).skip(1) {
                let stick = RIICHI_STICK_COST * (1.0 - (slot.win_prob as f64));
                let net = (slot.expected_score as f64) - stick;
                slot.expected_score = net as f32;
                slot.riichi_stick_cost = stick as f32;
            }
        }
        out
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under static Dama (no Riichi stick,
    /// no Ippatsu, no Uradora; uses `k_dama` for closed-Ron waits that carry a valid yaku, and
    /// Menzen Tsumo on all waits). Used in Realistic mode so future tenpai and late-turn / high-yaku
    /// hands can rationally stay Dama instead of forcing a negative-EV or lower-EV Riichi.
    pub(super) fn eval_tenpai_dama_static(
        &self,
        hand: &HandCounts,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let is_furiten_now = self.tracks_furiten()
            && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count);
        let fur_tp = if is_furiten_now { 1.0f32 } else { 0.0f32 };
        out[0] = TurnEval {
            tenpai_prob: 1.0,
            win_prob: 0.0,
            expected_score: 0.0,
            furiten_tenpai_prob: fur_tp,
            riichi_stick_cost: 0.0,
        };

        let (wall, total_unseen) = self.wall_for_hand_with_kita(hand, kita_dora);
        if total_unseen == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let uk = ukeire_with_melds(&hand.counts, &wall, self.ankan_count);
        if uk.total_count == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let u_total = uk.total_count as f64;
        let inv_u = 1.0 / u_total;
        let use_wait_weights = self.use_wait_weights();
        let realistic_ron = self.use_realistic_ron();
        let unknown_d = self.unknown_dama_indicators();
        let north_is_wait = uk.tiles.iter().any(|ut| ut.kind as usize == TILE_NORTH);
        let can_kita_in_tenpai =
            self.rules.kita_enabled() && !north_is_wait && wall[TILE_NORTH] > 0 && kita_dora < 4;

        // [0] normal turn, [1] haitei/houtei final turn
        let mut avg_tsumo = [0.0f64; 2];
        let mut avg_ron = [0.0f64; 2];
        let mut u_ron_weighted = [0.0f64; 2];
        let mut avg_rinshan = 0.0f64;

        let mut win_counts = hand.counts;
        let mut win_wall = wall;

        for ut in &uk.tiles {
            if self.truncated || self.is_cancelled() {
                break;
            }
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            let ron_w = if use_wait_weights {
                self.effective_wait_ron_weight(c)
            } else {
                1.0
            };

            win_counts[c] += 1;
            win_wall[c] -= 1;

            let dora = count_dora_for_with_ankans(
                &win_counts,
                self.locked_ankans_slice(),
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            );
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (self.visible_akadora & aka_bit) == 0;

            let branches: [(u8, u8); 2] = if can_draw_red {
                [
                    (1, hand.akadora_count() + 1),
                    (rem_c - 1, hand.akadora_count()),
                ]
            } else {
                [(rem_c, hand.akadora_count()), (0, 0)]
            };

            for &(weight, aka_cnt) in &branches {
                if weight == 0 {
                    continue;
                }
                let p_tile = (weight as f64) * inv_u;
                let w_ron_tile = (weight as f64) * ron_w;

                for haitei_idx in 0..2usize {
                    let is_haitei = haitei_idx == 1 && self.rules.haitei;
                    let ctx_t = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei,
                        is_rinshan: false,
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(pts) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &win_wall,
                        &ctx_t,
                        self.rules,
                        unknown_d,
                    ) {
                        avg_tsumo[haitei_idx] += p_tile * pts;
                    }
                    if realistic_ron {
                        let ctx_r = WinContext {
                            is_tsumo: false,
                            ..ctx_t
                        };
                        if let Some(pts) = expected_score_with_unknown_indicators(
                            &win_counts,
                            &win_wall,
                            &ctx_r,
                            self.rules,
                            unknown_d,
                        ) {
                            u_ron_weighted[haitei_idx] += w_ron_tile;
                            avg_ron[haitei_idx] += w_ron_tile * pts;
                        }
                    }
                }

                if can_kita_in_tenpai {
                    let mut rinshan_wall = win_wall;
                    rinshan_wall[TILE_NORTH] = rinshan_wall[TILE_NORTH].saturating_sub(1);
                    let next_kita = kita_dora + 1;
                    let dora_k = count_dora_for_with_ankans(
                        &win_counts,
                        self.locked_ankans_slice(),
                        self.dora_indicators,
                        self.rules.sanma,
                        next_kita,
                    );
                    let ctx_rin = WinContext {
                        win_tile: c as u8,
                        is_tsumo: true,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei: false,
                        is_rinshan: true,
                        is_chankan: false,
                        is_tenhou: false,
                        is_chiihou: false,
                        dora: dora_k,
                        akadora: aka_cnt,
                        uradora: 0,
                        kita_dora: next_kita,
                        ankans: self.locked_ankans,
                        ankan_count: self.ankan_count,
                    };
                    if let Some(pts) = expected_score_with_unknown_indicators(
                        &win_counts,
                        &rinshan_wall,
                        &ctx_rin,
                        self.rules,
                        unknown_d,
                    ) {
                        avg_rinshan += p_tile * pts;
                    }
                }
            }

            win_counts[c] -= 1;
            win_wall[c] += 1;
        }

        for haitei_idx in 0..2usize {
            if u_ron_weighted[haitei_idx] > 1e-9 {
                avg_ron[haitei_idx] /= u_ron_weighted[haitei_idx];
            }
        }

        let kita_next = if can_kita_in_tenpai {
            Some(self.eval_tenpai_dama_static(hand, discarded_mask, kita_dora + 1))
        } else {
            None
        };
        let rem_north_f = if can_kita_in_tenpai {
            wall[TILE_NORTH] as f64
        } else {
            0.0
        };

        let is_furiten = is_furiten_now;

        let r_f = total_unseen as f64;
        // `effective_k_dama()` returns `furiten_k` in ClassicSolo and `realistic_k_dama` (scaled for 3P) in Realistic
        let k_dama = self.effective_k_dama();
        let ron_mult = if !realistic_ron || is_furiten {
            0.0
        } else {
            (k_dama - 1.0).max(0.0)
        };
        let use_cutoff = self.use_cutoff();

        for (rem, slot) in out.iter_mut().enumerate().take(self.max_turns + 1).skip(1) {
            let mut direct_wp = 0.0f64;
            let mut direct_ev = 0.0f64;
            let mut kita_cont_wp = 0.0f64;
            let mut kita_cont_ev = 0.0f64;
            let mut surv = 1.0f64;

            for j in 1..=rem {
                let denom_f = if self.rules.tenpai_exact_without_replacement {
                    let d = (total_unseen as isize) - ((j - 1) as isize);
                    if d <= 0 {
                        break;
                    }
                    d as f64
                } else {
                    r_f
                };
                let haitei_idx = usize::from(j == rem);
                let p_t = (u_total / denom_f).min(1.0);
                let u_ron_turn = u_ron_weighted[haitei_idx];
                let p_r_unit = (u_ron_turn / denom_f).min(0.999999);
                let (p_hit, w_tsumo, w_ron) = competing_risks_split(p_t, p_r_unit, ron_mult);

                let p_j = surv * p_hit;
                direct_wp += p_j;
                direct_ev += p_j * (w_tsumo * avg_tsumo[haitei_idx] + w_ron * avg_ron[haitei_idx]);

                let turn_cutoff_surv = if use_cutoff {
                    let table_turn = self.max_turns.saturating_sub(rem) + j;
                    1.0 - self.cutoff_hazard(table_turn)
                } else {
                    1.0
                };

                if j < rem {
                    if let Some(ref k_next) = kita_next {
                        let p_not_hit = 1.0 - p_hit;
                        let p_kita_cond = if denom_f > u_total + 1.0 {
                            (rem_north_f / (denom_f - u_total)).min(1.0)
                        } else {
                            0.0
                        };
                        let p_kita_j = surv * p_not_hit * p_kita_cond;
                        if p_kita_j > 1e-12 {
                            let p_rinshan = (u_total / (denom_f - 1.0).max(1.0)).min(1.0);
                            let rem_after = rem - j;
                            let next_e = k_next[rem_after];
                            direct_wp += p_kita_j * p_rinshan;
                            direct_ev += p_kita_j * p_rinshan * avg_rinshan;
                            let cont_weight = p_kita_j * (1.0 - p_rinshan) * turn_cutoff_surv;
                            kita_cont_wp += cont_weight * (next_e.win_prob as f64);
                            kita_cont_ev += cont_weight * (next_e.expected_score as f64);
                        }
                        surv *= p_not_hit * (1.0 - p_kita_cond) * turn_cutoff_surv;
                    } else {
                        surv *= (1.0 - p_hit) * turn_cutoff_surv;
                    }
                } else {
                    surv *= (1.0 - p_hit) * turn_cutoff_surv;
                }

                if surv <= 1e-12 {
                    break;
                }
            }

            if !realistic_ron && is_furiten {
                let scale = furiten_penalty_ratio(direct_wp, k_dama);
                direct_wp *= scale;
                direct_ev *= scale;
            }

            // Add renchan bonus ONLY on direct wins; `kita_cont_ev` already includes it via recursion.
            let renchan = self.renchan_bonus();
            direct_ev += direct_wp * renchan;

            let win_prob = direct_wp + kita_cont_wp;
            let ev_score = direct_ev + kita_cont_ev;

            *slot = TurnEval {
                tenpai_prob: 1.0,
                win_prob: win_prob as f32,
                expected_score: ev_score as f32,
                furiten_tenpai_prob: if is_furiten { 1.0 } else { 0.0 },
                riichi_stick_cost: 0.0,
            };
        }

        out
    }

    /// Evaluates a 13-tile Tenpai hand choosing the higher EV of Riichi vs. static Dama at every
    /// remaining-turn horizon `rem` in Realistic mode. In Classic Solo mode (no Riichi stick,
    /// Tsumo-only), Riichi strictly dominates static Dama so only Riichi is evaluated.
    pub(super) fn eval_tenpai_best(
        &self,
        hand: &HandCounts,
        is_turn1_daburi: bool,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = self.eval_tenpai_riichi(hand, is_turn1_daburi, discarded_mask, kita_dora);
        if !self.is_realistic() {
            return out;
        }
        let dama = self.eval_tenpai_dama_static(hand, discarded_mask, kita_dora);
        for rem in 1..=self.max_turns {
            if dama[rem].expected_score > out[rem].expected_score {
                out[rem] = dama[rem];
            }
        }
        out
    }

    /// Recursive vectorized DP for a 13-tile hand `hand` with known `cur_shanten >= 0`.
    pub(super) fn eval_hand_13(
        &mut self,
        hand: HandCounts,
        cur_shanten: i8,
        tegawari_budget: u8,
        discarded_mask: u64,
        kita_dora: u8,
    ) -> [TurnEval; MAX_TURNS_CAP + 1] {
        if cur_shanten <= 0 {
            let is_fur = self.tracks_furiten()
                && is_tenpai_furiten_with_melds(&hand.counts, discarded_mask, self.ankan_count);
            let tkey = hand.to_u128_key((kita_dora & 0x07) | (u8::from(is_fur) << 4));
            if let Some(cached) = self.tenpai_cache.get(&tkey) {
                return *cached;
            }
            let val = self.eval_tenpai_best(&hand, false, discarded_mask, kita_dora);
            if self.tenpai_cache.len() < self.options.max_cache_states {
                self.tenpai_cache.insert(tkey, val);
            }
            return val;
        }

        let track_fur = self.tracks_furiten();
        let mask_key = if track_fur {
            discarded_mask & relevant_wait_mask(&hand.counts, cur_shanten, tegawari_budget)
        } else {
            0
        };
        let extra_tag = (tegawari_budget & 0x0F) | ((kita_dora & 0x07) << 4);
        let key = (hand.to_u128_key(extra_tag), mask_key);
        if let Some(cached) = self.cache.get(&key) {
            return *cached;
        }

        if self.is_cancelled() || self.cache.len() >= self.options.max_cache_states {
            self.truncated = true;
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let (wall, total_unseen) = self.wall_for_hand_with_kita(&hand, kita_dora);
        if total_unseen == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let uk = ukeire_with_melds(&hand.counts, &wall, self.ankan_count);
        let can_tegawari = tegawari_budget > 0 && (cur_shanten == 1 || cur_shanten == 2);
        if uk.total_count == 0 && !can_tegawari {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        // Pre-compute future Kita free-reroll branch if 3P Kita is enabled and North remains in wall
        let kita_rem = if self.rules.kita_enabled() && kita_dora < 4 {
            wall[TILE_NORTH]
        } else {
            0
        };
        let kita_vec = if kita_rem > 0 {
            Some(self.eval_hand_13(
                hand,
                cur_shanten,
                tegawari_budget,
                discarded_mask,
                kita_dora + 1,
            ))
        } else {
            None
        };

        // Allow same-shanten tegawari (and furiten-aware refusal of weak shanten advances)
        // whenever `tegawari_budget > 0` at 1- or 2-shanten.
        let run_tegawari_here = tegawari_budget > 0
            && !self.truncated
            && !self.is_cancelled()
            && (cur_shanten == 1 || cur_shanten == 2);
        let max_suit_cnt = |counts: &[u8; NUM_TILES]| -> u8 {
            let m: u8 = counts[0..9].iter().sum();
            let p: u8 = counts[9..18].iter().sum();
            let s: u8 = counts[18..27].iter().sum();
            m.max(p).max(s)
        };
        let prune_tegawari = cur_shanten == 2 || (cur_shanten == 1 && tegawari_budget >= 2);
        let base_uk_total = if run_tegawari_here && prune_tegawari {
            uk.total_count
        } else {
            0
        };
        let base_dora_total = if run_tegawari_here && prune_tegawari {
            count_dora_for_with_ankans(
                &hand.counts,
                self.locked_ankans_slice(),
                self.dora_indicators,
                self.rules.sanma,
                kita_dora,
            ) + hand.akadora_count()
        } else {
            0
        };
        let base_max_suit = if run_tegawari_here && prune_tegawari {
            max_suit_cnt(&hand.counts)
        } else {
            0
        };
        let base_yaochuu = if run_tegawari_here && prune_tegawari {
            yaochuu_count(&hand.counts)
        } else {
            0
        };

        // Collect all (weight, best_child_vec_per_rem) for effective draws.
        // For each effective draw `c` (split by red 5), examine all shanten-advancing discards
        // (`cur_shanten - 1`) AND, when `run_tegawari_here` is active, same-shanten discards
        // (`cur_shanten`, `tegawari_budget - 1`) — including furiten-aware tsumogiri (`d == c`)
        // and same-shanten tegawari swaps (`d != c`) so bad side blocks never force EV-losing advances.
        struct DrawBranches {
            kind: u8,
            weight: f32,
            candidates: Vec<(u8, [TurnEval; MAX_TURNS_CAP + 1])>,
        }

        let mut draw_list: Vec<DrawBranches> = Vec::with_capacity(uk.tiles.len() + 3);
        let mut eff_kind_mask = 0u64;
        let mut accounted_weight_sum = 0u32;

        for ut in &uk.tiles {
            if self.truncated || self.is_cancelled() {
                break;
            }
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            eff_kind_mask |= 1u64 << c;
            accounted_weight_sum += rem_c as u32;

            let aka_bit = kind_akadora_bit(c);
            let splits = self.red_five_splits(&hand, c, rem_c);

            for &(w, is_red_draw) in &splits {
                if w == 0 {
                    continue;
                }
                let mut h14 = hand;
                h14.counts[c] += 1;
                if is_red_draw {
                    h14.akadora |= aka_bit;
                }

                let target_sh = cur_shanten - 1;
                let mut cand_vecs = Vec::with_capacity(12);

                for d in 0..NUM_TILES {
                    if h14.counts[d] == 0 {
                        continue;
                    }
                    let mut h13 = h14;
                    h13.counts[d] -= 1;
                    // Dominance pruning: if discarding a 5 and only 1 copy existed (and it was red), clear red bit;
                    // if >= 2 copies existed, always keep the red 5!
                    let d_aka = kind_akadora_bit(d);
                    if d_aka != 0 && (h13.akadora & d_aka) != 0 && h13.counts[d] == 0 {
                        h13.akadora &= !d_aka;
                    }

                    let sh13 = shanten_with_melds(&h13.counts, self.ankan_count);
                    if sh13 == target_sh {
                        let next_budget =
                            advance_tegawari_budget(self.options, target_sh, tegawari_budget);
                        let next_mask = if track_fur {
                            discarded_mask | (1u64 << d)
                        } else {
                            0
                        };
                        let v =
                            self.eval_hand_13(h13, target_sh, next_budget, next_mask, kita_dora);
                        cand_vecs.push((d as u8, v));
                    } else if run_tegawari_here && sh13 == cur_shanten {
                        // On outer 2-step 1-shanten tegawari, prune swaps that lose ukeire without
                        // gaining dora, flush progress, or shedding terminals/honors (always keep d == c).
                        if cur_shanten == 1 && tegawari_budget >= 2 && d != c {
                            let (w13, _) = self.wall_for_hand_with_kita(&h13, kita_dora);
                            let uk13 = ukeire_with_melds(&h13.counts, &w13, self.ankan_count);
                            let dora13 = count_dora_for_with_ankans(
                                &h13.counts,
                                self.locked_ankans_slice(),
                                self.dora_indicators,
                                self.rules.sanma,
                                kita_dora,
                            ) + h13.akadora_count();
                            let suit13 = max_suit_cnt(&h13.counts);
                            let yao13 = yaochuu_count(&h13.counts);
                            if uk13.total_count < base_uk_total
                                && dora13 <= base_dora_total
                                && suit13 <= base_max_suit
                                && yao13 >= base_yaochuu
                            {
                                continue;
                            }
                        }
                        let next_mask = if track_fur {
                            discarded_mask | (1u64 << d)
                        } else {
                            0
                        };
                        let v = self.eval_hand_13(
                            h13,
                            cur_shanten,
                            tegawari_budget - 1,
                            next_mask,
                            kita_dora,
                        );
                        cand_vecs.push((d as u8, v));
                    }
                }

                if !cand_vecs.is_empty() {
                    draw_list.push(DrawBranches {
                        kind: c as u8,
                        weight: w as f32,
                        candidates: cand_vecs,
                    });
                }
            }
        }

        // Same-shanten improvement (tegawari) on non-ukeire connected draws:
        // Controlled directly by `tegawari_budget` (assigned via `root_tegawari_budget` / `advance_tegawari_budget`).
        let mut tegawari_list: Vec<DrawBranches> = Vec::new();
        if run_tegawari_here {
            let mut conn_mask = connected_tiles_mask(&hand.counts, cur_shanten) & !eff_kind_mask;
            while conn_mask != 0 {
                if self.truncated || self.is_cancelled() {
                    break;
                }
                let c = conn_mask.trailing_zeros() as usize;
                conn_mask &= conn_mask - 1;
                let rem_c = wall[c];
                if rem_c == 0 || hand.counts[c] >= 4 {
                    continue;
                }

                let aka_bit = kind_akadora_bit(c);
                let can_draw_red = self.rules.akadora
                    && self.rules.allows_akadora(c)
                    && aka_bit != 0
                    && (hand.akadora & aka_bit) == 0
                    && (self.visible_akadora & aka_bit) == 0;

                let splits: [(u8, bool); 2] = if can_draw_red {
                    [(1, true), (rem_c - 1, false)]
                } else {
                    [(rem_c, false), (0, false)]
                };

                let mut added_w = 0u32;
                for &(w, is_red_draw) in &splits {
                    if w == 0 {
                        continue;
                    }
                    let mut h14 = hand;
                    h14.counts[c] += 1;
                    if is_red_draw {
                        h14.akadora |= aka_bit;
                    }

                    let mut cand_vecs = Vec::with_capacity(6);
                    for d in 0..NUM_TILES {
                        if d == c || h14.counts[d] == 0 {
                            continue;
                        }
                        let mut h13 = h14;
                        h13.counts[d] -= 1;
                        let d_aka = kind_akadora_bit(d);
                        if d_aka != 0 && (h13.akadora & d_aka) != 0 && h13.counts[d] == 0 {
                            h13.akadora &= !d_aka;
                        }
                        if shanten_with_melds(&h13.counts, self.ankan_count) == cur_shanten {
                            if prune_tegawari {
                                let (w13, _) = self.wall_for_hand_with_kita(&h13, kita_dora);
                                let uk13 = ukeire_with_melds(&h13.counts, &w13, self.ankan_count);
                                let dora13 = count_dora_for_with_ankans(
                                    &h13.counts,
                                    self.locked_ankans_slice(),
                                    self.dora_indicators,
                                    self.rules.sanma,
                                    kita_dora,
                                ) + h13.akadora_count();
                                let suit13 = max_suit_cnt(&h13.counts);
                                let yao13 = yaochuu_count(&h13.counts);
                                let skip = if cur_shanten == 2 {
                                    // At 2-shanten, require better ukeire, more dora, flush progress,
                                    // or shedding a terminal/honor tile toward Tanyao/middle shape.
                                    uk13.total_count <= base_uk_total
                                        && dora13 <= base_dora_total
                                        && suit13 <= base_max_suit
                                        && yao13 >= base_yaochuu
                                } else {
                                    // On the outer step of 2-step 1-shanten tegawari, skip strictly
                                    // downgrading swaps that lose ukeire without gaining dora, flush, or Tanyao progress.
                                    uk13.total_count < base_uk_total
                                        && dora13 <= base_dora_total
                                        && suit13 <= base_max_suit
                                        && yao13 >= base_yaochuu
                                };
                                if skip {
                                    continue;
                                }
                            }
                            let next_mask = if track_fur {
                                discarded_mask | (1u64 << d)
                            } else {
                                0
                            };
                            let v = self.eval_hand_13(
                                h13,
                                cur_shanten,
                                tegawari_budget - 1,
                                next_mask,
                                kita_dora,
                            );
                            cand_vecs.push((d as u8, v));
                        }
                    }

                    if !cand_vecs.is_empty() {
                        added_w += w as u32;
                        tegawari_list.push(DrawBranches {
                            kind: c as u8,
                            weight: w as f32,
                            candidates: cand_vecs,
                        });
                    }
                }
                accounted_weight_sum += added_w;
            }
        }

        // Track whether North (4z) was already handled inside `draw_list` or `tegawari_list`
        let north_in_lists = kita_rem > 0
            && (draw_list.iter().any(|b| b.kind as usize == TILE_NORTH)
                || tegawari_list.iter().any(|b| b.kind as usize == TILE_NORTH));
        let extra_kita_w = if kita_rem > 0 && !north_in_lists {
            kita_rem as u32
        } else {
            0
        };
        accounted_weight_sum += extra_kita_w;

        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let inv_r = 1.0f32 / (total_unseen as f32);
        let non_eff_w = (total_unseen.saturating_sub(accounted_weight_sum)) as f32;
        let use_cutoff = self.use_cutoff();

        for rem in 1..=self.max_turns {
            let prev_rem = rem - 1;
            let stay_eval = out[prev_rem];
            let opp_surv = if use_cutoff {
                let table_turn = self.max_turns.saturating_sub(rem) + 1;
                (1.0 - self.cutoff_hazard(table_turn)) as f32
            } else {
                1.0f32
            };

            // Accumulate normal draws (multiplied by `opp_surv` at the end) separately from
            // same-turn Kita rerolls (`kv[rem]`, which ALREADY include `opp_surv`).
            let mut sum_tp = non_eff_w * stay_eval.tenpai_prob;
            let mut sum_wp = non_eff_w * stay_eval.win_prob;
            let mut sum_ev = non_eff_w * stay_eval.expected_score;
            let mut sum_ftp = non_eff_w * stay_eval.furiten_tenpai_prob;
            let mut sum_stick = non_eff_w * stay_eval.riichi_stick_cost;
            let mut kita_tp = 0.0f32;
            let mut kita_wp = 0.0f32;
            let mut kita_ev = 0.0f32;
            let mut kita_ftp = 0.0f32;
            let mut kita_stick = 0.0f32;

            for br in &draw_list {
                let mut best_eval = TurnEval::default();
                let mut best_tie = u8::MAX;
                let mut initialized = false;

                for &(disc_kind, ref vec) in &br.candidates {
                    let e = vec[prev_rem];
                    let tie = TIE_BREAK_ORDER[disc_kind as usize];
                    let better = if !initialized {
                        true
                    } else if (e.expected_score - best_eval.expected_score).abs() > 1e-4 {
                        e.expected_score > best_eval.expected_score
                    } else if (e.win_prob - best_eval.win_prob).abs() > 1e-6 {
                        e.win_prob > best_eval.win_prob
                    } else if (e.tenpai_prob - best_eval.tenpai_prob).abs() > 1e-6 {
                        e.tenpai_prob > best_eval.tenpai_prob
                    } else {
                        tie < best_tie
                    };
                    if better {
                        best_eval = e;
                        best_tie = tie;
                        initialized = true;
                    }
                }

                // If drawing North (4z) in 3P (not on the final Haitei draw), compare keeping it
                // (`best_eval * opp_surv`) vs. extracting Kita (`kv[rem]`, which already includes `opp_surv`)
                let mut chose_kita = false;
                if rem > 1 && br.kind as usize == TILE_NORTH {
                    if let Some(ref kv) = kita_vec {
                        let ke = kv[rem];
                        if !initialized || ke.expected_score > best_eval.expected_score * opp_surv {
                            kita_tp += br.weight * ke.tenpai_prob;
                            kita_wp += br.weight * ke.win_prob;
                            kita_ev += br.weight * ke.expected_score;
                            kita_ftp += br.weight * ke.furiten_tenpai_prob;
                            kita_stick += br.weight * ke.riichi_stick_cost;
                            chose_kita = true;
                        }
                    }
                }
                if !chose_kita {
                    sum_tp += br.weight * best_eval.tenpai_prob;
                    sum_wp += br.weight * best_eval.win_prob;
                    sum_ev += br.weight * best_eval.expected_score;
                    sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
                    sum_stick += br.weight * best_eval.riichi_stick_cost;
                }
            }

            // Same-shanten improvement draws: baseline is tsumogiri (`stay_eval`),
            // upgrading only when a tegawari discard strictly improves EV / win_prob / tenpai_prob.
            for br in &tegawari_list {
                let mut best_eval = stay_eval;
                for &(_disc_kind, ref vec) in &br.candidates {
                    let e = vec[prev_rem];
                    let better = if (e.expected_score - best_eval.expected_score).abs() > 1e-4 {
                        e.expected_score > best_eval.expected_score
                    } else if (e.win_prob - best_eval.win_prob).abs() > 1e-6 {
                        e.win_prob > best_eval.win_prob
                    } else if (e.tenpai_prob - best_eval.tenpai_prob).abs() > 1e-6 {
                        e.tenpai_prob > best_eval.tenpai_prob
                    } else {
                        false
                    };
                    if better {
                        best_eval = e;
                    }
                }
                let mut chose_kita = false;
                if rem > 1 && br.kind as usize == TILE_NORTH {
                    if let Some(ref kv) = kita_vec {
                        let ke = kv[rem];
                        if ke.expected_score > best_eval.expected_score * opp_surv {
                            kita_tp += br.weight * ke.tenpai_prob;
                            kita_wp += br.weight * ke.win_prob;
                            kita_ev += br.weight * ke.expected_score;
                            kita_ftp += br.weight * ke.furiten_tenpai_prob;
                            kita_stick += br.weight * ke.riichi_stick_cost;
                            chose_kita = true;
                        }
                    }
                }
                if !chose_kita {
                    sum_tp += br.weight * best_eval.tenpai_prob;
                    sum_wp += br.weight * best_eval.win_prob;
                    sum_ev += br.weight * best_eval.expected_score;
                    sum_ftp += br.weight * best_eval.furiten_tenpai_prob;
                    sum_stick += br.weight * best_eval.riichi_stick_cost;
                }
            }

            // If North (4z) is non-effective for hand shape, calling Kita grants +1 dora + free reroll at `rem` (illegal on final draw `rem == 1`)
            if extra_kita_w > 0 {
                let kw = extra_kita_w as f32;
                let mut chose_kita = false;
                if rem > 1 {
                    if let Some(ref kv) = kita_vec {
                        let ke = kv[rem];
                        if ke.expected_score >= stay_eval.expected_score * opp_surv {
                            kita_tp += kw * ke.tenpai_prob;
                            kita_wp += kw * ke.win_prob;
                            kita_ev += kw * ke.expected_score;
                            kita_ftp += kw * ke.furiten_tenpai_prob;
                            kita_stick += kw * ke.riichi_stick_cost;
                            chose_kita = true;
                        }
                    }
                }
                if !chose_kita {
                    sum_tp += kw * stay_eval.tenpai_prob;
                    sum_wp += kw * stay_eval.win_prob;
                    sum_ev += kw * stay_eval.expected_score;
                    sum_ftp += kw * stay_eval.furiten_tenpai_prob;
                    sum_stick += kw * stay_eval.riichi_stick_cost;
                }
            }

            out[rem] = TurnEval {
                tenpai_prob: (sum_tp * opp_surv + kita_tp) * inv_r,
                win_prob: (sum_wp * opp_surv + kita_wp) * inv_r,
                expected_score: (sum_ev * opp_surv + kita_ev) * inv_r,
                furiten_tenpai_prob: (sum_ftp * opp_surv + kita_ftp) * inv_r,
                riichi_stick_cost: (sum_stick * opp_surv + kita_stick) * inv_r,
            };
        }

        if !self.truncated {
            self.cache.insert(key, out);
        }
        out
    }
}
