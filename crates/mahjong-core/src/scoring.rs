//! Exact Riichi Mahjong hand scoring (standard 4-meld + pair, Chiitoitsu, Kokushi Musou,
//! Chuuren Poutou, all Yakuman/double-Yakuman variants) and hypergeometric expected score
//! over unknown dora indicators (Uradora + unflipped Kandora).

use crate::meld::CalledMeld;
use crate::rules::Rules;
use crate::tile::{
    indicator_to_dora_for, is_dragon, is_green_tile, is_honor, is_simple, is_terminal,
    is_terminal_or_honor, is_wind, tile_rank, tile_suit, HandCounts, NUM_TILES, TILE_1M, TILE_1P,
    TILE_1S, TILE_9M, TILE_9P, TILE_9S, TILE_EAST, TILE_GREEN, TILE_NORTH, TILE_RED, TILE_SOUTH,
    TILE_WEST, TILE_WHITE,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Yaku {
    // Standard Yaku
    MenzenTsumo,
    Riichi,
    DoubleRiichi,
    Ippatsu,
    Haitei,
    Houtei,
    RinshanKaihou,
    Chankan,
    Pinfu,
    Tanyao,
    Iipeikou,
    RoundWind,
    SeatWind,
    Haku,
    Hatsu,
    Chun,
    SanshokuDoujun,
    Ittsu,
    Chanta,
    Chiitoitsu,
    Toitoi,
    Sanankou,
    Sankantsu,
    SanshokuDoukou,
    Honroutou,
    Shousangen,
    Honitsu,
    Junchan,
    Ryanpeikou,
    Chinitsu,
    // Yakuman
    Tenhou,
    Chiihou,
    KokushiMusou,
    Kokushi13Wait,
    Suuankou,
    SuuankouTanki,
    Suukantsu,
    Daisangen,
    Shousuushii,
    Daisuushii,
    Tsuuiisou,
    Chinroutou,
    Ryuuiisou,
    ChuurenPoutou,
    JunseiChuuren,
}

pub const NUM_YAKU: usize = 45;

pub const ALL_YAKU: [Yaku; NUM_YAKU] = [
    Yaku::MenzenTsumo,
    Yaku::Riichi,
    Yaku::DoubleRiichi,
    Yaku::Ippatsu,
    Yaku::Haitei,
    Yaku::Houtei,
    Yaku::RinshanKaihou,
    Yaku::Chankan,
    Yaku::Pinfu,
    Yaku::Tanyao,
    Yaku::Iipeikou,
    Yaku::RoundWind,
    Yaku::SeatWind,
    Yaku::Haku,
    Yaku::Hatsu,
    Yaku::Chun,
    Yaku::SanshokuDoujun,
    Yaku::Ittsu,
    Yaku::Chanta,
    Yaku::Chiitoitsu,
    Yaku::Toitoi,
    Yaku::Sanankou,
    Yaku::Sankantsu,
    Yaku::SanshokuDoukou,
    Yaku::Honroutou,
    Yaku::Shousangen,
    Yaku::Honitsu,
    Yaku::Junchan,
    Yaku::Ryanpeikou,
    Yaku::Chinitsu,
    Yaku::Tenhou,
    Yaku::Chiihou,
    Yaku::KokushiMusou,
    Yaku::Kokushi13Wait,
    Yaku::Suuankou,
    Yaku::SuuankouTanki,
    Yaku::Suukantsu,
    Yaku::Daisangen,
    Yaku::Shousuushii,
    Yaku::Daisuushii,
    Yaku::Tsuuiisou,
    Yaku::Chinroutou,
    Yaku::Ryuuiisou,
    Yaku::ChuurenPoutou,
    Yaku::JunseiChuuren,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct YakuEntry {
    pub yaku: Yaku,
    pub han: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitTier {
    Normal,
    Mangan,
    Haneman,
    Baiman,
    Sanbaiman,
    KazoeYakuman,
    Yakuman,
    DoubleYakuman,
    MultiYakuman,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WinContext {
    pub win_tile: u8,
    /// True for self-drawn Tsumo; false for Ron.
    pub is_tsumo: bool,
    pub is_riichi: bool,
    pub is_double_riichi: bool,
    pub is_ippatsu: bool,
    pub is_haitei: bool,
    pub is_rinshan: bool,
    /// True for Chankan (robbing a Kakan, or Kokushi robbing an Ankan).
    pub is_chankan: bool,
    pub is_tenhou: bool,
    /// True for Chiihou (non-dealer first-draw Tsumo before any calls).
    pub is_chiihou: bool,
    /// Number of visible dora hits in hand (excluding akadora, uradora, and kita_dora)
    pub dora: u8,
    /// Number of red fives in hand (0..=3 in 4P, 0..=2 in 3P)
    pub akadora: u8,
    /// Number of uradora hits (0 if non-riichi or when computing pre-uradora base score)
    pub uradora: u8,
    /// Number of extracted North (Kita / 北抜き) dora tiles in 3P (0..=4; counts as dora only, not a yaku)
    pub kita_dora: u8,
    /// Locked closed-kan (Ankan) tile kinds (0..33), valid entries in `0..ankan_count`
    pub ankans: [u8; 4],
    /// Number of locked closed kans (`0..=4`)
    pub ankan_count: u8,
}

impl WinContext {
    #[inline]
    pub fn locked_ankans(&self) -> &[u8] {
        &self.ankans[..self.ankan_count.min(4) as usize]
    }
}

/// Packs up to 4 locked Ankan tile kinds into fixed-size array + count for `WinContext`.
#[inline]
pub fn pack_ankans(ankans: &[u8]) -> ([u8; 4], u8) {
    let mut arr = [0u8; 4];
    let n = ankans.len().min(4);
    arr[..n].copy_from_slice(&ankans[..n]);
    (arr, n as u8)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScoreResult {
    /// Total points received by winner (Tsumo or Ron)
    pub points: u32,
    pub han: u8,
    pub fu: u8,
    /// Yakuman multiplier (0 = regular hand, 1 = single yakuman, 2 = double yakuman, etc.)
    pub yakuman_mult: u8,
    pub tier: LimitTier,
    pub yaku: Vec<YakuEntry>,
    pub dora: u8,
    pub akadora: u8,
    pub uradora: u8,
    #[serde(default)]
    pub kita_dora: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Meld {
    /// Closed sequence starting at tile `start` (start, start+1, start+2)
    Seq(u8),
    /// Open called sequence (Chi) starting at tile `start`
    OpenSeq(u8),
    /// Closed triplet of tile `kind`
    Trip(u8),
    /// Open called triplet (Pon) of tile `kind`
    OpenTrip(u8),
    /// Closed kan (Ankan) of tile `kind` (4 copies locked as a closed quad)
    Ankan(u8),
    /// Open kan (Daiminkan or Kakan) of tile `kind` (4 copies locked as an open quad)
    OpenKan(u8),
}

impl Meld {
    #[inline]
    fn from_called(cm: CalledMeld) -> Self {
        match cm {
            CalledMeld::Chi { start, .. } => Meld::OpenSeq(start),
            CalledMeld::Pon { tile, .. } => Meld::OpenTrip(tile),
            CalledMeld::Daiminkan { tile, .. } | CalledMeld::Kakan { tile, .. } => {
                Meld::OpenKan(tile)
            }
            CalledMeld::Ankan { tile, .. } => Meld::Ankan(tile),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitKind {
    Ryanmen,
    Shanpon,
    Kanchan,
    Penchan,
    Tanki,
}

#[inline]
const fn ceil_100(pts: u32) -> u32 {
    pts.div_ceil(100) * 100
}

#[inline]
const fn ceil_10(fu: u8) -> u8 {
    fu.div_ceil(10) * 10
}

/// Computes total Tsumo payout from base points `a` (before dealer/child split).
/// In 3-player Mahjong (Sanma) with standard Tsumo-loss (ツモ損, Mahjong Soul & Tenhou),
/// only 2 opponents pay: dealer receives `2 * ceil100(2a)`, non-dealer receives `ceil100(2a) + ceil100(a)`.
#[inline]
pub const fn tsumo_total_from_base_for(base: u32, is_dealer: bool, sanma: bool) -> u32 {
    if sanma {
        if is_dealer {
            2 * ceil_100(base * 2)
        } else {
            ceil_100(base * 2) + ceil_100(base)
        }
    } else if is_dealer {
        3 * ceil_100(base * 2)
    } else {
        ceil_100(base * 2) + 2 * ceil_100(base)
    }
}

/// Computes total Ron payout from base points `a`.
#[inline]
pub const fn ron_total_from_base(base: u32, is_dealer: bool) -> u32 {
    if is_dealer {
        ceil_100(base * 6)
    } else {
        ceil_100(base * 4)
    }
}

#[inline]
const fn payout_from_base(base: u32, is_dealer: bool, is_tsumo: bool, sanma: bool) -> u32 {
    if is_tsumo {
        tsumo_total_from_base_for(base, is_dealer, sanma)
    } else {
        ron_total_from_base(base, is_dealer)
    }
}

/// Computes total payout (Tsumo or Ron) and LimitTier from `(han, fu, yakuman_mult)` under `rules`.
#[inline]
pub const fn points_from_han_fu_with_win_type(
    han: u8,
    fu: u8,
    yakuman_mult: u8,
    rules: &Rules,
    is_tsumo: bool,
) -> (u32, LimitTier) {
    let is_dealer = rules.is_dealer();
    let sanma = rules.sanma;
    if yakuman_mult > 0 {
        let base = 8000u32 * (yakuman_mult as u32);
        let tier = match yakuman_mult {
            1 => LimitTier::Yakuman,
            2 => LimitTier::DoubleYakuman,
            _ => LimitTier::MultiYakuman,
        };
        return (payout_from_base(base, is_dealer, is_tsumo, sanma), tier);
    }

    if han == 0 {
        return (0, LimitTier::Normal);
    }

    if han >= 13 {
        if rules.kazoe_yakuman {
            return (
                payout_from_base(8000, is_dealer, is_tsumo, sanma),
                LimitTier::KazoeYakuman,
            );
        } else {
            return (
                payout_from_base(6000, is_dealer, is_tsumo, sanma),
                LimitTier::Sanbaiman,
            );
        }
    }
    if han >= 11 {
        return (
            payout_from_base(6000, is_dealer, is_tsumo, sanma),
            LimitTier::Sanbaiman,
        );
    }
    if han >= 8 {
        return (
            payout_from_base(4000, is_dealer, is_tsumo, sanma),
            LimitTier::Baiman,
        );
    }
    if han >= 6 {
        return (
            payout_from_base(3000, is_dealer, is_tsumo, sanma),
            LimitTier::Haneman,
        );
    }
    if han == 5 {
        return (
            payout_from_base(2000, is_dealer, is_tsumo, sanma),
            LimitTier::Mangan,
        );
    }

    // Kiriage mangan: 4 han 30 fu or 3 han 60 fu
    if rules.kiriage_mangan && ((han == 4 && fu == 30) || (han == 3 && fu == 60)) {
        return (
            payout_from_base(2000, is_dealer, is_tsumo, sanma),
            LimitTier::Mangan,
        );
    }

    let base = (fu as u32) << (han as u32 + 2);
    if base >= 2000 {
        (
            payout_from_base(2000, is_dealer, is_tsumo, sanma),
            LimitTier::Mangan,
        )
    } else {
        (
            payout_from_base(base, is_dealer, is_tsumo, sanma),
            LimitTier::Normal,
        )
    }
}

/// Computes total Tsumo points and LimitTier from `(han, fu, yakuman_mult)` under `rules`.
#[inline]
pub const fn points_from_han_fu(
    han: u8,
    fu: u8,
    yakuman_mult: u8,
    rules: &Rules,
) -> (u32, LimitTier) {
    points_from_han_fu_with_win_type(han, fu, yakuman_mult, rules, true)
}

/// Counts visible dora hits in a hand including any called melds (Chi, Pon, Daiminkan,
/// Kakan, Ankan), honoring 3P `1m -> 9m` wrapping and extracted Kita (North) tiles.
#[inline]
pub fn count_dora_for_with_melds(
    closed_counts: &[u8; NUM_TILES],
    called_melds: &[CalledMeld],
    dora_indicators: &[u8],
    sanma: bool,
    kita_dora: u8,
) -> u8 {
    let mut total = count_dora_for(closed_counts, dora_indicators, sanma, kita_dora);
    for m in called_melds {
        total = total.saturating_add(m.dora_hits(dora_indicators, sanma));
    }
    total
}

/// Counts visible dora hits in a hand including any locked Ankan quads (all 4 copies count),
/// honoring 3P `1m -> 9m` wrapping and extracted Kita (North) tiles when `3z` (West) is an indicator.
#[inline]
pub fn count_dora_for_with_ankans(
    counts: &[u8; NUM_TILES],
    ankans: &[u8],
    dora_indicators: &[u8],
    sanma: bool,
    kita_dora: u8,
) -> u8 {
    let mut total = 0u8;
    for &ind in dora_indicators {
        if (ind as usize) >= NUM_TILES {
            continue;
        }
        let dora_kind = indicator_to_dora_for(ind as usize, sanma);
        total = total.saturating_add(counts[dora_kind]);
        for &ak in ankans {
            if (ak as usize) == dora_kind {
                total = total.saturating_add(4);
            }
        }
        if sanma && dora_kind == TILE_NORTH {
            total = total.saturating_add(kita_dora);
        }
    }
    total
}

/// Counts visible dora hits in a hand given indicator tile kinds (0..33), honoring 3P `1m -> 9m`
/// wrapping and extracted Kita (North) tiles when `3z` (West) is an indicator.
#[inline]
pub fn count_dora_for(
    counts: &[u8; NUM_TILES],
    dora_indicators: &[u8],
    sanma: bool,
    kita_dora: u8,
) -> u8 {
    count_dora_for_with_ankans(counts, &[], dora_indicators, sanma, kita_dora)
}

/// Counts visible dora hits in a 4-player hand given indicator tile kinds (0..33).
#[inline]
pub fn count_dora(counts: &[u8; NUM_TILES], dora_indicators: &[u8]) -> u8 {
    count_dora_for(counts, dora_indicators, false, 0)
}

/// Checks if a 14-tile hand is a valid Kokushi Musou win; returns `Some(is_13_wait)`.
fn check_kokushi(counts: &[u8; NUM_TILES], win_tile: usize) -> Option<bool> {
    if win_tile >= NUM_TILES || counts[win_tile] == 0 {
        return None;
    }
    const YAOCHUU: [usize; 13] = [
        TILE_1M, TILE_9M, TILE_1P, TILE_9P, TILE_1S, TILE_9S, TILE_EAST, TILE_SOUTH, TILE_WEST,
        TILE_NORTH, TILE_WHITE, TILE_GREEN, TILE_RED,
    ];
    let mut pair_tile = None;
    for (k, &cnt) in counts.iter().enumerate() {
        if !is_terminal_or_honor(k) && cnt > 0 {
            return None;
        }
    }
    for &k in &YAOCHUU {
        match counts[k] {
            1 => {}
            2 => {
                if pair_tile.is_some() {
                    return None;
                }
                pair_tile = Some(k);
            }
            _ => return None,
        }
    }
    pair_tile.map(|p| p == win_tile)
}

/// Checks if a 14-tile hand is a valid Chuuren Poutou; returns `Some(is_junsei_9_wait)`.
fn check_chuuren(counts: &[u8; NUM_TILES], win_tile: usize) -> Option<bool> {
    let suit = tile_suit(win_tile);
    if suit >= 3 {
        return None;
    }
    let base = suit * 9;
    // All 14 tiles must be in this single suit
    let suit_sum: u8 = counts[base..base + 9].iter().sum();
    if suit_sum != 14 {
        return None;
    }
    let req: [u8; 9] = [3, 1, 1, 1, 1, 1, 1, 1, 3];
    let mut extra_rank = None;
    for r in 0..9 {
        let c = counts[base + r];
        if c < req[r] {
            return None;
        }
        if c == req[r] + 1 {
            if extra_rank.is_some() {
                return None;
            }
            extra_rank = Some(r);
        } else if c > req[r] + 1 {
            return None;
        }
    }
    extra_rank.map(|er| er == tile_rank(win_tile))
}

/// Appends situational yaku (Menzen Tsumo, Riichi/Double Riichi, Ippatsu, Haitei/Houtei,
/// Rinshan Kaihou, Chankan), enforcing open-hand and mutual-exclusion rules (`is_rinshan`
/// excludes `is_ippatsu`, `is_haitei`, and `is_chankan`; `is_chankan` excludes `is_haitei`).
fn append_situational_yaku(
    ctx: &WinContext,
    rules: &Rules,
    is_open: bool,
    yaku: &mut Vec<YakuEntry>,
) -> u8 {
    let mut han = 0u8;
    let is_rinshan = ctx.is_rinshan && ctx.is_tsumo;
    let is_chankan = ctx.is_chankan && !ctx.is_tsumo && !is_rinshan;

    if ctx.is_tsumo && !is_open {
        yaku.push(YakuEntry {
            yaku: Yaku::MenzenTsumo,
            han: 1,
        });
        han += 1;
    }

    if ctx.is_riichi && !is_open {
        if ctx.is_double_riichi && rules.double_riichi {
            yaku.push(YakuEntry {
                yaku: Yaku::DoubleRiichi,
                han: 2,
            });
            han += 2;
        } else {
            yaku.push(YakuEntry {
                yaku: Yaku::Riichi,
                han: 1,
            });
            han += 1;
        }
        // Calling Kan/Kita cancels Ippatsu, so Rinshan and Ippatsu are mutually exclusive.
        if ctx.is_ippatsu && rules.ippatsu && !is_rinshan {
            yaku.push(YakuEntry {
                yaku: Yaku::Ippatsu,
                han: 1,
            });
            han += 1;
        }
    }

    // Haitei/Houtei, Rinshan, and Chankan are mutually exclusive.
    if ctx.is_haitei && rules.haitei && !is_rinshan && !is_chankan {
        yaku.push(YakuEntry {
            yaku: if ctx.is_tsumo {
                Yaku::Haitei
            } else {
                Yaku::Houtei
            },
            han: 1,
        });
        han += 1;
    }

    if is_rinshan {
        yaku.push(YakuEntry {
            yaku: Yaku::RinshanKaihou,
            han: 1,
        });
        han += 1;
    }

    if is_chankan {
        yaku.push(YakuEntry {
            yaku: Yaku::Chankan,
            han: 1,
        });
        han += 1;
    }

    han
}

/// Enumerates all valid `(4 - locked_melds.len())`-meld + 1-pair decompositions of the active
/// closed hand tiles, appending the converted `locked_melds`.
fn decompose_standard_with_locked(
    counts: &[u8; NUM_TILES],
    locked_melds: &[Meld],
) -> Vec<([Meld; 4], u8)> {
    let need_melds = 4usize.saturating_sub(locked_melds.len().min(4));

    fn extract_melds(
        c: &mut [u8; NUM_TILES],
        start: usize,
        need_melds: usize,
        locked_melds: &[Meld],
        melds: &mut Vec<Meld>,
        pair: u8,
        out: &mut Vec<([Meld; 4], u8)>,
    ) {
        let mut i = start;
        while i < NUM_TILES && c[i] == 0 {
            i += 1;
        }
        if i == NUM_TILES {
            if melds.len() == need_melds {
                let mut full = [Meld::Trip(0); 4];
                for (idx, &m) in melds.iter().enumerate() {
                    full[idx] = m;
                }
                for (idx, &lm) in locked_melds.iter().take(4 - need_melds).enumerate() {
                    full[need_melds + idx] = lm;
                }
                out.push((full, pair));
            }
            return;
        }
        if melds.len() >= need_melds {
            return;
        }
        // Try triplet first
        if c[i] >= 3 {
            c[i] -= 3;
            melds.push(Meld::Trip(i as u8));
            extract_melds(c, i, need_melds, locked_melds, melds, pair, out);
            melds.pop();
            c[i] += 3;
        }
        // Try sequence (suited tiles rank 0..=6)
        if i < 27 && (i % 9) <= 6 && c[i + 1] >= 1 && c[i + 2] >= 1 {
            c[i] -= 1;
            c[i + 1] -= 1;
            c[i + 2] -= 1;
            melds.push(Meld::Seq(i as u8));
            extract_melds(c, i, need_melds, locked_melds, melds, pair, out);
            melds.pop();
            c[i] += 1;
            c[i + 1] += 1;
            c[i + 2] += 1;
        }
    }

    let mut out = Vec::new();
    let mut melds = Vec::with_capacity(need_melds);
    let mut c = *counts;

    for p in 0..NUM_TILES {
        if c[p] >= 2 {
            c[p] -= 2;
            melds.clear();
            extract_melds(
                &mut c,
                0,
                need_melds,
                locked_melds,
                &mut melds,
                p as u8,
                &mut out,
            );
            c[p] += 2;
        }
    }
    out
}

/// Enumerates all valid `(4 - ankans.len())`-meld + 1-pair decompositions of the active closed
/// hand tiles, appending `Meld::Ankan` for each locked closed kan.
fn decompose_standard_with_ankans(counts: &[u8; NUM_TILES], ankans: &[u8]) -> Vec<([Meld; 4], u8)> {
    let mut locked = [Meld::Ankan(0); 4];
    let n = ankans.len().min(4);
    for (idx, &ak) in ankans.iter().take(n).enumerate() {
        locked[idx] = Meld::Ankan(ak);
    }
    decompose_standard_with_locked(counts, &locked[..n])
}

/// Checks strict Tenhou / Mahjong Soul Riichi Okuri-kan (Ankan while Riichi-locked) legality:
/// 1. `drawn_tile` must complete a 4-of-a-kind (`closed13_counts[drawn_tile] == 3`) with `< 4` kans.
/// 2. Locking `drawn_tile` as an Ankan must preserve the exact set of winning wait tiles.
/// 3. For every winning wait tile `w`, every standard decomposition of `closed13_counts + w`
///    must contain `Meld::Trip(drawn_tile)` (preventing decomposition-changing Kans like
///    `111234` + `1` or `22234` + `2`).
pub fn is_valid_riichi_ankan(
    closed13_counts: &[u8; NUM_TILES],
    locked_ankans: &[u8],
    drawn_tile: u8,
) -> bool {
    let dk = drawn_tile as usize;
    if dk >= NUM_TILES || locked_ankans.len() >= 4 || closed13_counts[dk] != 3 {
        return false;
    }
    if locked_ankans.contains(&drawn_tile) {
        return false;
    }
    // Chiitoitsu / Kokushi tenpai hands can never Ankan during Riichi
    let base_melds = locked_ankans.len() as u8;
    if crate::shanten::standard_shanten_with_melds(closed13_counts, base_melds) != 0 {
        return false;
    }

    let mut after_counts = *closed13_counts;
    after_counts[dk] = 0;
    let next_melds = (locked_ankans.len() + 1) as u8;

    let mut waits_before = 0u64;
    let mut waits_after = 0u64;
    let mut test_before = *closed13_counts;
    let mut test_after = after_counts;

    for w in 0..NUM_TILES {
        if test_before[w] < 4 {
            test_before[w] += 1;
            if crate::shanten::shanten_with_melds(&test_before, base_melds) == -1 {
                waits_before |= 1u64 << w;
            }
            test_before[w] -= 1;
        }
        if w != dk && test_after[w] < 4 {
            test_after[w] += 1;
            if crate::shanten::standard_shanten_with_melds(&test_after, next_melds) == -1 {
                waits_after |= 1u64 << w;
            }
            test_after[w] -= 1;
        }
    }

    if waits_before == 0 || waits_before != waits_after {
        return false;
    }

    // Strict decomposition invariance: for every wait `w`, every standard decomposition must
    // isolate `drawn_tile` as a triplet (never used in a sequence or pair).
    let mut mask = waits_before;
    while mask != 0 {
        let w = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        test_before[w] += 1;
        let decomps = decompose_standard_with_ankans(&test_before, locked_ankans);
        test_before[w] -= 1;
        if decomps.is_empty() {
            return false;
        }
        for (melds, _pair) in decomps {
            if !melds.contains(&Meld::Trip(drawn_tile)) {
                return false;
            }
        }
    }

    true
}

/// Validates whether `Tenhou` is legally eligible (dealer first-draw Tsumo before any calls/Riichi/Kita/Rinshan).
#[inline]
fn is_valid_tenhou(ctx: &WinContext, rules: &Rules, called_melds_empty: bool) -> bool {
    ctx.is_tenhou
        && ctx.is_tsumo
        && rules.is_dealer()
        && called_melds_empty
        && !ctx.is_riichi
        && !ctx.is_rinshan
        && ctx.ankan_count == 0
        && (!rules.kita_enabled() || ctx.kita_dora == 0)
}

/// Validates whether `Chiihou` is legally eligible (non-dealer first-draw Tsumo before any calls/Riichi/Kita/Rinshan).
#[inline]
fn is_valid_chiihou(ctx: &WinContext, rules: &Rules, called_melds_empty: bool) -> bool {
    ctx.is_chiihou
        && ctx.is_tsumo
        && !rules.is_dealer()
        && called_melds_empty
        && !ctx.is_riichi
        && !ctx.is_rinshan
        && ctx.ankan_count == 0
        && (!rules.kita_enabled() || ctx.kita_dora == 0)
}

fn score_chiitoitsu(
    counts: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let win_u = ctx.win_tile as usize;
    if win_u >= NUM_TILES || counts[win_u] == 0 {
        return None;
    }
    let mut pair_count = 0u8;
    for &c in counts {
        match c {
            0 => {}
            2 => pair_count += 1,
            _ => return None,
        }
    }
    if pair_count != 7 {
        return None;
    }

    // Check yakuman eligible on 7 pairs: Tenhou/Chiihou (Tsumo-only), Tsuuiisou
    let mut yakuman_yaku = Vec::new();
    let mut yakuman_mult = 0u8;

    if is_valid_tenhou(ctx, rules, true) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Tenhou,
            han: 13,
        });
        yakuman_mult += 1;
    } else if is_valid_chiihou(ctx, rules, true) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Chiihou,
            han: 13,
        });
        yakuman_mult += 1;
    }
    let all_honors = (0..27).all(|k| counts[k] == 0);
    if all_honors {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Tsuuiisou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if yakuman_mult > 0 {
        let (points, tier) =
            points_from_han_fu_with_win_type(0, 25, yakuman_mult, rules, ctx.is_tsumo);
        return Some(ScoreResult {
            points,
            han: yakuman_mult * 13,
            fu: 25,
            yakuman_mult,
            tier,
            yaku: yakuman_yaku,
            dora: 0,
            akadora: 0,
            uradora: 0,
            kita_dora: 0,
        });
    }

    let mut yaku = Vec::with_capacity(8);
    let mut han = append_situational_yaku(ctx, rules, false, &mut yaku);

    yaku.push(YakuEntry {
        yaku: Yaku::Chiitoitsu,
        han: 2,
    });
    han += 2;

    let all_simples = (0..NUM_TILES).all(|k| counts[k] == 0 || is_simple(k));
    if all_simples {
        yaku.push(YakuEntry {
            yaku: Yaku::Tanyao,
            han: 1,
        });
        han += 1;
    }

    let all_term_honor = (0..NUM_TILES).all(|k| counts[k] == 0 || is_terminal_or_honor(k));
    if all_term_honor {
        yaku.push(YakuEntry {
            yaku: Yaku::Honroutou,
            han: 2,
        });
        han += 2;
    }

    let has_man = counts[0..9].iter().any(|&c| c > 0);
    let has_pin = counts[9..18].iter().any(|&c| c > 0);
    let has_sou = counts[18..27].iter().any(|&c| c > 0);
    let has_hon = counts[27..34].iter().any(|&c| c > 0);
    let num_suits = (has_man as u8) + (has_pin as u8) + (has_sou as u8);
    if num_suits == 1 {
        if has_hon {
            yaku.push(YakuEntry {
                yaku: Yaku::Honitsu,
                han: 3,
            });
            han += 3;
        } else {
            yaku.push(YakuEntry {
                yaku: Yaku::Chinitsu,
                han: 6,
            });
            han += 6;
        }
    }

    let aka = if rules.akadora { ctx.akadora } else { 0 };
    let ura = if ctx.is_riichi && rules.uradora {
        ctx.uradora
    } else {
        0
    };
    let kita = if rules.kita_enabled() {
        ctx.kita_dora
    } else {
        0
    };
    let total_han = han
        .saturating_add(ctx.dora)
        .saturating_add(aka)
        .saturating_add(ura)
        .saturating_add(kita);
    let (points, tier) = points_from_han_fu_with_win_type(total_han, 25, 0, rules, ctx.is_tsumo);

    Some(ScoreResult {
        points,
        han: total_han,
        fu: 25,
        yakuman_mult: 0,
        tier,
        yaku,
        dora: ctx.dora,
        akadora: aka,
        uradora: ura,
        kita_dora: kita,
    })
}

#[allow(clippy::too_many_arguments)]
fn score_standard_decomp(
    counts: &[u8; NUM_TILES],
    melds: &[Meld; 4],
    pair: u8,
    wait: WaitKind,
    is_open: bool,
    called_melds_empty: bool,
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let double_val: u8 = if rules.double_yakuman { 2 } else { 1 };

    // --- 1. Check Yakuman first ---
    let mut yakuman_yaku = Vec::new();
    let mut yakuman_mult = 0u8;

    if is_valid_tenhou(ctx, rules, called_melds_empty) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Tenhou,
            han: 13,
        });
        yakuman_mult += 1;
    } else if is_valid_chiihou(ctx, rules, called_melds_empty) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Chiihou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    let mut trip_count = 0u8;
    let mut closed_meld_trips = 0u8;
    let mut kan_count = 0u8;
    let mut dragon_trips = 0u8;
    let mut wind_trips = 0u8;
    for &m in melds {
        match m {
            Meld::Trip(k) | Meld::Ankan(k) => {
                trip_count += 1;
                closed_meld_trips += 1;
                if matches!(m, Meld::Ankan(_)) {
                    kan_count += 1;
                }
                let ku = k as usize;
                if is_dragon(ku) {
                    dragon_trips += 1;
                }
                if is_wind(ku) {
                    wind_trips += 1;
                }
            }
            Meld::OpenTrip(k) | Meld::OpenKan(k) => {
                trip_count += 1;
                if matches!(m, Meld::OpenKan(_)) {
                    kan_count += 1;
                }
                let ku = k as usize;
                if is_dragon(ku) {
                    dragon_trips += 1;
                }
                if is_wind(ku) {
                    wind_trips += 1;
                }
            }
            Meld::Seq(_) | Meld::OpenSeq(_) => {}
        }
    }

    // On Ron completing a closed shanpon pair, that winning triplet is treated as open.
    let closed_trip_count = if !ctx.is_tsumo && wait == WaitKind::Shanpon {
        closed_meld_trips.saturating_sub(1)
    } else {
        closed_meld_trips
    };

    // Suukantsu (4 Kans — Yakuman, open or closed)
    if kan_count == 4 {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Suukantsu,
            han: 13,
        });
        yakuman_mult += 1;
    }

    // Suuankou / Suuankou Tanki (strictly closed: all 4 triplets must be closed Trip/Ankan)
    if !is_open && closed_meld_trips == 4 && wait == WaitKind::Tanki {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::SuuankouTanki,
            han: 13 * double_val,
        });
        yakuman_mult += double_val;
    } else if !is_open && closed_trip_count == 4 {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Suuankou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if dragon_trips == 3 {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Daisangen,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if wind_trips == 4 {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Daisuushii,
            han: 13 * double_val,
        });
        yakuman_mult += double_val;
    } else if wind_trips == 3 && is_wind(pair as usize) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Shousuushii,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if (0..27).all(|k| counts[k] == 0) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Tsuuiisou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if (0..NUM_TILES).all(|k| counts[k] == 0 || is_terminal(k)) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Chinroutou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if (0..NUM_TILES).all(|k| counts[k] == 0 || is_green_tile(k)) {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Ryuuiisou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    if !is_open && kan_count == 0 {
        if let Some(is_junsei) = check_chuuren(counts, ctx.win_tile as usize) {
            if is_junsei {
                yakuman_yaku.push(YakuEntry {
                    yaku: Yaku::JunseiChuuren,
                    han: 13 * double_val,
                });
                yakuman_mult += double_val;
            } else {
                yakuman_yaku.push(YakuEntry {
                    yaku: Yaku::ChuurenPoutou,
                    han: 13,
                });
                yakuman_mult += 1;
            }
        }
    }

    if yakuman_mult > 0 {
        let (points, tier) =
            points_from_han_fu_with_win_type(0, 20, yakuman_mult, rules, ctx.is_tsumo);
        return Some(ScoreResult {
            points,
            han: yakuman_mult * 13,
            fu: 20,
            yakuman_mult,
            tier,
            yaku: yakuman_yaku,
            dora: 0,
            akadora: 0,
            uradora: 0,
            kita_dora: 0,
        });
    }

    // --- 2. Regular Yaku ---
    let mut yaku = Vec::with_capacity(10);
    let mut han = 0u8;

    let round_wind_kind = rules.round_wind.tile_kind();
    let seat_wind_kind = rules.seat_wind.tile_kind();
    let pair_u = pair as usize;

    han += append_situational_yaku(ctx, rules, is_open, &mut yaku);

    // Pinfu (closed-only)
    let is_value_pair = is_dragon(pair_u) || pair_u == round_wind_kind || pair_u == seat_wind_kind;
    let is_pinfu = !is_open && trip_count == 0 && wait == WaitKind::Ryanmen && !is_value_pair;
    if is_pinfu {
        yaku.push(YakuEntry {
            yaku: Yaku::Pinfu,
            han: 1,
        });
        han += 1;
    }

    // Tanyao (respects `rules.kuitan` when open)
    let all_simples = (0..NUM_TILES).all(|k| counts[k] == 0 || is_simple(k));
    if all_simples && (!is_open || rules.kuitan) {
        yaku.push(YakuEntry {
            yaku: Yaku::Tanyao,
            han: 1,
        });
        han += 1;
    }

    // Sequences frequency for Iipeikou / Ryanpeikou (closed-only) / Sanshoku / Ittsu
    let mut seq_counts = [0u8; 27];
    let mut trip_flags = [false; NUM_TILES];
    for &m in melds {
        match m {
            Meld::Seq(s) | Meld::OpenSeq(s) => seq_counts[s as usize] += 1,
            Meld::Trip(k) | Meld::OpenTrip(k) | Meld::Ankan(k) | Meld::OpenKan(k) => {
                trip_flags[k as usize] = true;
            }
        }
    }

    if !is_open {
        let mut peikou_pairs = 0u8;
        for &sc in &seq_counts {
            peikou_pairs += sc / 2;
        }
        if peikou_pairs == 2 {
            yaku.push(YakuEntry {
                yaku: Yaku::Ryanpeikou,
                han: 3,
            });
            han += 3;
        } else if peikou_pairs == 1 {
            yaku.push(YakuEntry {
                yaku: Yaku::Iipeikou,
                han: 1,
            });
            han += 1;
        }
    }

    // Yakuhai (Round Wind, Seat Wind, Dragons — Double East yields both RoundWind + SeatWind = 2 han)
    if trip_flags[round_wind_kind] {
        yaku.push(YakuEntry {
            yaku: Yaku::RoundWind,
            han: 1,
        });
        han += 1;
    }
    if trip_flags[seat_wind_kind] {
        yaku.push(YakuEntry {
            yaku: Yaku::SeatWind,
            han: 1,
        });
        han += 1;
    }
    if trip_flags[TILE_WHITE] {
        yaku.push(YakuEntry {
            yaku: Yaku::Haku,
            han: 1,
        });
        han += 1;
    }
    if trip_flags[TILE_GREEN] {
        yaku.push(YakuEntry {
            yaku: Yaku::Hatsu,
            han: 1,
        });
        han += 1;
    }
    if trip_flags[TILE_RED] {
        yaku.push(YakuEntry {
            yaku: Yaku::Chun,
            han: 1,
        });
        han += 1;
    }

    // Sanshoku Doujun (2 han closed, 1 han open)
    if (0..7).any(|r| seq_counts[r] > 0 && seq_counts[9 + r] > 0 && seq_counts[18 + r] > 0) {
        let h = if is_open { 1 } else { 2 };
        yaku.push(YakuEntry {
            yaku: Yaku::SanshokuDoujun,
            han: h,
        });
        han += h;
    }

    // Ittsu (2 han closed, 1 han open)
    if (0..3)
        .any(|s| seq_counts[s * 9] > 0 && seq_counts[s * 9 + 3] > 0 && seq_counts[s * 9 + 6] > 0)
    {
        let h = if is_open { 1 } else { 2 };
        yaku.push(YakuEntry {
            yaku: Yaku::Ittsu,
            han: h,
        });
        han += h;
    }

    // Sanankou (3 closed triplets; shanpon Ron opens the winning triplet)
    if closed_trip_count == 3 {
        yaku.push(YakuEntry {
            yaku: Yaku::Sanankou,
            han: 2,
        });
        han += 2;
    }

    // Sankantsu (3 Kans — 2 han)
    if kan_count == 3 {
        yaku.push(YakuEntry {
            yaku: Yaku::Sankantsu,
            han: 2,
        });
        han += 2;
    }

    // Toitoi (note: 4 closed triplets is already caught as Suuankou yakuman above, included for completeness)
    if trip_count == 4 {
        yaku.push(YakuEntry {
            yaku: Yaku::Toitoi,
            han: 2,
        });
        han += 2;
    }

    // Sanshoku Doukou (2 han)
    if (0..9).any(|r| trip_flags[r] && trip_flags[9 + r] && trip_flags[18 + r]) {
        yaku.push(YakuEntry {
            yaku: Yaku::SanshokuDoukou,
            han: 2,
        });
        han += 2;
    }

    // Shousangen (2 han)
    if dragon_trips == 2 && is_dragon(pair_u) {
        yaku.push(YakuEntry {
            yaku: Yaku::Shousangen,
            han: 2,
        });
        han += 2;
    }

    // Chanta / Junchan / Honroutou
    let all_term_honor_tiles = (0..NUM_TILES).all(|k| counts[k] == 0 || is_terminal_or_honor(k));
    if all_term_honor_tiles {
        yaku.push(YakuEntry {
            yaku: Yaku::Honroutou,
            han: 2,
        });
        han += 2;
    } else if is_terminal_or_honor(pair_u) {
        let mut all_groups_term_honor = true;
        let mut has_honor_group = is_honor(pair_u);
        for &m in melds {
            match m {
                Meld::Seq(s) | Meld::OpenSeq(s) => {
                    let r = (s as usize) % 9;
                    if r != 0 && r != 6 {
                        all_groups_term_honor = false;
                        break;
                    }
                }
                Meld::Trip(k) | Meld::OpenTrip(k) | Meld::Ankan(k) | Meld::OpenKan(k) => {
                    let ku = k as usize;
                    if !is_terminal_or_honor(ku) {
                        all_groups_term_honor = false;
                        break;
                    }
                    if is_honor(ku) {
                        has_honor_group = true;
                    }
                }
            }
        }
        if all_groups_term_honor {
            if has_honor_group {
                let h = if is_open { 1 } else { 2 };
                yaku.push(YakuEntry {
                    yaku: Yaku::Chanta,
                    han: h,
                });
                han += h;
            } else {
                let h = if is_open { 2 } else { 3 };
                yaku.push(YakuEntry {
                    yaku: Yaku::Junchan,
                    han: h,
                });
                han += h;
            }
        }
    }

    // Honitsu / Chinitsu (closed: 3 / 6 han; open kuisagari: 2 / 5 han)
    let has_man = counts[0..9].iter().any(|&c| c > 0);
    let has_pin = counts[9..18].iter().any(|&c| c > 0);
    let has_sou = counts[18..27].iter().any(|&c| c > 0);
    let has_hon = counts[27..34].iter().any(|&c| c > 0);
    let num_suits = (has_man as u8) + (has_pin as u8) + (has_sou as u8);
    if num_suits == 1 {
        if has_hon {
            let h = if is_open { 2 } else { 3 };
            yaku.push(YakuEntry {
                yaku: Yaku::Honitsu,
                han: h,
            });
            han += h;
        } else {
            let h = if is_open { 5 } else { 6 };
            yaku.push(YakuEntry {
                yaku: Yaku::Chinitsu,
                han: h,
            });
            han += h;
        }
    }

    // Winning requires at least 1 real yaku (dora alone cannot win)
    if han == 0 {
        return None;
    }

    // --- 3. Fu calculation (open or closed, Tsumo or Ron) ---
    let fu = if is_pinfu {
        if ctx.is_tsumo {
            20u8
        } else {
            30u8
        }
    } else {
        let win_fu = if ctx.is_tsumo {
            2u8
        } else if !is_open {
            10u8
        } else {
            0u8
        };
        let mut raw_fu = 20u8 + win_fu;
        let mut open_ron_trip_applied = false;
        for &m in melds {
            match m {
                Meld::Trip(k) => {
                    let is_open_ron_trip = !ctx.is_tsumo
                        && wait == WaitKind::Shanpon
                        && k == ctx.win_tile
                        && !open_ron_trip_applied;
                    if is_open_ron_trip {
                        open_ron_trip_applied = true;
                        raw_fu += if is_terminal_or_honor(k as usize) {
                            4
                        } else {
                            2
                        };
                    } else {
                        raw_fu += if is_terminal_or_honor(k as usize) {
                            8
                        } else {
                            4
                        };
                    }
                }
                Meld::OpenTrip(k) => {
                    raw_fu += if is_terminal_or_honor(k as usize) {
                        4
                    } else {
                        2
                    };
                }
                Meld::OpenKan(k) => {
                    raw_fu += if is_terminal_or_honor(k as usize) {
                        16
                    } else {
                        8
                    };
                }
                Meld::Ankan(k) => {
                    raw_fu += if is_terminal_or_honor(k as usize) {
                        32
                    } else {
                        16
                    };
                }
                Meld::Seq(_) | Meld::OpenSeq(_) => {}
            }
        }
        if is_dragon(pair_u) {
            raw_fu += 2;
        } else {
            let is_rw = pair_u == round_wind_kind;
            let is_sw = pair_u == seat_wind_kind;
            if is_rw && is_sw {
                raw_fu += if rules.double_wind_pair_4fu { 4 } else { 2 };
            } else if is_rw || is_sw {
                raw_fu += 2;
            }
        }
        match wait {
            WaitKind::Kanchan | WaitKind::Penchan | WaitKind::Tanki => raw_fu += 2,
            WaitKind::Ryanmen | WaitKind::Shanpon => {}
        }
        let rounded = ceil_10(raw_fu);
        // Standard Riichi kuipinfu floor: an open 0-fu hand (e.g. open Tanyao Ron on ryanmen) scores 30 fu.
        if is_open && rounded < 30 {
            30
        } else {
            rounded
        }
    };

    let aka = if rules.akadora { ctx.akadora } else { 0 };
    let ura = if !is_open && ctx.is_riichi && rules.uradora {
        ctx.uradora
    } else {
        0
    };
    let kita = if rules.kita_enabled() {
        ctx.kita_dora
    } else {
        0
    };
    let total_han = han
        .saturating_add(ctx.dora)
        .saturating_add(aka)
        .saturating_add(ura)
        .saturating_add(kita);
    let (points, tier) = points_from_han_fu_with_win_type(total_han, fu, 0, rules, ctx.is_tsumo);

    Some(ScoreResult {
        points,
        han: total_han,
        fu,
        yakuman_mult: 0,
        tier,
        yaku,
        dora: ctx.dora,
        akadora: aka,
        uradora: ura,
        kita_dora: kita,
    })
}

