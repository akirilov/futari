//! Canonical open and closed meld structures (`CallFrom`, `CalledMeld`) for 4-player and
//! 3-player Riichi Mahjong.
//!
//! Invariants:
//! - Every `CalledMeld` encodes exact tile kinds, relative caller direction (`CallFrom`),
//!   and red-five (`akadora`) provenance so scoring, dora counting, kuikae checks, and
//!   MJAI / Tenhou log replay share a single representation.
//! - `CalledMeld::Ankan` is the only closed meld (`is_open() == false`); `Chi`, `Pon`,
//!   `Daiminkan`, and `Kakan` all open the hand (`is_open() == true`).

use crate::tile::{
    indicator_to_dora_for, is_terminal_or_honor, kind_akadora_bit, tile_rank, Tile, NUM_TILES,
    TILE_5M, TILE_5P, TILE_5S,
};
use serde::{Deserialize, Serialize};

/// Relative seat from which a meld tile was claimed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CallFrom {
    /// Drawn/formed by the player themselves (Ankan).
    SelfSeat,
    /// Left player (relative seat +3 mod 4; only seat eligible for Chi).
    Kamicha,
    /// Across player (relative seat +2 mod 4).
    Toimen,
    /// Right player (relative seat +1 mod 4).
    Shimocha,
}

impl CallFrom {
    /// Converts a 4-player relative seat offset `(from_seat + 4 - actor_seat) % 4` into `CallFrom`.
    #[inline]
    pub const fn from_relative_4p(delta: u8) -> Self {
        match delta % 4 {
            0 => CallFrom::SelfSeat,
            1 => CallFrom::Shimocha,
            2 => CallFrom::Toimen,
            _ => CallFrom::Kamicha,
        }
    }

    /// Returns the 4-player relative seat offset (`0 = self, 1 = shimocha, 2 = toimen, 3 = kamicha`).
    #[inline]
    pub const fn relative_4p(self) -> u8 {
        match self {
            CallFrom::SelfSeat => 0,
            CallFrom::Shimocha => 1,
            CallFrom::Toimen => 2,
            CallFrom::Kamicha => 3,
        }
    }
}

/// A locked meld (open call or closed Kan) belonging to a player's hand.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CalledMeld {
    /// Open sequence `(start, start+1, start+2)` claimed from `Kamicha`.
    /// `red_mask` has bit `i` (`0..3`) set if tile `start + i` is an akadora (red five).
    Chi {
        start: u8,
        called_tile: Tile,
        #[serde(default)]
        red_mask: u8,
    },
    /// Open triplet of `tile` claimed from `from`.
    Pon {
        tile: u8,
        from: CallFrom,
        #[serde(default)]
        red_count: u8,
    },
    /// Big melded quad (Daiminkan) of `tile` claimed from `from`.
    Daiminkan {
        tile: u8,
        from: CallFrom,
        #[serde(default)]
        red_count: u8,
    },
    /// Closed quad (Ankan) of `tile` formed from 4 tiles in hand.
    Ankan {
        tile: u8,
        #[serde(default)]
        red_count: u8,
    },
    /// Added/promoted quad (Kakan / Shouminkan) upgrading an existing `Pon`.
    Kakan {
        tile: u8,
        from: CallFrom,
        #[serde(default)]
        red_count: u8,
    },
}

#[inline]
const fn is_five_kind(kind: usize) -> bool {
    matches!(kind, TILE_5M | TILE_5P | TILE_5S)
}

impl CalledMeld {
    /// Validates structural bounds (tile kinds in range, valid sequence start, called tile
    /// membership, red-five consistency, and non-self caller for open melds).
    pub const fn is_valid(&self) -> bool {
        match *self {
            CalledMeld::Chi {
                start,
                called_tile,
                red_mask,
            } => {
                let s = start as usize;
                let c = called_tile.kind as usize;
                if s >= 27 || tile_rank(s) > 6 {
                    return false;
                }
                if c < s || c > s + 2 {
                    return false;
                }
                if (red_mask & !0x07) != 0 {
                    return false;
                }
                // Check every set bit in `red_mask` corresponds to a 5-tile.
                let mut offset = 0usize;
                while offset < 3 {
                    if (red_mask & (1u8 << offset)) != 0 && !is_five_kind(s + offset) {
                        return false;
                    }
                    offset += 1;
                }
                !(called_tile.is_red && (red_mask & (1u8 << (c - s))) == 0)
            }
            CalledMeld::Pon {
                tile,
                from,
                red_count,
            } => {
                let k = tile as usize;
                if k >= NUM_TILES || matches!(from, CallFrom::SelfSeat) {
                    return false;
                }
                if red_count > 3 || (red_count > 0 && !is_five_kind(k)) {
                    return false;
                }
                true
            }
            CalledMeld::Daiminkan {
                tile,
                from,
                red_count,
            }
            | CalledMeld::Kakan {
                tile,
                from,
                red_count,
            } => {
                let k = tile as usize;
                if k >= NUM_TILES || matches!(from, CallFrom::SelfSeat) {
                    return false;
                }
                if red_count > 4 || (red_count > 0 && !is_five_kind(k)) {
                    return false;
                }
                true
            }
            CalledMeld::Ankan { tile, red_count } => {
                let k = tile as usize;
                if k >= NUM_TILES {
                    return false;
                }
                if red_count > 4 || (red_count > 0 && !is_five_kind(k)) {
                    return false;
                }
                true
            }
        }
    }

