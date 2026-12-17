//! Canonical MJAI event log model, multi-format importers (MJAI JSONL, Tenhou JSON
//! `tenhou.net/6` / Mahjong Soul converter exports, and Tenhou `.mjlog` XML), deterministic
//! turn-by-turn replay into [`RoundState`] snapshots, and what-if branching / rollouts.
//!
//! Safety & compliance invariants:
//! - Strictly client-side log viewing & replay of user-supplied files (zero network access).
//! - Input size is bounded (`MAX_LOG_INPUT_BYTES = 8 MiB`) and all parsers are pure panic-free
//!   Rust with zero external XML dependencies.
//! - Reconstructed [`Wall136`] instances strictly conserve all 136 physical tiles (`4` per kind,
//!   exact akadora provenance) so replayed and branched rounds satisfy every `game4p` invariant.

use crate::bot::{make_bot, play_round_to_completion, BotConfig, BotKind, BotPolicy};
use crate::game4p::{
    CallAction, RoundOutcome, RoundPhase, RoundState, TurnAction, Wall136, DEAD_WALL_SIZE,
    STARTING_SCORE_4P, WALL_SIZE_3P, WALL_SIZE_4P,
};
use crate::meld::{CallFrom, CalledMeld};
use crate::rules::{Rules, Wind};
use crate::tile::{Tile, NUM_TILES, TILE_5M, TILE_5P, TILE_5S, TILE_NORTH};
use rand::rngs::SmallRng;
use rand::seq::SliceRandom;
use rand::SeedableRng;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Maximum accepted raw log payload size (8 MiB) to guard against abusive browser uploads.
pub const MAX_LOG_INPUT_BYTES: usize = 8 * 1024 * 1024;

/// Detected input log format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogFormat {
    MjaiJsonl,
    TenhouJson,
    TenhouMjlogXml,
    FutariRecorded,
}

fn deserialize_scores_3_or_4<'de, D>(deserializer: D) -> Result<[i32; 4], D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = Vec::<i32>::deserialize(deserializer)?;
    if v.len() != 3 && v.len() != 4 {
        return Err(serde::de::Error::invalid_length(v.len(), &"3 or 4 scores"));
    }
    let mut out = [0i32; 4];
    for (i, sc) in v.into_iter().enumerate() {
        out[i] = sc;
    }
    Ok(out)
}

fn deserialize_tehais_3_or_4<'de, D>(deserializer: D) -> Result<[Vec<String>; 4], D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v = Vec::<Vec<String>>::deserialize(deserializer)?;
    if v.len() != 3 && v.len() != 4 {
        return Err(serde::de::Error::invalid_length(v.len(), &"3 or 4 hands"));
    }
    let mut out: [Vec<String>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for (i, h) in v.into_iter().enumerate() {
        out[i] = h;
    }
    Ok(out)
}

/// Canonical MJAI event vocabulary (1:1 compatible with Mortal / Akochan / Mahjong Soul MJAI).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MjaiEvent {
    StartGame {
        #[serde(default)]
        names: Vec<String>,
    },
    StartKyoku {
        bakaze: String,
        dora_marker: String,
        kyoku: u8,
        honba: u8,
        kyotaku: u8,
        oya: u8,
        #[serde(deserialize_with = "deserialize_scores_3_or_4")]
        scores: [i32; 4],
        #[serde(deserialize_with = "deserialize_tehais_3_or_4")]
        tehais: [Vec<String>; 4],
    },
    Tsumo {
        actor: u8,
        pai: String,
    },
    Dahai {
        actor: u8,
        pai: String,
        #[serde(default)]
        tsumogiri: bool,
    },
    Chi {
        actor: u8,
        target: u8,
        pai: String,
        consumed: [String; 2],
    },
    Pon {
        actor: u8,
        target: u8,
        pai: String,
        consumed: [String; 2],
    },
    Daiminkan {
        actor: u8,
        target: u8,
        pai: String,
        consumed: [String; 3],
    },
    Ankan {
        actor: u8,
        consumed: [String; 4],
    },
    Kakan {
        actor: u8,
        pai: String,
        consumed: [String; 3],
    },
    /// 3-player Sanma North (Kita / Nukidora) extraction.
    Nukidora {
        actor: u8,
        #[serde(default)]
        pai: Option<String>,
    },
    Dora {
        dora_marker: String,
    },
    Reach {
        actor: u8,
    },
    ReachAccepted {
        actor: u8,
    },
    Hora {
        actor: u8,
        target: u8,
        #[serde(default)]
        deltas: Option<[i32; 4]>,
        #[serde(default)]
        ura_markers: Vec<String>,
    },
    Ryukyoku {
        #[serde(default)]
        deltas: Option<[i32; 4]>,
        #[serde(default)]
        reason: Option<String>,
    },
    EndKyoku,
    EndGame,
}

/// A single parsed round (kyoku) ready for replay, analysis, or branching.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedKyoku {
    pub index: usize,
    pub round_wind: Wind,
    /// 1-based kyoku number (`1..=4`).
    pub kyoku_number: u8,
    pub dealer: u8,
    pub honba: u8,
    pub kyotaku: u8,
    pub start_scores: [i32; 4],
    pub end_scores: [i32; 4],
    pub dora_markers: Vec<Tile>,
    pub events: Vec<MjaiEvent>,
}

/// Full parsed multi-round game log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedGameLog {
    pub format: LogFormat,
    pub player_names: [String; 4],
    pub rules: Rules,
    pub kyokus: Vec<ParsedKyoku>,
}

/// Whether a replayed snapshot represents a player's turn decision or a call reaction window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SnapshotKind {
    TurnDecision,
    CallWindow { discarder: u8, tile: Tile },
}

/// Exact reconstructed `RoundState` at a single decision point in a replayed kyoku.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnSnapshot {
    pub turn_index: usize,
    pub actor: u8,
    pub kind: SnapshotKind,
    pub actual_action_label: String,
    pub actual_tile: Option<Tile>,
    pub round_state: RoundState,
}

/// Aggregate empirical comparison report from N Monte Carlo rollouts starting from a [`TurnSnapshot`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BranchRolloutReport {
    pub trials: u32,
    pub actor: u8,
    pub start_score: i32,
    pub avg_end_score: f64,
    pub avg_point_delta: f64,
    pub win_rate: f64,
    pub deal_in_rate: f64,
    pub draw_rate: f64,
    pub other_win_rate: f64,
    pub avg_win_score: f64,
}

// ============================================================================
// Tile codecs (MJAI string <-> Tile, Tenhou JSON int <-> Tile, Tenhou 136-id <-> Tile)
// ============================================================================

/// Formats a [`Tile`] in canonical MJAI notation (`"1m".."9m"`, `"5mr"`, `"E"`, `"S"`, `"W"`, `"N"`, `"P"`, `"F"`, `"C"`).
pub fn tile_to_mjai(tile: Tile) -> String {
    let k = tile.kind as usize;
    if k < 9 {
        if tile.is_red && k == TILE_5M {
            "5mr".to_string()
        } else {
            format!("{}m", k + 1)
        }
    } else if k < 18 {
        if tile.is_red && k == TILE_5P {
            "5pr".to_string()
        } else {
            format!("{}p", k - 9 + 1)
        }
    } else if k < 27 {
        if tile.is_red && k == TILE_5S {
            "5sr".to_string()
        } else {
            format!("{}s", k - 18 + 1)
        }
    } else {
        match k {
            27 => "E",
            28 => "S",
            29 => "W",
            30 => "N",
            31 => "P",
            32 => "F",
            33 => "C",
            _ => "?",
        }
        .to_string()
    }
}

/// Parses canonical MJAI tile notation (also accepting `"0m"/"0p"/"0s"` and `"1z".."7z"`).
pub fn mjai_to_tile(s: &str) -> Result<Tile, String> {
    let t = s.trim();
    match t {
        "E" | "1z" => return Ok(Tile::normal(27)),
        "S" | "2z" => return Ok(Tile::normal(28)),
        "W" | "3z" => return Ok(Tile::normal(29)),
        "N" | "4z" => return Ok(Tile::normal(30)),
        "P" | "5z" => return Ok(Tile::normal(31)),
        "F" | "6z" => return Ok(Tile::normal(32)),
        "C" | "7z" => return Ok(Tile::normal(33)),
        "5mr" | "0m" => return Ok(Tile::new(TILE_5M as u8, true)),
        "5pr" | "0p" => return Ok(Tile::new(TILE_5P as u8, true)),
        "5sr" | "0s" => return Ok(Tile::new(TILE_5S as u8, true)),
        _ => {}
    }
    let bytes = t.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_digit() {
        let digit = bytes[0] - b'0';
        if (1..=9).contains(&digit) {
            let base = match bytes[1] {
                b'm' => 0u8,
                b'p' => 9u8,
                b's' => 18u8,
                _ => return Err(format!("Unknown MJAI tile '{t}'")),
            };
            return Ok(Tile::normal(base + digit - 1));
        }
    }
    Err(format!("Unknown MJAI tile '{t}'"))
}

/// Converts a Tenhou JSON integer code (`11..=47`, `51/52/53`) to [`Tile`].
pub fn tenhou_json_code_to_tile(code: u32) -> Result<Tile, String> {
    match code {
        11..=19 => Ok(Tile::normal((code - 11) as u8)),
        21..=29 => Ok(Tile::normal((9 + code - 21) as u8)),
        31..=39 => Ok(Tile::normal((18 + code - 31) as u8)),
        41..=47 => Ok(Tile::normal((27 + code - 41) as u8)),
        51 => Ok(Tile::new(TILE_5M as u8, true)),
        52 => Ok(Tile::new(TILE_5P as u8, true)),
        53 => Ok(Tile::new(TILE_5S as u8, true)),
        _ => Err(format!("Invalid Tenhou JSON tile code {code}")),
    }
}

/// Converts a Tenhou `.mjlog` 136-tile ID (`0..=135`) to [`Tile`].
pub fn tenhou_136_to_tile(id: u16, akadora: bool) -> Result<Tile, String> {
    if id >= 136 {
        return Err(format!("Invalid Tenhou 136-tile id {id}"));
    }
    let kind = (id / 4) as u8;
    let is_red = akadora && matches!(id, 16 | 52 | 88);
    Ok(Tile::new(kind, is_red))
}

fn wind_to_mjai(w: Wind) -> &'static str {
    match w {
        Wind::East => "E",
        Wind::South => "S",
        Wind::West => "W",
        Wind::North => "N",
    }
}

fn mjai_to_wind(s: &str) -> Wind {
    match s.trim() {
        "S" | "South" | "2z" => Wind::South,
        "W" | "West" | "3z" => Wind::West,
        "N" | "North" | "4z" => Wind::North,
        _ => Wind::East,
    }
}

// ============================================================================
// Auto-detecting multi-format parser
// ============================================================================

/// Auto-detects format (MJAI JSONL, Tenhou JSON `tenhou.net/6`, or Tenhou `.mjlog` XML)
/// and parses `raw` into a canonical [`ParsedGameLog`].
pub fn parse_game_log(raw: &str) -> Result<ParsedGameLog, String> {
    if raw.len() > MAX_LOG_INPUT_BYTES {
        return Err(format!(
            "Log input exceeds maximum allowed size ({} bytes)",
            MAX_LOG_INPUT_BYTES
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty log input".to_string());
    }
    if trimmed.starts_with('<') {
        return parse_tenhou_mjlog_xml(trimmed);
    }
    // Try single JSON object (Tenhou JSON or JSON array of MJAI events)
    if trimmed.starts_with('{') {
        // Peek whether it's a single Tenhou JSON log object (`"log": [...]`) vs MJAI JSONL lines
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.get("log").is_some() {
                return parse_tenhou_json_value(&val);
            }
            if val.get("type").is_some() {
                return parse_mjai_jsonl(trimmed);
            }
        }
        // Multiple lines -> MJAI JSONL
        return parse_mjai_jsonl(trimmed);
    }
    if trimmed.starts_with('[') {
        let events: Vec<MjaiEvent> =
            serde_json::from_str(trimmed).map_err(|e| format!("Invalid MJAI JSON array: {e}"))?;
        return build_game_log_from_mjai_events(
            LogFormat::MjaiJsonl,
            Rules::mahjong_soul(),
            events,
        );
    }
    Err(
        "Unrecognized log format (expected MJAI JSONL, Tenhou JSON, or Tenhou .mjlog XML)"
            .to_string(),
    )
}

/// Parses MJAI JSONL (one JSON event per non-empty line) into a [`ParsedGameLog`].
pub fn parse_mjai_jsonl(raw: &str) -> Result<ParsedGameLog, String> {
    if raw.len() > MAX_LOG_INPUT_BYTES {
        return Err("Log input exceeds maximum size".to_string());
    }
    let mut events = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        let ev: MjaiEvent = serde_json::from_str(l)
            .map_err(|e| format!("Invalid MJAI event on line {}: {e}", idx + 1))?;
        events.push(ev);
    }
    if events.is_empty() {
        return Err("No MJAI events found".to_string());
    }
    build_game_log_from_mjai_events(LogFormat::MjaiJsonl, Rules::mahjong_soul(), events)
}

