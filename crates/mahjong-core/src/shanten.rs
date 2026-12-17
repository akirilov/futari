//! Exact Riichi Mahjong shanten and ukeire calculator powered by a minimal perfect hash
//! table (`SUIT_TABLE_SIZE = 405_350`, ~2 MB packed 4-bit entries).
//!
//! Algorithmic overview:
//! - Each 9-rank suit vector `(c0..c8)` with `sum <= 14` is ranked lexicographically by a
//!   combinatorial prefix table (`suit_index`), matching the exact DFS enumeration order in
//!   `build_suit_table`.
//! - Within a single suit, rank-by-rank DP tracks `15` triangular carryover states `(s0, s1)`
//!   with `s0 + s1 <= 4` (open sequences started at `r - 2` and `r - 1`) × `2` pair flags × `5`
//!   completed meld counts = `150` states per rank.
//! - `shanten_with_melds(&counts, locked_melds)` evaluates standard hands (`4 - locked_melds`
//!   needed melds + 1 pair), falling back to Chiitoitsu and Kokushi only when `locked_melds == 0`.

use crate::tile::{
    is_terminal_or_honor, HandCounts, NUM_TILES, TILE_1M, TILE_1P, TILE_1S, TILE_9M, TILE_9P,
    TILE_9S, TILE_EAST, TILE_RED,
};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

/// Total number of valid 9-rank suit vectors (c0..c8 in 0..=4) with sum <= 14.
pub const SUIT_TABLE_SIZE: usize = 405_350;

const INF: u8 = 15; // Fits in 4 bits (max real replacement distance is <= 14)

/// Compact 10-element suit DP vector packed into 5 bytes (4 bits per entry):
/// indices 0..=4: f[0..=4] (min tiles to add for m melds, 0 pairs)
/// indices 5..=9: g[0..=4] (min tiles to add for m melds, 1 pair)
#[derive(Clone, Copy, Default)]
struct PackedSuitVec([u8; 5]);

impl PackedSuitVec {
    #[inline]
    fn pack(vals: [u8; 10]) -> Self {
        let mut out = [0u8; 5];
        for i in 0..5 {
            let lo = vals[2 * i].min(15);
            let hi = vals[2 * i + 1].min(15);
            out[i] = lo | (hi << 4);
        }
        Self(out)
    }

    #[inline]
    fn unpack(self) -> [u8; 10] {
        [
            self.0[0] & 0x0F,
            self.0[0] >> 4,
            self.0[1] & 0x0F,
            self.0[1] >> 4,
            self.0[2] & 0x0F,
            self.0[2] >> 4,
            self.0[3] & 0x0F,
            self.0[3] >> 4,
            self.0[4] & 0x0F,
            self.0[4] >> 4,
        ]
    }
}

/// Combinatorial ranking table `comb[k][s]` = number of sequences of length `k`
/// with entries in `0..=4` and sum `<= s`.
struct ShantenTables {
    comb: [[u32; 15]; 10],
    suit_table: Vec<PackedSuitVec>,
}

static TABLES: OnceLock<ShantenTables> = OnceLock::new();

fn tables() -> &'static ShantenTables {
    TABLES.get_or_init(ShantenTables::generate)
}

/// Ensures the shanten MPHF lookup table is initialized (can be called once at worker startup).
pub fn init_tables() {
    let _ = tables();
}

/// Maps (s0, s1) with s0 + s1 <= 4 into compact index 0..15.
#[inline]
const fn seq_state_idx(s0: usize, s1: usize) -> usize {
    // s0=0: 0..5 (5), s0=1: 5..9 (4), s0=2: 9..12 (3), s0=3: 12..14 (2), s0=4: 14 (1)
    const OFFSETS: [usize; 5] = [0, 5, 9, 12, 14];
    OFFSETS[s0] + s1
}

/// Precomputed local rank transition tuple:
/// (prev_seq_idx, next_seq_idx, tiles_used_at_rank, melds_added, pair_added)
struct RankTransition {
    prev_seq: u8,
    next_seq: u8,
    used: u8,
    melds_add: u8,
    pair_add: u8,
}