/// Evaluates the highest-scoring legal interpretation of a winning hand (closed or open,
/// Tsumo or Ron) given `closed_counts` (`14 - 3 * called_melds.len()` tiles including `win_tile`)
/// and `called_melds` (`0..=4` open melds or closed Kans).
///
/// Returns `None` if the tiles are invalid, do not form a winning shape, or have no valid yaku.
pub fn score_hand_with_melds(
    closed_counts: &[u8; NUM_TILES],
    called_melds: &[CalledMeld],
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let win_tile = ctx.win_tile;
    if (win_tile as usize) >= NUM_TILES || closed_counts[win_tile as usize] == 0 {
        return None;
    }
    if called_melds.len() > 4 {
        return None;
    }

    // Validate melds and build full tile counts (closed hand + all tiles in called melds)
    let mut full_counts = *closed_counts;
    let mut locked = [Meld::Ankan(0); 4];
    let mut is_open = false;
    for (idx, &cm) in called_melds.iter().enumerate() {
        if !cm.is_valid() {
            return None;
        }
        if cm.is_open() {
            is_open = true;
        }
        cm.add_tile_counts(&mut full_counts);
        locked[idx] = Meld::from_called(cm);
    }
    // Reject impossible hands exceeding 4 copies of any tile kind across closed + called melds
    if full_counts.iter().any(|&c| c > 4) {
        return None;
    }

    let double_val: u8 = if rules.double_yakuman { 2 } else { 1 };
    let called_melds_empty = called_melds.is_empty();

    // 1. Kokushi Musou & Chiitoitsu (only legal with 0 called melds / 0 Kans)
    let mut best: Option<ScoreResult> = if called_melds_empty {
        if let Some(is_13_wait) = check_kokushi(closed_counts, win_tile as usize) {
            let mut yaku = Vec::new();
            let mut mult = 0u8;
            if is_valid_tenhou(ctx, rules, true) {
                yaku.push(YakuEntry {
                    yaku: Yaku::Tenhou,
                    han: 13,
                });
                mult += 1;
            } else if is_valid_chiihou(ctx, rules, true) {
                yaku.push(YakuEntry {
                    yaku: Yaku::Chiihou,
                    han: 13,
                });
                mult += 1;
            }
            if is_13_wait {
                yaku.push(YakuEntry {
                    yaku: Yaku::Kokushi13Wait,
                    han: 13 * double_val,
                });
                mult += double_val;
            } else {
                yaku.push(YakuEntry {
                    yaku: Yaku::KokushiMusou,
                    han: 13,
                });
                mult += 1;
            }
            let (points, tier) = points_from_han_fu_with_win_type(0, 20, mult, rules, ctx.is_tsumo);
            return Some(ScoreResult {
                points,
                han: mult * 13,
                fu: 20,
                yakuman_mult: mult,
                tier,
                yaku,
                dora: 0,
                akadora: 0,
                uradora: 0,
                kita_dora: 0,
            });
        }
        score_chiitoitsu(closed_counts, ctx, rules)
    } else {
        None
    };

    // 2. Standard 4-meld + 1-pair decompositions
    let decomps = decompose_standard_with_locked(closed_counts, &locked[..called_melds.len()]);
    for (melds, pair) in decomps {
        // Test every possible wait assignment where `win_tile` completes a closed meld or the pair
        if pair == win_tile {
            if let Some(cand) = score_standard_decomp(
                &full_counts,
                &melds,
                pair,
                WaitKind::Tanki,
                is_open,
                called_melds_empty,
                ctx,
                rules,
            ) {
                if best.as_ref().is_none_or(|b| {
                    (cand.points, cand.yakuman_mult, cand.han, cand.fu)
                        > (b.points, b.yakuman_mult, b.han, b.fu)
                }) {
                    best = Some(cand);
                }
            }
        }
        for &m in &melds {
            let wait = match m {
                Meld::Trip(k) if k == win_tile => Some(WaitKind::Shanpon),
                Meld::Seq(s) if win_tile >= s && win_tile <= s + 2 => {
                    let s_rank = (s as usize) % 9;
                    let w_off = win_tile - s;
                    if w_off == 1 {
                        Some(WaitKind::Kanchan)
                    } else if (s_rank == 0 && w_off == 2) || (s_rank == 6 && w_off == 0) {
                        Some(WaitKind::Penchan)
                    } else {
                        Some(WaitKind::Ryanmen)
                    }
                }
                // Already-called open melds and locked Ankans cannot be completed by `win_tile`
                Meld::OpenSeq(_) | Meld::OpenTrip(_) | Meld::Ankan(_) | Meld::OpenKan(_) => None,
                _ => None,
            };
            if let Some(w) = wait {
                if let Some(cand) = score_standard_decomp(
                    &full_counts,
                    &melds,
                    pair,
                    w,
                    is_open,
                    called_melds_empty,
                    ctx,
                    rules,
                ) {
                    if best.as_ref().is_none_or(|b| {
                        (cand.points, cand.yakuman_mult, cand.han, cand.fu)
                            > (b.points, b.yakuman_mult, b.han, b.fu)
                    }) {
                        best = Some(cand);
                    }
                }
            }
        }
    }

    best
}

