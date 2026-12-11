use crate::rules::Rules;
use crate::tile::{
    indicator_to_dora_for, is_dragon, is_honor, is_simple, is_terminal, is_terminal_or_honor,
    is_wind, tile_rank, tile_suit, HandCounts, NUM_TILES, TILE_1M, TILE_1P, TILE_1S, TILE_9M,
    TILE_9P, TILE_9S, TILE_EAST, TILE_GREEN, TILE_NORTH, TILE_RED, TILE_SOUTH, TILE_WEST,
    TILE_WHITE,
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
    SanshokuDoukou,
    Honroutou,
    Shousangen,
    Honitsu,
    Junchan,
    Ryanpeikou,
    Chinitsu,
    // Yakuman
    Tenhou,
    KokushiMusou,
    Kokushi13Wait,
    Suuankou,
    SuuankouTanki,
    Daisangen,
    Shousuushii,
    Daisuushii,
    Tsuuiisou,
    Chinroutou,
    Ryuuiisou,
    ChuurenPoutou,
    JunseiChuuren,
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WinContext {
    pub win_tile: u8,
    /// True for self-drawn Tsumo; false for closed-hand Ron.
    pub is_tsumo: bool,
    pub is_riichi: bool,
    pub is_double_riichi: bool,
    pub is_ippatsu: bool,
    pub is_haitei: bool,
    pub is_rinshan: bool,
    pub is_tenhou: bool,
    /// Number of visible dora hits in hand (excluding akadora, uradora, and kita_dora)
    pub dora: u8,
    /// Number of red fives in hand (0..=3 in 4P, 0..=2 in 3P)
    pub akadora: u8,
    /// Number of uradora hits (0 if non-riichi or when computing pre-uradora base score)
    pub uradora: u8,
    /// Number of extracted North (Kita / 北抜き) dora tiles in 3P (0..=4; counts as dora only, not a yaku)
    pub kita_dora: u8,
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
    /// Sequence starting at tile `start` (start, start+1, start+2)
    Seq(u8),
    /// Closed triplet of tile `kind`
    Trip(u8),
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

/// Computes total 4-player Tsumo payout from base points `a`.
#[inline]
pub const fn tsumo_total_from_base(base: u32, is_dealer: bool) -> u32 {
    tsumo_total_from_base_for(base, is_dealer, false)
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

/// Counts visible dora hits in a hand given indicator tile kinds (0..33), honoring 3P `1m -> 9m`
/// wrapping and extracted Kita (North) tiles when `3z` (West) is an indicator.
#[inline]
pub fn count_dora_for(
    counts: &[u8; NUM_TILES],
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
        if sanma && dora_kind == TILE_NORTH {
            total = total.saturating_add(kita_dora);
        }
    }
    total
}

/// Counts visible dora hits in a 4-player hand given indicator tile kinds (0..33).
#[inline]
pub fn count_dora(counts: &[u8; NUM_TILES], dora_indicators: &[u8]) -> u8 {
    count_dora_for(counts, dora_indicators, false, 0)
}

/// Checks if a 14-tile hand is a valid Kokushi Musou win; returns `Some(is_13_wait)`.
fn check_kokushi(counts: &[u8; NUM_TILES], win_tile: usize) -> Option<bool> {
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

fn is_green_tile(kind: usize) -> bool {
    // 2s, 3s, 4s, 6s, 8s, Hatsu (Green dragon)
    matches!(kind, 19 | 20 | 21 | 23 | 25 | TILE_GREEN)
}

/// Enumerates all valid 4-meld + 1-pair decompositions of a 14-tile hand.
fn decompose_standard(counts: &[u8; NUM_TILES]) -> Vec<([Meld; 4], u8)> {
    fn extract_melds(
        c: &mut [u8; NUM_TILES],
        start: usize,
        melds: &mut Vec<Meld>,
        pair: u8,
        out: &mut Vec<([Meld; 4], u8)>,
    ) {
        let mut i = start;
        while i < NUM_TILES && c[i] == 0 {
            i += 1;
        }
        if i == NUM_TILES {
            if melds.len() == 4 {
                out.push(([melds[0], melds[1], melds[2], melds[3]], pair));
            }
            return;
        }
        if melds.len() >= 4 {
            return;
        }
        // Try triplet first
        if c[i] >= 3 {
            c[i] -= 3;
            melds.push(Meld::Trip(i as u8));
            extract_melds(c, i, melds, pair, out);
            melds.pop();
            c[i] += 3;
        }
        // Try sequence (suited tiles rank 0..=6)
        if i < 27 && (i % 9) <= 6 && c[i + 1] >= 1 && c[i + 2] >= 1 {
            c[i] -= 1;
            c[i + 1] -= 1;
            c[i + 2] -= 1;
            melds.push(Meld::Seq(i as u8));
            extract_melds(c, i, melds, pair, out);
            melds.pop();
            c[i] += 1;
            c[i + 1] += 1;
            c[i + 2] += 1;
        }
    }

    let mut out = Vec::new();
    let mut melds = Vec::with_capacity(4);
    let mut c = *counts;

    for p in 0..NUM_TILES {
        if c[p] >= 2 {
            c[p] -= 2;
            melds.clear();
            extract_melds(&mut c, 0, &mut melds, p as u8, &mut out);
            c[p] += 2;
        }
    }
    out
}

fn score_chiitoitsu(
    counts: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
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

    // Check yakuman eligible on 7 pairs: Tenhou, Tsuuiisou
    let mut yakuman_yaku = Vec::new();
    let mut yakuman_mult = 0u8;

    if ctx.is_tenhou && rules.is_dealer() {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Tenhou,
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
    let mut han = 0u8;

    // Closed tsumo (only on Tsumo, never on Ron)
    if ctx.is_tsumo {
        yaku.push(YakuEntry {
            yaku: Yaku::MenzenTsumo,
            han: 1,
        });
        han += 1;
    }

    if ctx.is_riichi {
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
        if ctx.is_ippatsu && rules.ippatsu {
            yaku.push(YakuEntry {
                yaku: Yaku::Ippatsu,
                han: 1,
            });
            han += 1;
        }
    }
    if ctx.is_haitei && rules.haitei {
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
    if ctx.is_rinshan && ctx.is_tsumo {
        yaku.push(YakuEntry {
            yaku: Yaku::RinshanKaihou,
            han: 1,
        });
        han += 1;
    }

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

fn score_standard_decomp(
    counts: &[u8; NUM_TILES],
    melds: &[Meld; 4],
    pair: u8,
    wait: WaitKind,
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let double_val: u8 = if rules.double_yakuman { 2 } else { 1 };

    // --- 1. Check Yakuman first ---
    let mut yakuman_yaku = Vec::new();
    let mut yakuman_mult = 0u8;

    if ctx.is_tenhou && ctx.is_tsumo && rules.is_dealer() {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::Tenhou,
            han: 13,
        });
        yakuman_mult += 1;
    }

    let mut trip_count = 0u8;
    let mut dragon_trips = 0u8;
    let mut wind_trips = 0u8;
    for &m in melds {
        if let Meld::Trip(k) = m {
            trip_count += 1;
            let ku = k as usize;
            if is_dragon(ku) {
                dragon_trips += 1;
            }
            if is_wind(ku) {
                wind_trips += 1;
            }
        }
    }

    // On closed Ron completing a shanpon pair, that winning triplet is treated as open.
    let closed_trip_count = if !ctx.is_tsumo && wait == WaitKind::Shanpon {
        trip_count.saturating_sub(1)
    } else {
        trip_count
    };

    // Suuankou / Suuankou Tanki
    if trip_count == 4 && wait == WaitKind::Tanki {
        yakuman_yaku.push(YakuEntry {
            yaku: Yaku::SuuankouTanki,
            han: 13 * double_val,
        });
        yakuman_mult += double_val;
    } else if closed_trip_count == 4 {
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

    // Closed tsumo (only on Tsumo, never on Ron)
    if ctx.is_tsumo {
        yaku.push(YakuEntry {
            yaku: Yaku::MenzenTsumo,
            han: 1,
        });
        han += 1;
    }

    if ctx.is_riichi {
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
        if ctx.is_ippatsu && rules.ippatsu {
            yaku.push(YakuEntry {
                yaku: Yaku::Ippatsu,
                han: 1,
            });
            han += 1;
        }
    }

    if ctx.is_haitei && rules.haitei {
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

    if ctx.is_rinshan && ctx.is_tsumo {
        yaku.push(YakuEntry {
            yaku: Yaku::RinshanKaihou,
            han: 1,
        });
        han += 1;
    }

    // Pinfu
    let is_value_pair = is_dragon(pair_u) || pair_u == round_wind_kind || pair_u == seat_wind_kind;
    let is_pinfu = trip_count == 0 && wait == WaitKind::Ryanmen && !is_value_pair;
    if is_pinfu {
        yaku.push(YakuEntry {
            yaku: Yaku::Pinfu,
            han: 1,
        });
        han += 1;
    }

    // Tanyao
    let all_simples = (0..NUM_TILES).all(|k| counts[k] == 0 || is_simple(k));
    if all_simples {
        yaku.push(YakuEntry {
            yaku: Yaku::Tanyao,
            han: 1,
        });
        han += 1;
    }

    // Sequences frequency for Iipeikou / Ryanpeikou / Sanshoku / Ittsu
    let mut seq_counts = [0u8; 27];
    let mut trip_flags = [false; NUM_TILES];
    for &m in melds {
        match m {
            Meld::Seq(s) => seq_counts[s as usize] += 1,
            Meld::Trip(k) => trip_flags[k as usize] = true,
        }
    }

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

    // Sanshoku Doujun (2 han closed)
    if (0..7).any(|r| seq_counts[r] > 0 && seq_counts[9 + r] > 0 && seq_counts[18 + r] > 0) {
        yaku.push(YakuEntry {
            yaku: Yaku::SanshokuDoujun,
            han: 2,
        });
        han += 2;
    }

    // Ittsu (2 han closed)
    if (0..3)
        .any(|s| seq_counts[s * 9] > 0 && seq_counts[s * 9 + 3] > 0 && seq_counts[s * 9 + 6] > 0)
    {
        yaku.push(YakuEntry {
            yaku: Yaku::Ittsu,
            han: 2,
        });
        han += 2;
    }

    // Sanankou (3 closed triplets; shanpon Ron opens the winning triplet)
    if closed_trip_count == 3 {
        yaku.push(YakuEntry {
            yaku: Yaku::Sanankou,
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
                Meld::Seq(s) => {
                    let r = (s as usize) % 9;
                    if r != 0 && r != 6 {
                        all_groups_term_honor = false;
                        break;
                    }
                }
                Meld::Trip(k) => {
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
                yaku.push(YakuEntry {
                    yaku: Yaku::Chanta,
                    han: 2,
                });
                han += 2;
            } else {
                yaku.push(YakuEntry {
                    yaku: Yaku::Junchan,
                    han: 3,
                });
                han += 3;
            }
        }
    }

    // Honitsu / Chinitsu (closed: 3 han / 6 han)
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

    // Closed Ron requires at least 1 real yaku (dora alone cannot win)
    if han == 0 {
        return None;
    }

    // --- 3. Fu calculation (closed Tsumo or closed Ron) ---
    let fu = if is_pinfu {
        if ctx.is_tsumo {
            20u8
        } else {
            30u8
        }
    } else {
        let mut raw_fu = 20u8 + if ctx.is_tsumo { 2 } else { 10 }; // tsumo +2 vs menzen-ron +10
        let mut open_ron_trip_applied = false;
        for &m in melds {
            if let Meld::Trip(k) = m {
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
        ceil_10(raw_fu)
    };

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

/// Evaluates the highest-scoring legal interpretation of a closed 14-tile winning hand (Tsumo or Ron).
/// Returns `None` if the 14 tiles are not a winning hand or have no valid yaku on Ron.
pub fn score_hand(
    counts: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
) -> Option<ScoreResult> {
    let win_tile = ctx.win_tile;
    let double_val: u8 = if rules.double_yakuman { 2 } else { 1 };

    // 1. Kokushi Musou
    if let Some(is_13_wait) = check_kokushi(counts, win_tile as usize) {
        let mut yaku = Vec::new();
        let mut mult = 0u8;
        if ctx.is_tenhou && ctx.is_tsumo && rules.is_dealer() {
            yaku.push(YakuEntry {
                yaku: Yaku::Tenhou,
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

    let mut best: Option<ScoreResult> = score_chiitoitsu(counts, ctx, rules);

    // 2. Standard 4-meld + 1-pair decompositions
    let decomps = decompose_standard(counts);
    for (melds, pair) in decomps {
        // Test every possible wait assignment where `win_tile` completes a meld or the pair
        if pair == win_tile {
            if let Some(cand) =
                score_standard_decomp(counts, &melds, pair, WaitKind::Tanki, ctx, rules)
            {
                if best
                    .as_ref()
                    .is_none_or(|b| (cand.points, cand.han, cand.fu) > (b.points, b.han, b.fu))
                {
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
                _ => None,
            };
            if let Some(w) = wait {
                if let Some(cand) = score_standard_decomp(counts, &melds, pair, w, ctx, rules) {
                    if best
                        .as_ref()
                        .is_none_or(|b| (cand.points, cand.han, cand.fu) > (b.points, b.han, b.fu))
                    {
                        best = Some(cand);
                    }
                }
            }
        }
    }

    best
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

/// Exact 5-bucket hypergeometric uradora expected score (zero precomputed binary tables).
///
/// `wall_remaining` must hold the unseen tile counts excluding the 14 winning tiles and visible
/// dora indicators (and any visible discards). For `num_uradora == 1` (standard solo mahjong),
/// runs in ~30 ns and is mathematically exact.
pub fn expected_score_with_uradora(
    winning_counts: &[u8; NUM_TILES],
    wall_remaining: &[u8; NUM_TILES],
    ctx: &WinContext,
    rules: &Rules,
    num_uradora: u8,
) -> Option<f64> {
    let mut base_ctx = *ctx;
    base_ctx.uradora = 0;
    let base = score_hand(winning_counts, &base_ctx, rules)?;

    if base.yakuman_mult > 0 || !ctx.is_riichi || !rules.uradora || num_uradora == 0 {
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
        let mult = winning_counts[dora_kind].saturating_add(extra_kita).min(4) as usize;
        buckets[mult] += w;
        total_unseen += w;
    }

    if total_unseen < (num_uradora as u32) {
        return Some(base.points as f64);
    }

    if num_uradora == 1 {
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

    // General K in 2..=5 hypergeometric enumeration
    let k = num_uradora.min(5) as u32;
    let total_ways = comb_small(total_unseen, k);
    let mut ura_probs = [0.0f64; 13];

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
                    let u = (k1 + 2 * k2 + 3 * k3 + 4 * k4).min(12) as usize;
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
            is_tenhou: false,
            dora: 0,
            akadora: 0,
            uradora: 0,
            kita_dora: 0,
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
}