    /// Returns `true` if this meld opens the hand (`Chi`, `Pon`, `Daiminkan`, `Kakan`).
    /// Only `Ankan` keeps a hand closed (menzen).
    #[inline]
    pub const fn is_open(&self) -> bool {
        !matches!(self, CalledMeld::Ankan { .. })
    }

    /// Returns `true` if this meld is any kind of quad (`Daiminkan`, `Ankan`, `Kakan`).
    #[inline]
    pub const fn is_kan(&self) -> bool {
        matches!(
            self,
            CalledMeld::Daiminkan { .. } | CalledMeld::Ankan { .. } | CalledMeld::Kakan { .. }
        )
    }

    /// Returns `true` if this meld is a triplet or quad (`Pon`, `Daiminkan`, `Ankan`, `Kakan`).
    #[inline]
    pub const fn is_triplet_or_kan(&self) -> bool {
        !matches!(self, CalledMeld::Chi { .. })
    }

    /// Returns `true` if this meld is a sequence (`Chi`).
    #[inline]
    pub const fn is_sequence(&self) -> bool {
        matches!(self, CalledMeld::Chi { .. })
    }

    /// Returns the representative tile kind (`start` for `Chi`, `tile` for triplets/kans).
    #[inline]
    pub const fn base_kind(&self) -> u8 {
        match *self {
            CalledMeld::Chi { start, .. } => start,
            CalledMeld::Pon { tile, .. }
            | CalledMeld::Daiminkan { tile, .. }
            | CalledMeld::Ankan { tile, .. }
            | CalledMeld::Kakan { tile, .. } => tile,
        }
    }

    /// Returns the relative seat from which this meld was claimed (`CallFrom::SelfSeat` for `Ankan`).
    #[inline]
    pub const fn call_from(&self) -> CallFrom {
        match *self {
            CalledMeld::Chi { .. } => CallFrom::Kamicha,
            CalledMeld::Pon { from, .. }
            | CalledMeld::Daiminkan { from, .. }
            | CalledMeld::Kakan { from, .. } => from,
            CalledMeld::Ankan { .. } => CallFrom::SelfSeat,
        }
    }

    /// Adds all 3 (or 4 for Kans) physical tiles of this meld into `counts`.
    #[inline]
    pub fn add_tile_counts(&self, counts: &mut [u8; NUM_TILES]) {
        match *self {
            CalledMeld::Chi { start, .. } => {
                let s = start as usize;
                if s + 2 < 27 {
                    counts[s] = counts[s].saturating_add(1);
                    counts[s + 1] = counts[s + 1].saturating_add(1);
                    counts[s + 2] = counts[s + 2].saturating_add(1);
                }
            }
            CalledMeld::Pon { tile, .. } => {
                let k = tile as usize;
                if k < NUM_TILES {
                    counts[k] = counts[k].saturating_add(3);
                }
            }
            CalledMeld::Daiminkan { tile, .. }
            | CalledMeld::Ankan { tile, .. }
            | CalledMeld::Kakan { tile, .. } => {
                let k = tile as usize;
                if k < NUM_TILES {
                    counts[k] = counts[k].saturating_add(4);
                }
            }
        }
    }

    /// Returns a 34-kind count array of the tiles contained in this meld.
    pub fn tile_counts(&self) -> [u8; NUM_TILES] {
        let mut counts = [0u8; NUM_TILES];
        self.add_tile_counts(&mut counts);
        counts
    }