/// Evaluates the highest-scoring legal interpretation of a closed winning hand (Tsumo or Ron),
/// supporting `0..=4` locked closed kans (`ctx.ankans[..ctx.ankan_count]`).
/// Returns `None` if the tiles are not a winning hand or have no valid yaku on Ron.
pub fn score_hand(
    counts: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let ankans = ctx.locked_ankans();
    if ankans.is_empty() {
        return score_hand_with_melds(counts, &[], ctx, rules);
    }
    let mut called = [CalledMeld::Ankan {
        tile: 0,
        red_count: 0,
    }; 4];
    for (idx, &ak) in ankans.iter().enumerate() {
        if (ak as usize) >= NUM_TILES {
            return None;
        }
        called[idx] = CalledMeld::Ankan {
            tile: ak,
            red_count: 0,
        };
    }
    score_hand_with_melds(counts, &called[..ankans.len()], ctx, rules)
}

/// Fast binomial coefficient C(n, k) for small k <= 5.
#[inline]
fn comb_small(n: u32, k: u32) -> f64 {
    if k > n {
        return 0.0;
    }
    let mut num = 1.0f64;
    let mut den = 1.0f64;
    for i in 0..k {
        num *= (n - i) as f64;
        den *= (i + 1) as f64;
    }
    num / den
}

