//! Tile coordinate system, MPSZ notation parser/formatter, bit-packed hand keys,
//! and custom scenario (`.hmr` / MPSZ / tile-ID) loader.
//!
//! Tile kinds `0..=33` map to:
//! - `0..=8`   : Manzu (`1m..9m`)
//! - `9..=17`  : Pinzu (`1p..9p`)
//! - `18..=26` : Souzu (`1s..9s`)
//! - `27..=33` : Honors (`1z..7z` = East, South, West, North, Haku, Hatsu, Chun)

use serde::{Deserialize, Serialize};
use std::fmt;

/// Number of distinct tile kinds in standard Riichi Mahjong:
/// 0..=8  : 1m..9m (Manzu / Characters)
/// 9..=17 : 1p..9p (Pinzu / Circles)
/// 18..=26: 1s..9s (Souzu / Bamboo)
/// 27..=33: 1z..7z (East, South, West, North, White/Haku, Green/Hatsu, Red/Chun)
pub const NUM_TILES: usize = 34;

pub const TILE_1M: usize = 0;
pub const TILE_5M: usize = 4;
pub const TILE_9M: usize = 8;
pub const TILE_1P: usize = 9;
pub const TILE_5P: usize = 13;
pub const TILE_9P: usize = 17;
pub const TILE_1S: usize = 18;
pub const TILE_5S: usize = 22;
pub const TILE_9S: usize = 26;
pub const TILE_EAST: usize = 27;
pub const TILE_SOUTH: usize = 28;
pub const TILE_WEST: usize = 29;
pub const TILE_NORTH: usize = 30;
pub const TILE_WHITE: usize = 31;
pub const TILE_GREEN: usize = 32;
pub const TILE_RED: usize = 33;

pub const AKA_MAN: u8 = 1 << 0;
pub const AKA_PIN: u8 = 1 << 1;
pub const AKA_SOU: u8 = 1 << 2;

/// Classic Hitori Mahjong Renshuki deterministic tie-breaking priority
/// (lower rank number is preferred for discarding when EV is identical):
/// Honors (E,S,W,N,P,F,C) first, then 1, 9, 2, 8, 3, 7, 4, 6, 5 across suits.
pub const TIE_BREAK_ORDER: [u8; NUM_TILES] = [
    // Manzu 1..9 -> 1,9,2,8,3,7,4,6,5 => ranks 7,13,19,25,31,28,22,16,10
    7, 13, 19, 25, 31, 28, 22, 16, 10, // Pinzu 1..9
    8, 14, 20, 26, 32, 29, 23, 17, 11, // Souzu 1..9
    9, 15, 21, 27, 33, 30, 24, 18, 12, // Honors E,S,W,N,P,F,C
    0, 1, 2, 3, 4, 5, 6,
];

/// Represents a concrete tile instance including red-five flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Tile {
    /// Tile kind 0..33
    pub kind: u8,
    /// True if this is a red five (0m, 0p, 0s)
    pub is_red: bool,
}

impl Tile {
    pub const fn new(kind: u8, is_red: bool) -> Self {
        Self { kind, is_red }
    }

    pub const fn normal(kind: u8) -> Self {
        Self {
            kind,
            is_red: false,
        }
    }

    pub const fn akadora_bit(self) -> u8 {
        if !self.is_red {
            return 0;
        }
        match self.kind as usize {
            TILE_5M => AKA_MAN,
            TILE_5P => AKA_PIN,
            TILE_5S => AKA_SOU,
            _ => 0,
        }
    }

    pub fn to_mpsz(self) -> String {
        let k = self.kind as usize;
        if self.is_red {
            return match k {
                TILE_5M => "0m".to_string(),
                TILE_5P => "0p".to_string(),
                TILE_5S => "0s".to_string(),
                _ => kind_to_mpsz(k),
            };
        }
        kind_to_mpsz(k)
    }
}