    /// Returns how many copies of `kind` (`0..34`) appear in this meld (`0`, `1`, `3`, or `4`).
    #[inline]
    pub const fn count_of(&self, kind: usize) -> u8 {
        match *self {
            CalledMeld::Chi { start, .. } => {
                let s = start as usize;
                if kind >= s && kind <= s + 2 {
                    1
                } else {
                    0
                }
            }
            CalledMeld::Pon { tile, .. } => {
                if (tile as usize) == kind {
                    3
                } else {
                    0
                }
            }
            CalledMeld::Daiminkan { tile, .. }
            | CalledMeld::Ankan { tile, .. }
            | CalledMeld::Kakan { tile, .. } => {
                if (tile as usize) == kind {
                    4
                } else {
                    0
                }
            }
        }
    }

    /// Counts dora hits inside this meld for the given `dora_indicators` (honoring 3P `1m->9m`).
    #[inline]
    pub fn dora_hits(&self, dora_indicators: &[u8], sanma: bool) -> u8 {
        let mut hits = 0u8;
        for &ind in dora_indicators {
            if (ind as usize) >= NUM_TILES {
                continue;
            }
            let dora_kind = indicator_to_dora_for(ind as usize, sanma);
            hits = hits.saturating_add(self.count_of(dora_kind));
        }
        hits
    }

    /// Number of red-five akadora tiles inside this meld.
    #[inline]
    pub const fn akadora_count(&self) -> u8 {
        match *self {
            CalledMeld::Chi { red_mask, .. } => (red_mask & 0x07).count_ones() as u8,
            CalledMeld::Pon { red_count, .. }
            | CalledMeld::Daiminkan { red_count, .. }
            | CalledMeld::Ankan { red_count, .. }
            | CalledMeld::Kakan { red_count, .. } => red_count,
        }
    }

    /// Returns the `AKA_MAN | AKA_PIN | AKA_SOU` bitmask for any red fives present in this meld.
    #[inline]
    pub const fn akadora_bitmask(&self) -> u8 {
        match *self {
            CalledMeld::Chi {
                start, red_mask, ..
            } => {
                let mut mask = 0u8;
                let s = start as usize;
                if (red_mask & 0x01) != 0 {
                    mask |= kind_akadora_bit(s);
                }
                if (red_mask & 0x02) != 0 {
                    mask |= kind_akadora_bit(s + 1);
                }
                if (red_mask & 0x04) != 0 {
                    mask |= kind_akadora_bit(s + 2);
                }
                mask
            }
            CalledMeld::Pon {
                tile, red_count, ..
            }
            | CalledMeld::Daiminkan {
                tile, red_count, ..
            }
            | CalledMeld::Ankan {
                tile, red_count, ..
            }
            | CalledMeld::Kakan {
                tile, red_count, ..
            } => {
                if red_count > 0 {
                    kind_akadora_bit(tile as usize)
                } else {
                    0
                }
            }
        }
    }

    /// Minipoints (fu) contributed by this meld.
    #[inline]
    pub const fn fu(&self) -> u8 {
        match *self {
            CalledMeld::Chi { .. } => 0,
            CalledMeld::Pon { tile, .. } => {
                if is_terminal_or_honor(tile as usize) {
                    4
                } else {
                    2
                }
            }
            CalledMeld::Daiminkan { tile, .. } | CalledMeld::Kakan { tile, .. } => {
                if is_terminal_or_honor(tile as usize) {
                    16
                } else {
                    8
                }
            }
            CalledMeld::Ankan { tile, .. } => {
                if is_terminal_or_honor(tile as usize) {
                    32
                } else {
                    16
                }
            }
        }
    }

    /// Returns a 34-bit mask of tile kinds forbidden to be discarded immediately after making
    /// this call under standard Mahjong Soul / Tenhou swap-calling (`kuikae`) rules.
    ///
    /// - When `kuikae_allowed` is `true`, returns `0`.
    /// - `Pon(k)`: forbids discarding `k`.
    /// - `Chi(start, called)`: forbids discarding `called.kind`, plus the suji-swap partner
    ///   (`start + 3` if `called == start` and rank `<= 5`; `start - 1` if `called == start + 2`
    ///   and rank `>= 1`).
    /// - Kans (`Daiminkan`, `Ankan`, `Kakan`) draw a replacement tile before discarding, so no
    ///   kuikae restriction applies (`0`).
    #[inline]
    pub const fn kuikae_forbidden_mask(&self, kuikae_allowed: bool) -> u64 {
        if kuikae_allowed {
            return 0;
        }
        match *self {
            CalledMeld::Pon { tile, .. } => {
                if (tile as usize) < NUM_TILES {
                    1u64 << tile
                } else {
                    0
                }
            }
            CalledMeld::Chi {
                start, called_tile, ..
            } => {
                let s = start as usize;
                let c = called_tile.kind as usize;
                if s >= 27 || tile_rank(s) > 6 || c < s || c > s + 2 {
                    return 0;
                }
                let mut mask = 1u64 << c;
                let r = tile_rank(s);
                if c == s && r + 3 <= 8 {
                    // Claimed low end (e.g., 4m onto 56m) -> cannot discard 7m
                    mask |= 1u64 << (s + 3);
                } else if c == s + 2 && r >= 1 {
                    // Claimed high end (e.g., 6m onto 45m) -> cannot discard 3m
                    mask |= 1u64 << (s - 1);
                }
                mask
            }
            CalledMeld::Daiminkan { .. } | CalledMeld::Ankan { .. } | CalledMeld::Kakan { .. } => 0,
        }
    }