/// Exact 5-bucket multivariate hypergeometric expected score over `num_unknown_indicators`
/// (`0..=6`) unseen bonus indicators (unflipped Kandora and/or Uradora indicators), supporting
/// arbitrary open and closed `called_melds`.
pub fn expected_score_with_unknown_indicators_and_melds(
    winning_counts: &[u8; NUM_TILES],
    called_melds: &[CalledMeld],
    wall_remaining: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
    num_unknown_indicators: u8,
) -> Option<f64> {
    let mut base_ctx = *ctx;
    base_ctx.uradora = 0;
    let base = score_hand_with_melds(winning_counts, called_melds, &base_ctx, rules)?;

    if base.yakuman_mult > 0 || num_unknown_indicators == 0 {
        return Some(base.points as f64);
    }

    // Partition unseen wall tiles into 5 buckets by how many matching dora tiles exist in the winning hand
    let mut buckets = [0u32; 5];
    let mut total_unseen = 0u32;
    for (ind, &rem) in wall_remaining.iter().enumerate() {
        let w = rem as u32;
        if w == 0 {
            continue;
        }
        let dora_kind = indicator_to_dora_for(ind, rules.sanma);
        let extra_kita = if rules.kita_enabled() && dora_kind == TILE_NORTH {
            ctx.kita_dora
        } else {
            0
        };
        let extra_melds: u8 = called_melds
            .iter()
            .fold(0u8, |acc, m| acc.saturating_add(m.count_of(dora_kind)));
        let mult = winning_counts[dora_kind]
            .saturating_add(extra_kita)
            .saturating_add(extra_melds)
            .min(4) as usize;
        buckets[mult] += w;
        total_unseen += w;
    }

    if total_unseen < (num_unknown_indicators as u32) {
        return Some(base.points as f64);
    }

    if num_unknown_indicators == 1 {
        let inv_w = 1.0 / (total_unseen as f64);
        let mut ev = 0.0f64;
        for (u, &bucket) in buckets.iter().enumerate() {
            if bucket == 0 {
                continue;
            }
            let prob = (bucket as f64) * inv_w;
            let (pts, _) = points_from_han_fu_with_win_type(
                base.han.saturating_add(u as u8),
                base.fu,
                0,
                rules,
                ctx.is_tsumo,
            );
            ev += prob * (pts as f64);
        }
        return Some(ev);
    }

    // General K in 2..=6 hypergeometric enumeration
    let k = num_unknown_indicators.min(6) as u32;
    let total_ways = comb_small(total_unseen, k);
    let mut ura_probs = [0.0f64; 25];

    for k0 in 0..=k.min(buckets[0]) {
        let c0 = comb_small(buckets[0], k0);
        for k1 in 0..=(k - k0).min(buckets[1]) {
            let c1 = c0 * comb_small(buckets[1], k1);
            for k2 in 0..=(k - k0 - k1).min(buckets[2]) {
                let c2 = c1 * comb_small(buckets[2], k2);
                for k3 in 0..=(k - k0 - k1 - k2).min(buckets[3]) {
                    let k4 = k - k0 - k1 - k2 - k3;
                    if k4 > buckets[4] {
                        continue;
                    }
                    let ways = c2 * comb_small(buckets[3], k3) * comb_small(buckets[4], k4);
                    let u = (k1 + 2 * k2 + 3 * k3 + 4 * k4).min(24) as usize;
                    ura_probs[u] += ways / total_ways;
                }
            }
        }
    }

    let mut ev = 0.0f64;
    for (u, &prob) in ura_probs.iter().enumerate() {
        if prob > 0.0 {
            let (pts, _) = points_from_han_fu_with_win_type(
                base.han.saturating_add(u as u8),
                base.fu,
                0,
                rules,
                ctx.is_tsumo,
            );
            ev += prob * (pts as f64);
        }
    }
    Some(ev)
}

