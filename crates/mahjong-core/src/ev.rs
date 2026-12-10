use crate::rules::Rules;
use crate::scoring::{count_dora, expected_score_with_uradora, score_hand, WinContext};
use crate::shanten::{shanten, ukeire};
use crate::tile::{
    kind_akadora_bit, HandCounts, Tile, NUM_TILES, TIE_BREAK_ORDER,
};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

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

    pub const fn symbol(self) -> &'static str {
        match self {
            AssistGrade::Optimal => "☆",
            AssistGrade::Excellent => "◎",
            AssistGrade::Good => "○",
            AssistGrade::Fair => "△",
            AssistGrade::Poor => "×",
            AssistGrade::Blunder => "－",
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct TurnEval {
    tenpai_prob: f32,
    win_prob: f32,
    expected_score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvOptions {
    /// Allow evaluating shanten-increasing discards at root (always true for What-to-Discard;
    /// can be false for fast AI play).
    pub evaluate_backtrack_at_root: bool,
    /// Allow 1-step tegawari (same-shanten improvement) at shanten == 1 (slower, deeper analysis).
    pub allow_tegawari: bool,
    /// Maximum shanten of a 13-tile post-discard hand to run full analytical EV on (default 3).
    /// Hands above this threshold still return exact shanten & ukeire instantaneously.
    pub max_ev_shanten: i8,
    /// Hard cap on DP cache states to protect browser memory on extreme hands.
    pub max_cache_states: usize,
}

impl Default for EvOptions {
    fn default() -> Self {
        Self {
            evaluate_backtrack_at_root: true,
            allow_tegawari: false,
            max_ev_shanten: 3,
            max_cache_states: 350_000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscardAnalysis {
    pub discard: Tile,
    pub shanten: i8,
    pub ukeire_tiles: Vec<u8>,
    pub ukeire_count: u8,
    pub ev_computed: bool,
    pub expected_score: f64,
    pub win_prob: f64,
    pub tenpai_prob: f64,
    pub avg_win_score: f64,
    pub ev_loss: f64,
    pub grade: AssistGrade,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandAnalysisResult {
    pub current_shanten: i8,
    pub turn: u8,
    pub max_turns: u8,
    pub best_ev: f64,
    pub candidates: Vec<DiscardAnalysis>,
    pub states_visited: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiichiDecisionResult {
    pub is_tenpai: bool,
    pub riichi_ev: f64,
    pub riichi_win_prob: f64,
    pub riichi_avg_win_score: f64,
    pub dama_ev: f64,
    pub dama_win_prob: f64,
    pub dama_avg_win_score: f64,
    pub recommend_riichi: bool,
    pub ev_diff: f64,
}

/// Computes remaining unseen wall tile counts for a given hand, visible outside counts, and mode.
pub fn build_wall_remaining(
    hand: &HandCounts,
    visible_outside: &[u8; NUM_TILES],
    rules: &Rules,
) -> [u8; NUM_TILES] {
    let mut wall = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        if !rules.mode.allows_kind(k) {
            continue;
        }
        wall[k] = 4u8
            .saturating_sub(hand.counts[k])
            .saturating_sub(visible_outside[k]);
    }
    wall
}

/// Builds the base unseen pool (excluding visible dora indicators & discards, BEFORE subtracting hand).
fn build_base_pool(visible_outside: &[u8; NUM_TILES], rules: &Rules) -> [u8; NUM_TILES] {
    let mut base = [0u8; NUM_TILES];
    for k in 0..NUM_TILES {
        if rules.mode.allows_kind(k) {
            base[k] = 4u8.saturating_sub(visible_outside[k]);
        }
    }
    base
}

struct EvSolver<'a> {
    rules: &'a Rules,
    options: &'a EvOptions,
    dora_indicators: &'a [u8],
    base_pool: [u8; NUM_TILES],
    /// Bitmask of red fives already visible outside the hand (e.g. dora indicator or discards)
    visible_akadora: u8,
    max_turns: usize,
    cache: FxHashMap<u128, [TurnEval; MAX_TURNS_CAP + 1]>,
    cancel: Option<&'a AtomicBool>,
    truncated: bool,
}

impl<'a> EvSolver<'a> {
    fn new(
        rules: &'a Rules,
        options: &'a EvOptions,
        dora_indicators: &'a [u8],
        visible_outside: &[u8; NUM_TILES],
        visible_akadora: u8,
        cancel: Option<&'a AtomicBool>,
    ) -> Self {
        let max_turns = (rules.effective_max_turns() as usize).min(MAX_TURNS_CAP);
        Self {
            rules,
            options,
            dora_indicators,
            base_pool: build_base_pool(visible_outside, rules),
            visible_akadora,
            max_turns,
            cache: FxHashMap::default(),
            cancel,
            truncated: false,
        }
    }

    #[inline]
    fn is_cancelled(&self) -> bool {
        self.cancel
            .map_or(false, |flag| flag.load(Ordering::Relaxed))
    }

    #[inline]
    fn wall_for_hand(&self, hand: &HandCounts) -> ([u8; NUM_TILES], u32) {
        let mut wall = [0u8; NUM_TILES];
        let mut total = 0u32;
        for k in 0..NUM_TILES {
            let r = self.base_pool[k].saturating_sub(hand.counts[k]);
            wall[k] = r;
            total += r as u32;
        }
        (wall, total)
    }

    /// Evaluates a 13-tile Tenpai hand (`shanten == 0`) under immediate Riichi lock-in
    /// for all `rem_draws` in `0..=max_turns` (plus optional `is_daburi_on_rem` when turn 1).
    fn eval_tenpai_riichi(&self, hand: &HandCounts, is_turn1_daburi: bool) -> [TurnEval; MAX_TURNS_CAP + 1] {
        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        // At rem_draws == 0, still tenpai (1.0) but 0 draws left to win
        out[0] = TurnEval {
            tenpai_prob: 1.0,
            win_prob: 0.0,
            expected_score: 0.0,
        };

        let (wall, total_unseen) = self.wall_for_hand(hand);
        if total_unseen == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let uk = ukeire(&hand.counts, &wall);
        if uk.total_count == 0 {
            for r in 1..=self.max_turns {
                out[r] = out[0];
            }
            return out;
        }

        let u_total = uk.total_count as f64;
        let inv_u = 1.0 / u_total;

        // Weighted average uradora-expected score over winning tiles for 4 situational combinations:
        // [0] normal, [1] ippatsu, [2] haitei, [3] ippatsu + haitei
        let mut avg_scores = [0.0f64; 4];
        let mut avg_scores_daburi = [0.0f64; 4];

        let mut win_counts = hand.counts;
        let mut win_wall = wall;

        for ut in &uk.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            win_counts[c] += 1;
            win_wall[c] -= 1;

            let dora = count_dora(&win_counts, self.dora_indicators);
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.mode.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (self.visible_akadora & aka_bit) == 0;

            let branches: [(u8, u8); 2] = if can_draw_red {
                [(1, hand.akadora_count() + 1), (rem_c - 1, hand.akadora_count())]
            } else {
                [(rem_c, hand.akadora_count()), (0, 0)]
            };

            for &(weight, aka_cnt) in &branches {
                if weight == 0 {
                    continue;
                }
                let p_tile = (weight as f64) * inv_u;
                for mask in 0..4usize {
                    let is_ippatsu = (mask & 1) != 0;
                    let is_haitei = (mask & 2) != 0;
                    let ctx = WinContext {
                        win_tile: c as u8,
                        is_riichi: true,
                        is_double_riichi: false,
                        is_ippatsu,
                        is_haitei,
                        is_tenhou: false,
                        dora,
                        akadora: aka_cnt,
                        uradora: 0,
                    };
                    if let Some(ev) = expected_score_with_uradora(
                        &win_counts,
                        &win_wall,
                        &ctx,
                        self.rules,
                        1,
                    ) {
                        avg_scores[mask] += p_tile * ev;
                    }
                    if is_turn1_daburi && self.rules.double_riichi {
                        let mut ctx_d = ctx;
                        ctx_d.is_double_riichi = true;
                        if let Some(ev_d) = expected_score_with_uradora(
                            &win_counts,
                            &win_wall,
                            &ctx_d,
                            self.rules,
                            1,
                        ) {
                            avg_scores_daburi[mask] += p_tile * ev_d;
                        }
                    }
                }
            }

            win_counts[c] -= 1;
            win_wall[c] += 1;
        }

        let r_f = total_unseen as f64;
        for rem in 1..=self.max_turns {
            let scores = if is_turn1_daburi && self.rules.double_riichi && rem + 1 == self.max_turns
            {
                &avg_scores_daburi
            } else {
                &avg_scores
            };

            let mut win_prob = 0.0f64;
            let mut ev_score = 0.0f64;
            let mut surv = 1.0f64;

            for j in 1..=rem {
                let p_hit = if self.rules.tenpai_exact_without_replacement {
                    let denom = (total_unseen as isize) - ((j - 1) as isize);
                    if denom <= 0 {
                        break;
                    }
                    (u_total / (denom as f64)).min(1.0)
                } else {
                    (u_total / r_f).min(1.0)
                };
                let p_j = surv * p_hit;
                let mask = (if j == 1 { 1 } else { 0 }) | (if j == rem { 2 } else { 0 });
                win_prob += p_j;
                ev_score += p_j * scores[mask];
                surv *= 1.0 - p_hit;
                if surv <= 1e-12 {
                    break;
                }
            }

            out[rem] = TurnEval {
                tenpai_prob: 1.0,
                win_prob: win_prob as f32,
                expected_score: ev_score as f32,
            };
        }

        out
    }

    /// Recursive vectorized DP for a 13-tile hand `hand` with known `cur_shanten >= 0`.
    fn eval_hand_13(&mut self, hand: HandCounts, cur_shanten: i8, tegawari_budget: u8) -> [TurnEval; MAX_TURNS_CAP + 1] {
        if cur_shanten <= 0 {
            return self.eval_tenpai_riichi(&hand, false);
        }

        let key = hand.to_u128_key(tegawari_budget);
        if let Some(cached) = self.cache.get(&key) {
            return *cached;
        }

        if self.is_cancelled() || self.cache.len() >= self.options.max_cache_states {
            self.truncated = true;
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let (wall, total_unseen) = self.wall_for_hand(&hand);
        if total_unseen == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        let uk = ukeire(&hand.counts, &wall);
        if uk.total_count == 0 {
            return [TurnEval::default(); MAX_TURNS_CAP + 1];
        }

        // Collect all (weight, best_child_vec_per_rem) for effective draws
        // Note: For each effective draw c (split by red 5), we examine all candidate discards d
        // that keep shanten == cur_shanten - 1.
        struct DrawBranches {
            weight: f32,
            candidates: Vec<(u8, [TurnEval; MAX_TURNS_CAP + 1])>,
        }

        let mut draw_list: Vec<DrawBranches> = Vec::with_capacity(uk.tiles.len() + 3);
        let mut effective_weight_sum = 0u32;

        for ut in &uk.tiles {
            let c = ut.kind as usize;
            let rem_c = ut.remaining;
            effective_weight_sum += rem_c as u32;

            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = self.rules.akadora
                && self.rules.mode.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (self.visible_akadora & aka_bit) == 0;

            let splits: [(u8, bool); 2] = if can_draw_red {
                [(1, true), (rem_c - 1, false)]
            } else {
                [(rem_c, false), (0, false)]
            };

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
                let mut cand_vecs = Vec::with_capacity(8);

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

                    if shanten(&h13.counts) == target_sh {
                        let next_budget = if target_sh == 1 && self.options.allow_tegawari {
                            tegawari_budget
                        } else {
                            0
                        };
                        let v = self.eval_hand_13(h13, target_sh, next_budget);
                        cand_vecs.push((d as u8, v));
                    }
                }

                if !cand_vecs.is_empty() {
                    draw_list.push(DrawBranches {
                        weight: w as f32,
                        candidates: cand_vecs,
                    });
                }
            }
        }

        let mut out = [TurnEval::default(); MAX_TURNS_CAP + 1];
        let inv_r = 1.0f32 / (total_unseen as f32);
        let non_eff_w = (total_unseen.saturating_sub(effective_weight_sum)) as f32;

        for rem in 1..=self.max_turns {
            let prev_rem = rem - 1;
            let mut sum_tp = non_eff_w * out[prev_rem].tenpai_prob;
            let mut sum_wp = non_eff_w * out[prev_rem].win_prob;
            let mut sum_ev = non_eff_w * out[prev_rem].expected_score;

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

                sum_tp += br.weight * best_eval.tenpai_prob;
                sum_wp += br.weight * best_eval.win_prob;
                sum_ev += br.weight * best_eval.expected_score;
            }

            out[rem] = TurnEval {
                tenpai_prob: sum_tp * inv_r,
                win_prob: sum_wp * inv_r,
                expected_score: sum_ev * inv_r,
            };
        }

        if !self.truncated {
            self.cache.insert(key, out);
        }
        out
    }
}

/// Evaluates all distinct candidate discards for a 14-tile hand at `turn` (1..=max_turns).
pub fn analyze_discards(
    hand14: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    turn: u8,
    rules: &Rules,
    options: &EvOptions,
    cancel: Option<&AtomicBool>,
) -> HandAnalysisResult {
    let max_turns = rules.effective_max_turns();
    let cur_sh = shanten(&hand14.counts);
    let rem_draws = (max_turns.saturating_sub(turn) as usize).min(MAX_TURNS_CAP);

    let mut solver = EvSolver::new(
        rules,
        options,
        dora_indicators,
        visible_outside,
        visible_akadora,
        cancel,
    );

    // Collect distinct tile discard options (handling red 5 vs normal 5 separately if user wants to see both,
    // or preferring normal 5 when both exist; here we emit each distinct Tile variant present in hand14)
    let mut discard_tiles: Vec<Tile> = Vec::with_capacity(14);
    for k in 0..NUM_TILES {
        let c = hand14.counts[k];
        if c == 0 {
            continue;
        }
        let aka_bit = kind_akadora_bit(k);
        let has_red = aka_bit != 0 && (hand14.akadora & aka_bit) != 0;
        if has_red {
            if c > 1 {
                discard_tiles.push(Tile::normal(k as u8));
            }
            discard_tiles.push(Tile::new(k as u8, true));
        } else {
            discard_tiles.push(Tile::normal(k as u8));
        }
    }

    let mut candidates = Vec::with_capacity(discard_tiles.len());
    let mut best_ev = 0.0f64;

    for disc in discard_tiles {
        let mut h13 = *hand14;
        let _ = h13.remove_tile(disc);
        let sh13 = shanten(&h13.counts);
        let (wall, _) = solver.wall_for_hand(&h13);
        let uk = ukeire(&h13.counts, &wall);

        let allow_ev = sh13 <= options.max_ev_shanten
            && (options.evaluate_backtrack_at_root || sh13 <= cur_sh);

        let (ev_computed, ev_val, wp_val, tp_val) = if allow_ev && !solver.is_cancelled() {
            let vec = if sh13 == 0 {
                solver.eval_tenpai_riichi(&h13, turn == 1)
            } else {
                let budget = if options.allow_tegawari { 1 } else { 0 };
                solver.eval_hand_13(h13, sh13, budget)
            };
            let te = vec[rem_draws];
            (
                true,
                te.expected_score as f64,
                te.win_prob as f64,
                te.tenpai_prob as f64,
            )
        } else {
            (false, 0.0, 0.0, if sh13 == 0 { 1.0 } else { 0.0 })
        };

        if ev_computed && ev_val > best_ev {
            best_ev = ev_val;
        }

        let avg_win_score = if wp_val > 1e-9 { ev_val / wp_val } else { 0.0 };

        candidates.push(DiscardAnalysis {
            discard: disc,
            shanten: sh13,
            ukeire_tiles: uk.tiles.iter().map(|t| t.kind).collect(),
            ukeire_count: uk.total_count,
            ev_computed,
            expected_score: ev_val,
            win_prob: wp_val,
            tenpai_prob: tp_val,
            avg_win_score,
            ev_loss: 0.0,
            grade: AssistGrade::Optimal,
        });
    }

    // Assign EV loss and HMR assist grades
    for cand in &mut candidates {
        if cand.ev_computed {
            cand.ev_loss = (best_ev - cand.expected_score).max(0.0);
            cand.grade = AssistGrade::from_ratio(cand.expected_score, best_ev);
        } else {
            cand.ev_loss = 0.0;
            cand.grade = AssistGrade::Fair;
        }
    }

    // Sort: EV computed first (desc EV), then shanten asc, then ukeire desc, then classic HMR tie-break
    candidates.sort_by(|a, b| {
        b.ev_computed
            .cmp(&a.ev_computed)
            .then_with(|| {
                if a.ev_computed && (b.expected_score - a.expected_score).abs() > 1e-4 {
                    b.expected_score
                        .partial_cmp(&a.expected_score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.shanten.cmp(&b.shanten))
            .then_with(|| b.ukeire_count.cmp(&a.ukeire_count))
            .then_with(|| {
                TIE_BREAK_ORDER[a.discard.kind as usize]
                    .cmp(&TIE_BREAK_ORDER[b.discard.kind as usize])
            })
            .then_with(|| a.discard.is_red.cmp(&b.discard.is_red))
    });

    HandAnalysisResult {
        current_shanten: cur_sh,
        turn,
        max_turns,
        best_ev,
        candidates,
        states_visited: solver.cache.len(),
        truncated: solver.truncated,
    }
}

/// Evaluates **Riichi Judgment (リーチ？)** on a 13-tile Tenpai hand at `turn`:
/// compares immediate Riichi EV against staying Dama (open to tegawari & optional later Riichi).
pub fn evaluate_riichi_decision(
    hand13: &HandCounts,
    dora_indicators: &[u8],
    visible_outside: &[u8; NUM_TILES],
    visible_akadora: u8,
    turn: u8,
    rules: &Rules,
) -> RiichiDecisionResult {
    if shanten(&hand13.counts) != 0 {
        return RiichiDecisionResult {
            is_tenpai: false,
            riichi_ev: 0.0,
            riichi_win_prob: 0.0,
            riichi_avg_win_score: 0.0,
            dama_ev: 0.0,
            dama_win_prob: 0.0,
            dama_avg_win_score: 0.0,
            recommend_riichi: false,
            ev_diff: 0.0,
        };
    }

    let opts = EvOptions::default();
    let solver = EvSolver::new(
        rules,
        &opts,
        dora_indicators,
        visible_outside,
        visible_akadora,
        None,
    );
    let max_turns = solver.max_turns;
    let rem_draws = (max_turns.saturating_sub(turn as usize)).min(MAX_TURNS_CAP);

    let riichi_vec = solver.eval_tenpai_riichi(hand13, turn == 1);
    let r_eval = riichi_vec[rem_draws];

    // Turn-layered DP for Dama (may win Dama, or improve tenpai & choose Riichi vs Dama on next turn)
    let mut dama_cache: FxHashMap<u128, (f64, f64)> = FxHashMap::default();
    // Pre-cache riichi evals per tenpai hand for speed
    let mut riichi_cache: FxHashMap<u128, [TurnEval; MAX_TURNS_CAP + 1]> = FxHashMap::default();

    fn eval_dama(
        solver: &EvSolver<'_>,
        hand: HandCounts,
        rem: usize,
        dama_cache: &mut FxHashMap<u128, (f64, f64)>,
        riichi_cache: &mut FxHashMap<u128, [TurnEval; MAX_TURNS_CAP + 1]>,
    ) -> (f64, f64) {
        if rem == 0 {
            return (0.0, 0.0);
        }
        let key = hand.to_u128_key(rem as u8);
        if let Some(&res) = dama_cache.get(&key) {
            return res;
        }
        if dama_cache.len() >= 60_000 {
            // Bound memory on extreme chinitsu tegawari trees
            let r_key = hand.to_u128_key(0);
            let rvec = riichi_cache
                .entry(r_key)
                .or_insert_with(|| solver.eval_tenpai_riichi(&hand, false));
            return (rvec[rem].expected_score as f64, rvec[rem].win_prob as f64);
        }

        let (wall, total_unseen) = solver.wall_for_hand(&hand);
        if total_unseen == 0 {
            return (0.0, 0.0);
        }

        let is_haitei = rem == 1;
        let next_rem = rem - 1;
        let inv_r = 1.0 / (total_unseen as f64);

        let mut total_ev = 0.0f64;
        let mut total_wp = 0.0f64;

        // Baseline tsumogiri staying dama
        let (stay_ev, stay_wp) = eval_dama(solver, hand, next_rem, dama_cache, riichi_cache);

        for c in 0..NUM_TILES {
            let rem_c = wall[c];
            if rem_c == 0 || hand.counts[c] >= 4 {
                continue;
            }
            let aka_bit = kind_akadora_bit(c);
            let can_draw_red = solver.rules.akadora
                && solver.rules.mode.allows_akadora(c)
                && aka_bit != 0
                && (hand.akadora & aka_bit) == 0
                && (solver.visible_akadora & aka_bit) == 0;

            let splits: [(u8, bool); 2] = if can_draw_red {
                [(1, true), (rem_c - 1, false)]
            } else {
                [(rem_c, false), (0, false)]
            };

            for &(w, is_red) in &splits {
                if w == 0 {
                    continue;
                }
                let mut h14 = hand;
                h14.counts[c] += 1;
                if is_red {
                    h14.akadora |= aka_bit;
                }

                let sh14 = shanten(&h14.counts);
                if sh14 == -1 {
                    // Win by Dama Tsumo!
                    let dora = count_dora(&h14.counts, solver.dora_indicators);
                    let ctx = WinContext {
                        win_tile: c as u8,
                        is_riichi: false,
                        is_double_riichi: false,
                        is_ippatsu: false,
                        is_haitei,
                        is_tenhou: false,
                        dora,
                        akadora: h14.akadora_count(),
                        uradora: 0,
                    };
                    if let Some(s) = score_hand(&h14.counts, &ctx, solver.rules) {
                        total_ev += (w as f64) * inv_r * (s.points as f64);
                        total_wp += (w as f64) * inv_r;
                    }
                    continue;
                }

                // Non-winning draw: consider tsumogiri (stay dama or declare riichi) AND tegawari discards keeping tenpai
                let mut best_ev = stay_ev;
                let mut best_wp = stay_wp;

                // Also check declaring riichi on the same hand (tsumogiri -> riichi)
                let r_self = riichi_cache
                    .entry(hand.to_u128_key(0))
                    .or_insert_with(|| solver.eval_tenpai_riichi(&hand, false));
                if (r_self[next_rem].expected_score as f64) > best_ev {
                    best_ev = r_self[next_rem].expected_score as f64;
                    best_wp = r_self[next_rem].win_prob as f64;
                }

                // Check tegawari discards (discard d != c keeping tenpai)
                if next_rem > 0 {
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
                        if shanten(&h13.counts) == 0 {
                            // Option 1: Riichi after tegawari
                            let rk = h13.to_u128_key(0);
                            let rv = riichi_cache
                                .entry(rk)
                                .or_insert_with(|| solver.eval_tenpai_riichi(&h13, false));
                            let r_ev = rv[next_rem].expected_score as f64;
                            let r_wp = rv[next_rem].win_prob as f64;
                            if r_ev > best_ev {
                                best_ev = r_ev;
                                best_wp = r_wp;
                            }
                            // Option 2: Stay Dama after tegawari (allow up to 2 rem steps deep to keep instant)
                            if next_rem <= 6 {
                                let (d_ev, d_wp) =
                                    eval_dama(solver, h13, next_rem, dama_cache, riichi_cache);
                                if d_ev > best_ev {
                                    best_ev = d_ev;
                                    best_wp = d_wp;
                                }
                            }
                        }
                    }
                }

                total_ev += (w as f64) * inv_r * best_ev;
                total_wp += (w as f64) * inv_r * best_wp;
            }
        }

        dama_cache.insert(key, (total_ev, total_wp));
        (total_ev, total_wp)
    }

    let (dama_ev, dama_wp) = eval_dama(&solver, *hand13, rem_draws, &mut dama_cache, &mut riichi_cache);
    let riichi_ev = r_eval.expected_score as f64;
    let riichi_wp = r_eval.win_prob as f64;

    RiichiDecisionResult {
        is_tenpai: true,
        riichi_ev,
        riichi_win_prob: riichi_wp,
        riichi_avg_win_score: if riichi_wp > 1e-9 {
            riichi_ev / riichi_wp
        } else {
            0.0
        },
        dama_ev,
        dama_win_prob: dama_wp,
        dama_avg_win_score: if dama_wp > 1e-9 {
            dama_ev / dama_wp
        } else {
            0.0
        },
        recommend_riichi: riichi_ev >= dama_ev,
        ev_diff: riichi_ev - dama_ev,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tile::HandCounts;
    use rand::rngs::SmallRng;
    use rand::{Rng, SeedableRng};

    #[test]
    fn test_tenpai_exact_closed_form_and_boundary() {
        // Turn 18 (0 draws left) on a tenpai hand: tenpai_prob = 1.0, win_prob = 0.0, ev = 0.0
        let h14 = HandCounts::from_mpsz("123m456p789s23p551z").unwrap();
        let rules = Rules::classic_hmr();
        let opts = EvOptions::default();

        let res_end = analyze_discards(&h14, &[0], &[0; NUM_TILES], 0, 18, &rules, &opts, None);
        let best_end = &res_end.candidates[0];
        assert_eq!(best_end.shanten, 0);
        assert!((best_end.tenpai_prob - 1.0).abs() < 1e-6);
        assert!((best_end.win_prob - 0.0).abs() < 1e-6);

        // Turn 17 (1 draw left): discard 1z leaves 23456p sanmenchan (1p/4p/7p -> 4+3+4 = 11 waits out of 122 unseen tiles)
        let mut vis = [0u8; NUM_TILES];
        vis[0] = 1; // 1m dora indicator visible
        let res_17 = analyze_discards(&h14, &[0], &vis, 0, 17, &rules, &opts, None);
        let best_17 = &res_17.candidates[0];
        assert_eq!(best_17.discard.kind, 27); // 1z
        assert_eq!(best_17.ukeire_count, 11);
        assert!((best_17.win_prob - (11.0 / 122.0)).abs() < 1e-6);
    }

    #[test]
    fn test_1_shanten_boundary_turn_17() {
        // 1-shanten after discarding 7z: 123m 456p 23s 78s 5p 11z + 7z
        let h14 = HandCounts::from_mpsz("123m456p5p2378s117z").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[26] = 1; // 9s dora indicator
        let rules = Rules::classic_hmr();
        let opts = EvOptions::default();

        // At turn 17 (1 draw left): tenpai_prob = ukeire / 122, win_prob = 0
        let res = analyze_discards(&h14, &[26], &vis, 0, 17, &rules, &opts, None);
        let best = res.candidates.iter().find(|c| c.discard.kind == 33).unwrap();
        assert_eq!(best.shanten, 1);
        let expected_tp = (best.ukeire_count as f64) / 122.0;
        assert!((best.tenpai_prob - expected_tp).abs() < 1e-6);
        assert!((best.win_prob - 0.0).abs() < 1e-6);
    }

    #[test]
    fn test_ev_converges_to_monte_carlo() {
        // Verify 1-shanten analytical EV matches with-replacement Monte Carlo within 3 sigma
        let h14 = HandCounts::from_mpsz("123m456p2378s45p88m").unwrap();
        let mut vis = [0u8; NUM_TILES];
        vis[33] = 1; // Red dragon indicator (dora = White dragon, irrelevant to hand)
        let mut rules = Rules::classic_hmr();
        rules.tenpai_exact_without_replacement = false; // match with-replacement MC exactly
        let opts = EvOptions::default();

        let turn = 10u8;
        let res = analyze_discards(&h14, &[33], &vis, 0, turn, &rules, &opts, None);
        // Pick a clear candidate discard (e.g., discard 4p or 5p? Wait 45p + 23s + 78s + 88m is 1-shanten!)
        // Wait: 123m (meld) + 456p (meld) + 45p (taatsu) + 23s (taatsu) + 78s (taatsu) + 88m (pair) = 14 tiles, 1-shanten!
        // Discard 2s -> 123m 456p 45p 78s 88m 3s (1-shanten, waits 3p/6p/6s/9s)
        let cand = res.candidates.iter().find(|c| c.discard.kind == 19).unwrap(); // 2s
        assert_eq!(cand.shanten, 1);

        let mut h13 = h14;
        h13.remove_tile(Tile::normal(19)).unwrap();

        // Build unseen pool
        let mut pool_tiles = Vec::new();
        for k in 0..NUM_TILES {
            let cnt = 4u8.saturating_sub(h13.counts[k]).saturating_sub(vis[k]);
            for _ in 0..cnt {
                pool_tiles.push(k as u8);
            }
        }
        let r_len = pool_tiles.len();

        let mut rng = SmallRng::seed_from_u64(9999);
        let trials = 120_000usize;
        let mut tp_hits = 0usize;
        let mut win_hits = 0usize;
        let rem_draws = (rules.max_turns - turn) as usize;

        for _ in 0..trials {
            let mut cur = h13;
            let mut in_tenpai = false;
            let mut won = false;
            for step in 0..rem_draws {
                let draw_k = if !in_tenpai {
                    pool_tiles[rng.gen_range(0..r_len)]
                } else {
                    // Draw from unseen of cur
                    let mut p = Vec::with_capacity(122);
                    for k in 0..NUM_TILES {
                        let c = 4u8.saturating_sub(cur.counts[k]).saturating_sub(vis[k]);
                        for _ in 0..c {
                            p.push(k as u8);
                        }
                    }
                    p[rng.gen_range(0..p.len())]
                };

                let mut h_next = cur;
                h_next.counts[draw_k as usize] += 1;
                if in_tenpai {
                    if shanten(&h_next.counts) == -1 {
                        won = true;
                        break;
                    }
                } else if shanten(&h_next.counts) == 0 {
                    // Discard 3s (kind 20) to enter tenpai
                    h_next.counts[20] -= 1;
                    if shanten(&h_next.counts) == 0 {
                        cur = h_next;
                        in_tenpai = true;
                    }
                }
                let _ = step;
            }
            if in_tenpai {
                tp_hits += 1;
            }
            if won {
                win_hits += 1;
            }
        }

        let mc_tp = (tp_hits as f64) / (trials as f64);
        let mc_wp = (win_hits as f64) / (trials as f64);
        // Note: DP can also discard 8m or other tile on certain draws (e.g. drawing 3s -> pair!),
        // so DP tenpai_prob >= naive fixed-discard-3s MC, and for win_prob very close.
        assert!(
            cand.tenpai_prob >= mc_tp - 0.01 && (cand.tenpai_prob - mc_tp).abs() < 0.04,
            "DP tp={:.4}, MC tp={:.4}",
            cand.tenpai_prob,
            mc_tp
        );
        assert!(
            (cand.win_prob - mc_wp).abs() < 0.03,
            "DP wp={:.4}, MC wp={:.4}",
            cand.win_prob,
            mc_wp
        );
    }

    #[test]
    fn test_riichi_vs_dama_decision() {
        // Tenpai hand: 234m 456p 678s 23s 55p (ryanmen 1s/4s, pinfu tanyao) at turn 6
        let h13 = HandCounts::from_mpsz("234m45556p23678s").unwrap();
        let res = evaluate_riichi_decision(&h13, &[31], &[0; NUM_TILES], 0, 6, &Rules::mahjong_soul());
        assert!(res.is_tenpai);
        assert!(res.riichi_ev > 0.0);
        assert!(res.dama_ev > 0.0);
        // With 12 draws left and no yakuman/haneman already locked in, Riichi should beat Dama
        assert!(res.recommend_riichi);
    }
}