fn build_rank_transitions(allow_start_seq: bool) -> Vec<RankTransition> {
    let mut list = Vec::with_capacity(49);
    let max_s2 = if allow_start_seq { 4 } else { 0 };
    for s0 in 0..=4usize {
        for s1 in 0..=(4 - s0) {
            let prev_seq = seq_state_idx(s0, s1) as u8;
            let rem_after_carry = 4 - s0 - s1;
            for s2 in 0..=max_s2.min(rem_after_carry) {
                let next_seq = seq_state_idx(s1, s2) as u8;
                let rem_after_s2 = rem_after_carry - s2;
                // (k=0, p=0)
                list.push(RankTransition {
                    prev_seq,
                    next_seq,
                    used: (s0 + s1 + s2) as u8,
                    melds_add: s2 as u8,
                    pair_add: 0,
                });
                // (k=0, p=1)
                if rem_after_s2 >= 2 {
                    list.push(RankTransition {
                        prev_seq,
                        next_seq,
                        used: (s0 + s1 + s2 + 2) as u8,
                        melds_add: s2 as u8,
                        pair_add: 1,
                    });
                }
                // (k=1, p=0)
                if rem_after_s2 >= 3 {
                    list.push(RankTransition {
                        prev_seq,
                        next_seq,
                        used: (s0 + s1 + s2 + 3) as u8,
                        melds_add: (s2 + 1) as u8,
                        pair_add: 0,
                    });
                }
            }
        }
    }
    list
}

impl ShantenTables {
    fn generate() -> Self {
        // 1. Build combinatorial ranking DP table: comb[k][s]
        let mut comb = [[0u32; 15]; 10];
        comb[0].fill(1);
        for k in 1..=9 {
            for s in 0..=14 {
                let mut total = 0u32;
                for v in 0..=4.min(s) {
                    total += comb[k - 1][s - v];
                }
                comb[k][s] = total;
            }
        }
        debug_assert_eq!(comb[9][14] as usize, SUIT_TABLE_SIZE);

        // 2. Generate all 405,350 suit DP vectors via shared-prefix DFS
        let trans_inner = build_rank_transitions(true);
        let trans_end = build_rank_transitions(false); // ranks 7 and 8 cannot start a sequence
        let mut suit_table = vec![PackedSuitVec::default(); SUIT_TABLE_SIZE];

        // DP state per rank: [seq_idx (0..15) * 10 + (has_pair * 5 + melds)] = 150 entries
        let mut init_dp = [INF; 150];
        init_dp[0] = 0; // s0=0, s1=0, melds=0, has_pair=0

        let mut cursor = 0usize;

        #[allow(clippy::too_many_arguments)]
        fn dfs(
            rank: usize,
            rem: usize,
            dp: &[u8; 150],
            trans_inner: &[RankTransition],
            trans_end: &[RankTransition],
            out: &mut [PackedSuitVec],
            cursor: &mut usize,
        ) {
            let transitions = if rank <= 6 { trans_inner } else { trans_end };
            let max_c = rem.min(4);

            if rank == 8 {
                // Leaf rank: only s0=0,s1=0 -> next_seq must have s1=0,s2=0 (next_seq == 0)
                for c in 0..=max_c {
                    let c_u8 = c as u8;
                    let mut result = [INF; 10];
                    for t in transitions {
                        if t.next_seq != 0 {
                            continue;
                        }
                        let cost = t.used.saturating_sub(c_u8);
                        let p_base = (t.prev_seq as usize) * 10;
                        let max_m = 4 - (t.melds_add as usize);
                        let p_add = t.pair_add as usize;

                        for hp in 0..=(1 - p_add) {
                            let dst_hp_off = (hp + p_add) * 5;
                            let src_hp_off = p_base + hp * 5;
                            for m in 0..=max_m {
                                let prev = dp[src_hp_off + m];
                                if prev < INF {
                                    let cand = prev.saturating_add(cost);
                                    let dst = dst_hp_off + m + (t.melds_add as usize);
                                    if cand < result[dst] {
                                        result[dst] = cand;
                                    }
                                }
                            }
                        }
                    }
                    out[*cursor] = PackedSuitVec::pack(result);
                    *cursor += 1;
                }
                return;
            }

            for c in 0..=max_c {
                let c_u8 = c as u8;
                let mut next_dp = [INF; 150];
                for t in transitions {
                    let cost = t.used.saturating_sub(c_u8);
                    let p_base = (t.prev_seq as usize) * 10;
                    let n_base = (t.next_seq as usize) * 10;
                    let max_m = 4 - (t.melds_add as usize);
                    let p_add = t.pair_add as usize;

                    for hp in 0..=(1 - p_add) {
                        let src_off = p_base + hp * 5;
                        let dst_off = n_base + (hp + p_add) * 5 + (t.melds_add as usize);
                        for m in 0..=max_m {
                            let prev = dp[src_off + m];
                            if prev < INF {
                                let cand = prev.saturating_add(cost);
                                if cand < next_dp[dst_off + m] {
                                    next_dp[dst_off + m] = cand;
                                }
                            }
                        }
                    }
                }
                dfs(
                    rank + 1,
                    rem - c,
                    &next_dp,
                    trans_inner,
                    trans_end,
                    out,
                    cursor,
                );
            }
        }

        dfs(
            0,
            14,
            &init_dp,
            &trans_inner,
            &trans_end,
            &mut suit_table,
            &mut cursor,
        );
        debug_assert_eq!(cursor, SUIT_TABLE_SIZE);

        Self { comb, suit_table }
    }