/// Exact 5-bucket multivariate hypergeometric expected score over `num_unknown_indicators`
/// (`0..=6`) unseen bonus indicators (unflipped Kandora and/or Uradora indicators).
pub fn expected_score_with_unknown_indicators(
    winning_counts: &[u8; NUM_TILES],
    wall_remaining: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
    num_unknown_indicators: u8,
) -> Option<f64> {
    let ankans = ctx.locked_ankans();
    if ankans.is_empty() {
        return expected_score_with_unknown_indicators_and_melds(
            winning_counts,
            &[],
            wall_remaining,
            ctx,
            rules,
            num_unknown_indicators,
        );
    }
    let mut called = [CalledMeld::Ankan {
        tile: 0,
        red_count: 0,
    }; 4];
    for (idx, &ak) in ankans.iter().enumerate() {
        if (ak as usize) >= NUM_TILES {
            return None;
        }
        called[idx] = CalledMeld::Ankan {
            tile: ak,
            red_count: 0,
        };
    }
    expected_score_with_unknown_indicators_and_melds(
        winning_counts,
        &called[..ankans.len()],
        wall_remaining,
        ctx,
        rules,
        num_unknown_indicators,
    )
}

/// Exact 5-bucket hypergeometric uradora expected score for Riichi wins.
pub fn expected_score_with_uradora(
    winning_counts: &[u8; NUM_TILES],
    wall_remaining: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
    num_uradora: u8,
) -> Option<f64> {
    let eff = if ctx.is_riichi && rules.uradora {
        num_uradora
    } else {
        0
    };
    expected_score_with_unknown_indicators(winning_counts, wall_remaining, ctx, rules, eff)
}