    /// Compact 16-bit canonical key for caching open-hand DP states (ignores `CallFrom`
    /// because scoring/EV depends only on open vs. closed status, tile kind, and red count).
    #[inline]
    pub const fn dp_canonical_key(&self) -> u16 {
        let tag: u16 = match *self {
            CalledMeld::Chi { .. } => 1,
            CalledMeld::Pon { .. } => 2,
            CalledMeld::Daiminkan { .. } | CalledMeld::Kakan { .. } => 3,
            CalledMeld::Ankan { .. } => 4,
        };
        let base = (self.base_kind() as u16) & 0x3F;
        let red = (self.akadora_count() as u16) & 0x07;
        (tag << 9) | (red << 6) | base
    }
}

/// Packs up to 4 `CalledMeld` canonical DP keys into a sorted `u64` (order-independent)
/// so equivalent meld sets share cache entries in open-hand EV DP.
#[inline]
pub fn pack_melds_dp_key(melds: &[CalledMeld]) -> u64 {
    let mut keys = [0u16; 4];
    let n = melds.len().min(4);
    let mut i = 0usize;
    while i < n {
        keys[i] = melds[i].dp_canonical_key();
        i += 1;
    }
    // Insertion sort 4 elements (const-friendly, zero allocation)
    let mut a = 1usize;
    while a < n {
        let cur = keys[a];
        let mut b = a;
        while b > 0 && keys[b - 1] > cur {
            keys[b] = keys[b - 1];
            b -= 1;
        }
        keys[b] = cur;
        a += 1;
    }
    (keys[0] as u64)
        | ((keys[1] as u64) << 16)
        | ((keys[2] as u64) << 32)
        | ((keys[3] as u64) << 48)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tile::{AKA_MAN, AKA_PIN, TILE_1M, TILE_9M, TILE_EAST, TILE_WHITE};

    const TILE_2M: usize = 1;
    const TILE_3M: usize = 2;
    const TILE_4M: usize = 3;
    const TILE_6M: usize = 5;
    const TILE_7M: usize = 6;
    const TILE_8M: usize = 7;

    #[test]
    fn test_called_meld_validity_and_properties() {
        let chi = CalledMeld::Chi {
            start: TILE_4M as u8,
            called_tile: Tile::new(TILE_5M as u8, true),
            red_mask: 0x02,
        };
        assert!(chi.is_valid());
        assert!(chi.is_open());
        assert!(chi.is_sequence());
        assert!(!chi.is_kan());
        assert!(!chi.is_triplet_or_kan());
        assert_eq!(chi.akadora_count(), 1);
        assert_eq!(chi.akadora_bitmask(), AKA_MAN);
        assert_eq!(chi.fu(), 0);

        // Red bit on non-5 tile is invalid
        let bad_chi = CalledMeld::Chi {
            start: TILE_1M as u8,
            called_tile: Tile::normal(TILE_1M as u8),
            red_mask: 0x01,
        };
        assert!(!bad_chi.is_valid());

        // Pon from SelfSeat is invalid
        let bad_pon = CalledMeld::Pon {
            tile: TILE_EAST as u8,
            from: CallFrom::SelfSeat,
            red_count: 0,
        };
        assert!(!bad_pon.is_valid());

        let pon_honor = CalledMeld::Pon {
            tile: TILE_WHITE as u8,
            from: CallFrom::Toimen,
            red_count: 0,
        };
        assert!(pon_honor.is_valid());
        assert!(pon_honor.is_open());
        assert_eq!(pon_honor.fu(), 4);

        let pon_simple = CalledMeld::Pon {
            tile: TILE_5P as u8,
            from: CallFrom::Shimocha,
            red_count: 1,
        };
        assert!(pon_simple.is_valid());
        assert_eq!(pon_simple.fu(), 2);
        assert_eq!(pon_simple.akadora_bitmask(), AKA_PIN);

        let ankan = CalledMeld::Ankan {
            tile: TILE_9M as u8,
            red_count: 0,
        };
        assert!(ankan.is_valid());
        assert!(!ankan.is_open());
        assert!(ankan.is_kan());
        assert_eq!(ankan.fu(), 32);

        let kakan = CalledMeld::Kakan {
            tile: TILE_5M as u8,
            from: CallFrom::Kamicha,
            red_count: 1,
        };
        assert!(kakan.is_valid());
        assert!(kakan.is_open());
        assert!(kakan.is_kan());
        assert_eq!(kakan.fu(), 8);
    }

    #[test]
    fn test_kuikae_forbidden_masks() {
        // Ryanmen chi: call 4m with 56m -> forbids 4m and 7m
        let chi_low = CalledMeld::Chi {
            start: TILE_4M as u8,
            called_tile: Tile::normal(TILE_4M as u8),
            red_mask: 0,
        };
        assert_eq!(
            chi_low.kuikae_forbidden_mask(false),
            (1u64 << TILE_4M) | (1u64 << TILE_7M)
        );
        assert_eq!(chi_low.kuikae_forbidden_mask(true), 0);

        // Ryanmen chi: call 6m with 45m -> forbids 6m and 3m
        let chi_high = CalledMeld::Chi {
            start: TILE_4M as u8,
            called_tile: Tile::normal(TILE_6M as u8),
            red_mask: 0,
        };
        assert_eq!(
            chi_high.kuikae_forbidden_mask(false),
            (1u64 << TILE_6M) | (1u64 << TILE_3M)
        );

        // Kanchan chi: call 5m with 46m -> forbids ONLY 5m
        let chi_mid = CalledMeld::Chi {
            start: TILE_4M as u8,
            called_tile: Tile::normal(TILE_5M as u8),
            red_mask: 0,
        };
        assert_eq!(chi_mid.kuikae_forbidden_mask(false), 1u64 << TILE_5M);

        // Edge penchan chi: call 3m with 12m -> forbids ONLY 3m (no 0m exists)
        let chi_penchan_low = CalledMeld::Chi {
            start: TILE_1M as u8,
            called_tile: Tile::normal(TILE_3M as u8),
            red_mask: 0,
        };
        assert_eq!(
            chi_penchan_low.kuikae_forbidden_mask(false),
            1u64 << TILE_3M
        );

        // Edge chi: call 7m with 89m -> forbids ONLY 7m (no 10m exists)
        let chi_penchan_high = CalledMeld::Chi {
            start: TILE_7M as u8,
            called_tile: Tile::normal(TILE_7M as u8),
            red_mask: 0,
        };
        assert_eq!(
            chi_penchan_high.kuikae_forbidden_mask(false),
            1u64 << TILE_7M
        );

        // Edge 1m with 23m -> forbids 1m and 4m
        let chi_123_low = CalledMeld::Chi {
            start: TILE_1M as u8,
            called_tile: Tile::normal(TILE_1M as u8),
            red_mask: 0,
        };
        assert_eq!(
            chi_123_low.kuikae_forbidden_mask(false),
            (1u64 << TILE_1M) | (1u64 << TILE_4M)
        );

        // Pon forbids discarding same tile
        let pon = CalledMeld::Pon {
            tile: TILE_2M as u8,
            from: CallFrom::Toimen,
            red_count: 0,
        };
        assert_eq!(pon.kuikae_forbidden_mask(false), 1u64 << TILE_2M);

        // Kan has no kuikae restriction
        let kan = CalledMeld::Daiminkan {
            tile: TILE_8M as u8,
            from: CallFrom::Kamicha,
            red_count: 0,
        };
        assert_eq!(kan.kuikae_forbidden_mask(false), 0);
    }

    #[test]
    fn test_dora_hits_and_dp_key_order_independence() {
        let chi = CalledMeld::Chi {
            start: TILE_4M as u8,
            called_tile: Tile::normal(TILE_5M as u8),
            red_mask: 0,
        };
        let pon = CalledMeld::Pon {
            tile: TILE_EAST as u8,
            from: CallFrom::Kamicha,
            red_count: 0,
        };
        // Indicator 4m -> dora 5m (1 hit in chi), indicator 4z -> dora 1z (3 hits in pon)
        assert_eq!(chi.dora_hits(&[TILE_4M as u8], false), 1);
        assert_eq!(pon.dora_hits(&[30], false), 3);

        // Order-independent DP key
        assert_eq!(
            pack_melds_dp_key(&[chi, pon]),
            pack_melds_dp_key(&[pon, chi])
        );
    }
}
