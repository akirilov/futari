//! Tenpai & 1-shanten furiten probability estimators, relevant discard masks for DP cache
//! compression, and unified root/advance tegawari budget helpers.

use super::{EvOptions, ALL_TILES_MASK};
use crate::shanten::{chiitoitsu_shanten, kokushi_shanten, shanten_with_melds, ukeire_with_melds};
use crate::tile::{HandCounts, NUM_TILES};

/// Returns true if the `(13 - 3 * locked_melds)`-tile tenpai hand (`shanten == 0`) has ANY
/// winning wait tile kind present in `discarded_mask` (including 0-remaining dead wait tiles).
pub fn is_tenpai_furiten_with_melds(
    counts: &[u8; NUM_TILES],
    discarded_mask: u64,
    locked_melds: u8,
) -> bool {
    let mut mask = discarded_mask & ALL_TILES_MASK;
    if mask == 0 {
        return false;
    }
    let mut test = *counts;
    while mask != 0 {
        let k = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        if test[k] < 4 {
            test[k] += 1;
            let wins = shanten_with_melds(&test, locked_melds) == -1;
            test[k] -= 1;
            if wins {
                return true;
            }
        }
    }
    false
}

/// Returns true if the 13-tile tenpai hand (`shanten == 0`) has ANY winning wait tile kind present
/// in `discarded_mask` (including 0-remaining dead wait tiles).
pub fn is_tenpai_furiten(counts: &[u8; NUM_TILES], discarded_mask: u64) -> bool {
    is_tenpai_furiten_with_melds(counts, discarded_mask, 0)
}

/// Fast 1-step estimate of the fraction of 1-shanten -> tenpai advances whose best tenpai wait
/// lands in furiten against `discarded_mask` (used when full-tree furiten tracking is disabled).
pub(super) fn estimate_1shanten_furiten_prob_with_melds(
    hand13: &HandCounts,
    wall: &[u8; NUM_TILES],
    uk: &crate::shanten::UkeireResult,
    discarded_mask: u64,
    locked_melds: u8,
) -> f64 {
    if discarded_mask == 0 || uk.total_count == 0 {
        return 0.0;
    }
    let mut fur_w = 0u32;
    let mut tot_w = 0u32;
    for ut in &uk.tiles {
        let c = ut.kind as usize;
        if ut.remaining == 0 || hand13.counts[c] >= 4 {
            continue;
        }
        let mut h14 = *hand13;
        h14.counts[c] += 1;
        let mut best_uk = 0u8;
        let mut best_any_clean = false;
        let mut found = false;
        for d in 0..NUM_TILES {
            if d == c || h14.counts[d] == 0 {
                continue;
            }
            h14.counts[d] -= 1;
            if shanten_with_melds(&h14.counts, locked_melds) == 0 {
                let mut w13 = *wall;
                w13[c] = w13[c].saturating_sub(1);
                let uk13 = ukeire_with_melds(&h14.counts, &w13, locked_melds).total_count;
                let next_mask = discarded_mask | (1u64 << d);
                let is_fur = is_tenpai_furiten_with_melds(&h14.counts, next_mask, locked_melds);
                if !found || uk13 > best_uk {
                    found = true;
                    best_uk = uk13;
                    best_any_clean = !is_fur;
                } else if uk13 == best_uk && !is_fur {
                    best_any_clean = true;
                }
            }
            h14.counts[d] += 1;
        }
        if found {
            tot_w += ut.remaining as u32;
            if !best_any_clean {
                fur_w += ut.remaining as u32;
            }
        }
    }
    if tot_w == 0 {
        0.0
    } else {
        (fur_w as f64) / (tot_w as f64)
    }
}

/// Bitmask of tile kinds connected to `counts` (within +/-2 in suits, existing honors, or
/// yaochuu if close to Kokushi). Used for both furiten tracking and tegawari draw filtering.
#[inline]
pub(super) fn connected_tiles_mask(counts: &[u8; NUM_TILES], cur_shanten: i8) -> u64 {
    let mut mask = 0u64;
    for suit in 0..3usize {
        let base = suit * 9;
        for r in 0..9usize {
            if counts[base + r] > 0 {
                let lo = r.saturating_sub(2);
                let hi = (r + 2).min(8);
                for nr in lo..=hi {
                    mask |= 1u64 << (base + nr);
                }
            }
        }
    }
    for (k, &cnt) in counts.iter().enumerate().skip(27) {
        if cnt > 0 {
            mask |= 1u64 << k;
        }
    }
    if kokushi_shanten(counts) <= cur_shanten + 1 {
        const YAOCHUU_MASK: u64 = (1u64 << 0)
            | (1u64 << 8)
            | (1u64 << 9)
            | (1u64 << 17)
            | (1u64 << 18)
            | (1u64 << 26)
            | (0x7Fu64 << 27);
        mask |= YAOCHUU_MASK;
    }
    mask
}