/// Convenience helper for scoring a `HandCounts` with called melds (automatically summing
/// closed + called akadora counts).
pub fn score_hand_counts_with_melds(
    closed_hand: &HandCounts,
    called_melds: &[CalledMeld],
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let mut c = *ctx;
    let meld_aka: u8 = called_melds
        .iter()
        .fold(0u8, |acc, m| acc.saturating_add(m.akadora_count()));
    c.akadora = closed_hand.akadora_count().saturating_add(meld_aka);
    score_hand_with_melds(&closed_hand.counts, called_melds, &c, rules)
}

/// Convenience helper for scoring a `HandCounts`.
pub fn score_hand_counts(
    hand: &HandCounts,
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let mut c = *ctx;
    c.akadora = hand.akadora_count();
    score_hand(&hand.counts, &c, rules)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules::Wind;
    use crate::tile::HandCounts;

    fn base_ctx(win_tile: u8) -> WinContext {
        WinContext {
            win_tile,
            is_tsumo: true,
            is_riichi: false,
            is_double_riichi: false,
            is_ippatsu: false,
            is_haitei: false,
            is_rinshan: false,
            is_chankan: false,
            is_tenhou: false,
            is_chiihou: false,
            dora: 0,
            akadora: 0,
            uradora: 0,
            kita_dora: 0,
            ankans: [0; 4],
            ankan_count: 0,
        }
    }

    #[test]
    fn test_closed_ron_scoring_pinfu_yakuless_and_shanpon() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South; // Non-dealer

        // 1. Pinfu Ron: 123m 456p 234s 78s 55p winning on 6s by Ron -> 1 han 30 fu = 1000 pts (no MenzenTsumo!)
        let h_pinfu = HandCounts::from_mpsz("123m45556p234678s").unwrap();
        let mut ctx = base_ctx(23); // 6s
        ctx.is_tsumo = false;
        let res = score_hand(&h_pinfu.counts, &ctx, &rules).unwrap();
        assert_eq!(res.han, 1);
        assert_eq!(res.fu, 30);
        assert_eq!(res.points, 1000);

        // 2. Yakuless closed Ron (kanchan 2s with dora only) -> illegal, returns None!
        let h_noyaku = HandCounts::from_mpsz("123m456p789s123s88p").unwrap();
        let mut ctx_ny = base_ctx(19); // 2s (kanchan -> not pinfu, has 1/9 -> not tanyao)
        ctx_ny.is_tsumo = false;
        ctx_ny.dora = 3;
        assert!(score_hand(&h_noyaku.counts, &ctx_ny, &rules).is_none());

        // 3. Shanpon Ron on 4 triplets -> Sanankou + Toitoi (NOT Suuankou!)
        let h_4trip = HandCounts::from_mpsz("111m333p555s777s99p").unwrap();
        let mut ctx_sp = base_ctx(24); // 7s completes triplet by Ron
        ctx_sp.is_tsumo = false;
        let res_sp = score_hand(&h_4trip.counts, &ctx_sp, &rules).unwrap();
        assert_eq!(res_sp.yakuman_mult, 0);
        assert!(res_sp.yaku.iter().any(|y| y.yaku == Yaku::Sanankou));
        assert!(res_sp.yaku.iter().any(|y| y.yaku == Yaku::Toitoi));
    }

    #[test]
    fn test_pinfu_tsumo_20_fu() {
        // 123m 456p 234s 78s 55p winning on 6s (ryanmen) -> Menzen Tsumo + Pinfu = 2 han 20 fu
        // Dealer 2 han 20 fu = 700 all = 2100; Non-dealer = 400/700 = 1500
        let h = HandCounts::from_mpsz("123m45556p234678s").unwrap();
        let ctx = base_ctx(23); // 6s
        let res_dealer = score_hand(&h.counts, &ctx, &Rules::mahjong_soul()).unwrap();
        assert_eq!(res_dealer.han, 2);
        assert_eq!(res_dealer.fu, 20);
        assert_eq!(res_dealer.points, 2100);

        let mut child_rules = Rules::mahjong_soul();
        child_rules.seat_wind = Wind::South;
        let res_child = score_hand(&h.counts, &ctx, &child_rules).unwrap();
        assert_eq!(res_child.han, 2);
        assert_eq!(res_child.fu, 20);
        assert_eq!(res_child.points, 1500);
    }

    #[test]
    fn test_chiitoitsu_25_fu_and_ryanpeikou_override() {
        // Pure Chiitoitsu: 11m 33m 55p 77p 99s 11z 33z winning on 3z
        // Menzen Tsumo (1) + Chiitoitsu (2) = 3 han 25 fu -> Dealer 1600 all = 4800
        let h = HandCounts::from_mpsz("1133m5577p99s1133z").unwrap();
        let ctx = base_ctx(TILE_WEST as u8);
        let res = score_hand(&h.counts, &ctx, &Rules::mahjong_soul()).unwrap();
        assert_eq!(res.han, 3);
        assert_eq!(res.fu, 25);
        assert_eq!(res.points, 4800);
        assert!(res.yaku.iter().any(|y| y.yaku == Yaku::Chiitoitsu));

        // Ryanpeikou overrides Chiitoitsu: 223344m 556677p 88s winning on 4m (ryanmen)
        // Tsumo (1) + Pinfu (1) + Tanyao (1) + Ryanpeikou (3) = 6 han 20 fu (Haneman dealer = 18000)
        let h2 = HandCounts::from_mpsz("223344m556677p88s").unwrap();
        let ctx2 = base_ctx(3); // 4m
        let res2 = score_hand(&h2.counts, &ctx2, &Rules::mahjong_soul()).unwrap();
        assert_eq!(res2.han, 6);
        assert_eq!(res2.fu, 20);
        assert_eq!(res2.points, 18000);
        assert!(res2.yaku.iter().any(|y| y.yaku == Yaku::Ryanpeikou));
    }

    #[test]
    fn test_kiriage_mangan_mahjong_soul_vs_tenhou() {
        // 4 han 30 fu dealer: Mahjong Soul = 12000 (Mangan), Tenhou = 11700 (3900 all)
        // 123m 456p 789s 111z 22s winning on 7s (penchan -> +2 fu, closed honor trip +8, tsumo +2 => 32 -> 40? Wait let's get 30 fu!)
        // Wait: Tsumo (1) + Riichi (1) + Tanyao (1) + Iipeikou (1) on kanchan wait (20+2+2=24 -> 30 fu)
        let h = HandCounts::from_mpsz("223344m567p234s88p").unwrap();
        let mut ctx = base_ctx(14); // 6p (kanchan wait) -> no pinfu, 20+2+2=24 -> 30 fu
        ctx.is_riichi = true;
        // Yaku: Tsumo(1) + Riichi(1) + Tanyao(1) + Iipeikou(1) = 4 han 30 fu
        let ms = score_hand(&h.counts, &ctx, &Rules::mahjong_soul()).unwrap();
        assert_eq!(ms.han, 4);
        assert_eq!(ms.fu, 30);
        assert_eq!(ms.points, 12000);
        assert_eq!(ms.tier, LimitTier::Mangan);

        let th = score_hand(&h.counts, &ctx, &Rules::tenhou()).unwrap();
        assert_eq!(th.han, 4);
        assert_eq!(th.fu, 30);
        assert_eq!(th.points, 11700);
        assert_eq!(th.tier, LimitTier::Normal);
    }

    #[test]
    fn test_double_yakuman_mahjong_soul_vs_tenhou() {
        // Suuankou Tanki: 111m 999m 111p 999p 55z winning on 5z
        let h = HandCounts::from_mpsz("111999m111999p55z").unwrap();
        let ctx = base_ctx(TILE_WHITE as u8);

        let ms = score_hand(&h.counts, &ctx, &Rules::mahjong_soul()).unwrap();
        assert_eq!(ms.yakuman_mult, 2);
        assert_eq!(ms.points, 96000); // Dealer double yakuman

        let th = score_hand(&h.counts, &ctx, &Rules::tenhou()).unwrap();
        assert_eq!(th.yakuman_mult, 1);
        assert_eq!(th.points, 48000); // Dealer single yakuman
    }

    #[test]
    fn test_uradora_5_bucket_matches_brute_force() {
        let h = HandCounts::from_mpsz("234m456p678s222m55p").unwrap();
        let mut ctx = base_ctx(13); // 5p tanki
        ctx.is_riichi = true;
        ctx.dora = 1;

        let mut wall = [0u8; NUM_TILES];
        for k in 0..NUM_TILES {
            wall[k] = 4 - h.counts[k];
        }
        // Remove 1 visible dora indicator
        wall[0] -= 1;

        let rules = Rules::mahjong_soul();
        let fast_ev = expected_score_with_uradora(&h.counts, &wall, &ctx, &rules, 1).unwrap();

        // Brute force over every single remaining tile in the wall
        let mut total_pts = 0.0f64;
        let mut total_tiles = 0u32;
        for (ind, &w) in wall.iter().enumerate() {
            let count = w as u32;
            if count == 0 {
                continue;
            }
            let dora_kind = indicator_to_dora_for(ind, rules.sanma);
            let mut c2 = ctx;
            c2.uradora = h.counts[dora_kind];
            let s = score_hand(&h.counts, &c2, &rules).unwrap();
            total_pts += (s.points as f64) * (count as f64);
            total_tiles += count;
        }
        let brute_ev = total_pts / (total_tiles as f64);
        assert!(
            (fast_ev - brute_ev).abs() < 1e-12,
            "fast={fast_ev}, brute={brute_ev}"
        );
    }

    #[test]
    fn test_sanma_tsumo_loss_dora_wrap_kita_and_rinshan() {
        let mut rules = Rules::mahjong_soul();
        rules.sanma = true;
        rules.sanma_kita = true;

        // 1m (0) indicator wraps to 9m (8) in 3P; 3z (29) wraps to 4z (30) and stacks with kita_dora
        assert_eq!(indicator_to_dora_for(TILE_1M, true), TILE_9M);
        assert_eq!(indicator_to_dora_for(TILE_1M, false), 1);

        let h = HandCounts::from_mpsz("111999m456p234s55p").unwrap();
        assert_eq!(count_dora_for(&h.counts, &[TILE_1M as u8], true, 2), 3); // 3x 9m
        assert_eq!(count_dora_for(&h.counts, &[TILE_WEST as u8], true, 2), 2); // 2x extracted Kita

        // Dealer Mangan (5 han): 3P Tsumo-loss = 8,000 (4000x2) vs 3P Ron = 12,000
        let mut ctx_t = base_ctx(13); // 5p tanki
        ctx_t.is_tsumo = true;
        ctx_t.is_rinshan = true; // MenzenTsumo(1) + RinshanKaihou(1) + 3 kita = 5 han Mangan
        ctx_t.kita_dora = 3;
        let res_dealer_t = score_hand(&h.counts, &ctx_t, &rules).unwrap();
        assert_eq!(res_dealer_t.han, 5);
        assert_eq!(res_dealer_t.points, 8000);
        assert_eq!(res_dealer_t.kita_dora, 3);
        assert!(res_dealer_t
            .yaku
            .iter()
            .any(|y| y.yaku == Yaku::RinshanKaihou));

        // Non-dealer Mangan Tsumo-loss = 6,000 (4000+2000) vs Ron = 8,000
        let mut child_rules = rules;
        child_rules.seat_wind = Wind::South;
        let res_child_t = score_hand(&h.counts, &ctx_t, &child_rules).unwrap();
        assert_eq!(res_child_t.points, 6000);

        // Yakuless closed Ron with Kita dora only -> still None (Kita is dora, not yaku!)
        let mut ctx_ron_noyaku = base_ctx(13);
        ctx_ron_noyaku.is_tsumo = false;
        ctx_ron_noyaku.kita_dora = 4;
        assert!(score_hand(&h.counts, &ctx_ron_noyaku, &child_rules).is_none());

        // With Riichi (1) + 4 kita = 5 han Mangan Ron -> full 8,000 (no Tsumo-loss on Ron)
        ctx_ron_noyaku.is_riichi = true;
        let res_child_r = score_hand(&h.counts, &ctx_ron_noyaku, &child_rules).unwrap();
        assert_eq!(res_child_r.points, 8000);
    }

    #[test]
    fn test_ankan_scoring_fu_yaku_dora_and_riichi_okurikan() {
        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South;

        // 1. Terminal Ankan (1m) + 3 sequences + pair (11 tiles closed): 234p 567p 234s 88s, win on 4s
        //    Base 20 + tsumo 2 + 1m Ankan 32 = 54 -> 60 fu! MenzenTsumo (1 han) + 4 dora (9m ind -> 1m dora!) = 5 han Mangan
        let h_1kan = HandCounts::from_mpsz("234567p23488s").unwrap();
        let ankans1 = [TILE_1M as u8];
        let dora_cnt =
            count_dora_for_with_ankans(&h_1kan.counts, &ankans1, &[TILE_9M as u8], false, 0);
        assert_eq!(dora_cnt, 4);
        let mut ctx = base_ctx(21); // 4s
        ctx.is_tsumo = true;
        ctx.ankans = [TILE_1M as u8, 0, 0, 0];
        ctx.ankan_count = 1;
        let res_no_dora = score_hand(&h_1kan.counts, &ctx, &rules).unwrap();
        assert_eq!(res_no_dora.han, 1); // MenzenTsumo only (Pinfu blocked by Ankan!)
        assert_eq!(res_no_dora.fu, 60);
        assert!(!res_no_dora.yaku.iter().any(|y| y.yaku == Yaku::Pinfu));

        // 2. Simple Ankan (5m) + Tanyao + 2 more closed triplets -> Sanankou + Tanyao + MenzenTsumo
        let h_sanankou = HandCounts::from_mpsz("222p333s678s44p").unwrap();
        let mut ctx_s = base_ctx(25); // 8s
        ctx_s.is_tsumo = true;
        ctx_s.ankans = [4, 0, 0, 0]; // 5m
        ctx_s.ankan_count = 1;
        let res_s = score_hand(&h_sanankou.counts, &ctx_s, &rules).unwrap();
        assert!(res_s.yaku.iter().any(|y| y.yaku == Yaku::Tanyao));
        assert!(res_s.yaku.iter().any(|y| y.yaku == Yaku::Sanankou));

        // 3. Sankantsu (3 Ankans) & Suukantsu (4 Ankans -> Yakuman + Suuankou Tanki)
        let h_3kan = HandCounts::from_mpsz("234s88p").unwrap();
        let mut ctx_3 = base_ctx(21); // 4s
        ctx_3.is_tsumo = true;
        ctx_3.ankans = [0, 9, 18, 0]; // 1m, 1p, 1s
        ctx_3.ankan_count = 3;
        let res_3 = score_hand(&h_3kan.counts, &ctx_3, &rules).unwrap();
        assert!(res_3.yaku.iter().any(|y| y.yaku == Yaku::Sankantsu));
        assert!(res_3.yaku.iter().any(|y| y.yaku == Yaku::Sanankou));

        let h_4kan = HandCounts::from_mpsz("88p").unwrap();
        let mut ctx_4 = base_ctx(16); // 8p tanki
        ctx_4.is_tsumo = true;
        ctx_4.ankans = [0, 9, 18, 27];
        ctx_4.ankan_count = 4;
        let res_4 = score_hand(&h_4kan.counts, &ctx_4, &rules).unwrap();
        assert!(res_4.yaku.iter().any(|y| y.yaku == Yaku::Suukantsu));
        assert!(res_4.yakuman_mult >= 2);

        // 4. Unknown indicator EV: Dama with 1 unflipped Kandora > Dama with 0
        let mut wall = [4u8; NUM_TILES];
        wall[TILE_1M] = 0; // 4 locked in Ankan
        wall[TILE_9M] = 4; // 9m indicator makes 1m (4 copies!) dora
        let ev_dama_0 =
            expected_score_with_unknown_indicators(&h_1kan.counts, &wall, &ctx, &rules, 0).unwrap();
        let ev_dama_1 =
            expected_score_with_unknown_indicators(&h_1kan.counts, &wall, &ctx, &rules, 1).unwrap();
        assert!(ev_dama_1 > ev_dama_0);

        // 5. Riichi Okuri-kan strict legality:
        //    Legal: isolated triplet 111m + 234p + 567s + 23p + 88s drawing 1m
        let legal_h = HandCounts::from_mpsz("111m22334p56788s").unwrap();
        assert!(is_valid_riichi_ankan(&legal_h.counts, &[], TILE_1M as u8));
        //    Illegal (wait-changing): 22234m + 567p + 234s + 88s drawing 2m
        let wait_chg = HandCounts::from_mpsz("22234m567p23488s").unwrap();
        assert!(!is_valid_riichi_ankan(&wait_chg.counts, &[], 1));
        //    Illegal (decomposition-changing): 111234m + 567p + 234s + 88s drawing 1m
        //    (wait on 1/4m before vs only 1/4m? 1m wait disappears AND 123m decomposition breaks)
        let decomp_chg = HandCounts::from_mpsz("111234m567p23488s").unwrap();
        assert!(!is_valid_riichi_ankan(
            &decomp_chg.counts,
            &[],
            TILE_1M as u8
        ));
    }

    #[test]
    fn test_scoring_edge_guards_tenhou_win_tile_and_mutual_exclusion() {
        let rules = Rules::mahjong_soul();

        // 1. Chiitoitsu must NOT award Tenhou on Ron
        let chiitoi = HandCounts::from_mpsz("1133m5577p99s1133z").unwrap();
        let mut ron_tenhou = base_ctx(TILE_WEST as u8);
        ron_tenhou.is_tsumo = false;
        ron_tenhou.is_tenhou = true;
        let res = score_hand(&chiitoi.counts, &ron_tenhou, &rules).unwrap();
        assert_eq!(res.yakuman_mult, 0);
        assert!(!res.yaku.iter().any(|y| y.yaku == Yaku::Tenhou));

        // 2. Chiitoitsu & Kokushi must reject a win_tile not present in hand counts
        let bad_chiitoi = base_ctx(1); // 2m not in hand
        assert!(score_hand(&chiitoi.counts, &bad_chiitoi, &rules).is_none());
        let kokushi = HandCounts::from_mpsz("19m19p19s12345677z").unwrap();
        let bad_kokushi = base_ctx(4); // 5m not in Kokushi hand
        assert!(score_hand(&kokushi.counts, &bad_kokushi, &rules).is_none());

        // 3. Rinshan excludes both Ippatsu and Haitei
        let pinfu_ish = HandCounts::from_mpsz("123m456p789s234m88p").unwrap();
        let mut excl_ctx = base_ctx(1); // 2m
        excl_ctx.is_tsumo = true;
        excl_ctx.is_riichi = true;
        excl_ctx.is_ippatsu = true;
        excl_ctx.is_haitei = true;
        excl_ctx.is_rinshan = true;
        let excl_res = score_hand(&pinfu_ish.counts, &excl_ctx, &rules).unwrap();
        assert!(excl_res.yaku.iter().any(|y| y.yaku == Yaku::RinshanKaihou));
        assert!(!excl_res.yaku.iter().any(|y| y.yaku == Yaku::Ippatsu));
        assert!(!excl_res.yaku.iter().any(|y| y.yaku == Yaku::Haitei));

        // 4. True Yakuman must beat an equal-point 13+ han Kazoe Yakuman decomposition
        // 222333444m 555p 66s Tsumo on 4m with 9 dora: Suuankou (ym=1, 48000) vs Tanyao+Iipeikou+9 dora (ym=0, 48000)
        let suu_vs_kazoe = HandCounts::from_mpsz("222333444m555p66s").unwrap();
        let mut sk_ctx = base_ctx(3); // 4m
        sk_ctx.is_tsumo = true;
        sk_ctx.is_riichi = true;
        sk_ctx.dora = 9;
        let sk_res = score_hand(&suu_vs_kazoe.counts, &sk_ctx, &rules).unwrap();
        assert_eq!(
            sk_res.yakuman_mult, 1,
            "True Yakuman must beat Kazoe Yakuman"
        );
        assert!(sk_res.yaku.iter().any(|y| y.yaku == Yaku::Suuankou));

        // 5. Tenhou must be rejected after Riichi, Rinshan, Ankan, or 3P Kita; out-of-range ankans must return None (not panic)
        let mut bad_tenhou = base_ctx(1);
        bad_tenhou.is_tsumo = true;
        bad_tenhou.is_tenhou = true;
        bad_tenhou.is_riichi = true;
        let bt_res = score_hand(&pinfu_ish.counts, &bad_tenhou, &rules).unwrap();
        assert!(!bt_res.yaku.iter().any(|y| y.yaku == Yaku::Tenhou));

        let mut bad_ankan = base_ctx(1);
        bad_ankan.ankans = [99, 0, 0, 0];
        bad_ankan.ankan_count = 1;
        assert!(score_hand(&pinfu_ish.counts, &bad_ankan, &rules).is_none());

        // 6. is_honor must reject out-of-range kinds >= 34
        assert!(!crate::tile::is_honor(34));
        assert!(!crate::tile::is_honor(999));
    }

    #[test]
    fn test_open_meld_scoring_kuisagari_kuitan_and_fu_floor() {
        use crate::meld::{CallFrom, CalledMeld};
        use crate::tile::Tile;

        let mut rules = Rules::mahjong_soul();
        rules.seat_wind = Wind::South; // Non-dealer

        // 1. Open Tanyao (Kuitan ON) with 0 extra fu on Ron -> 30 fu floor (1 han 30 fu = 1000 pts)
        // Closed: 234m 567p 34s 55s (11 tiles, win on 2s -> ryanmen) + Open Chi 678s
        let open_tanyao = HandCounts::from_mpsz("234m567p23455s").unwrap();
        let chi_678s = CalledMeld::Chi {
            start: 23, // 6s
            called_tile: Tile::normal(23),
            red_mask: 0,
        };
        let mut ctx_ron = base_ctx(19); // 2s
        ctx_ron.is_tsumo = false;
        let res_ron = score_hand_with_melds(&open_tanyao.counts, &[chi_678s], &ctx_ron, &rules)
            .expect("open tanyao with kuitan ON must score");
        assert_eq!(res_ron.han, 1);
        assert_eq!(
            res_ron.fu, 30,
            "open 0-fu Ron must hit 30-fu kuipinfu floor"
        );
        assert_eq!(res_ron.points, 1000);
        assert!(!res_ron.yaku.iter().any(|y| y.yaku == Yaku::Pinfu));

        // Same hand with Kuitan OFF -> yakunashi -> None!
        let mut no_kuitan = rules;
        no_kuitan.kuitan = false;
        assert!(
            score_hand_with_melds(&open_tanyao.counts, &[chi_678s], &ctx_ron, &no_kuitan).is_none()
        );

        // Same open Tanyao on Tsumo -> NO MenzenTsumo, +2 Tsumo fu => 22 -> 30 fu (1 han 30 fu = 1100 pts)
        let mut ctx_tsumo = base_ctx(19);
        ctx_tsumo.is_tsumo = true;
        let res_tsumo =
            score_hand_with_melds(&open_tanyao.counts, &[chi_678s], &ctx_tsumo, &rules).unwrap();
        assert_eq!(res_tsumo.han, 1);
        assert_eq!(res_tsumo.fu, 30);
        assert!(!res_tsumo.yaku.iter().any(|y| y.yaku == Yaku::MenzenTsumo));

        // 2. Kuisagari (-1 han): Open Honitsu (2 han) + Yakuhai Haku (1 han) = 3 han
        // Closed: 123m 456m 789m 11z (win 7m) + Open Pon 5z (Haku)
        let open_hon = HandCounts::from_mpsz("123456789m11z").unwrap();
        let pon_haku = CalledMeld::Pon {
            tile: 31, // Haku
            from: CallFrom::Toimen,
            red_count: 0,
        };
        let mut hon_ctx = base_ctx(6); // 7m (penchan)
        hon_ctx.is_tsumo = false;
        let hon_res =
            score_hand_with_melds(&open_hon.counts, &[pon_haku], &hon_ctx, &rules).unwrap();
        // Open Honitsu (2) + Haku (1) + Open Ittsu (1) = 4 han!
        assert_eq!(
            hon_res
                .yaku
                .iter()
                .find(|y| y.yaku == Yaku::Honitsu)
                .unwrap()
                .han,
            2
        );
        assert_eq!(
            hon_res
                .yaku
                .iter()
                .find(|y| y.yaku == Yaku::Ittsu)
                .unwrap()
                .han,
            1
        );
        assert_eq!(hon_res.han, 4);
        // Fu: 20 base + 4 open honor pon + 2 East round-wind pair + 2 penchan wait = 28 -> 30 fu
        assert_eq!(hon_res.fu, 30);

        // 3. Open Chinitsu (5 han kuisagari) + Iipeikou suppressed when open
        // Closed: 123m 123m 789m 55m + Open Chi 456m
        let open_chin = HandCounts::from_mpsz("11223378955m").unwrap();
        let chi_456m = CalledMeld::Chi {
            start: 3, // 4m
            called_tile: Tile::normal(3),
            red_mask: 0,
        };
        let chin_ctx = base_ctx(6); // 7m
        let chin_res =
            score_hand_with_melds(&open_chin.counts, &[chi_456m], &chin_ctx, &rules).unwrap();
        assert!(!chin_res.yaku.iter().any(|y| y.yaku == Yaku::Iipeikou));
        assert_eq!(
            chin_res
                .yaku
                .iter()
                .find(|y| y.yaku == Yaku::Chinitsu)
                .unwrap()
                .han,
            5
        );

        // 4. Open hand with 3 closed triplets + 1 Open Chi scores Sanankou (2 han), NOT Suuankou
        // Closed: 222m 444p 666s 88s (win on 8s tanki) + Open Chi 234s
        let sanankou_open = HandCounts::from_mpsz("222m444p66688s").unwrap();
        let chi_234s = CalledMeld::Chi {
            start: 19, // 2s
            called_tile: Tile::normal(19),
            red_mask: 0,
        };
        let sa_res =
            score_hand_with_melds(&sanankou_open.counts, &[chi_234s], &base_ctx(25), &rules)
                .unwrap();
        assert!(sa_res.yaku.iter().any(|y| y.yaku == Yaku::Sanankou));
        assert!(!sa_res.yaku.iter().any(|y| y.yaku == Yaku::Suuankou));
        // Fu: 20 base + 2 tsumo + 3*4 closed simple trips + 2 tanki = 36 -> 40 fu
        assert_eq!(sa_res.fu, 40);

        // 5. Open Toitoi (3 closed trips + 1 open Pon) cannot score Suuankou even on Tanki
        let toitoi_open = HandCounts::from_mpsz("222m444p66688s").unwrap();
        let pon_2s = CalledMeld::Pon {
            tile: 19,
            from: CallFrom::Shimocha,
            red_count: 0,
        };
        let tt_res =
            score_hand_with_melds(&toitoi_open.counts, &[pon_2s], &base_ctx(25), &rules).unwrap();
        assert_eq!(tt_res.yakuman_mult, 0);
        assert!(tt_res.yaku.iter().any(|y| y.yaku == Yaku::Toitoi));
        assert!(tt_res.yaku.iter().any(|y| y.yaku == Yaku::Sanankou));

        // 6. Chankan (1 han on Ron) + Chiihou (Yakuman for non-dealer first-draw Tsumo)
        let yakunashi_open = HandCounts::from_mpsz("123m456p78999s").unwrap();
        let mut chankan_ctx = base_ctx(24); // 7s
        chankan_ctx.is_tsumo = false;
        chankan_ctx.is_chankan = true;
        let ck_res =
            score_hand_with_melds(&yakunashi_open.counts, &[chi_456m], &chankan_ctx, &rules)
                .expect("Chankan provides 1 han yaku on otherwise yakunashi open hand");
        assert!(ck_res.yaku.iter().any(|y| y.yaku == Yaku::Chankan));
        assert_eq!(ck_res.han, 1);

        let closed_hand = HandCounts::from_mpsz("123m456p789s234m88p").unwrap();
        let mut chiihou_ctx = base_ctx(1);
        chiihou_ctx.is_tsumo = true;
        chiihou_ctx.is_chiihou = true;
        let ch_res = score_hand_with_melds(&closed_hand.counts, &[], &chiihou_ctx, &rules).unwrap();
        assert_eq!(ch_res.yakuman_mult, 1);
        assert!(ch_res.yaku.iter().any(|y| y.yaku == Yaku::Chiihou));
        // Dealer cannot score Chiihou
        let mut dealer_rules = rules;
        dealer_rules.seat_wind = Wind::East;
        let ch_dealer =
            score_hand_with_melds(&closed_hand.counts, &[], &chiihou_ctx, &dealer_rules).unwrap();
        assert_eq!(ch_dealer.yakuman_mult, 0);

        // 7. Open Daiminkan + Kakan fu (16 terminal/honor, 8 simple) & Suukantsu (4 mixed Kans)
        let four_kans_closed = HandCounts::from_mpsz("55p").unwrap();
        let four_kans = [
            CalledMeld::Ankan {
                tile: 0, // 1m
                red_count: 0,
            },
            CalledMeld::Daiminkan {
                tile: 8, // 9m
                from: CallFrom::Kamicha,
                red_count: 0,
            },
            CalledMeld::Kakan {
                tile: 9, // 1p
                from: CallFrom::Toimen,
                red_count: 0,
            },
            CalledMeld::Daiminkan {
                tile: 17, // 9p
                from: CallFrom::Shimocha,
                red_count: 0,
            },
        ];
        let sk_res =
            score_hand_with_melds(&four_kans_closed.counts, &four_kans, &base_ctx(13), &rules)
                .unwrap();
        assert_eq!(sk_res.yakuman_mult, 1);
        assert!(sk_res.yaku.iter().any(|y| y.yaku == Yaku::Suukantsu));
    }
}