    /// Combinatorial minimal perfect hash for 9-rank suit slice with sum <= 14.
    /// Clamps defensively if called with > 14 tiles so underflow/OOB is impossible.
    #[inline]
    fn suit_index(&self, suit: &[u8]) -> usize {
        let mut idx = 0usize;
        let mut rem = 14usize;
        for i in 0..9 {
            let c = (suit[i] as usize).min(4).min(rem);
            for v in 0..c {
                idx += self.comb[8 - i][rem - v] as usize;
            }
            rem -= c;
        }
        idx
    }

    #[inline]
    fn lookup_suit(&self, suit: &[u8]) -> [u8; 10] {
        self.suit_table[self.suit_index(suit)].unpack()
    }
}

/// Computes the 10-element DP vector for the 7 honor tiles directly in O(1) (~70 ops, zero table).
#[inline]
fn honor_vec(honors: &[u8]) -> [u8; 10] {
    let mut dp = [INF; 10];
    dp[0] = 0; // 0 melds, 0 pairs

    for &c in honors.iter().take(7) {
        let mut next = dp; // option 0: use 0 copies
        let pair_cost = 2u8.saturating_sub(c);
        let trip_cost = 3u8.saturating_sub(c);

        // Option 1: use as pair (only if hp == 0)
        for m in 0..=4 {
            if dp[m] < INF {
                let cand = dp[m].saturating_add(pair_cost);
                if cand < next[5 + m] {
                    next[5 + m] = cand;
                }
            }
        }
        // Option 2: use as triplet
        for hp in 0..=1 {
            let off = hp * 5;
            for m in 0..4 {
                if dp[off + m] < INF {
                    let cand = dp[off + m].saturating_add(trip_cost);
                    if cand < next[off + m + 1] {
                        next[off + m + 1] = cand;
                    }
                }
            }
        }
        dp = next;
    }

    dp
}

/// (min, +) convolution of two 10-element group DP vectors.
#[inline]
fn convolve(a: &[u8; 10], b: &[u8; 10]) -> [u8; 10] {
    let mut out = [INF; 10];
    for m in 0..=4 {
        let mut best_f = INF;
        let mut best_g = INF;
        for i in 0..=m {
            let j = m - i;
            let f_val = a[i].saturating_add(b[j]);
            if f_val < best_f {
                best_f = f_val;
            }
            let g1 = a[5 + i].saturating_add(b[j]);
            let g2 = a[i].saturating_add(b[5 + j]);
            let g_val = g1.min(g2);
            if g_val < best_g {
                best_g = g_val;
            }
        }
        out[m] = best_f;
        out[5 + m] = best_g;
    }
    out
}