/// Upper-bound bitmask of tile kinds that could still become a winning wait within `cur_shanten`
/// draws from `counts`. Returns `ALL_TILES_MASK` whenever `cur_shanten >= 2`, `tegawari_budget > 0`,
/// or a 1-shanten hand can advance via any disconnected unseen tile (standard 4-meld karaten
/// holding a 4-of-a-kind, or 6-unique Chiitoitsu 1-shanten).
#[inline]
pub(super) fn relevant_wait_mask(
    counts: &[u8; NUM_TILES],
    cur_shanten: i8,
    tegawari_budget: u8,
) -> u64 {
    if cur_shanten >= 2 || tegawari_budget > 0 {
        return ALL_TILES_MASK;
    }
    if counts.contains(&4)
        || (counts.iter().filter(|&&c| c > 0).count() <= 6 && chiitoitsu_shanten(counts) <= 1)
    {
        return ALL_TILES_MASK;
    }
    connected_tiles_mask(counts, cur_shanten)
}

/// Counts terminal (`1`/`9`) and honor (`1z`–`7z`) tiles in a closed hand.
/// Used by tegawari pruning so swaps that shed terminals/honors toward Tanyao/Pinfu
/// are never pruned even when dropping a weak side block trims raw ukeire.
#[inline]
pub(super) fn yaochuu_count(counts: &[u8; NUM_TILES]) -> u8 {
    counts[0]
        + counts[8]
        + counts[9]
        + counts[17]
        + counts[18]
        + counts[26]
        + counts[27]
        + counts[28]
        + counts[29]
        + counts[30]
        + counts[31]
        + counts[32]
        + counts[33]
}

/// Tegawari budget at a root candidate (post-discard / Kita / Ankan) with shanten `sh`.
///
/// Monotone-dominance invariant across adjacent root shantens (`s` vs. backtracked `s + 1`):
/// From `(s + 1)` with budget `B_{s+1}`, a hand can take up to `k <= B_{s+1}` same-shanten
/// swaps, then `1` advance `(s + 1) -> s`, then `advance_tegawari_budget(s, B_{s+1} - k)`
/// swaps at shanten `s`. To ensure an `s`-shanten candidate can mirror every such sequence
/// without running out of budget first, we maintain:
/// `B_s >= k + 1 + advance_tegawari_budget(s, B_{s+1} - k)` for all `0 <= k <= B_{s+1}`:
/// - Deep Tegawari (`allow_tegawari`): `B_1 = 2, B_2 = 1, adv(1, cur) = cur.min(1)` -> max `2 <= B_1`.
/// - Standard (`improve_1shanten`): `B_1 = 2, B_2 = 1, adv(1, _) = 0` -> max `2 <= B_1`
///   (avoids the expensive `2 -> 1 -> 1` branch on 2-shanten hands while preserving `B_1 >= B_2 + 1`).
#[inline]
pub(super) fn root_tegawari_budget(options: &EvOptions, sh: i8) -> u8 {
    if sh <= 0 {
        0
    } else if options.allow_tegawari || options.improve_1shanten {
        match sh {
            1 => 2,
            2 => 1,
            _ => 0,
        }
    } else {
        0
    }
}

/// Tegawari budget granted upon advancing shanten (`cur_shanten -> target_sh = cur_shanten - 1`).
/// - On `3 -> 2`: always `0`, matching a root 2-shanten hand after `2 -> 2` (`1 - 1 = 0`).
/// - On `2 -> 1`: in Deep Tegawari, preserves `cur_budget.min(1)` (matching root 1-shanten after
///   `1 -> 1` (`2 - 1 = 1`) without exploding `2 -> 2 -> 1 -> 1`); in standard mode, `0`
///   (matching root 1-shanten after `1 -> 1` (`1 - 1 = 0`)).
#[inline]
pub(super) fn advance_tegawari_budget(options: &EvOptions, target_sh: i8, cur_budget: u8) -> u8 {
    if target_sh == 1 && options.allow_tegawari {
        cur_budget.min(1)
    } else {
        0
    }
}