/// Serializes a list of [`MjaiEvent`]s to standard MJAI JSONL (one JSON object per line).
pub fn serialize_mjai_jsonl(events: &[MjaiEvent]) -> Result<String, String> {
    let mut out = String::new();
    for ev in events {
        let line = serde_json::to_string(ev).map_err(|e| format!("MJAI serialize error: {e}"))?;
        out.push_str(&line);
        out.push('\n');
    }
    Ok(out)
}

fn build_game_log_from_mjai_events(
    format: LogFormat,
    mut rules: Rules,
    events: Vec<MjaiEvent>,
) -> Result<ParsedGameLog, String> {
    let mut player_names = [
        "East".to_string(),
        "South".to_string(),
        "West".to_string(),
        "North".to_string(),
    ];
    let mut detected_sanma = rules.sanma;
    for ev in &events {
        match ev {
            MjaiEvent::StartKyoku { tehais, .. } if tehais[3].is_empty() => {
                detected_sanma = true;
            }
            MjaiEvent::Nukidora { .. } => {
                detected_sanma = true;
            }
            _ => {}
        }
    }
    if detected_sanma {
        rules.sanma = true;
        rules.sanma_kita = true;
    }
    let mut kyokus: Vec<ParsedKyoku> = Vec::new();
    let mut cur_events: Vec<MjaiEvent> = Vec::new();
    struct KyokuMeta {
        round_wind: Wind,
        kyoku_number: u8,
        dealer: u8,
        honba: u8,
        kyotaku: u8,
        start_scores: [i32; 4],
        dora_markers: Vec<Tile>,
    }

    let mut cur_meta: Option<KyokuMeta> = None;
    let mut cur_deltas: [i32; 4] = [0; 4];

    for ev in events {
        match &ev {
            MjaiEvent::StartGame { names } => {
                for (i, n) in names.iter().take(4).enumerate() {
                    if !n.trim().is_empty() {
                        player_names[i] = n.clone();
                    }
                }
            }
            MjaiEvent::StartKyoku {
                bakaze,
                dora_marker,
                kyoku,
                honba,
                kyotaku,
                oya,
                scores,
                ..
            } => {
                // Flush previous kyoku if EndKyoku was omitted
                if let Some(m) = cur_meta.take() {
                    let mut end_sc = m.start_scores;
                    for i in 0..4 {
                        end_sc[i] += cur_deltas[i];
                    }
                    kyokus.push(ParsedKyoku {
                        index: kyokus.len(),
                        round_wind: m.round_wind,
                        kyoku_number: m.kyoku_number,
                        dealer: m.dealer,
                        honba: m.honba,
                        kyotaku: m.kyotaku,
                        start_scores: m.start_scores,
                        end_scores: end_sc,
                        dora_markers: m.dora_markers,
                        events: std::mem::take(&mut cur_events),
                    });
                }
                cur_deltas = [0; 4];
                let dm = mjai_to_tile(dora_marker)?;
                cur_meta = Some(KyokuMeta {
                    round_wind: mjai_to_wind(bakaze),
                    kyoku_number: *kyoku,
                    dealer: *oya % 4,
                    honba: *honba,
                    kyotaku: *kyotaku,
                    start_scores: *scores,
                    dora_markers: vec![dm],
                });
                cur_events.push(ev);
            }
            MjaiEvent::Dora { dora_marker } => {
                if let Some(ref mut m) = cur_meta {
                    if let Ok(t) = mjai_to_tile(dora_marker) {
                        m.dora_markers.push(t);
                    }
                }
                cur_events.push(ev);
            }
            MjaiEvent::ReachAccepted { actor } => {
                let a = (*actor as usize).min(3);
                cur_deltas[a] -= 1_000;
                cur_events.push(ev);
            }
            MjaiEvent::Hora { deltas, .. } | MjaiEvent::Ryukyoku { deltas, .. } => {
                if let Some(ds) = deltas {
                    for i in 0..4 {
                        cur_deltas[i] += ds[i];
                    }
                }
                cur_events.push(ev);
            }
            MjaiEvent::EndKyoku => {
                cur_events.push(ev);
                if let Some(m) = cur_meta.take() {
                    let mut end_sc = m.start_scores;
                    for i in 0..4 {
                        end_sc[i] += cur_deltas[i];
                    }
                    kyokus.push(ParsedKyoku {
                        index: kyokus.len(),
                        round_wind: m.round_wind,
                        kyoku_number: m.kyoku_number,
                        dealer: m.dealer,
                        honba: m.honba,
                        kyotaku: m.kyotaku,
                        start_scores: m.start_scores,
                        end_scores: end_sc,
                        dora_markers: m.dora_markers,
                        events: std::mem::take(&mut cur_events),
                    });
                }
                cur_deltas = [0; 4];
            }
            _ => {
                if cur_meta.is_some() {
                    cur_events.push(ev);
                }
            }
        }
    }

    if let Some(m) = cur_meta.take() {
        let mut end_sc = m.start_scores;
        for i in 0..4 {
            end_sc[i] += cur_deltas[i];
        }
        kyokus.push(ParsedKyoku {
            index: kyokus.len(),
            round_wind: m.round_wind,
            kyoku_number: m.kyoku_number,
            dealer: m.dealer,
            honba: m.honba,
            kyotaku: m.kyotaku,
            start_scores: m.start_scores,
            end_scores: end_sc,
            dora_markers: m.dora_markers,
            events: cur_events,
        });
    }

    if kyokus.is_empty() {
        return Err("Log contained no valid kyoku rounds".to_string());
    }

    Ok(ParsedGameLog {
        format,
        player_names,
        rules,
        kyokus,
    })
}

// ============================================================================
// Tenhou JSON (`tenhou.net/6` / Mahjong Soul converter) importer
// ============================================================================

/// Parses Tenhou JSON (`tenhou.net/6`) format into canonical [`ParsedGameLog`].
pub fn parse_tenhou_json(raw: &str) -> Result<ParsedGameLog, String> {
    if raw.len() > MAX_LOG_INPUT_BYTES {
        return Err("Tenhou JSON input exceeds maximum size".to_string());
    }
    let val: Value = serde_json::from_str(raw).map_err(|e| format!("Invalid Tenhou JSON: {e}"))?;
    parse_tenhou_json_value(&val)
}

#[derive(Debug, Clone)]
enum TenhouDrawEntry {
    Draw(Tile),
    Chi {
        called: Tile,
        consumed: [Tile; 2],
    },
    Pon {
        called: Tile,
        consumed: [Tile; 2],
        from: CallFrom,
    },
    Daiminkan {
        called: Tile,
        consumed: [Tile; 3],
        from: CallFrom,
    },
}

#[derive(Debug, Clone)]
enum TenhouDiscardEntry {
    Discard { tile: Option<Tile>, riichi: bool },
    Ankan { tiles: [Tile; 4] },
    Kakan { added: Tile, consumed: [Tile; 3] },
}

fn parse_tenhou_draw_entry(v: &Value) -> Result<TenhouDrawEntry, String> {
    if let Some(n) = v.as_u64() {
        return Ok(TenhouDrawEntry::Draw(tenhou_json_code_to_tile(n as u32)?));
    }
    let s = v
        .as_str()
        .ok_or_else(|| format!("Unexpected Tenhou draw entry: {v}"))?;
    if let Some(rest) = s.strip_prefix('c') {
        let tiles = parse_2digit_tenhou_tiles(rest)?;
        if tiles.len() != 3 {
            return Err(format!("Invalid Tenhou Chi call '{s}'"));
        }
        return Ok(TenhouDrawEntry::Chi {
            called: tiles[0],
            consumed: [tiles[1], tiles[2]],
        });
    }
    if let Some(pos) = s.find('p') {
        let (left, right) = s.split_at(pos);
        let right = &right[1..];
        let l_tiles = parse_2digit_tenhou_tiles(left)?;
        let r_tiles = parse_2digit_tenhou_tiles(right)?;
        let all: Vec<Tile> = l_tiles.iter().chain(r_tiles.iter()).copied().collect();
        if all.len() != 3 || r_tiles.is_empty() {
            return Err(format!("Invalid Tenhou Pon call '{s}'"));
        }
        let from = match l_tiles.len() {
            0 => CallFrom::Kamicha,
            1 => CallFrom::Toimen,
            _ => CallFrom::Shimocha,
        };
        let called = r_tiles[0];
        let mut consumed_vec = Vec::with_capacity(2);
        consumed_vec.extend_from_slice(&l_tiles);
        consumed_vec.extend_from_slice(&r_tiles[1..]);
        if consumed_vec.len() != 2 {
            return Err(format!("Invalid Tenhou Pon consumed tiles '{s}'"));
        }
        return Ok(TenhouDrawEntry::Pon {
            called,
            consumed: [consumed_vec[0], consumed_vec[1]],
            from,
        });
    }
    if let Some(pos) = s.find('m') {
        let (left, right) = s.split_at(pos);
        let right = &right[1..];
        let l_tiles = parse_2digit_tenhou_tiles(left)?;
        let r_tiles = parse_2digit_tenhou_tiles(right)?;
        if l_tiles.len() + r_tiles.len() != 4 || r_tiles.is_empty() {
            return Err(format!("Invalid Tenhou Daiminkan call '{s}'"));
        }
        let from = match l_tiles.len() {
            0 => CallFrom::Kamicha,
            1 => CallFrom::Toimen,
            _ => CallFrom::Shimocha,
        };
        let called = r_tiles[0];
        let mut consumed_vec = Vec::with_capacity(3);
        consumed_vec.extend_from_slice(&l_tiles);
        consumed_vec.extend_from_slice(&r_tiles[1..]);
        if consumed_vec.len() != 3 {
            return Err(format!("Invalid Tenhou Daiminkan consumed tiles '{s}'"));
        }
        return Ok(TenhouDrawEntry::Daiminkan {
            called,
            consumed: [consumed_vec[0], consumed_vec[1], consumed_vec[2]],
            from,
        });
    }
    Err(format!("Unsupported Tenhou draw call string '{s}'"))
}

fn parse_tenhou_discard_entry(v: &Value) -> Result<TenhouDiscardEntry, String> {
    if let Some(n) = v.as_u64() {
        if n == 60 {
            return Ok(TenhouDiscardEntry::Discard {
                tile: None,
                riichi: false,
            });
        }
        return Ok(TenhouDiscardEntry::Discard {
            tile: Some(tenhou_json_code_to_tile(n as u32)?),
            riichi: false,
        });
    }
    let s = v
        .as_str()
        .ok_or_else(|| format!("Unexpected Tenhou discard entry: {v}"))?;
    if let Some(rest) = s.strip_prefix('r') {
        let code: u32 = rest
            .parse()
            .map_err(|_| format!("Invalid Tenhou Riichi discard '{s}'"))?;
        if code == 60 {
            return Ok(TenhouDiscardEntry::Discard {
                tile: None,
                riichi: true,
            });
        }
        return Ok(TenhouDiscardEntry::Discard {
            tile: Some(tenhou_json_code_to_tile(code)?),
            riichi: true,
        });
    }
    if let Some(pos) = s.find('a') {
        let (left, right) = s.split_at(pos);
        let right = &right[1..];
        let mut tiles = parse_2digit_tenhou_tiles(left)?;
        tiles.extend(parse_2digit_tenhou_tiles(right)?);
        if tiles.len() != 4 {
            return Err(format!("Invalid Tenhou Ankan '{s}'"));
        }
        return Ok(TenhouDiscardEntry::Ankan {
            tiles: [tiles[0], tiles[1], tiles[2], tiles[3]],
        });
    }
    if let Some(pos) = s.find('k') {
        let (left, right) = s.split_at(pos);
        let right = &right[1..];
        let l_tiles = parse_2digit_tenhou_tiles(left)?;
        let r_tiles = parse_2digit_tenhou_tiles(right)?;
        if l_tiles.len() + r_tiles.len() != 4 || r_tiles.is_empty() {
            return Err(format!("Invalid Tenhou Kakan '{s}'"));
        }
        let added = r_tiles[0];
        let mut consumed = Vec::with_capacity(3);
        consumed.extend_from_slice(&l_tiles);
        consumed.extend_from_slice(&r_tiles[1..]);
        if consumed.len() != 3 {
            return Err(format!("Invalid Tenhou Kakan consumed '{s}'"));
        }
        return Ok(TenhouDiscardEntry::Kakan {
            added,
            consumed: [consumed[0], consumed[1], consumed[2]],
        });
    }
    Err(format!("Unsupported Tenhou discard string '{s}'"))
}