/// Final dot product to obtain g[target_melds] when combining a pre-convolved 3-group vector
/// with the 4th group (`target_melds` in `0..=4`, i.e., `4 - locked_melds`).
#[inline]
fn final_gm(a: &[u8; 10], b: &[u8; 10], target_melds: usize) -> u8 {
    let mut best = INF;
    for i in 0..=target_melds {
        let j = target_melds - i;
        let g1 = a[5 + i].saturating_add(b[j]);
        let g2 = a[i].saturating_add(b[5 + j]);
        let g = g1.min(g2);
        if g < best {
            best = g;
        }
    }
    best
}

/// Standard `(4 - locked_melds)`-meld + 1-pair shanten number (-1 = winning hand, 0 = tenpai).
pub fn standard_shanten_with_melds(counts: &[u8; NUM_TILES], locked_melds: u8) -> i8 {
    let target_melds = 4usize.saturating_sub(locked_melds.min(4) as usize);
    let tbl = tables();
    let v_m = tbl.lookup_suit(&counts[0..9]);
    let v_p = tbl.lookup_suit(&counts[9..18]);
    let v_s = tbl.lookup_suit(&counts[18..27]);
    let v_z = honor_vec(&counts[27..34]);

    let mp = convolve(&v_m, &v_p);
    let mps = convolve(&mp, &v_s);
    (final_gm(&mps, &v_z, target_melds) as i8) - 1
}

/// Standard 4-meld + 1-pair shanten number (-1 = winning hand, 0 = tenpai, 1..=8).
#[inline]
pub fn standard_shanten(counts: &[u8; NUM_TILES]) -> i8 {
    standard_shanten_with_melds(counts, 0)
}

/// Chiitoitsu (7 pairs) shanten number, enforcing that 4-of-a-kind cannot count as 2 pairs.
#[inline]
pub fn chiitoitsu_shanten(counts: &[u8; NUM_TILES]) -> i8 {
    let mut pairs = 0i8;
    let mut unique = 0i8;
    for &c in counts {
        if c >= 2 {
            pairs += 1;
        }
        if c >= 1 {
            unique += 1;
        }
    }
    6 - pairs + (7 - unique).max(0)
}

/// Kokushi Musou (13 orphans) shanten number.
#[inline]
pub fn kokushi_shanten(counts: &[u8; NUM_TILES]) -> i8 {
    const YAOCHUU: [usize; 13] = [
        TILE_1M, TILE_9M, TILE_1P, TILE_9P, TILE_1S, TILE_9S, TILE_EAST, 28, 29, 30, 31, 32,
        TILE_RED,
    ];
    let mut unique = 0i8;
    let mut has_pair = 0i8;
    for &k in &YAOCHUU {
        let c = counts[k];
        if c >= 1 {
            unique += 1;
            if c >= 2 {
                has_pair = 1;
            }
        }
    }
    13 - unique - has_pair
}

/// Overall minimum shanten given `locked_melds` (`0..=4`) already formed (e.g. Ankan).
/// When `locked_melds > 0`, Chiitoitsu and Kokushi are ineligible.
#[inline]
pub fn shanten_with_melds(counts: &[u8; NUM_TILES], locked_melds: u8) -> i8 {
    if locked_melds > 0 {
        standard_shanten_with_melds(counts, locked_melds)
    } else {
        standard_shanten(counts)
            .min(chiitoitsu_shanten(counts))
            .min(kokushi_shanten(counts))
    }
}