pub fn kind_to_mpsz(kind: usize) -> String {
    match kind {
        0..=8 => format!("{}m", kind + 1),
        9..=17 => format!("{}p", kind - 8),
        18..=26 => format!("{}s", kind - 17),
        27..=33 => format!("{}z", kind - 26),
        _ => "??".to_string(),
    }
}

/// Returns the akadora bit corresponding to a 5-tile kind, or 0 for non-5 tiles.
#[inline]
pub const fn kind_akadora_bit(kind: usize) -> u8 {
    match kind {
        TILE_5M => AKA_MAN,
        TILE_5P => AKA_PIN,
        TILE_5S => AKA_SOU,
        _ => 0,
    }
}

/// Returns the suit index (0=man, 1=pin, 2=sou, 3=honor).
#[inline]
pub const fn tile_suit(kind: usize) -> usize {
    if kind < 9 {
        0
    } else if kind < 18 {
        1
    } else if kind < 27 {
        2
    } else {
        3
    }
}

/// Returns 0-based rank within suit (0..8 for suited tiles, 0..6 for honors).
#[inline]
pub const fn tile_rank(kind: usize) -> usize {
    if kind < 27 {
        kind % 9
    } else {
        kind - 27
    }
}

#[inline]
pub const fn is_honor(kind: usize) -> bool {
    kind >= 27 && kind < NUM_TILES
}

#[inline]
pub const fn is_terminal(kind: usize) -> bool {
    kind == TILE_1M
        || kind == TILE_9M
        || kind == TILE_1P
        || kind == TILE_9P
        || kind == TILE_1S
        || kind == TILE_9S
}

#[inline]
pub const fn is_terminal_or_honor(kind: usize) -> bool {
    is_honor(kind) || is_terminal(kind)
}

#[inline]
pub const fn is_simple(kind: usize) -> bool {
    !is_terminal_or_honor(kind)
}

#[inline]
pub const fn is_wind(kind: usize) -> bool {
    kind >= TILE_EAST && kind <= TILE_NORTH
}

#[inline]
pub const fn is_dragon(kind: usize) -> bool {
    kind >= TILE_WHITE && kind <= TILE_RED
}

/// Given a dora indicator tile kind (0..33), returns the dora tile kind (0..33).
/// In 3-player Mahjong (`sanma == true`), `1m` (0) wraps directly to `9m` (8) since `2m..8m` are absent.
#[inline]
pub const fn indicator_to_dora_for(indicator: usize, sanma: bool) -> usize {
    if sanma && indicator == TILE_1M {
        return TILE_9M;
    }
    indicator_to_dora(indicator)
}

/// Inverse of `indicator_to_dora_for`: given a dora tile kind, returns its indicator tile kind.
#[inline]
pub const fn dora_to_indicator_for(dora: usize, sanma: bool) -> usize {
    if sanma && dora == TILE_9M {
        return TILE_1M;
    }
    dora_to_indicator(dora)
}

/// Given a dora indicator tile kind (0..33), returns the dora tile kind (0..33).
#[inline]
pub const fn indicator_to_dora(indicator: usize) -> usize {
    match indicator {
        0..=7 => indicator + 1,
        8 => 0,
        9..=16 => indicator + 1,
        17 => 9,
        18..=25 => indicator + 1,
        26 => 18,
        // Winds: E -> S -> W -> N -> E
        27 => 28,
        28 => 29,
        29 => 30,
        30 => 27,
        // Dragons: White -> Green -> Red -> White
        31 => 32,
        32 => 33,
        33 => 31,
        _ => 0,
    }
}

/// Inverse of `indicator_to_dora`: given a dora tile kind, returns its indicator tile kind.
#[inline]
pub const fn dora_to_indicator(dora: usize) -> usize {
    match dora {
        0 => 8,
        1..=8 => dora - 1,
        9 => 17,
        10..=17 => dora - 1,
        18 => 26,
        19..=26 => dora - 1,
        27 => 30,
        28 => 27,
        29 => 28,
        30 => 29,
        31 => 33,
        32 => 31,
        33 => 32,
        _ => 0,
    }
}

