use crate::tile::{is_honor, is_terminal_or_honor, TILE_EAST, TILE_NORTH, TILE_SOUTH, TILE_WEST};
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

const fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rules {
    pub preset: RulePreset,
    pub mode: PracticeMode,
    /// 3-player Mahjong (Sanma / 三人麻雀): 108-tile wall (drops 2m-8m), 1m->9m dora wrap, Tsumo-loss payouts, 3 seats.
    #[serde(default)]
    pub sanma: bool,
    /// Enable Kita (北抜き — North wind dora extraction + dead-wall replacement draw) in 3-player mode.
    #[serde(default = "default_true")]
    pub sanma_kita: bool,
    /// Enable Closed Kan (Ankan / 暗槓 — +1 Kandora indicator + dead-wall Rinshan draw).
    #[serde(default = "default_true")]
    pub ankan: bool,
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
            sanma: false,
            sanma_kita: true,
            ankan: true,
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
            sanma: false,
            sanma_kita: true,
            ankan: true,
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
            sanma: false,
            sanma_kita: true,
            ankan: false,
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
    pub const fn kita_enabled(&self) -> bool {
        self.sanma && self.sanma_kita && self.allows_kind(TILE_NORTH)
    }

    #[inline]
    pub const fn ankan_enabled(&self) -> bool {
        self.ankan && !matches!(self.mode, PracticeMode::Kokushi)
    }

    /// Returns whether a tile kind (0..33) belongs to the active wall (honoring 3P Sanma).
    #[inline]
    pub const fn allows_kind(&self, kind: usize) -> bool {
        if !self.sanma {
            return self.mode.allows_kind(kind);
        }
        match self.mode {
            // 3P Sanma drops 2m..8m (kinds 1..=7), keeping 1m, 9m, 1p..9p, 1s..9s, 1z..7z (27 kinds = 108 tiles)
            PracticeMode::Normal => kind == 0 || (kind >= 8 && kind < 34),
            // In 3P, Chinitsu / Honitsu use Pinzu (1p..9p) since Manzu only has 1m and 9m
            PracticeMode::Chinitsu => kind >= 9 && kind < 18,
            PracticeMode::Honitsu => (kind >= 9 && kind < 18) || (kind >= 27 && kind < 34),
            PracticeMode::Kokushi => is_terminal_or_honor(kind),
        }
    }

    /// Total tiles in the active wall pool.
    #[inline]
    pub const fn wall_tile_count(&self) -> usize {
        if !self.sanma {
            return self.mode.wall_tile_count();
        }
        match self.mode {
            PracticeMode::Normal => 108,
            PracticeMode::Chinitsu => 36,
            PracticeMode::Honitsu => 64,
            PracticeMode::Kokushi => 52,
        }
    }

    /// Returns whether a red-five akadora tile exists for `kind` in the active wall.
    #[inline]
    pub const fn allows_akadora(&self, kind: usize) -> bool {
        if !self.sanma {
            return self.mode.allows_akadora(kind);
        }
        match self.mode {
            // 3P has 0p (13) and 0s (22) only (5m does not exist)
            PracticeMode::Normal => kind == 13 || kind == 22,
            PracticeMode::Chinitsu | PracticeMode::Honitsu => kind == 13,
            PracticeMode::Kokushi => false,
        }
    }

    #[inline]
    pub const fn effective_max_turns(&self) -> u8 {
        // Reserve 13 dealt tiles + 2 dora/uradora indicators (+ 4 rinshan draws when Kita is enabled)
        let reserved = if self.kita_enabled() && self.allows_kind(TILE_NORTH) {
            19
        } else {
            15
        };
        let max_possible = (self.wall_tile_count().saturating_sub(reserved)) as u8;
        if self.max_turns < max_possible {
            self.max_turns
        } else {
            max_possible
        }
    }

    /// Returns whether a tile kind is considered an isolated honor for the classic `Z` auto-discard key.
    #[inline]
    pub const fn is_honor_kind(kind: usize) -> bool {
        is_honor(kind)
    }
}