/// Overall minimum shanten across standard, chiitoitsu, and kokushi forms.
#[inline]
pub fn shanten(counts: &[u8; NUM_TILES]) -> i8 {
    shanten_with_melds(counts, 0)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UkeireTile {
    pub kind: u8,
    pub remaining: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UkeireResult {
    pub shanten: i8,
    pub tiles: Vec<UkeireTile>,
    pub total_count: u8,
}

/// Fast ukeire (effective improving tiles) for a `(13 - 3 * locked_melds)`-tile hand given
/// remaining wall counts per tile kind. Filters strictly by `counts[c] < 4 && wall_remaining[c] > 0`.
pub fn ukeire_with_melds(
    counts: &[u8; NUM_TILES],
    wall_remaining: &[u8; NUM_TILES],
    locked_melds: u8,
) -> UkeireResult {
    let clamped_melds = locked_melds.min(4);
    let target_melds = 4usize - (clamped_melds as usize);
    let tbl = tables();
    let v_m = tbl.lookup_suit(&counts[0..9]);
    let v_p = tbl.lookup_suit(&counts[9..18]);
    let v_s = tbl.lookup_suit(&counts[18..27]);
    let v_z = honor_vec(&counts[27..34]);

    let mp = convolve(&v_m, &v_p);
    let sz = convolve(&v_s, &v_z);
    let base_std = (final_gm(&mp, &sz, target_melds) as i8) - 1;
    let base_chi = if clamped_melds == 0 {
        chiitoitsu_shanten(counts)
    } else {
        INF as i8
    };
    let base_kok = if clamped_melds == 0 {
        kokushi_shanten(counts)
    } else {
        INF as i8
    };
    let base_sh = base_std.min(base_chi).min(base_kok);

    let total_tiles: usize = counts.iter().map(|&c| c as usize).sum();
    let max_active_tiles = 14usize.saturating_sub(3 * (clamped_melds as usize));
    if base_sh < 0 || total_tiles >= max_active_tiles {
        return UkeireResult {
            shanten: base_sh,
            tiles: Vec::new(),
            total_count: 0,
        };
    }

    // Pre-convolve the 3 untouched groups for each group
    let other_m = convolve(&v_p, &sz);
    let other_p = convolve(&v_m, &sz);
    let other_s = convolve(&mp, &v_z);
    let other_z = convolve(&mp, &v_s);

    let mut chi_pairs = 0i8;
    let mut chi_unique = 0i8;
    if clamped_melds == 0 {
        for &c in counts {
            if c >= 2 {
                chi_pairs += 1;
            }
            if c >= 1 {
                chi_unique += 1;
            }
        }
    }

    let mut kok_unique = 0i8;
    let mut kok_pairs = 0i8;
    if clamped_melds == 0 {
        for (k, &cnt) in counts.iter().enumerate() {
            if is_terminal_or_honor(k) {
                if cnt >= 1 {
                    kok_unique += 1;
                }
                if cnt >= 2 {
                    kok_pairs += 1;
                }
            }
        }
    }

    let mut scratch = *counts;
    let mut tiles = Vec::with_capacity(16);
    let mut total_count = 0u8;

    for c in 0..NUM_TILES {
        let rem = wall_remaining[c];
        if rem == 0 || counts[c] >= 4 {
            continue;
        }

        // Incremental chiitoitsu check
        let new_chi = if clamped_melds == 0 && base_chi <= base_sh + 1 {
            let np = chi_pairs + if counts[c] == 1 { 1 } else { 0 };
            let nu = chi_unique + if counts[c] == 0 { 1 } else { 0 };
            6 - np + (7 - nu).max(0)
        } else {
            INF as i8
        };

        // Incremental kokushi check
        let new_kok = if clamped_melds == 0 && base_kok <= base_sh + 1 && is_terminal_or_honor(c) {
            let nu = kok_unique + if counts[c] == 0 { 1 } else { 0 };
            let hp = if kok_pairs > 0 || counts[c] >= 1 {
                1
            } else {
                0
            };
            13 - nu - hp
        } else {
            base_kok
        };

        let mut improves = new_chi < base_sh || new_kok < base_sh;

        if !improves && base_std <= base_sh + 1 {
            scratch[c] += 1;
            let new_std = if c < 9 {
                let vm = tbl.lookup_suit(&scratch[0..9]);
                (final_gm(&vm, &other_m, target_melds) as i8) - 1
            } else if c < 18 {
                let vp = tbl.lookup_suit(&scratch[9..18]);
                (final_gm(&vp, &other_p, target_melds) as i8) - 1
            } else if c < 27 {
                let vs = tbl.lookup_suit(&scratch[18..27]);
                (final_gm(&vs, &other_s, target_melds) as i8) - 1
            } else {
                let vz = honor_vec(&scratch[27..34]);
                (final_gm(&vz, &other_z, target_melds) as i8) - 1
            };
            scratch[c] -= 1;
            if new_std < base_sh {
                improves = true;
            }
        }

        if improves {
            tiles.push(UkeireTile {
                kind: c as u8,
                remaining: rem,
            });
            total_count = total_count.saturating_add(rem);
        }
    }

    UkeireResult {
        shanten: base_sh,
        tiles,
        total_count,
    }
}

/// Fast ukeire (effective improving tiles) for a 13-tile hand given remaining wall counts per tile kind.
/// Filters strictly by `counts[c] < 4 && wall_remaining[c] > 0`.
#[inline]
pub fn ukeire(counts: &[u8; NUM_TILES], wall_remaining: &[u8; NUM_TILES]) -> UkeireResult {
    ukeire_with_melds(counts, wall_remaining, 0)
}

/// Computes ukeire assuming a fresh unseen wall (4 - hand[c] - visible_outside[c]) with `locked_melds`.
pub fn ukeire_from_hand_with_melds(
    hand: &HandCounts,
    visible_outside: &[u8; NUM_TILES],
    locked_melds: u8,
) -> UkeireResult {
    let mut wall = [0u8; NUM_TILES];
    for c in 0..NUM_TILES {
        wall[c] = 4u8
            .saturating_sub(hand.counts[c])
            .saturating_sub(visible_outside[c]);
    }
    ukeire_with_melds(&hand.counts, &wall, locked_melds)
}

/// Computes ukeire assuming a fresh unseen wall (4 - hand[c] - visible_outside[c]).
#[inline]
pub fn ukeire_from_hand(hand: &HandCounts, visible_outside: &[u8; NUM_TILES]) -> UkeireResult {
    ukeire_from_hand_with_melds(hand, visible_outside, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::SmallRng;
    use rand::{Rng, SeedableRng};

    /// Simple, obviously-correct recursive reference standard shanten (ignoring 4-copy upper bound
    /// only when testing standard hands without quads, or checking exact legal win via brute force).
    fn naive_standard_shanten(counts: &[u8; NUM_TILES]) -> i8 {
        fn best_pairs_melds(
            counts: &mut [u8; NUM_TILES],
            idx: usize,
            melds: i8,
            taatsu: i8,
            has_pair: bool,
            best: &mut i8,
        ) {
            let mut i = idx;
            while i < NUM_TILES && counts[i] == 0 {
                i += 1;
            }
            if i == NUM_TILES {
                let t = taatsu.min(4 - melds);
                let sh = 8 - 2 * melds - t - if has_pair { 1 } else { 0 };
                if sh < *best {
                    *best = sh;
                }
                return;
            }
            // Lower bound pruning
            if *best <= -1 {
                return;
            }

            // Try triplet
            if counts[i] >= 3 {
                counts[i] -= 3;
                best_pairs_melds(counts, i, melds + 1, taatsu, has_pair, best);
                counts[i] += 3;
            }
            // Try sequence
            if i < 27 && i % 9 <= 6 && counts[i + 1] >= 1 && counts[i + 2] >= 1 {
                counts[i] -= 1;
                counts[i + 1] -= 1;
                counts[i + 2] -= 1;
                best_pairs_melds(counts, i, melds + 1, taatsu, has_pair, best);
                counts[i] += 1;
                counts[i + 1] += 1;
                counts[i + 2] += 1;
            }
            // Try pair
            if counts[i] >= 2 {
                counts[i] -= 2;
                if !has_pair {
                    best_pairs_melds(counts, i, melds, taatsu, true, best);
                }
                best_pairs_melds(counts, i, melds, taatsu + 1, has_pair, best);
                counts[i] += 2;
            }
            // Try ryanmen/penchan taatsu
            if i < 27 && i % 9 <= 7 && counts[i + 1] >= 1 {
                counts[i] -= 1;
                counts[i + 1] -= 1;
                best_pairs_melds(counts, i, melds, taatsu + 1, has_pair, best);
                counts[i] += 1;
                counts[i + 1] += 1;
            }
            // Try kanchan taatsu
            if i < 27 && i % 9 <= 6 && counts[i + 2] >= 1 {
                counts[i] -= 1;
                counts[i + 2] -= 1;
                best_pairs_melds(counts, i, melds, taatsu + 1, has_pair, best);
                counts[i] += 1;
                counts[i + 2] += 1;
            }
            // Skip tile
            let saved = counts[i];
            counts[i] = 0;
            best_pairs_melds(counts, i + 1, melds, taatsu, has_pair, best);
            counts[i] = saved;
        }

        let mut c = *counts;
        let mut best = 8i8;
        best_pairs_melds(&mut c, 0, 0, 0, false, &mut best);
        best
    }

    #[test]
    fn test_known_shanten_cases() {
        // Winning hand (agari = -1)
        let h = HandCounts::from_mpsz("123m456p789s11222z").unwrap();
        assert_eq!(shanten(&h.counts), -1);

        // Tenpai (0)
        let h = HandCounts::from_mpsz("123m456p789s1122z").unwrap();
        assert_eq!(shanten(&h.counts), 0);

        // 9-wait Chuuren Poutou tenpai
        let h = HandCounts::from_mpsz("1112345678999m").unwrap();
        assert_eq!(shanten(&h.counts), 0);
        let uk = ukeire_from_hand(&h, &[0; NUM_TILES]);
        assert_eq!(uk.tiles.len(), 9);
        assert_eq!(uk.total_count, 23); // 1+3+3+3+3+3+3+3+1 = 23

        // Chiitoitsu tenpai
        let h = HandCounts::from_mpsz("11m33m55p77p99s11z2z").unwrap();
        assert_eq!(chiitoitsu_shanten(&h.counts), 0);
        assert_eq!(shanten(&h.counts), 0);

        // Chiitoitsu with 4-of-a-kind is NOT tenpai!
        let h = HandCounts::from_mpsz("1111m55p77p99s11z2z").unwrap();
        assert_eq!(chiitoitsu_shanten(&h.counts), 2);

        // Kokushi 13-wait tenpai
        let h = HandCounts::from_mpsz("19m19p19s1234567z").unwrap();
        assert_eq!(kokushi_shanten(&h.counts), 0);
        let uk = ukeire_from_hand(&h, &[0; NUM_TILES]);
        assert_eq!(uk.tiles.len(), 13);
        assert_eq!(uk.total_count, 39);

        // 4-of-a-kind karaten hand: 1111m 222p 333p 444p cannot win by drawing a 5th 1m
        let h = HandCounts::from_mpsz("1111m222333444p").unwrap();
        assert_eq!(standard_shanten(&h.counts), 1);
    }

    #[test]
    fn test_random_hands_symmetry_and_oracle() {
        let mut rng = SmallRng::seed_from_u64(42);
        let mut wall = [0u8; 136];
        for (i, slot) in wall.iter_mut().enumerate() {
            *slot = (i / 4) as u8;
        }

        for _ in 0..2000 {
            // Partial Fisher-Yates for 13 tiles
            for i in 0..13 {
                let j = rng.gen_range(i..136);
                wall.swap(i, j);
            }
            let mut counts = [0u8; NUM_TILES];
            for &t in &wall[..13] {
                counts[t as usize] += 1;
            }

            let dp_std = standard_shanten(&counts);
            let has_quad = counts.contains(&4);
            if !has_quad {
                assert_eq!(
                    dp_std,
                    naive_standard_shanten(&counts),
                    "Hand: {:?}",
                    counts
                );
            } else {
                // With quads, legal replacement distance >= naive (which allows 5th tile)
                assert!(dp_std >= naive_standard_shanten(&counts));
            }

            // Suit permutation invariance (m <-> p)
            let mut swapped = counts;
            for i in 0..9 {
                swapped.swap(i, i + 9);
            }
            assert_eq!(shanten(&counts), shanten(&swapped));

            // Rank reversal invariance (1..9 <-> 9..1)
            let mut rev = counts;
            for s in 0..3 {
                for i in 0..4 {
                    rev.swap(s * 9 + i, s * 9 + (8 - i));
                }
            }
            assert_eq!(shanten(&counts), shanten(&rev));

            // Ukeire consistency invariant
            let uk = ukeire_from_hand(&HandCounts::from_counts(counts, 0), &[0; NUM_TILES]);
            assert_eq!(uk.shanten, shanten(&counts));
            let mut in_uk = [false; NUM_TILES];
            for t in &uk.tiles {
                in_uk[t.kind as usize] = true;
            }
            for c in 0..NUM_TILES {
                if counts[c] >= 4 {
                    assert!(!in_uk[c]);
                    continue;
                }
                let mut next = counts;
                next[c] += 1;
                let s_next = shanten(&next);
                if in_uk[c] {
                    assert_eq!(s_next, uk.shanten - 1);
                } else {
                    assert!(s_next >= uk.shanten);
                }
            }
        }
    }

    #[test]
    fn test_average_initial_14_tile_shanten() {
        // Known theoretical average 14-tile dealt shanten = 3.15594 (tomohxx)
        let mut rng = SmallRng::seed_from_u64(123456);
        let mut wall = [0u8; 136];
        for (i, slot) in wall.iter_mut().enumerate() {
            *slot = (i / 4) as u8;
        }
        let n = 20_000usize;
        let mut sum = 0i64;
        for _ in 0..n {
            for i in 0..14 {
                let j = rng.gen_range(i..136);
                wall.swap(i, j);
            }
            let mut counts = [0u8; NUM_TILES];
            for &t in &wall[..14] {
                counts[t as usize] += 1;
            }
            sum += shanten(&counts) as i64;
        }
        let avg = (sum as f64) / (n as f64);
        assert!(
            (avg - 3.156).abs() < 0.03,
            "Expected avg initial 14-tile shanten ~3.156, got {:.5}",
            avg
        );
    }

    #[test]
    fn test_shanten_and_ukeire_with_locked_ankans() {
        // 1 locked Ankan (10 closed tiles = tenpai waiting on 1s/4s): 234m 567p 23s 88p
        let h1 = HandCounts::from_mpsz("234m56788p23s").unwrap();
        assert_eq!(shanten_with_melds(&h1.counts, 1), 0);
        let uk1 = ukeire_from_hand_with_melds(&h1, &[0u8; NUM_TILES], 1);
        assert_eq!(uk1.shanten, 0);
        let kinds1: Vec<u8> = uk1.tiles.iter().map(|t| t.kind).collect();
        assert_eq!(kinds1, vec![18, 21]); // 1s, 4s

        // 4 locked Ankans (1 closed tile = tanki tenpai waiting on 8p; 2 closed 8p = agari)
        let h4_tenpai = HandCounts::from_mpsz("8p").unwrap();
        assert_eq!(shanten_with_melds(&h4_tenpai.counts, 4), 0);
        let uk4 = ukeire_from_hand_with_melds(&h4_tenpai, &[0u8; NUM_TILES], 4);
        assert_eq!(uk4.tiles.len(), 1);
        assert_eq!(uk4.tiles[0].kind, 16); // 8p
        assert_eq!(uk4.tiles[0].remaining, 3);

        let h4_win = HandCounts::from_mpsz("88p").unwrap();
        assert_eq!(shanten_with_melds(&h4_win.counts, 4), -1);

        // 2 called melds (7 closed tiles = 1-shanten): 23m 56p 78s 9s
        let h2 = HandCounts::from_mpsz("23m56p789s").unwrap();
        assert_eq!(shanten_with_melds(&h2.counts, 2), 1);

        // 3 called melds (4 closed tiles = tenpai on 5p/8p): 67p 99s
        let h3 = HandCounts::from_mpsz("67p99s").unwrap();
        assert_eq!(shanten_with_melds(&h3.counts, 3), 0);
        let uk3 = ukeire_from_hand_with_melds(&h3, &[0u8; NUM_TILES], 3);
        let kinds3: Vec<u8> = uk3.tiles.iter().map(|t| t.kind).collect();
        assert_eq!(kinds3, vec![13, 16]); // 5p, 8p

        // Open hand with 1 called meld CANNOT use Chiitoitsu: 5 pairs (10 tiles) = 2-shanten standard, not 1-shanten chiitoi
        let five_pairs = HandCounts::from_mpsz("1199m2288p11z").unwrap();
        assert_eq!(shanten_with_melds(&five_pairs.counts, 1), 2);
    }
}