pub mod serde_counts {
    use super::NUM_TILES;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(counts: &[u8; NUM_TILES], s: S) -> Result<S::Ok, S::Error> {
        counts.as_slice().serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; NUM_TILES], D::Error> {
        let v = Vec::<u8>::deserialize(d)?;
        if v.len() != NUM_TILES {
            return Err(serde::de::Error::invalid_length(v.len(), &"34 tile counts"));
        }
        let mut arr = [0u8; NUM_TILES];
        arr.copy_from_slice(&v);
        Ok(arr)
    }
}

/// Compact 34-tile hand counts plus red-five bitmask (bits 0..=2 for 0m, 0p, 0s).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct HandCounts {
    #[serde(with = "serde_counts")]
    pub counts: [u8; NUM_TILES],
    pub akadora: u8,
}

impl Default for HandCounts {
    fn default() -> Self {
        Self {
            counts: [0; NUM_TILES],
            akadora: 0,
        }
    }
}

impl fmt::Debug for HandCounts {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "HandCounts({})", self.to_mpsz())
    }
}

impl HandCounts {
    pub const fn empty() -> Self {
        Self {
            counts: [0; NUM_TILES],
            akadora: 0,
        }
    }

    pub fn from_counts(counts: [u8; NUM_TILES], akadora: u8) -> Self {
        Self { counts, akadora }
    }

    pub fn from_tiles(tiles: &[Tile]) -> Result<Self, String> {
        let mut h = Self::empty();
        for &t in tiles {
            h.add_tile(t)?;
        }
        Ok(h)
    }

    pub fn add_tile(&mut self, tile: Tile) -> Result<(), String> {
        let k = tile.kind as usize;
        if k >= NUM_TILES {
            return Err(format!("Invalid tile kind {}", tile.kind));
        }
        if self.counts[k] >= 4 {
            return Err(format!("More than 4 copies of {}", kind_to_mpsz(k)));
        }
        let bit = tile.akadora_bit();
        if bit != 0 && (self.akadora & bit) != 0 {
            return Err(format!("Duplicate red five {}", tile.to_mpsz()));
        }
        self.counts[k] += 1;
        self.akadora |= bit;
        Ok(())
    }

    pub fn remove_tile(&mut self, tile: Tile) -> Result<(), String> {
        let k = tile.kind as usize;
        if k >= NUM_TILES || self.counts[k] == 0 {
            return Err(format!("Tile {} not present in hand", tile.to_mpsz()));
        }
        let bit = tile.akadora_bit();
        if tile.is_red {
            if (self.akadora & bit) == 0 {
                return Err(format!("Red five {} not present in hand", tile.to_mpsz()));
            }
            self.akadora &= !bit;
        } else {
            let aka_bit = kind_akadora_bit(k);
            // If only 1 copy of this 5 exists and it is red, cannot remove a normal 5
            if aka_bit != 0 && (self.akadora & aka_bit) != 0 && self.counts[k] == 1 {
                return Err(format!(
                    "Only red five {} is present in hand",
                    kind_to_mpsz(k)
                ));
            }
        }
        self.counts[k] -= 1;
        Ok(())
    }

    #[inline]
    pub fn total_tiles(&self) -> usize {
        self.counts.iter().map(|&c| c as usize).sum()
    }

    #[inline]
    pub fn akadora_count(&self) -> u8 {
        self.akadora.count_ones() as u8
    }

    /// Encodes counts (34 * 3 = 102 bits), akadora (3 bits), and an extra tag/budget (up to 23 bits)
    /// into a single `u128` key for zero-allocation hash tables.
    #[inline]
    pub fn to_u128_key(&self, extra_tag: u8) -> u128 {
        let mut key: u128 = 0;
        let mut shift = 0u32;
        for &c in &self.counts {
            key |= (c as u128) << shift;
            shift += 3;
        }
        key |= (self.akadora as u128) << 102;
        key |= (extra_tag as u128) << 105;
        key
    }

