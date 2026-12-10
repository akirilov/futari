use crate::tile::{
    is_honor, is_terminal_or_honor, TILE_EAST, TILE_NORTH, TILE_SOUTH, TILE_WEST,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RulePreset {
    /// Mahjong Soul (Jantama): 3 red fives, kiriage mangan ON, double yakuman ON, kazoe yakuman ON
    MahjongSoul,
    /// Tenhou: 3 red fives, kiriage mangan OFF, double yakuman OFF, kazoe yakuman ON
    Tenhou,
    /// Classic Hitori Mahjong Renshuki (v1.52): 0 red fives, East-East dealer, ippatsu/uradora/daburi/haitei ON
    ClassicHmr,
    /// Custom user-modified rules
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PracticeMode {
    /// All 34 tile types (136 tiles)
    Normal,
    /// Manzu only (1m..9m, 36 tiles)
    Chinitsu,
    /// Manzu + Honors (1m..9m + 1z..7z, 64 tiles)
    Honitsu,
    /// Terminals & Honors only (13 types, 52 tiles)
    Kokushi,
}

impl PracticeMode {
    /// Returns whether a tile kind (0..33) belongs to this practice mode's wall.
    #[inline]
    pub const fn allows_kind(self, kind: usize) -> bool {
        match self {
            PracticeMode::Normal => kind < 34,
            PracticeMode::Chinitsu => kind < 9,
            PracticeMode::Honitsu => kind < 9 || (kind >= 27 && kind < 34),
            PracticeMode::Kokushi => is_terminal_or_honor(kind),
        }
    }

    pub const fn wall_tile_count(self) -> usize {
        match self {
            PracticeMode::Normal => 136,
            PracticeMode::Chinitsu => 36,
            PracticeMode::Honitsu => 64,
            PracticeMode::Kokushi => 52,
        }
    }

    pub const fn max_draws(self, configured_max_turns: u8) -> u8 {
        // Reserve 13 starting tiles + at least 2 tiles (1 dora indicator + 1 uradora indicator)
        let max_possible = (self.wall_tile_count().saturating_sub(15)) as u8;
        if configured_max_turns < max_possible {
            configured_max_turns
        } else {
            max_possible
        }
    }

    pub const fn allows_akadora(self, kind: usize) -> bool {
        match self {
            PracticeMode::Normal => true,
            PracticeMode::Chinitsu | PracticeMode::Honitsu => kind == 4,
            PracticeMode::Kokushi => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Wind {
    East,
    South,
    West,
    North,
}

impl Wind {
    #[inline]
    pub const fn tile_kind(self) -> usize {
        match self {
            Wind::East => TILE_EAST,
            Wind::South => TILE_SOUTH,
            Wind::West => TILE_WEST,
            Wind::North => TILE_NORTH,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rules {
    pub preset: RulePreset,
    pub mode: PracticeMode,
    /// Maximum draws per hand (standard solo mahjong = 18)
    pub max_turns: u8,
    pub round_wind: Wind,
    pub seat_wind: Wind,
    /// 3 red fives (0m, 0p, 0s)
    pub akadora: bool,
    /// 4 han 30 fu and 3 han 60 fu round up to Mangan
    pub kiriage_mangan: bool,
    /// 13+ han counts as Kazoe Yakuman (otherwise capped at Sanbaiman)
    pub kazoe_yakuman: bool,
    /// Suuankou Tanki, 13-wait Kokushi, Junsei Chuuren, Daisuushii score 2x Yakuman
    pub double_yakuman: bool,
    /// Ippatsu (+1 han on first draw after riichi)
    pub ippatsu: bool,
    /// Double Riichi (+2 han on turn-1 riichi)
    pub double_riichi: bool,
    /// Haitei Raoyue (+1 han on final draw tsumo)
    pub haitei: bool,
    /// Uradora indicator revealed on Riichi win
    pub uradora: bool,
    /// Double-wind pair (e.g. East pair when East-East) awards 4 fu instead of 2 fu
    pub double_wind_pair_4fu: bool,
    /// Use exact without-replacement draw probability at Tenpai (true = exact, false = constant wall)
    pub tenpai_exact_without_replacement: bool,
}

impl Default for Rules {
    fn default() -> Self {
        Self::mahjong_soul()
    }
}

impl Rules {
    /// Mahjong Soul (Jantama) solo preset — Futari default
    pub const fn mahjong_soul() -> Self {
        Self {
            preset: RulePreset::MahjongSoul,
            mode: PracticeMode::Normal,
            max_turns: 18,
            round_wind: Wind::East,
            seat_wind: Wind::East,
            akadora: true,
            kiriage_mangan: true,
            kazoe_yakuman: true,
            double_yakuman: true,
            ippatsu: true,
            double_riichi: true,
            haitei: true,
            uradora: true,
            double_wind_pair_4fu: true,
            tenpai_exact_without_replacement: true,
        }
    }

    /// Tenhou solo preset
    pub const fn tenhou() -> Self {
        Self {
            preset: RulePreset::Tenhou,
            mode: PracticeMode::Normal,
            max_turns: 18,
            round_wind: Wind::East,
            seat_wind: Wind::East,
            akadora: true,
            kiriage_mangan: false,
            kazoe_yakuman: true,
            double_yakuman: false,
            ippatsu: true,
            double_riichi: true,
            haitei: true,
            uradora: true,
            double_wind_pair_4fu: true,
            tenpai_exact_without_replacement: true,
        }
    }

    /// Classic Hitori Mahjong Renshuki (v1.52) parity preset
    pub const fn classic_hmr() -> Self {
        Self {
            preset: RulePreset::ClassicHmr,
            mode: PracticeMode::Normal,
            max_turns: 18,
            round_wind: Wind::East,
            seat_wind: Wind::East,
            akadora: false,
            kiriage_mangan: false,
            kazoe_yakuman: true,
            double_yakuman: false,
            ippatsu: true,
            double_riichi: true,
            haitei: true,
            uradora: true,
            double_wind_pair_4fu: false,
            tenpai_exact_without_replacement: true,
        }
    }

    pub const fn from_preset(preset: RulePreset) -> Self {
        match preset {
            RulePreset::MahjongSoul => Self::mahjong_soul(),
            RulePreset::Tenhou => Self::tenhou(),
            RulePreset::ClassicHmr => Self::classic_hmr(),
            RulePreset::Custom => Self::mahjong_soul(),
        }
    }

    #[inline]
    pub const fn is_dealer(&self) -> bool {
        matches!(self.seat_wind, Wind::East)
    }

    #[inline]
    pub const fn effective_max_turns(&self) -> u8 {
        self.mode.max_draws(self.max_turns)
    }

    /// Returns whether a tile kind is considered an isolated honor for the classic `Z` auto-discard key.
    #[inline]
    pub const fn is_honor_kind(kind: usize) -> bool {
        is_honor(kind)
    }
}