fn parse_2digit_tenhou_tiles(s: &str) -> Result<Vec<Tile>, String> {
    if !s.len().is_multiple_of(2) {
        return Err(format!(
            "Expected even-length Tenhou tile digits, got '{s}'"
        ));
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for &[d0, d1] in bytes.as_chunks::<2>().0 {
        if !d0.is_ascii_digit() || !d1.is_ascii_digit() {
            return Err(format!("Non-digit Tenhou tile code in '{s}'"));
        }
        let code = ((d0 - b'0') as u32) * 10 + ((d1 - b'0') as u32);
        out.push(tenhou_json_code_to_tile(code)?);
    }
    Ok(out)
}

fn parse_tenhou_json_value(val: &Value) -> Result<ParsedGameLog, String> {
    let mut player_names = [
        "East".to_string(),
        "South".to_string(),
        "West".to_string(),
        "North".to_string(),
    ];
    if let Some(arr) = val.get("name").and_then(|v| v.as_array()) {
        for (i, n) in arr.iter().take(4).enumerate() {
            if let Some(s) = n.as_str() {
                if !s.trim().is_empty() {
                    player_names[i] = s.to_string();
                }
            }
        }
    }

    let mut rules = Rules::mahjong_soul();
    if let Some(rule_obj) = val.get("rule").and_then(|v| v.as_object()) {
        if let Some(aka) = rule_obj.get("aka").and_then(|v| v.as_u64()) {
            rules.akadora = aka > 0;
        }
        if let Some(disp) = rule_obj.get("disp").and_then(|v| v.as_str()) {
            if disp.contains("喰断無") {
                rules.kuitan = false;
            }
        }
    }

    let log_arr = val
        .get("log")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Tenhou JSON missing 'log' array".to_string())?;

    let mut all_events = vec![MjaiEvent::StartGame {
        names: player_names.to_vec(),
    }];

    for (round_idx, entry) in log_arr.iter().enumerate() {
        let arr = entry
            .as_array()
            .ok_or_else(|| format!("Tenhou JSON round {round_idx} is not an array"))?;
        if arr.len() < 17 {
            return Err(format!(
                "Tenhou JSON round {round_idx} expected 17 elements, got {}",
                arr.len()
            ));
        }

        // [kyoku_idx, honba, kyotaku]
        let round_info = arr[0]
            .as_array()
            .ok_or_else(|| "Invalid round_info".to_string())?;
        let kyoku_idx = round_info.first().and_then(|v| v.as_u64()).unwrap_or(0) as u8;
        let honba = round_info.get(1).and_then(|v| v.as_u64()).unwrap_or(0) as u8;
        let kyotaku = round_info.get(2).and_then(|v| v.as_u64()).unwrap_or(0) as u8;
        let round_wind = match kyoku_idx / 4 {
            0 => Wind::East,
            1 => Wind::South,
            2 => Wind::West,
            _ => Wind::North,
        };
        let oya = kyoku_idx % 4;
        let kyoku_num = oya + 1;

        let scores_arr = arr[1]
            .as_array()
            .ok_or_else(|| "Invalid scores array".to_string())?;
        let mut start_scores = [STARTING_SCORE_4P; 4];
        for (i, v) in scores_arr.iter().take(4).enumerate() {
            start_scores[i] = v.as_i64().unwrap_or(STARTING_SCORE_4P as i64) as i32;
        }

        let mut dora_markers = Vec::new();
        if let Some(d_arr) = arr[2].as_array() {
            for dv in d_arr {
                if let Some(code) = dv.as_u64() {
                    dora_markers.push(tenhou_json_code_to_tile(code as u32)?);
                }
            }
        }
        if dora_markers.is_empty() {
            return Err(format!(
                "Tenhou JSON round {round_idx} missing dora indicator"
            ));
        }

        let mut ura_markers = Vec::new();
        if let Some(u_arr) = arr[3].as_array() {
            for uv in u_arr {
                if let Some(code) = uv.as_u64() {
                    ura_markers.push(tile_to_mjai(tenhou_json_code_to_tile(code as u32)?));
                }
            }
        }

        let mut tehais: [Vec<String>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        let mut draws: [Vec<TenhouDrawEntry>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        let mut discards: [Vec<TenhouDiscardEntry>; 4] =
            [Vec::new(), Vec::new(), Vec::new(), Vec::new()];

        for s in 0..4usize {
            let h_arr = arr[4 + s * 3]
                .as_array()
                .ok_or_else(|| format!("Invalid hand array for seat {s}"))?;
            for hv in h_arr {
                let code = hv
                    .as_u64()
                    .ok_or_else(|| format!("Non-int tile in seat {s} hand"))?;
                tehais[s].push(tile_to_mjai(tenhou_json_code_to_tile(code as u32)?));
            }
            let d_arr = arr[5 + s * 3]
                .as_array()
                .ok_or_else(|| format!("Invalid draws array for seat {s}"))?;
            for dv in d_arr {
                draws[s].push(parse_tenhou_draw_entry(dv)?);
            }
            let g_arr = arr[6 + s * 3]
                .as_array()
                .ok_or_else(|| format!("Invalid discards array for seat {s}"))?;
            for gv in g_arr {
                discards[s].push(parse_tenhou_discard_entry(gv)?);
            }
        }

        all_events.push(MjaiEvent::StartKyoku {
            bakaze: wind_to_mjai(round_wind).to_string(),
            dora_marker: tile_to_mjai(dora_markers[0]),
            kyoku: kyoku_num,
            honba,
            kyotaku,
            oya,
            scores: start_scores,
            tehais,
        });

        // Interleave per-seat streams into exact chronological MJAI events
        let mut draw_idx = [0usize; 4];
        let mut disc_idx = [0usize; 4];
        let mut last_draw: [Option<Tile>; 4] = [None; 4];
        let mut dora_emitted = 1usize;
        let mut pending_kandora = 0usize;
        let mut actor = oya as usize;
        let mut skip_draw = false;
        let mut last_discarder = oya as usize;

        for _ in 0..400 {
            if !skip_draw {
                let Some(d_entry) = draws[actor].get(draw_idx[actor]).cloned() else {
                    break;
                };
                draw_idx[actor] += 1;
                match d_entry {
                    TenhouDrawEntry::Draw(t) => {
                        last_draw[actor] = Some(t);
                        all_events.push(MjaiEvent::Tsumo {
                            actor: actor as u8,
                            pai: tile_to_mjai(t),
                        });
                    }
                    _ => break,
                }
            }
            skip_draw = false;

            let Some(g_entry) = discards[actor].get(disc_idx[actor]).cloned() else {
                break;
            };
            disc_idx[actor] += 1;

            match g_entry {
                TenhouDiscardEntry::Ankan { tiles } => {
                    all_events.push(MjaiEvent::Ankan {
                        actor: actor as u8,
                        consumed: [
                            tile_to_mjai(tiles[0]),
                            tile_to_mjai(tiles[1]),
                            tile_to_mjai(tiles[2]),
                            tile_to_mjai(tiles[3]),
                        ],
                    });
                    if dora_emitted < dora_markers.len() {
                        all_events.push(MjaiEvent::Dora {
                            dora_marker: tile_to_mjai(dora_markers[dora_emitted]),
                        });
                        dora_emitted += 1;
                    }
                    // Same actor immediately takes Rinshan draw next
                    continue;
                }
                TenhouDiscardEntry::Kakan { added, consumed } => {
                    all_events.push(MjaiEvent::Kakan {
                        actor: actor as u8,
                        pai: tile_to_mjai(added),
                        consumed: [
                            tile_to_mjai(consumed[0]),
                            tile_to_mjai(consumed[1]),
                            tile_to_mjai(consumed[2]),
                        ],
                    });
                    pending_kandora += 1;
                    // Same actor immediately takes Rinshan draw next
                    continue;
                }
                TenhouDiscardEntry::Discard { tile, riichi } => {
                    let (actual_tile, tsumogiri) = match tile {
                        Some(t) => (t, false),
                        None => (last_draw[actor].unwrap_or(Tile::normal(0)), true),
                    };
                    if riichi {
                        all_events.push(MjaiEvent::Reach { actor: actor as u8 });
                    }
                    all_events.push(MjaiEvent::Dahai {
                        actor: actor as u8,
                        pai: tile_to_mjai(actual_tile),
                        tsumogiri,
                    });
                    last_discarder = actor;
                    last_draw[actor] = None;

                    // Check if any non-discarding seat has a pending Chi/Pon/Daiminkan on `actual_tile`
                    let mut claimed_by: Option<(usize, TenhouDrawEntry)> = None;
                    // Priority 1: Pon / Daiminkan from any other seat matching `from`
                    for offset in 1..4usize {
                        let s = (actor + offset) % 4;
                        if let Some(entry) = draws[s].get(draw_idx[s]) {
                            let expected_from =
                                CallFrom::from_relative_4p(((actor + 4 - s) % 4) as u8);
                            match entry {
                                TenhouDrawEntry::Pon { called, from, .. }
                                | TenhouDrawEntry::Daiminkan { called, from, .. }
                                    if *called == actual_tile && *from == expected_from =>
                                {
                                    claimed_by = Some((s, entry.clone()));
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                    // Priority 2: Chi from Shimocha `(actor + 1) % 4`
                    if claimed_by.is_none() {
                        let shimo = (actor + 1) % 4;
                        if let Some(entry @ TenhouDrawEntry::Chi { called, .. }) =
                            draws[shimo].get(draw_idx[shimo])
                        {
                            if *called == actual_tile {
                                claimed_by = Some((shimo, entry.clone()));
                            }
                        }
                    }

                    // Check if any further play occurs after this discard (if not, discard may have been Ron'd)
                    let next_seat = (actor + 1) % 4;
                    let more_play =
                        claimed_by.is_some() || draws[next_seat].get(draw_idx[next_seat]).is_some();

                    if riichi && more_play {
                        all_events.push(MjaiEvent::ReachAccepted { actor: actor as u8 });
                    }
                    while pending_kandora > 0 && dora_emitted < dora_markers.len() && more_play {
                        all_events.push(MjaiEvent::Dora {
                            dora_marker: tile_to_mjai(dora_markers[dora_emitted]),
                        });
                        dora_emitted += 1;
                        pending_kandora -= 1;
                    }

                    if let Some((caller, call_entry)) = claimed_by {
                        draw_idx[caller] += 1;
                        match call_entry {
                            TenhouDrawEntry::Chi { called, consumed } => {
                                all_events.push(MjaiEvent::Chi {
                                    actor: caller as u8,
                                    target: actor as u8,
                                    pai: tile_to_mjai(called),
                                    consumed: [
                                        tile_to_mjai(consumed[0]),
                                        tile_to_mjai(consumed[1]),
                                    ],
                                });
                                actor = caller;
                                skip_draw = true;
                            }
                            TenhouDrawEntry::Pon {
                                called, consumed, ..
                            } => {
                                all_events.push(MjaiEvent::Pon {
                                    actor: caller as u8,
                                    target: actor as u8,
                                    pai: tile_to_mjai(called),
                                    consumed: [
                                        tile_to_mjai(consumed[0]),
                                        tile_to_mjai(consumed[1]),
                                    ],
                                });
                                actor = caller;
                                skip_draw = true;
                            }
                            TenhouDrawEntry::Daiminkan {
                                called, consumed, ..
                            } => {
                                all_events.push(MjaiEvent::Daiminkan {
                                    actor: caller as u8,
                                    target: actor as u8,
                                    pai: tile_to_mjai(called),
                                    consumed: [
                                        tile_to_mjai(consumed[0]),
                                        tile_to_mjai(consumed[1]),
                                        tile_to_mjai(consumed[2]),
                                    ],
                                });
                                pending_kandora += 1;
                                actor = caller;
                                skip_draw = false; // Takes Rinshan draw next
                            }
                            _ => {}
                        }
                    } else {
                        actor = next_seat;
                    }
                }
            }
        }

        // Parse result array (element 16): e.g. ["和了", [deltas], [winner, loser, pao, ...], ...] or ["流局", [deltas]]
        if let Some(res_arr) = arr[16].as_array() {
            let kind_str = res_arr.first().and_then(|v| v.as_str()).unwrap_or("");
            if kind_str == "和了" {
                let mut idx = 1usize;
                while idx + 1 < res_arr.len() {
                    let deltas = parse_i32_array4(&res_arr[idx]);
                    let info = res_arr[idx + 1].as_array();
                    let winner = info
                        .and_then(|a| a.first())
                        .and_then(|v| v.as_u64())
                        .unwrap_or(actor as u64) as u8;
                    let loser = info
                        .and_then(|a| a.get(1))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(last_discarder as u64) as u8;
                    all_events.push(MjaiEvent::Hora {
                        actor: winner % 4,
                        target: loser % 4,
                        deltas,
                        ura_markers: ura_markers.clone(),
                    });
                    idx += 2;
                }
            } else {
                let deltas = res_arr.get(1).and_then(parse_i32_array4);
                all_events.push(MjaiEvent::Ryukyoku {
                    deltas,
                    reason: Some(kind_str.to_string()),
                });
            }
        }
        all_events.push(MjaiEvent::EndKyoku);
    }

    all_events.push(MjaiEvent::EndGame);
    build_game_log_from_mjai_events(LogFormat::TenhouJson, rules, all_events)
}

fn parse_i32_array4(v: &Value) -> Option<[i32; 4]> {
    let arr = v.as_array()?;
    if arr.len() < 4 {
        return None;
    }
    Some([
        arr[0].as_i64()? as i32,
        arr[1].as_i64()? as i32,
        arr[2].as_i64()? as i32,
        arr[3].as_i64()? as i32,
    ])
}

// ============================================================================
// Tenhou `.mjlog` XML importer (strictly client-side viewer, zero external XML deps)
// ============================================================================

/// Parses a user-imported Tenhou `.mjlog` XML log into canonical [`ParsedGameLog`].
pub fn parse_tenhou_mjlog_xml(raw: &str) -> Result<ParsedGameLog, String> {
    if raw.len() > MAX_LOG_INPUT_BYTES {
        return Err("Tenhou .mjlog input exceeds maximum size".to_string());
    }
    let mut rules = Rules::tenhou();
    let mut player_names = [
        "East".to_string(),
        "South".to_string(),
        "West".to_string(),
        "North".to_string(),
    ];
    let mut events: Vec<MjaiEvent> = Vec::new();
    let mut in_kyoku = false;
    let mut last_draw: [Option<Tile>; 4] = [None; 4];
    let mut last_discarder: u8 = 0;

    let bytes = raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(open_rel) = raw[i..].find('<') else {
            break;
        };
        let start = i + open_rel + 1;
        let Some(close_rel) = raw[start..].find('>') else {
            break;
        };
        let end = start + close_rel;
        i = end + 1;

        let tag_body = raw[start..end].trim().trim_end_matches('/').trim();
        if tag_body.is_empty() || tag_body.starts_with('/') || tag_body.starts_with('?') {
            continue;
        }

        let (tag_name, attr_str) = match tag_body.find(char::is_whitespace) {
            Some(sp) => (&tag_body[..sp], &tag_body[sp + 1..]),
            None => (tag_body, ""),
        };

        // Compact single-tile tags: T/U/V/W (draw) and D/E/F/G (discard) followed immediately by digits
        let tb = tag_name.as_bytes();
        if tb.len() >= 2 && tb[1..].iter().all(|b| b.is_ascii_digit()) {
            if let Ok(tile_id) = tag_name[1..].parse::<u16>() {
                match tb[0] {
                    b'T' | b'U' | b'V' | b'W' => {
                        let seat = match tb[0] {
                            b'T' => 0u8,
                            b'U' => 1u8,
                            b'V' => 2u8,
                            _ => 3u8,
                        };
                        let tile = tenhou_136_to_tile(tile_id, rules.akadora)?;
                        last_draw[seat as usize] = Some(tile);
                        events.push(MjaiEvent::Tsumo {
                            actor: seat,
                            pai: tile_to_mjai(tile),
                        });
                        continue;
                    }
                    b'D' | b'E' | b'F' | b'G' => {
                        let seat = match tb[0] {
                            b'D' => 0u8,
                            b'E' => 1u8,
                            b'F' => 2u8,
                            _ => 3u8,
                        };
                        let tile = tenhou_136_to_tile(tile_id, rules.akadora)?;
                        let tsumogiri = last_draw[seat as usize] == Some(tile);
                        last_draw[seat as usize] = None;
                        last_discarder = seat;
                        events.push(MjaiEvent::Dahai {
                            actor: seat,
                            pai: tile_to_mjai(tile),
                            tsumogiri,
                        });
                        continue;
                    }
                    _ => {}
                }
            }
        }

        match tag_name {
            "GO" => {
                if let Some(t_str) = xml_attr(attr_str, "type") {
                    if let Ok(flags) = t_str.parse::<u32>() {
                        // Tenhou GO type bits: bit 1 = no aka (2), bit 2 = no kuitan (4)
                        rules.akadora = (flags & 0x02) == 0;
                        rules.kuitan = (flags & 0x04) == 0;
                    }
                }
            }
            "UN" => {
                for (idx, key) in ["n0", "n1", "n2", "n3"].iter().enumerate() {
                    if let Some(val) = xml_attr(attr_str, key) {
                        let decoded = percent_decode_utf8(val);
                        if !decoded.trim().is_empty() {
                            player_names[idx] = decoded;
                        }
                    }
                }
                if events.is_empty() {
                    events.push(MjaiEvent::StartGame {
                        names: player_names.to_vec(),
                    });
                }
            }
            "INIT" => {
                if in_kyoku {
                    events.push(MjaiEvent::EndKyoku);
                }
                in_kyoku = true;
                last_draw = [None; 4];

                let seed_parts: Vec<u16> = xml_attr(attr_str, "seed")
                    .unwrap_or("")
                    .split(',')
                    .filter_map(|s| s.trim().parse::<u16>().ok())
                    .collect();
                let kyoku_idx = seed_parts.first().copied().unwrap_or(0) as u8;
                let honba = seed_parts.get(1).copied().unwrap_or(0) as u8;
                let kyotaku = seed_parts.get(2).copied().unwrap_or(0) as u8;
                let dora_id = seed_parts.get(5).copied().unwrap_or(0);
                let dora_tile = tenhou_136_to_tile(dora_id, rules.akadora)?;

                let oya = xml_attr(attr_str, "oya")
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(kyoku_idx % 4)
                    % 4;
                let round_wind = match kyoku_idx / 4 {
                    0 => Wind::East,
                    1 => Wind::South,
                    2 => Wind::West,
                    _ => Wind::North,
                };
                let kyoku_num = (kyoku_idx % 4) + 1;

                let mut scores = [STARTING_SCORE_4P; 4];
                if let Some(ten_str) = xml_attr(attr_str, "ten") {
                    for (idx, part) in ten_str.split(',').take(4).enumerate() {
                        if let Ok(v) = part.trim().parse::<i32>() {
                            scores[idx] = v * 100;
                        }
                    }
                }

                let mut tehais: [Vec<String>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
                for (s, key) in ["hai0", "hai1", "hai2", "hai3"].iter().enumerate() {
                    if let Some(h_str) = xml_attr(attr_str, key) {
                        for part in h_str.split(',') {
                            if let Ok(id) = part.trim().parse::<u16>() {
                                tehais[s]
                                    .push(tile_to_mjai(tenhou_136_to_tile(id, rules.akadora)?));
                            }
                        }
                    }
                }

                events.push(MjaiEvent::StartKyoku {
                    bakaze: wind_to_mjai(round_wind).to_string(),
                    dora_marker: tile_to_mjai(dora_tile),
                    kyoku: kyoku_num,
                    honba,
                    kyotaku,
                    oya,
                    scores,
                    tehais,
                });
            }
            "N" => {
                let who = xml_attr(attr_str, "who")
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(0)
                    % 4;
                let m = xml_attr(attr_str, "m")
                    .and_then(|s| s.parse::<u16>().ok())
                    .ok_or_else(|| "Missing 'm' attribute in <N> tag".to_string())?;
                if let Some(call_ev) = decode_tenhou_meld_bitfield(who, m, rules.akadora)? {
                    events.push(call_ev);
                }
            }
            "DORA" => {
                if let Some(hai_str) = xml_attr(attr_str, "hai") {
                    if let Ok(id) = hai_str.parse::<u16>() {
                        let t = tenhou_136_to_tile(id, rules.akadora)?;
                        events.push(MjaiEvent::Dora {
                            dora_marker: tile_to_mjai(t),
                        });
                    }
                }
            }
            "REACH" => {
                let who = xml_attr(attr_str, "who")
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(0)
                    % 4;
                let step = xml_attr(attr_str, "step").unwrap_or("1");
                if step == "2" {
                    events.push(MjaiEvent::ReachAccepted { actor: who });
                } else {
                    events.push(MjaiEvent::Reach { actor: who });
                }
            }
            "AGARI" => {
                let who = xml_attr(attr_str, "who")
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(0)
                    % 4;
                let from_who = xml_attr(attr_str, "fromWho")
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(last_discarder)
                    % 4;
                let deltas = parse_mjlog_sc_deltas(xml_attr(attr_str, "sc"));
                let mut ura_markers = Vec::new();
                if let Some(ura_str) = xml_attr(attr_str, "doraHaiUra") {
                    for part in ura_str.split(',') {
                        if let Ok(id) = part.trim().parse::<u16>() {
                            if let Ok(t) = tenhou_136_to_tile(id, rules.akadora) {
                                ura_markers.push(tile_to_mjai(t));
                            }
                        }
                    }
                }
                events.push(MjaiEvent::Hora {
                    actor: who,
                    target: from_who,
                    deltas,
                    ura_markers,
                });
            }
            "RYUUKYOKU" => {
                let deltas = parse_mjlog_sc_deltas(xml_attr(attr_str, "sc"));
                let reason = xml_attr(attr_str, "type").map(|s| s.to_string());
                events.push(MjaiEvent::Ryukyoku { deltas, reason });
            }
            _ => {}
        }
    }

    if in_kyoku {
        events.push(MjaiEvent::EndKyoku);
    }
    events.push(MjaiEvent::EndGame);
    build_game_log_from_mjai_events(LogFormat::TenhouMjlogXml, rules, events)
}

fn xml_attr<'a>(attrs: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=\"");
    let idx = attrs.find(&needle)?;
    // Ensure key boundary (either at start or preceded by whitespace)
    if idx > 0 && !attrs.as_bytes()[idx - 1].is_ascii_whitespace() {
        return None;
    }
    let val_start = idx + needle.len();
    let val_end = attrs[val_start..].find('"')?;
    Some(&attrs[val_start..val_start + val_end])
}

fn parse_mjlog_sc_deltas(sc: Option<&str>) -> Option<[i32; 4]> {
    let parts: Vec<i32> = sc?
        .split(',')
        .filter_map(|p| p.trim().parse::<i32>().ok())
        .collect();
    if parts.len() < 8 {
        return None;
    }
    // Tenhou `sc` is interleaved `[s0, d0, s1, d1, s2, d2, s3, d3]` in units of 100 pts
    Some([
        parts[1] * 100,
        parts[3] * 100,
        parts[5] * 100,
        parts[7] * 100,
    ])
}

fn decode_tenhou_meld_bitfield(
    who: u8,
    m: u16,
    akadora: bool,
) -> Result<Option<MjaiEvent>, String> {
    let from_rel = (m & 0x03) as u8;
    let target = (who + from_rel) % 4;

    if (m & 0x04) != 0 {
        // Chi
        let t = (m >> 10) & 0x3F;
        let called_idx = (t % 3) as usize;
        let base_seq = t / 3;
        let suit = base_seq / 7;
        let rank = base_seq % 7;
        let start_kind = suit * 9 + rank;
        let copies = [(m >> 3) & 3, (m >> 5) & 3, (m >> 7) & 3];
        let mut tiles = [Tile::normal(0); 3];
        for i in 0..3usize {
            let id = (start_kind + i as u16) * 4 + copies[i];
            tiles[i] = tenhou_136_to_tile(id, akadora)?;
        }
        let called = tiles[called_idx];
        let mut consumed = Vec::with_capacity(2);
        for (idx, &t) in tiles.iter().enumerate() {
            if idx != called_idx {
                consumed.push(tile_to_mjai(t));
            }
        }
        return Ok(Some(MjaiEvent::Chi {
            actor: who,
            target,
            pai: tile_to_mjai(called),
            consumed: [consumed[0].clone(), consumed[1].clone()],
        }));
    }

    if (m & 0x08) != 0 {
        // Pon
        let t = (m >> 9) & 0x7F;
        let called_idx = (t % 3) as usize;
        let kind = t / 3;
        let unused = (m >> 5) & 3;
        let mut tiles = Vec::with_capacity(3);
        for c in 0..4u16 {
            if c != unused {
                tiles.push(tenhou_136_to_tile(kind * 4 + c, akadora)?);
            }
        }
        let called = tiles[called_idx];
        let mut consumed = Vec::with_capacity(2);
        for (idx, &t) in tiles.iter().enumerate() {
            if idx != called_idx {
                consumed.push(tile_to_mjai(t));
            }
        }
        return Ok(Some(MjaiEvent::Pon {
            actor: who,
            target,
            pai: tile_to_mjai(called),
            consumed: [consumed[0].clone(), consumed[1].clone()],
        }));
    }

    if (m & 0x10) != 0 {
        // Kakan
        let t = (m >> 9) & 0x7F;
        let kind = t / 3;
        let added_copy = (m >> 5) & 3;
        let added = tenhou_136_to_tile(kind * 4 + added_copy, akadora)?;
        let mut consumed = Vec::with_capacity(3);
        for c in 0..4u16 {
            if c != added_copy {
                consumed.push(tile_to_mjai(tenhou_136_to_tile(kind * 4 + c, akadora)?));
            }
        }
        return Ok(Some(MjaiEvent::Kakan {
            actor: who,
            pai: tile_to_mjai(added),
            consumed: [
                consumed[0].clone(),
                consumed[1].clone(),
                consumed[2].clone(),
            ],
        }));
    }

    // Ankan (`from_rel == 0`) or Daiminkan (`from_rel != 0`)
    let t = (m >> 8) & 0xFF;
    let kind = t / 4;
    let called_copy = t % 4;
    if from_rel == 0 {
        let mut consumed = Vec::with_capacity(4);
        for c in 0..4u16 {
            consumed.push(tile_to_mjai(tenhou_136_to_tile(kind * 4 + c, akadora)?));
        }
        Ok(Some(MjaiEvent::Ankan {
            actor: who,
            consumed: [
                consumed[0].clone(),
                consumed[1].clone(),
                consumed[2].clone(),
                consumed[3].clone(),
            ],
        }))
    } else {
        let called = tenhou_136_to_tile(kind * 4 + called_copy, akadora)?;
        let mut consumed = Vec::with_capacity(3);
        for c in 0..4u16 {
            if c != called_copy {
                consumed.push(tile_to_mjai(tenhou_136_to_tile(kind * 4 + c, akadora)?));
            }
        }
        Ok(Some(MjaiEvent::Daiminkan {
            actor: who,
            target,
            pai: tile_to_mjai(called),
            consumed: [
                consumed[0].clone(),
                consumed[1].clone(),
                consumed[2].clone(),
            ],
        }))
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[inline]
const fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// ============================================================================
// Deterministic Replay into `TurnSnapshot`s, Branching & Monte Carlo Rollouts
// ============================================================================

/// Reconstructs a valid 136-tile (4P) or 108-tile (3P Sanma) [`Wall136`] matching the dealt hands,
/// exact draw sequence, Rinshan/Kita replacement draws, and Dora/Uradora indicators recorded in `kyoku`.
fn build_replay_wall(kyoku: &ParsedKyoku, akadora: bool, sanma: bool) -> Result<Wall136, String> {
    let Some(MjaiEvent::StartKyoku {
        dora_marker,
        tehais,
        ..
    }) = kyoku
        .events
        .iter()
        .find(|e| matches!(e, MjaiEvent::StartKyoku { .. }))
    else {
        return Err("Kyoku missing StartKyoku event".to_string());
    };

    let wall_size = if sanma { WALL_SIZE_3P } else { WALL_SIZE_4P };
    let player_count = if sanma { 3usize } else { 4usize };
    let base_dead = wall_size - DEAD_WALL_SIZE;

    // Track remaining physical tile pool: 4 copies per kind (0 copies of 2m..8m in 3P)
    let mut pool_norm = [4u8; NUM_TILES];
    let mut pool_red = [0u8; NUM_TILES];
    if sanma {
        pool_norm[1..=7].fill(0);
    }
    if akadora {
        let red_kinds: &[usize] = if sanma {
            &[TILE_5P, TILE_5S]
        } else {
            &[TILE_5M, TILE_5P, TILE_5S]
        };
        for &rk in red_kinds {
            pool_norm[rk] = 3;
            pool_red[rk] = 1;
        }
    }

    let take_tile =
        |t: Tile, norm: &mut [u8; NUM_TILES], red: &mut [u8; NUM_TILES]| -> Result<Tile, String> {
            let k = t.kind as usize;
            if k >= NUM_TILES {
                return Err(format!("Out-of-range tile kind {k}"));
            }
            if t.is_red && red[k] > 0 {
                red[k] -= 1;
                Ok(Tile::new(t.kind, true))
            } else if norm[k] > 0 {
                norm[k] -= 1;
                Ok(Tile::normal(t.kind))
            } else if red[k] > 0 {
                red[k] -= 1;
                Ok(Tile::new(t.kind, true))
            } else {
                Err(format!(
                    "Log exceeded available physical copies of tile kind {}",
                    t.kind
                ))
            }
        };

    let mut slots: Vec<Option<Tile>> = vec![None; wall_size];

    // 1. Dealt tiles (`slots[0..player_count * 13]`)
    for (s, hand) in tehais.iter().take(player_count).enumerate() {
        if hand.len() != 13 {
            return Err(format!(
                "Seat {s} starting hand expected 13 tiles, got {}",
                hand.len()
            ));
        }
        for (i, ts) in hand.iter().enumerate() {
            let t = take_tile(mjai_to_tile(ts)?, &mut pool_norm, &mut pool_red)?;
            slots[s * 13 + i] = Some(t);
        }
    }

    // 2. Dora indicators (`slots[wall_size - 10..wall_size - 5]`) & Uradora (`slots[wall_size - 5..]`)
    let mut dora_list = vec![mjai_to_tile(dora_marker)?];
    let mut ura_list: Vec<Tile> = Vec::new();
    for ev in &kyoku.events {
        match ev {
            MjaiEvent::Dora { dora_marker } => {
                if dora_list.len() < 5 {
                    dora_list.push(mjai_to_tile(dora_marker)?);
                }
            }
            MjaiEvent::Hora { ura_markers, .. } if ura_list.is_empty() => {
                for u in ura_markers.iter().take(5) {
                    ura_list.push(mjai_to_tile(u)?);
                }
            }
            _ => {}
        }
    }
    for (idx, dt) in dora_list.into_iter().enumerate() {
        slots[wall_size - 10 + idx] = Some(take_tile(dt, &mut pool_norm, &mut pool_red)?);
    }
    for (idx, ut) in ura_list.into_iter().enumerate() {
        slots[wall_size - 5 + idx] = Some(take_tile(ut, &mut pool_norm, &mut pool_red)?);
    }

    // 3. Live draws & Rinshan/Kita replacement draws (matching `Wall136::draw_rinshan` exact indexing!)
    let mut live_pos = player_count * 13;
    let mut rin_pos = 0usize;
    let max_rin = if sanma { 8usize } else { 4usize };
    let mut expect_rinshan = false;
    for ev in &kyoku.events {
        match ev {
            MjaiEvent::Ankan { .. }
            | MjaiEvent::Kakan { .. }
            | MjaiEvent::Daiminkan { .. }
            | MjaiEvent::Nukidora { .. } => {
                expect_rinshan = true;
            }
            MjaiEvent::Tsumo { pai, .. } => {
                let t = take_tile(mjai_to_tile(pai)?, &mut pool_norm, &mut pool_red)?;
                if expect_rinshan && rin_pos < max_rin {
                    let slot_idx = if rin_pos < 4 {
                        base_dead + rin_pos
                    } else {
                        base_dead - (rin_pos - 3)
                    };
                    slots[slot_idx] = Some(t);
                    rin_pos += 1;
                    expect_rinshan = false;
                } else if live_pos < base_dead {
                    slots[live_pos] = Some(t);
                    live_pos += 1;
                }
            }
            _ => {}
        }
    }

    // 4. Fill remaining unassigned slots deterministically from the leftover physical pool
    let mut leftovers = Vec::new();
    for k in 0..NUM_TILES {
        for _ in 0..pool_red[k] {
            leftovers.push(Tile::new(k as u8, true));
        }
        for _ in 0..pool_norm[k] {
            leftovers.push(Tile::normal(k as u8));
        }
    }
    let mut l_iter = leftovers.into_iter();
    let mut wall_tiles = Vec::with_capacity(wall_size);
    for slot in slots {
        if let Some(t) = slot {
            wall_tiles.push(t);
        } else if let Some(t) = l_iter.next() {
            wall_tiles.push(t);
        } else {
            return Err("Wall reconstruction pool underflow".to_string());
        }
    }

    Wall136::from_tiles_for(wall_tiles, kyoku.index as u64, sanma)
}

/// Deterministically replays `kyoku` through [`RoundState`], capturing an exact [`TurnSnapshot`]
/// before every turn decision (`Dahai` / `Ankan` / `Kakan` / `Nukidora` / `Tsumo`) and every call window.
pub fn replay_kyoku_snapshots(
    kyoku: &ParsedKyoku,
    mut rules: Rules,
) -> Result<Vec<TurnSnapshot>, String> {
    // Auto-detect 3P Sanma if StartKyoku has 3 dealt hands or Nukidora events appear
    let inferred_sanma = kyoku.events.iter().any(|e| match e {
        MjaiEvent::StartKyoku { tehais, .. } => tehais[3].is_empty(),
        MjaiEvent::Nukidora { .. } => true,
        _ => false,
    });
    if inferred_sanma {
        rules.sanma = true;
        rules.sanma_kita = true;
    }
    let n = rules.player_count();
    let wall = build_replay_wall(kyoku, rules.akadora, rules.sanma)?;
    let mut round = RoundState::new(
        kyoku.round_wind,
        kyoku.kyoku_number.saturating_sub(1),
        kyoku.dealer,
        kyoku.honba,
        kyoku.kyotaku,
        kyoku.start_scores,
        rules,
        wall,
    );

    let mut snapshots: Vec<TurnSnapshot> = Vec::new();
    let mut pending_reach_actor: Option<u8> = None;
    let events = &kyoku.events;
    let mut idx = 0usize;

    while idx < events.len() {
        if matches!(round.phase, RoundPhase::RoundOver { .. }) {
            break;
        }
        match &events[idx] {
            MjaiEvent::StartKyoku { .. }
            | MjaiEvent::StartGame { .. }
            | MjaiEvent::Tsumo { .. }
            | MjaiEvent::Dora { .. }
            | MjaiEvent::ReachAccepted { .. }
            | MjaiEvent::EndKyoku
            | MjaiEvent::EndGame => {
                idx += 1;
            }
            MjaiEvent::Reach { actor } => {
                pending_reach_actor = Some(*actor % 4);
                idx += 1;
            }
            MjaiEvent::Dahai { actor, pai, .. } => {
                let seat = *actor % 4;
                let tile = mjai_to_tile(pai)?;
                let declare_riichi = pending_reach_actor == Some(seat);
                pending_reach_actor = None;

                let label = if declare_riichi {
                    format!("Riichi {}", tile_to_mjai(tile))
                } else {
                    format!("Discard {}", tile_to_mjai(tile))
                };
                snapshots.push(TurnSnapshot {
                    turn_index: snapshots.len(),
                    actor: seat,
                    kind: SnapshotKind::TurnDecision,
                    actual_action_label: label,
                    actual_tile: Some(tile),
                    round_state: round.clone(),
                });

                round.apply_turn_action(
                    seat,
                    TurnAction::Discard {
                        tile,
                        declare_riichi,
                    },
                )?;

                // Peek ahead to determine call resolution (Ron / Pon / Daiminkan / Chi / All Pass)
                let mut call_actions = [CallAction::Pass; 4];
                let mut consumed_events = 0usize;
                let mut call_label_actor: Option<(u8, String)> = None;

                // Skip ReachAccepted / Dora markers immediately following Dahai when inspecting response
                let mut look = idx + 1;
                while look < events.len()
                    && matches!(
                        events[look],
                        MjaiEvent::ReachAccepted { .. } | MjaiEvent::Dora { .. }
                    )
                {
                    look += 1;
                }

                // Collect consecutive Ron `Hora` events targeting `seat`
                let mut ron_look = look;
                while ron_look < events.len() {
                    if let MjaiEvent::Hora {
                        actor: w, target, ..
                    } = events[ron_look]
                    {
                        if target % 4 == seat && w % 4 != seat {
                            let ws = w % 4;
                            call_actions[ws as usize] = CallAction::Ron;
                            call_label_actor = Some((ws, format!("Ron {}", tile_to_mjai(tile))));
                            ron_look += 1;
                            consumed_events = ron_look - (idx + 1);
                            continue;
                        }
                    }
                    break;
                }

                if consumed_events == 0 && look < events.len() {
                    match &events[look] {
                        MjaiEvent::Chi {
                            actor: c,
                            pai: cp,
                            consumed,
                            ..
                        } => {
                            let cs = *c % 4;
                            if let Some(cm) = build_called_chi(cp, consumed)? {
                                call_actions[cs as usize] = CallAction::Chi { meld: cm };
                                call_label_actor = Some((cs, format!("Chi {}", cp)));
                                consumed_events = look - idx;
                            }
                        }
                        MjaiEvent::Pon {
                            actor: c,
                            target,
                            pai: cp,
                            consumed,
                        } => {
                            let cs = *c % n;
                            let cm = build_called_pon(cs, *target % n, n, cp, consumed)?;
                            call_actions[cs as usize] = CallAction::Pon { meld: cm };
                            call_label_actor = Some((cs, format!("Pon {}", cp)));
                            consumed_events = look - idx;
                        }
                        MjaiEvent::Daiminkan {
                            actor: c,
                            target,
                            pai: cp,
                            consumed,
                        } => {
                            let cs = *c % n;
                            let cm = build_called_daiminkan(cs, *target % n, n, cp, consumed)?;
                            call_actions[cs as usize] = CallAction::Daiminkan { meld: cm };
                            call_label_actor = Some((cs, format!("Daiminkan {}", cp)));
                            consumed_events = look - idx;
                        }
                        _ => {}
                    }
                }

                // Record a CallWindow snapshot whenever a non-Pass call occurred
                if let Some((caller, label)) = call_label_actor {
                    snapshots.push(TurnSnapshot {
                        turn_index: snapshots.len(),
                        actor: caller,
                        kind: SnapshotKind::CallWindow {
                            discarder: seat,
                            tile,
                        },
                        actual_action_label: label,
                        actual_tile: Some(tile),
                        round_state: round.clone(),
                    });
                }

                round.resolve_calls(call_actions)?;
                idx += 1 + consumed_events;
            }
            MjaiEvent::Ankan { actor, consumed } => {
                let seat = *actor % 4;
                let t = mjai_to_tile(&consumed[0])?;
                snapshots.push(TurnSnapshot {
                    turn_index: snapshots.len(),
                    actor: seat,
                    kind: SnapshotKind::TurnDecision,
                    actual_action_label: format!("Ankan {}", tile_to_mjai(t)),
                    actual_tile: Some(t),
                    round_state: round.clone(),
                });
                round.apply_turn_action(seat, TurnAction::Ankan { kind: t.kind })?;
                if matches!(round.phase, RoundPhase::AwaitingCalls { .. }) {
                    // Check for Kokushi Chankan in next event, otherwise all pass
                    let mut calls = [CallAction::Pass; 4];
                    if let Some(MjaiEvent::Hora {
                        actor: w, target, ..
                    }) = events.get(idx + 1)
                    {
                        if *target % 4 == seat && *w % 4 != seat {
                            calls[(*w % 4) as usize] = CallAction::Ron;
                        }
                    }
                    round.resolve_calls(calls)?;
                }
                idx += 1;
            }
            MjaiEvent::Kakan { actor, pai, .. } => {
                let seat = *actor % 4;
                let t = mjai_to_tile(pai)?;
                snapshots.push(TurnSnapshot {
                    turn_index: snapshots.len(),
                    actor: seat,
                    kind: SnapshotKind::TurnDecision,
                    actual_action_label: format!("Kakan {}", tile_to_mjai(t)),
                    actual_tile: Some(t),
                    round_state: round.clone(),
                });
                round.apply_turn_action(seat, TurnAction::Kakan { kind: t.kind })?;
                if matches!(round.phase, RoundPhase::AwaitingCalls { .. }) {
                    let mut calls = [CallAction::Pass; 4];
                    let mut look = idx + 1;
                    while let Some(MjaiEvent::Hora {
                        actor: w, target, ..
                    }) = events.get(look)
                    {
                        if *target % 4 == seat && *w % 4 != seat {
                            calls[(*w % 4) as usize] = CallAction::Ron;
                            look += 1;
                        } else {
                            break;
                        }
                    }
                    round.resolve_calls(calls)?;
                }
                idx += 1;
            }
            MjaiEvent::Nukidora { actor, .. } => {
                let seat = *actor % n;
                let north = Tile::normal(TILE_NORTH as u8);
                snapshots.push(TurnSnapshot {
                    turn_index: snapshots.len(),
                    actor: seat,
                    kind: SnapshotKind::TurnDecision,
                    actual_action_label: "Kita N".to_string(),
                    actual_tile: Some(north),
                    round_state: round.clone(),
                });
                round.apply_turn_action(seat, TurnAction::Kita)?;
                if matches!(round.phase, RoundPhase::AwaitingCalls { .. }) {
                    let mut calls = [CallAction::Pass; 4];
                    let mut look = idx + 1;
                    while let Some(MjaiEvent::Hora {
                        actor: w, target, ..
                    }) = events.get(look)
                    {
                        if *target % n == seat && *w % n != seat {
                            calls[(*w % n) as usize] = CallAction::Ron;
                            look += 1;
                        } else {
                            break;
                        }
                    }
                    round.resolve_calls(calls)?;
                }
                idx += 1;
            }
            MjaiEvent::Hora { actor, target, .. } => {
                let seat = *actor % 4;
                if *target % 4 == seat {
                    snapshots.push(TurnSnapshot {
                        turn_index: snapshots.len(),
                        actor: seat,
                        kind: SnapshotKind::TurnDecision,
                        actual_action_label: "Tsumo".to_string(),
                        actual_tile: round.seats[seat as usize].last_draw,
                        round_state: round.clone(),
                    });
                    let _ = round.apply_turn_action(seat, TurnAction::Tsumo);
                }
                idx += 1;
            }
            MjaiEvent::Ryukyoku { reason, .. } => {
                if reason.as_deref() == Some("九種九牌") || reason.as_deref() == Some("yao9") {
                    if let RoundPhase::AwaitingTurnAction { seat, .. } = round.phase {
                        snapshots.push(TurnSnapshot {
                            turn_index: snapshots.len(),
                            actor: seat,
                            kind: SnapshotKind::TurnDecision,
                            actual_action_label: "Kyuushu Kyuuhai".to_string(),
                            actual_tile: None,
                            round_state: round.clone(),
                        });
                        let _ = round.apply_turn_action(seat, TurnAction::KyuushuKyuuhai);
                    }
                }
                idx += 1;
            }
            MjaiEvent::Chi { .. } | MjaiEvent::Pon { .. } | MjaiEvent::Daiminkan { .. } => {
                // Already consumed during Dahai call resolution
                idx += 1;
            }
        }
    }

    Ok(snapshots)
}

fn build_called_chi(pai: &str, consumed: &[String; 2]) -> Result<Option<CalledMeld>, String> {
    let called = mjai_to_tile(pai)?;
    let c0 = mjai_to_tile(&consumed[0])?;
    let c1 = mjai_to_tile(&consumed[1])?;
    let mut kinds = [called.kind, c0.kind, c1.kind];
    kinds.sort_unstable();
    if kinds[1] != kinds[0] + 1 || kinds[2] != kinds[0] + 2 {
        return Ok(None);
    }
    let start = kinds[0];
    let mut red_mask = 0u8;
    for t in [called, c0, c1] {
        if t.is_red {
            let off = t.kind.saturating_sub(start);
            if off < 3 {
                red_mask |= 1u8 << off;
            }
        }
    }
    Ok(Some(CalledMeld::Chi {
        start,
        called_tile: called,
        red_mask,
    }))
}

fn build_called_pon(
    actor: u8,
    target: u8,
    player_count: u8,
    pai: &str,
    consumed: &[String; 2],
) -> Result<CalledMeld, String> {
    let called = mjai_to_tile(pai)?;
    let c0 = mjai_to_tile(&consumed[0])?;
    let c1 = mjai_to_tile(&consumed[1])?;
    let red_count = u8::from(called.is_red) + u8::from(c0.is_red) + u8::from(c1.is_red);
    let delta = (target + player_count - actor) % player_count;
    let from = if player_count == 3 {
        if delta == 1 {
            CallFrom::Shimocha
        } else {
            CallFrom::Kamicha
        }
    } else {
        CallFrom::from_relative_4p(delta)
    };
    Ok(CalledMeld::Pon {
        tile: called.kind,
        from,
        red_count,
    })
}

fn build_called_daiminkan(
    actor: u8,
    target: u8,
    player_count: u8,
    pai: &str,
    consumed: &[String; 3],
) -> Result<CalledMeld, String> {
    let called = mjai_to_tile(pai)?;
    let c0 = mjai_to_tile(&consumed[0])?;
    let c1 = mjai_to_tile(&consumed[1])?;
    let c2 = mjai_to_tile(&consumed[2])?;
    let red_count =
        u8::from(called.is_red) + u8::from(c0.is_red) + u8::from(c1.is_red) + u8::from(c2.is_red);
    let delta = (target + player_count - actor) % player_count;
    let from = if player_count == 3 {
        if delta == 1 {
            CallFrom::Shimocha
        } else {
            CallFrom::Kamicha
        }
    } else {
        CallFrom::from_relative_4p(delta)
    };
    Ok(CalledMeld::Daiminkan {
        tile: called.kind,
        from,
        red_count,
    })
}

/// Forks `snapshot.round_state` for interactive what-if play or Monte Carlo rollouts.
///
/// - When `reshuffle_unseen` is `true`, deterministically shuffles ONLY the unseen wall tiles
///   (remaining live wall + un-drawn Rinshan + unflipped Dora/Uradora) using `seed`, keeping all
///   seats' hands, rivers, melds, Kita tiles, and revealed Dora indicators untouched.
/// - Applies `override_turn` or `override_call` if supplied.
pub fn branch_from_snapshot(
    snapshot: &TurnSnapshot,
    override_turn: Option<TurnAction>,
    override_call: Option<(u8, CallAction)>,
    reshuffle_unseen: bool,
    seed: u64,
) -> Result<RoundState, String> {
    let mut round = snapshot.round_state.clone();

    if reshuffle_unseen {
        let wall_size = round.wall.tiles.len();
        let base_dead = wall_size.saturating_sub(DEAD_WALL_SIZE);
        let live_start = round.wall.live_cursor;
        let live_end = round.wall.live_end();
        let rin_used = (round.wall.dead_wall_draws as usize).min(4);
        let rin_start = base_dead + rin_used;
        let dora_revealed_end =
            wall_size.saturating_sub(10) + (round.wall.dora_count as usize).min(5);

        let mut indices: Vec<usize> = Vec::with_capacity(80);
        // Live wall remaining (up to live_end so already-drawn 3P overflow tail tiles aren't touched!)
        for idx in live_start..live_end {
            indices.push(idx);
        }
        // Un-drawn Rinshan slots
        for idx in rin_start..wall_size.saturating_sub(10) {
            indices.push(idx);
        }
        // Unflipped Kandora slots
        for idx in dora_revealed_end..wall_size.saturating_sub(5) {
            indices.push(idx);
        }
        // Unrevealed Uradora slots
        for idx in wall_size.saturating_sub(5)..wall_size {
            indices.push(idx);
        }

        let mut unseen: Vec<Tile> = indices.iter().map(|&idx| round.wall.tiles[idx]).collect();
        let mut rng = SmallRng::seed_from_u64(seed);
        unseen.shuffle(&mut rng);
        for (pos, &idx) in indices.iter().enumerate() {
            round.wall.tiles[idx] = unseen[pos];
        }
    }

    if let Some(act) = override_turn {
        if let RoundPhase::AwaitingTurnAction { seat, .. } = round.phase {
            round.apply_turn_action(seat, act)?;
        } else {
            return Err("Snapshot is not awaiting a turn action".to_string());
        }
    } else if let Some((caller, call_act)) = override_call {
        if let RoundPhase::AwaitingCalls { .. } = round.phase {
            let mut actions = [CallAction::Pass; 4];
            actions[(caller % 4) as usize] = call_act;
            round.resolve_calls(actions)?;
        } else {
            return Err("Snapshot is not awaiting calls".to_string());
        }
    }

    Ok(round)
}

/// Runs `num_trials` deterministic bot playouts starting from `snapshot` with an optional
/// `override_turn` or `override_call` action to compare expected point deltas empirically.
#[allow(clippy::too_many_arguments)]
pub fn rollout_log_branch(
    snapshot: &TurnSnapshot,
    actor: u8,
    override_turn: Option<TurnAction>,
    override_call: Option<(u8, CallAction)>,
    num_trials: u32,
    reshuffle_unseen: bool,
    bot_kind: BotKind,
    config: BotConfig,
    base_seed: u64,
) -> Result<BranchRolloutReport, String> {
    let trials = num_trials.clamp(1, 500);
    let seat = (actor % 4) as usize;
    let start_score = snapshot.round_state.seats[seat].score;

    let mut b0 = make_bot(bot_kind, config);
    let mut b1 = make_bot(bot_kind, config);
    let mut b2 = make_bot(bot_kind, config);
    let mut b3 = make_bot(bot_kind, config);

    let mut sum_end_score = 0i64;
    let mut wins = 0u32;
    let mut deal_ins = 0u32;
    let mut draws = 0u32;
    let mut other_wins = 0u32;
    let mut sum_win_score = 0u64;

    for t in 0..trials {
        let seed = base_seed.wrapping_add((t as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut round = branch_from_snapshot(
            snapshot,
            override_turn,
            override_call,
            reshuffle_unseen,
            seed,
        )?;
        let mut refs: [&mut dyn BotPolicy; 4] =
            [b0.as_mut(), b1.as_mut(), b2.as_mut(), b3.as_mut()];
        let outcome = play_round_to_completion(&mut round, &mut refs)?;
        sum_end_score += round.seats[seat].score as i64;

        match outcome {
            RoundOutcome::Tsumo { winner, score, .. } => {
                if winner as usize == seat {
                    wins += 1;
                    sum_win_score += score.points as u64;
                } else {
                    other_wins += 1;
                }
            }
            RoundOutcome::Ron { loser, winners, .. } => {
                if let Some(w) = winners.iter().find(|w| w.seat as usize == seat) {
                    wins += 1;
                    sum_win_score += w.score.points as u64;
                } else if loser as usize == seat {
                    deal_ins += 1;
                } else {
                    other_wins += 1;
                }
            }
            RoundOutcome::ExhaustiveDraw { .. } | RoundOutcome::AbortiveDraw { .. } => {
                draws += 1;
            }
        }
    }

    let n = trials as f64;
    let avg_end = (sum_end_score as f64) / n;
    Ok(BranchRolloutReport {
        trials,
        actor: seat as u8,
        start_score,
        avg_end_score: avg_end,
        avg_point_delta: avg_end - (start_score as f64),
        win_rate: (wins as f64) / n,
        deal_in_rate: (deal_ins as f64) / n,
        draw_rate: (draws as f64) / n,
        other_win_rate: (other_wins as f64) / n,
        avg_win_score: if wins > 0 {
            (sum_win_score as f64) / (wins as f64)
        } else {
            0.0
        },
    })
}

/// Plays a `RoundState` to completion with `bots` while recording canonical [`MjaiEvent`]s so
/// any simulated 4P game can be inspected directly in `LogReviewView`!
pub fn play_round_recording_mjai(
    round: &mut RoundState,
    bots: &mut [&mut dyn BotPolicy; 4],
    kyoku_index: usize,
) -> Result<(RoundOutcome, ParsedKyoku), String> {
    let start_scores = [
        round.seats[0].score,
        round.seats[1].score,
        round.seats[2].score,
        round.seats[3].score,
    ];
    let n_players = round.player_count() as usize;
    let mut tehais: [Vec<String>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    // Reconstruct initial 13-tile hands from wall[0..n_players * 13]
    for (s, hand_vec) in tehais.iter_mut().take(n_players).enumerate() {
        for i in 0..13usize {
            if let Some(&t) = round.wall.tiles.get(s * 13 + i) {
                hand_vec.push(tile_to_mjai(t));
            }
        }
    }
    let init_dora = round
        .wall
        .dora_indicator_tiles()
        .first()
        .copied()
        .unwrap_or(Tile::normal(0));
    let mut dora_markers = vec![init_dora];
    let mut events = vec![MjaiEvent::StartKyoku {
        bakaze: wind_to_mjai(round.round_wind).to_string(),
        dora_marker: tile_to_mjai(init_dora),
        kyoku: round.kyoku + 1,
        honba: round.honba,
        kyotaku: round.riichi_sticks,
        oya: round.dealer,
        scores: start_scores,
        tehais,
    }];

    // Dealer's initial 14th draw
    if let Some(first_draw) = round.seats[round.dealer as usize].last_draw {
        events.push(MjaiEvent::Tsumo {
            actor: round.dealer,
            pai: tile_to_mjai(first_draw),
        });
    }

    let mut prev_dora_count = round.wall.dora_count;

    for _ in 0..1_000 {
        match round.phase {
            RoundPhase::RoundOver { ref outcome } => {
                match outcome {
                    RoundOutcome::Tsumo {
                        winner,
                        point_deltas,
                        ..
                    } => {
                        events.push(MjaiEvent::Hora {
                            actor: *winner,
                            target: *winner,
                            deltas: Some(*point_deltas),
                            ura_markers: if round.seats[*winner as usize].is_riichi() {
                                round
                                    .wall
                                    .uradora_indicators()
                                    .into_iter()
                                    .map(|k| tile_to_mjai(Tile::normal(k)))
                                    .collect()
                            } else {
                                Vec::new()
                            },
                        });
                    }
                    RoundOutcome::Ron {
                        loser,
                        winners,
                        point_deltas,
                    } => {
                        for (idx, rw) in winners.iter().enumerate() {
                            events.push(MjaiEvent::Hora {
                                actor: rw.seat,
                                target: *loser,
                                deltas: if idx == 0 { Some(*point_deltas) } else { None },
                                ura_markers: if round.seats[rw.seat as usize].is_riichi() {
                                    round
                                        .wall
                                        .uradora_indicators()
                                        .into_iter()
                                        .map(|k| tile_to_mjai(Tile::normal(k)))
                                        .collect()
                                } else {
                                    Vec::new()
                                },
                            });
                        }
                    }
                    RoundOutcome::ExhaustiveDraw { point_deltas, .. } => {
                        events.push(MjaiEvent::Ryukyoku {
                            deltas: Some(*point_deltas),
                            reason: Some("exhaustive".to_string()),
                        });
                    }
                    RoundOutcome::AbortiveDraw { kind } => {
                        events.push(MjaiEvent::Ryukyoku {
                            deltas: Some([0; 4]),
                            reason: Some(format!("{kind:?}")),
                        });
                    }
                }
                events.push(MjaiEvent::EndKyoku);
                let end_scores = [
                    round.seats[0].score,
                    round.seats[1].score,
                    round.seats[2].score,
                    round.seats[3].score,
                ];
                let kyoku = ParsedKyoku {
                    index: kyoku_index,
                    round_wind: round.round_wind,
                    kyoku_number: round.kyoku + 1,
                    dealer: round.dealer,
                    honba: round.honba,
                    kyotaku: round.riichi_sticks,
                    start_scores,
                    end_scores,
                    dora_markers,
                    events,
                };
                return Ok((outcome.clone(), kyoku));
            }
            RoundPhase::AwaitingTurnAction { seat, .. } => {
                let act = bots[seat as usize].choose_turn_action(round, seat);
                let last_draw = round.seats[seat as usize].last_draw;
                let hand_before = round.seats[seat as usize].hand;
                round.apply_turn_action(seat, act)?;

                match act {
                    TurnAction::Discard {
                        tile,
                        declare_riichi,
                    } => {
                        if declare_riichi {
                            events.push(MjaiEvent::Reach { actor: seat });
                        }
                        events.push(MjaiEvent::Dahai {
                            actor: seat,
                            pai: tile_to_mjai(tile),
                            tsumogiri: last_draw == Some(tile),
                        });
                    }
                    TurnAction::Ankan { kind } => {
                        let has_red =
                            hand_before.akadora & crate::tile::kind_akadora_bit(kind as usize) != 0;
                        let consumed = if has_red {
                            [
                                tile_to_mjai(Tile::new(kind, true)),
                                tile_to_mjai(Tile::normal(kind)),
                                tile_to_mjai(Tile::normal(kind)),
                                tile_to_mjai(Tile::normal(kind)),
                            ]
                        } else {
                            let s = tile_to_mjai(Tile::normal(kind));
                            [s.clone(), s.clone(), s.clone(), s]
                        };
                        events.push(MjaiEvent::Ankan {
                            actor: seat,
                            consumed,
                        });
                        // Emit newly flipped Kandora and immediate Rinshan draw if no Chankan window
                        emit_new_dora(
                            &round.wall,
                            &mut prev_dora_count,
                            &mut dora_markers,
                            &mut events,
                        );
                        if matches!(round.phase, RoundPhase::AwaitingTurnAction { .. }) {
                            if let Some(rin) = round.seats[seat as usize].last_draw {
                                events.push(MjaiEvent::Tsumo {
                                    actor: seat,
                                    pai: tile_to_mjai(rin),
                                });
                            }
                        }
                    }
                    TurnAction::Kakan { kind } => {
                        let has_red =
                            hand_before.akadora & crate::tile::kind_akadora_bit(kind as usize) != 0;
                        let added = Tile::new(kind, has_red);
                        let s = tile_to_mjai(Tile::normal(kind));
                        events.push(MjaiEvent::Kakan {
                            actor: seat,
                            pai: tile_to_mjai(added),
                            consumed: [s.clone(), s.clone(), s],
                        });
                        if matches!(round.phase, RoundPhase::AwaitingTurnAction { .. }) {
                            if let Some(rin) = round.seats[seat as usize].last_draw {
                                events.push(MjaiEvent::Tsumo {
                                    actor: seat,
                                    pai: tile_to_mjai(rin),
                                });
                            }
                        }
                    }
                    TurnAction::Kita => {
                        events.push(MjaiEvent::Nukidora {
                            actor: seat,
                            pai: Some("N".to_string()),
                        });
                        if matches!(round.phase, RoundPhase::AwaitingTurnAction { .. }) {
                            if let Some(rin) = round.seats[seat as usize].last_draw {
                                events.push(MjaiEvent::Tsumo {
                                    actor: seat,
                                    pai: tile_to_mjai(rin),
                                });
                            }
                        }
                    }
                    TurnAction::Tsumo | TurnAction::KyuushuKyuuhai => {}
                }
            }
            RoundPhase::AwaitingCalls {
                discarder,
                tile,
                pending_riichi,
                is_chankan,
                ..
            } => {
                let mut actions = [CallAction::Pass; 4];
                for s in 0..round.player_count() {
                    if s != discarder && round.legal_call_actions(s).len() > 1 {
                        actions[s as usize] = bots[s as usize].choose_call_action(round, s);
                    }
                }
                round.resolve_calls(actions)?;

                if matches!(round.phase, RoundPhase::RoundOver { .. }) {
                    continue;
                }
                if pending_riichi && !is_chankan {
                    events.push(MjaiEvent::ReachAccepted { actor: discarder });
                }
                emit_new_dora(
                    &round.wall,
                    &mut prev_dora_count,
                    &mut dora_markers,
                    &mut events,
                );

                if let RoundPhase::AwaitingTurnAction {
                    seat: next_seat,
                    after_rinshan,
                    after_call,
                } = round.phase
                {
                    if after_call {
                        // A seat made Chi or Pon -> emit the meld event
                        if let Some(&meld) = round.seats[next_seat as usize].melds.last() {
                            emit_open_call_event(next_seat, discarder, tile, meld, &mut events);
                        }
                    } else if after_rinshan {
                        // Either Daiminkan or post-Chankan Ankan/Kakan Rinshan draw
                        if !is_chankan {
                            if let Some(&meld) = round.seats[next_seat as usize].melds.last() {
                                emit_open_call_event(next_seat, discarder, tile, meld, &mut events);
                            }
                        }
                        if let Some(rin) = round.seats[next_seat as usize].last_draw {
                            events.push(MjaiEvent::Tsumo {
                                actor: next_seat,
                                pai: tile_to_mjai(rin),
                            });
                        }
                    } else if let Some(drawn) = round.seats[next_seat as usize].last_draw {
                        events.push(MjaiEvent::Tsumo {
                            actor: next_seat,
                            pai: tile_to_mjai(drawn),
                        });
                    }
                }
            }
        }
    }

    Err("Recorded round exceeded step limit".to_string())
}

fn emit_new_dora(
    wall: &Wall136,
    prev_count: &mut u8,
    dora_markers: &mut Vec<Tile>,
    events: &mut Vec<MjaiEvent>,
) {
    while *prev_count < wall.dora_count {
        let idx = *prev_count as usize;
        if let Some(&dt) = wall.dora_indicator_tiles().get(idx) {
            dora_markers.push(dt);
            events.push(MjaiEvent::Dora {
                dora_marker: tile_to_mjai(dt),
            });
        }
        *prev_count += 1;
    }
}

fn emit_open_call_event(
    caller: u8,
    discarder: u8,
    offered: Tile,
    meld: CalledMeld,
    events: &mut Vec<MjaiEvent>,
) {
    match meld {
        CalledMeld::Chi {
            start,
            called_tile,
            red_mask,
        } => {
            let mut cons = Vec::with_capacity(2);
            for off in 0..3u8 {
                let k = start + off;
                if k == called_tile.kind {
                    continue;
                }
                let is_red = (red_mask & (1u8 << off)) != 0;
                cons.push(tile_to_mjai(Tile::new(k, is_red)));
            }
            if cons.len() == 2 {
                events.push(MjaiEvent::Chi {
                    actor: caller,
                    target: discarder,
                    pai: tile_to_mjai(called_tile),
                    consumed: [cons[0].clone(), cons[1].clone()],
                });
            }
        }
        CalledMeld::Pon {
            tile, red_count, ..
        } => {
            let hand_reds = red_count.saturating_sub(u8::from(offered.is_red));
            let c0 = tile_to_mjai(Tile::new(tile, hand_reds > 0));
            let c1 = tile_to_mjai(Tile::normal(tile));
            events.push(MjaiEvent::Pon {
                actor: caller,
                target: discarder,
                pai: tile_to_mjai(offered),
                consumed: [c0, c1],
            });
        }
        CalledMeld::Daiminkan {
            tile, red_count, ..
        } => {
            let hand_reds = red_count.saturating_sub(u8::from(offered.is_red));
            let c0 = tile_to_mjai(Tile::new(tile, hand_reds > 0));
            let c1 = tile_to_mjai(Tile::normal(tile));
            events.push(MjaiEvent::Daiminkan {
                actor: caller,
                target: discarder,
                pai: tile_to_mjai(offered),
                consumed: [c0, c1.clone(), c1],
            });
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bot::FastBot;

    #[test]
    fn test_mjai_record_serialize_parse_replay_and_branch_roundtrip() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed(12_345, true);
        let mut round =
            RoundState::new(Wind::East, 0, 0, 0, 0, [STARTING_SCORE_4P; 4], rules, wall);
        let mut b0 = FastBot::new();
        let mut b1 = FastBot::new();
        let mut b2 = FastBot::new();
        let mut b3 = FastBot::new();
        let mut refs: [&mut dyn BotPolicy; 4] = [&mut b0, &mut b1, &mut b2, &mut b3];

        let (_outcome, kyoku) =
            play_round_recording_mjai(&mut round, &mut refs, 0).expect("Record round cleanly");
        let expected_end_scores = [
            round.seats[0].score,
            round.seats[1].score,
            round.seats[2].score,
            round.seats[3].score,
        ];
        assert_eq!(kyoku.end_scores, expected_end_scores);

        // Serialize to MJAI JSONL and parse back via auto-detector
        let jsonl = serialize_mjai_jsonl(&kyoku.events).expect("Serialize MJAI JSONL");
        let parsed = parse_game_log(&jsonl).expect("Parse MJAI JSONL back");
        assert_eq!(parsed.format, LogFormat::MjaiJsonl);
        assert_eq!(parsed.kyokus.len(), 1);

        // Replay deterministically into TurnSnapshots and verify 136-tile conservation on every snapshot
        let snaps =
            replay_kyoku_snapshots(&parsed.kyokus[0], rules).expect("Replay recorded MJAI kyoku");
        assert!(!snaps.is_empty());
        for snap in &snaps {
            assert_eq!(snap.round_state.total_accounted_tiles(), 136);
            assert_eq!(snap.round_state.total_table_points(), 100_000);
        }

        // Branch from mid-round snapshot with reshuffled unseen wall + rollout comparison
        let mid = &snaps[snaps.len() / 2];
        let branched =
            branch_from_snapshot(mid, None, None, true, 999).expect("Branch mid-round snapshot");
        assert_eq!(branched.total_accounted_tiles(), 136);
        assert_eq!(branched.total_table_points(), 100_000);

        let rollout = rollout_log_branch(
            mid,
            mid.actor,
            None,
            None,
            10,
            true,
            BotKind::Fast,
            BotConfig::default(),
            42,
        )
        .expect("10-trial branch rollout must succeed");
        assert_eq!(rollout.trials, 10);
        assert!(
            (rollout.win_rate + rollout.deal_in_rate + rollout.draw_rate + rollout.other_win_rate
                - 1.0)
                .abs()
                < 1e-9
        );
    }

    #[test]
    fn test_tenhou_json_parser_and_replay_with_pon_and_riichi() {
        let sample = r#"{
            "title": ["East-South", "Test"],
            "name": ["Alice", "Bob", "Carol", "Dave"],
            "rule": {"disp": "般南喰赤", "aka": 1},
            "log": [[
                [0, 0, 0],
                [25000, 25000, 25000, 25000],
                [14],
                [21],
                [11,12,13,22,23,24,33,34,35,45,45,17,18],
                [19, 41],
                ["r18", 60],
                [14,15,16,25,26,27,36,37,38,42,42,46,47],
                [43],
                [47],
                [11,11,21,21,31,31,41,41,42,43,44,46,46],
                [44],
                [44],
                [12,13,22,23,32,33,43,44,45,46,47,19,29],
                [28],
                [28],
                ["流局", [1500, -500, -500, -500]]
            ]]
        }"#;

        let parsed = parse_game_log(sample).expect("Parse Tenhou JSON");
        assert_eq!(parsed.format, LogFormat::TenhouJson);
        assert_eq!(parsed.player_names, ["Alice", "Bob", "Carol", "Dave"]);
        assert_eq!(parsed.kyokus.len(), 1);
        assert_eq!(parsed.kyokus[0].dora_markers[0], Tile::normal(3)); // 14 = 4m
                                                                       // Verify Riichi + ReachAccepted were emitted for Seat 0
        assert!(parsed.kyokus[0]
            .events
            .iter()
            .any(|e| matches!(e, MjaiEvent::Reach { actor: 0 })));
        assert!(parsed.kyokus[0]
            .events
            .iter()
            .any(|e| matches!(e, MjaiEvent::ReachAccepted { actor: 0 })));

        // Verify deterministic replay succeeds and preserves 136 tiles
        let snaps =
            replay_kyoku_snapshots(&parsed.kyokus[0], parsed.rules).expect("Replay Tenhou JSON");
        assert!(snaps.len() >= 4);
        for snap in &snaps {
            assert_eq!(snap.round_state.total_accounted_tiles(), 136);
        }
    }

    #[test]
    fn test_tenhou_mjlog_xml_parser_and_meld_bitfield_decoding() {
        // Minimal valid .mjlog XML fixture with INIT, draws, discards, Pon bitfield, REACH, RYUUKYOKU
        // Seat 0 draws 0 (1m#0) and discards 0 (1m#0); Seat 1 draws 4 (2m#0) and discards 4 (2m#0)
        // Seat 2 calls Pon on 4 (2m#0) from Kamicha (from_rel=3):
        //   kind=1 (2m), called_idx=0 -> t = 1*3 + 0 = 3 -> (3 << 9) = 1536, unused=3 -> (3 << 5) = 96,
        //   pon bit = 0x08 (8), from_rel = 3 -> m = 1536 | 96 | 8 | 3 = 1643.
        let xml = r#"<mjloggm ver="2.3">
            <GO type="1" lobby="0"/>
            <UN n0="Player%20A" n1="Player%20B" n2="Player%20C" n3="Player%20D"/>
            <INIT seed="0,0,0,1,2,12" ten="250,250,250,250" oya="0"
                hai0="1,2,3,8,9,10,16,20,24,28,32,36,40"
                hai1="13,14,15,17,18,19,21,22,23,25,26,27,29"
                hai2="5,6,30,31,33,34,35,37,38,39,41,42,43"
                hai3="44,45,46,47,48,49,50,51,52,53,54,55,56"/>
            <T0/><D0/>
            <U4/><E4/>
            <N who="2" m="1643"/>
            <F30/>
            <RYUUKYOKU sc="250,0,250,0,250,0,250,0"/>
        </mjloggm>"#;

        let parsed = parse_game_log(xml).expect("Parse Tenhou .mjlog XML");
        assert_eq!(parsed.format, LogFormat::TenhouMjlogXml);
        assert_eq!(parsed.player_names[0], "Player A");
        assert_eq!(parsed.kyokus.len(), 1);
        assert!(parsed.kyokus[0].events.iter().any(|e| matches!(
            e,
            MjaiEvent::Pon {
                actor: 2,
                target: 1,
                ..
            }
        )));

        let snaps = replay_kyoku_snapshots(&parsed.kyokus[0], parsed.rules)
            .expect("Replay Tenhou .mjlog XML");
        assert!(snaps.len() >= 3);
        for snap in &snaps {
            assert_eq!(snap.round_state.total_accounted_tiles(), 136);
        }
    }

    #[test]
    fn test_3p_sanma_record_mjai_serialize_parse_and_replay_roundtrip() {
        let mut rules = Rules::mahjong_soul();
        rules.sanma = true;
        rules.sanma_kita = true;
        let wall = Wall136::from_seed_for(30_005, &rules);
        let mut round = RoundState::new(
            Wind::East,
            0,
            0,
            0,
            0,
            [rules.starting_score(); 4],
            rules,
            wall,
        );
        let mut b0 = crate::bot::FastBot::new();
        let mut b1 = crate::bot::FastBot::new();
        let mut b2 = crate::bot::FastBot::new();
        let mut b3 = crate::bot::FastBot::new();
        let mut refs: [&mut dyn BotPolicy; 4] = [&mut b0, &mut b1, &mut b2, &mut b3];
        let (_outcome, kyoku) =
            play_round_recording_mjai(&mut round, &mut refs, 0).expect("Record 3P Sanma round");
        let jsonl = serialize_mjai_jsonl(&kyoku.events).expect("Serialize 3P MJAI JSONL");
        let parsed = parse_game_log(&jsonl).expect("Parse 3P MJAI JSONL");
        assert!(parsed.rules.sanma, "Parser must auto-detect 3P Sanma log");
        let snaps =
            replay_kyoku_snapshots(&parsed.kyokus[0], parsed.rules).expect("Replay 3P Sanma round");
        assert!(!snaps.is_empty());
        for snap in &snaps {
            assert_eq!(snap.round_state.total_accounted_tiles(), WALL_SIZE_3P);
            assert_eq!(
                snap.round_state.total_table_points(),
                3 * rules.starting_score()
            );
        }
    }

    #[test]
    fn test_partial_in_progress_kyoku_replays_cleanly() {
        let rules = Rules::mahjong_soul();
        let wall = Wall136::from_seed_for(1_002, &rules);
        let mut round = RoundState::new(
            Wind::East,
            0,
            0,
            0,
            0,
            [rules.starting_score(); 4],
            rules,
            wall,
        );
        let mut b0 = crate::bot::FastBot::new();
        let mut b1 = crate::bot::FastBot::new();
        let mut b2 = crate::bot::FastBot::new();
        let mut b3 = crate::bot::FastBot::new();
        let mut refs: [&mut dyn BotPolicy; 4] = [&mut b0, &mut b1, &mut b2, &mut b3];
        let (_outcome, mut partial) =
            play_round_recording_mjai(&mut round, &mut refs, 0).expect("Record full round");
        // Truncate mid-round after ~6 events (no hora/ryukyoku/end_kyoku)
        let cut = partial.events.len().min(8);
        partial.events.truncate(cut);
        let snaps = replay_kyoku_snapshots(&partial, rules).expect("Replay partial kyoku");
        assert!(
            !snaps.is_empty(),
            "Partially-played kyoku must produce decision snapshots"
        );
        for snap in &snaps {
            assert_eq!(snap.round_state.total_accounted_tiles(), WALL_SIZE_4P);
        }
    }
}