    pub fn to_tiles(&self) -> Vec<Tile> {
        let mut out = Vec::with_capacity(self.total_tiles());
        for k in 0..NUM_TILES {
            let count = self.counts[k];
            if count == 0 {
                continue;
            }
            let bit = kind_akadora_bit(k);
            let has_red = bit != 0 && (self.akadora & bit) != 0;
            if has_red {
                out.push(Tile::new(k as u8, true));
                for _ in 1..count {
                    out.push(Tile::normal(k as u8));
                }
            } else {
                for _ in 0..count {
                    out.push(Tile::normal(k as u8));
                }
            }
        }
        out
    }

    pub fn to_mpsz(&self) -> String {
        let mut out = String::new();
        let suits = [
            (0..9, 'm', TILE_5M, AKA_MAN),
            (9..18, 'p', TILE_5P, AKA_PIN),
            (18..27, 's', TILE_5S, AKA_SOU),
        ];
        for (range, suffix, five_kind, aka_bit) in suits {
            let mut buf = String::new();
            let base = range.start;
            for k in range {
                let c = self.counts[k];
                if c == 0 {
                    continue;
                }
                if k == five_kind && (self.akadora & aka_bit) != 0 {
                    buf.push('0');
                    for _ in 1..c {
                        buf.push('5');
                    }
                } else {
                    let ch = char::from_digit((k - base + 1) as u32, 10)
                        .expect("suit rank 1..=9 is a valid base-10 digit");
                    for _ in 0..c {
                        buf.push(ch);
                    }
                }
            }
            if !buf.is_empty() {
                out.push_str(&buf);
                out.push(suffix);
            }
        }
        let mut zbuf = String::new();
        for (k, &cnt) in self.counts.iter().enumerate().skip(27) {
            let ch = char::from_digit((k - 26) as u32, 10)
                .expect("honor rank 1..=7 is a valid base-10 digit");
            for _ in 0..cnt {
                zbuf.push(ch);
            }
        }
        if !zbuf.is_empty() {
            out.push_str(&zbuf);
            out.push('z');
        }
        out
    }

    /// Parses standard Tenhou MPSZ notation (e.g. `123m05p789s1122z`).
    /// Spaces and underscores are ignored.
    pub fn from_mpsz(input: &str) -> Result<Self, String> {
        let tiles = parse_mpsz_tiles(input)?;
        Self::from_tiles(&tiles)
    }
}

/// Parses MPSZ notation into an ordered list of `Tile`s (preserving order for rivers/hands).
pub fn parse_mpsz_tiles(input: &str) -> Result<Vec<Tile>, String> {
    if input.len() > 1024 {
        return Err("MPSZ input exceeds 1024 bytes".to_string());
    }
    let mut tiles = Vec::new();
    let mut digits: Vec<u8> = Vec::new();

    for ch in input.chars() {
        if ch.is_whitespace() || ch == '_' || ch == '-' {
            continue;
        }
        if let Some(d) = ch.to_digit(10) {
            digits.push(d as u8);
            continue;
        }
        let suit_char = ch.to_ascii_lowercase();
        let base = match suit_char {
            'm' => 0usize,
            'p' => 9usize,
            's' => 18usize,
            'z' => 27usize,
            _ => return Err(format!("Unexpected character '{}' in MPSZ string", ch)),
        };
        if digits.is_empty() {
            return Err(format!("Suit '{}' had no preceding digits", ch));
        }
        for &d in &digits {
            if suit_char == 'z' {
                if !(1..=7).contains(&d) {
                    return Err(format!("Invalid honor tile '{}z' (must be 1z..7z)", d));
                }
                tiles.push(Tile::normal((base + (d as usize) - 1) as u8));
            } else if d == 0 {
                tiles.push(Tile::new((base + 4) as u8, true));
            } else if (1..=9).contains(&d) {
                tiles.push(Tile::normal((base + (d as usize) - 1) as u8));
            } else {
                return Err(format!("Invalid digit '{}' for suit '{}'", d, suit_char));
            }
        }
        digits.clear();
    }

    if !digits.is_empty() {
        return Err("Trailing digits without a suit suffix (m/p/s/z)".to_string());
    }

    Ok(tiles)
}

/// Parses a single MPSZ tile string like `5m`, `0p`, `1z`.
pub fn parse_single_tile(input: &str) -> Result<Tile, String> {
    let tiles = parse_mpsz_tiles(input)?;
    if tiles.len() != 1 {
        return Err(format!("Expected exactly 1 tile, got {}", tiles.len()));
    }
    Ok(tiles[0])
}

/// Parsed representation of a custom scenario (supports MPSZ & legacy `.hmr` text imports).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomScenario {
    pub hand: Vec<Tile>,
    pub dora_indicators: Vec<Tile>,
    pub discards: Vec<Tile>,
    pub turn: u8,
}

/// Returns true if `kind` is one of the six All-Green (Ryuuiisou) tiles: `2s, 3s, 4s, 6s, 8s, 6z`.
#[inline]
pub const fn is_green_tile(kind: usize) -> bool {
    matches!(kind, 19 | 20 | 21 | 23 | 25 | TILE_GREEN)
}

/// Best-effort importer for legacy `.hmr` text files or plain MPSZ lines.
/// Accepts either:
/// - Key-value text lines (`hand=...`, `dora=...`, `discards=...`, `turn=...`)
/// - Multi-line MPSZ (line 1: hand, optional line 2: dora indicator, optional line 3: discards)
/// - Classic numeric HMR integer tokens (0..33 tile IDs separated by whitespace/commas)
pub fn parse_scenario_text(text: &str) -> Result<CustomScenario, String> {
    if text.len() > 32_768 {
        return Err("Scenario input exceeds 32 KB limit".to_string());
    }
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with("//"))
        .collect();

    if lines.is_empty() {
        return Err("Empty scenario input".to_string());
    }

    // Check key=value format
    if lines.iter().any(|l| l.contains('=')) {
        let mut hand = Vec::new();
        let mut dora = Vec::new();
        let mut discards = Vec::new();
        let mut turn: Option<u8> = None;

        for line in &lines {
            if let Some((k, v)) = line.split_once('=') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim();
                match key.as_str() {
                    "hand" | "tehai" => hand = parse_mpsz_tiles(val)?,
                    "dora" | "doraindicator" | "dora_indicator" => dora = parse_mpsz_tiles(val)?,
                    "discards" | "river" | "kawa" => discards = parse_mpsz_tiles(val)?,
                    "turn" | "junme" => {
                        let parsed = val
                            .parse::<u8>()
                            .map_err(|_| format!("Invalid turn value '{}'", val))?;
                        turn = Some(parsed.clamp(1, 24));
                    }
                    _ => {}
                }
            }
        }
        if hand.is_empty() {
            return Err("Scenario missing hand tiles".to_string());
        }
        discards.truncate(24);
        let resolved_turn = turn
            .unwrap_or((discards.len() + 1).clamp(1, 24) as u8)
            .clamp(1, 24);
        return Ok(CustomScenario {
            hand: hand.into_iter().take(14).collect(),
            dora_indicators: dora.into_iter().take(5).collect(),
            discards,
            turn: resolved_turn,
        });
    }

    // Check if pure MPSZ lines
    if lines[0]
        .chars()
        .any(|c| matches!(c.to_ascii_lowercase(), 'm' | 'p' | 's' | 'z'))
    {
        let hand: Vec<Tile> = parse_mpsz_tiles(lines[0])?.into_iter().take(14).collect();
        let dora: Vec<Tile> = if lines.len() >= 2 {
            parse_mpsz_tiles(lines[1])?.into_iter().take(5).collect()
        } else {
            Vec::new()
        };
        let discards: Vec<Tile> = if lines.len() >= 3 {
            parse_mpsz_tiles(lines[2])?.into_iter().take(24).collect()
        } else {
            Vec::new()
        };
        let turn = (discards.len() + 1).clamp(1, 24) as u8;
        return Ok(CustomScenario {
            hand,
            dora_indicators: dora,
            discards,
            turn,
        });
    }

    // Fallback: integer token IDs (0..33), parsed from comment-filtered lines
    let filtered_text = lines.join(" ");
    let nums: Result<Vec<u8>, _> = filtered_text
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .filter(|s| !s.is_empty())
        .map(|s| s.parse::<u8>())
        .collect();
    let nums =
        nums.map_err(|_| "Unrecognized scenario format (expected MPSZ or tile IDs)".to_string())?;
    if nums.len() < 13 {
        return Err("Scenario must contain at least 13 hand tiles".to_string());
    }
    for &n in &nums {
        if (n as usize) >= NUM_TILES {
            return Err(format!("Tile ID {} out of range 0..33", n));
        }
    }
    let hand: Vec<Tile> = nums[..14.min(nums.len())]
        .iter()
        .map(|&n| Tile::normal(n))
        .collect();
    let dora = if nums.len() >= 15 {
        vec![Tile::normal(nums[14])]
    } else {
        Vec::new()
    };
    let discards: Vec<Tile> = if nums.len() > 15 {
        nums[15..]
            .iter()
            .take(24)
            .map(|&n| Tile::normal(n))
            .collect()
    } else {
        Vec::new()
    };
    let turn = (discards.len() + 1).clamp(1, 24) as u8;

    Ok(CustomScenario {
        hand,
        dora_indicators: dora,
        discards,
        turn,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mpsz_roundtrip_and_red_fives() {
        let s = "123m05p789s1122z";
        let h = HandCounts::from_mpsz(s).unwrap();
        assert_eq!(h.total_tiles(), 12);
        assert_eq!(h.counts[TILE_5P], 2);
        assert_eq!(h.akadora, AKA_PIN);
        assert_eq!(h.to_mpsz(), "123m05p789s1122z");
    }

    #[test]
    fn test_dora_indicator_wrapping() {
        assert_eq!(indicator_to_dora(TILE_9M), TILE_1M);
        assert_eq!(indicator_to_dora(TILE_9P), TILE_1P);
        assert_eq!(indicator_to_dora(TILE_9S), TILE_1S);
        assert_eq!(indicator_to_dora(TILE_NORTH), TILE_EAST);
        assert_eq!(indicator_to_dora(TILE_RED), TILE_WHITE);
        for k in 0..NUM_TILES {
            assert_eq!(dora_to_indicator(indicator_to_dora(k)), k);
        }
    }

    #[test]
    fn test_u128_key_uniqueness() {
        let h1 = HandCounts::from_mpsz("123m55p789s11223z").unwrap();
        let h2 = HandCounts::from_mpsz("123m05p789s11223z").unwrap();
        assert_ne!(h1.to_u128_key(0), h2.to_u128_key(0));
        assert_ne!(h1.to_u128_key(0), h1.to_u128_key(1));
    }

    #[test]
    fn test_parse_scenario_text_formats_and_validation() {
        // Key-value format with comments
        let kv = "# header comment\nhand=123m456p789s11223z\ndora=1z\ndiscards=9m9p\nturn=5\n";
        let sc = parse_scenario_text(kv).unwrap();
        assert_eq!(sc.hand.len(), 14);
        assert_eq!(sc.dora_indicators.len(), 1);
        assert_eq!(sc.discards.len(), 2);
        assert_eq!(sc.turn, 5);

        // Integer fallback ignores comments and truncates discards to 24
        let mut ids = String::from("# integer format\n");
        for i in 0..14 {
            ids.push_str(&format!("{} ", i));
        }
        ids.push_str("27 "); // dora
        for _ in 0..30 {
            ids.push_str("0 ");
        }
        let int_sc = parse_scenario_text(&ids).unwrap();
        assert_eq!(int_sc.hand.len(), 14);
        assert_eq!(int_sc.dora_indicators[0].kind, 27);
        assert_eq!(int_sc.discards.len(), 24);

        // Out-of-range integer ID in dora/discards must error
        let bad_ids = "0 1 2 3 4 5 6 7 8 9 10 11 12 13 99";
        assert!(parse_scenario_text(bad_ids).is_err());
    }
}
