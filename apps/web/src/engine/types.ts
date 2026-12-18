/**
 * Core TypeScript domain types, Riichi rule presets (`mahjong_soul`, `tenhou`, `classic_hmr`),
 * tile helpers, and frontend mirrors of Rust Houou 4P/3P calibration formulas.
 */

export type RulePreset = 'mahjong_soul' | 'tenhou' | 'classic_hmr' | 'custom';
export type PracticeMode = 'normal' | 'chinitsu' | 'honitsu' | 'kokushi';
export type Wind = 'east' | 'south' | 'west' | 'north';
export type WindProgressionMode = 'fixed' | 'random' | 'tonpuu' | 'hanchan';

export interface KyokuSlot {
  roundWind: Wind;
  seatWind: Wind;
  kyokuNum: number;
  shortLabel: string;
  fullLabel: string;
}

export const TONPUU_SEQUENCE: KyokuSlot[] = [
  { roundWind: 'east', seatWind: 'east', kyokuNum: 1, shortLabel: 'E1', fullLabel: 'East 1' },
  { roundWind: 'east', seatWind: 'north', kyokuNum: 2, shortLabel: 'E2', fullLabel: 'East 2' },
  { roundWind: 'east', seatWind: 'west', kyokuNum: 3, shortLabel: 'E3', fullLabel: 'East 3' },
  { roundWind: 'east', seatWind: 'south', kyokuNum: 4, shortLabel: 'E4', fullLabel: 'East 4' },
];

export const HANCHAN_SEQUENCE: KyokuSlot[] = [
  ...TONPUU_SEQUENCE,
  { roundWind: 'south', seatWind: 'east', kyokuNum: 1, shortLabel: 'S1', fullLabel: 'South 1' },
  { roundWind: 'south', seatWind: 'north', kyokuNum: 2, shortLabel: 'S2', fullLabel: 'South 2' },
  { roundWind: 'south', seatWind: 'west', kyokuNum: 3, shortLabel: 'S3', fullLabel: 'South 3' },
  { roundWind: 'south', seatWind: 'south', kyokuNum: 4, shortLabel: 'S4', fullLabel: 'South 4' },
];

export const SANMA_TONPUU_SEQUENCE: KyokuSlot[] = [
  { roundWind: 'east', seatWind: 'east', kyokuNum: 1, shortLabel: 'E1', fullLabel: 'East 1' },
  { roundWind: 'east', seatWind: 'west', kyokuNum: 2, shortLabel: 'E2', fullLabel: 'East 2' },
  { roundWind: 'east', seatWind: 'south', kyokuNum: 3, shortLabel: 'E3', fullLabel: 'East 3' },
];

export const SANMA_HANCHAN_SEQUENCE: KyokuSlot[] = [
  ...SANMA_TONPUU_SEQUENCE,
  { roundWind: 'south', seatWind: 'east', kyokuNum: 1, shortLabel: 'S1', fullLabel: 'South 1' },
  { roundWind: 'south', seatWind: 'west', kyokuNum: 2, shortLabel: 'S2', fullLabel: 'South 2' },
  { roundWind: 'south', seatWind: 'south', kyokuNum: 3, shortLabel: 'S3', fullLabel: 'South 3' },
];

export function getWindSequence(mode: WindProgressionMode, sanma = false): KyokuSlot[] | null {
  if (mode === 'tonpuu') return sanma ? SANMA_TONPUU_SEQUENCE : TONPUU_SEQUENCE;
  if (mode === 'hanchan') return sanma ? SANMA_HANCHAN_SEQUENCE : HANCHAN_SEQUENCE;
  return null;
}

export function getKyokuSlot(
  mode: WindProgressionMode,
  kyokuIndex: number,
  sanma = false,
): KyokuSlot | null {
  const seq = getWindSequence(mode, sanma);
  if (!seq) return null;
  const clamped = Math.max(0, Math.min(seq.length - 1, Math.trunc(kyokuIndex)));
  return seq[clamped];
}

export function pickRandomWinds(sanma = false): { round_wind: Wind; seat_wind: Wind } {
  const rounds: Wind[] = ['east', 'south'];
  const seats: Wind[] = sanma ? ['east', 'south', 'west'] : ['east', 'south', 'west', 'north'];
  return {
    round_wind: rounds[Math.floor(Math.random() * rounds.length)],
    seat_wind: seats[Math.floor(Math.random() * seats.length)],
  };
}
export type AssistGrade = 'optimal' | 'excellent' | 'good' | 'fair' | 'poor' | 'blunder';
export type YakuFilterLogic = 'and' | 'or';
export type TerminologyPreset = 'romaji' | 'translated' | 'jp_kanji';
export type ThemeId = 'felt' | 'dark' | 'light' | 'high_contrast';
export type TileSetId =
  'classic' | 'black' | 'vintage_bone' | 'midnight_jade' | 'sakura' | 'colorblind';
export type TileBackId = 'auto' | 'red' | 'emerald' | 'blue' | 'gold' | 'obsidian' | 'sakura';
export type TileIndicesMode = 'off' | 'manzu_honors' | 'all';
export type AssistBadgeStyle = 'classic' | 'ev_loss';

export interface Tile {
  kind: number; // 0..33
  is_red: boolean;
}

export interface Rules {
  preset: RulePreset;
  mode: PracticeMode;
  sanma: boolean;
  sanma_kita: boolean;
  ankan?: boolean;
  max_turns: number;
  round_wind: Wind;
  seat_wind: Wind;
  akadora: boolean;
  kiriage_mangan: boolean;
  kazoe_yakuman: boolean;
  double_yakuman: boolean;
  ippatsu: boolean;
  double_riichi: boolean;
  haitei: boolean;
  uradora: boolean;
  double_wind_pair_4fu: boolean;
  tenpai_exact_without_replacement: boolean;
  kuitan?: boolean;
  double_ron?: boolean;
  kuikae_allowed?: boolean;
  abortive_draws?: boolean;
  nagashi_mangan?: boolean;
  starting_score_4p?: number;
  return_score_4p?: number;
  starting_score_3p?: number;
  return_score_3p?: number;
  sanma_noten_bappu?: number;
  sanma_kita_chankan?: boolean;
}

export const RULES_PRESETS: Record<Exclude<RulePreset, 'custom'>, Rules> = {
  mahjong_soul: {
    preset: 'mahjong_soul',
    mode: 'normal',
    sanma: false,
    sanma_kita: true,
    ankan: true,
    max_turns: 18,
    round_wind: 'east',
    seat_wind: 'east',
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
    kuitan: true,
    double_ron: true,
    kuikae_allowed: false,
    abortive_draws: true,
    nagashi_mangan: true,
    starting_score_4p: 25000,
    return_score_4p: 30000,
    starting_score_3p: 35000,
    return_score_3p: 40000,
    sanma_noten_bappu: 2000,
    sanma_kita_chankan: true,
  },
  tenhou: {
    preset: 'tenhou',
    mode: 'normal',
    sanma: false,
    sanma_kita: true,
    ankan: true,
    max_turns: 18,
    round_wind: 'east',
    seat_wind: 'east',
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
    kuitan: true,
    double_ron: true,
    kuikae_allowed: false,
    abortive_draws: true,
    nagashi_mangan: true,
    starting_score_4p: 25000,
    return_score_4p: 30000,
    starting_score_3p: 35000,
    return_score_3p: 40000,
    sanma_noten_bappu: 2000,
    sanma_kita_chankan: true,
  },
  classic_hmr: {
    preset: 'classic_hmr',
    mode: 'normal',
    sanma: false,
    sanma_kita: true,
    ankan: false,
    max_turns: 18,
    round_wind: 'east',
    seat_wind: 'east',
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
    kuitan: true,
    double_ron: true,
    kuikae_allowed: false,
    abortive_draws: true,
    nagashi_mangan: true,
    starting_score_4p: 25000,
    return_score_4p: 30000,
    starting_score_3p: 35000,
    return_score_3p: 40000,
    sanma_noten_bappu: 2000,
    sanma_kita_chankan: true,
  },
};

export interface DealtHand {
  hand13: Tile[];
  draws: Tile[];
  rinshan_draws?: Tile[];
  dora_indicator: Tile;
  uradora_indicator: Tile;
  kandora_indicators?: Tile[];
  kan_uradora_indicators?: Tile[];
  seed: number;
}

export type EvModel = 'solo' | 'realistic_4p';
export type FuritenMode = 'ignore' | 'penalize';

export interface EvOptions {
  evaluate_backtrack_at_root: boolean;
  allow_tegawari: boolean;
  improve_1shanten?: boolean;
  max_ev_shanten: number;
  max_cache_states: number;
  ev_model?: EvModel;
  furiten_mode?: FuritenMode;
  furiten_k?: number;
  realistic_furiten?: boolean;
  realistic_ron?: boolean;
  realistic_cutoff?: boolean;
  realistic_k_riichi?: number;
  realistic_k_dama?: number;
  realistic_ippatsu_keep?: number;
  realistic_wait_weights?: boolean;
  realistic_seat_adjustments?: boolean;
  compute_open_ev?: boolean;
}

export type FuritenRisk = 'guaranteed' | 'likely';

/** Threshold (conditional probability of furiten tenpai) above which a discard gets the likely `F` marker. */
export const FURITEN_LIKELY_THRESHOLD = 0.25;
export const FURITEN_GUARANTEED_THRESHOLD = 0.99;

export interface DiscardAnalysis {
  discard: Tile;
  shanten: number;
  ukeire_tiles: number[];
  ukeire_count: number;
  is_furiten?: boolean;
  /** Conditional probability (0..1) that optimal tenpai paths from this discard end in a furiten wait. */
  furiten_prob?: number;
  ev_computed: boolean;
  expected_score: number;
  win_prob: number;
  tenpai_prob: number;
  avg_win_score: number;
  ev_loss: number;
  grade: AssistGrade;
  open_ev_computed?: boolean;
  open_expected_score?: number;
  open_win_prob?: number;
  open_tenpai_prob?: number;
  open_avg_win_score?: number;
  open_call_defense_cost?: number;
}

export function classifyFuritenRisk(cand?: DiscardAnalysis | null): FuritenRisk | undefined {
  if (!cand) return undefined;
  const prob = cand.furiten_prob ?? (cand.is_furiten ? 1 : 0);
  if (cand.is_furiten || prob >= FURITEN_GUARANTEED_THRESHOLD) return 'guaranteed';
  if (prob >= FURITEN_LIKELY_THRESHOLD) return 'likely';
  return undefined;
}

export interface KitaAnalysis {
  shanten?: number;
  ev_computed: boolean;
  expected_score: number;
  win_prob: number;
  tenpai_prob: number;
  avg_win_score: number;
  ev_loss: number;
  grade: AssistGrade;
  open_ev_computed?: boolean;
  open_expected_score?: number;
  open_win_prob?: number;
  open_tenpai_prob?: number;
  open_avg_win_score?: number;
  open_call_defense_cost?: number;
}

export interface AnkanAnalysis {
  tile: Tile;
  shanten: number;
  ev_computed: boolean;
  expected_score: number;
  win_prob: number;
  tenpai_prob: number;
  avg_win_score: number;
  ev_loss: number;
  grade: AssistGrade;
  open_ev_computed?: boolean;
  open_expected_score?: number;
  open_win_prob?: number;
  open_tenpai_prob?: number;
  open_avg_win_score?: number;
  open_call_defense_cost?: number;
}

export interface RiichiAnkanDecisionResult {
  can_ankan: boolean;
  ankan_ev: number;
  ankan_win_prob: number;
  tsumogiri_ev: number;
  tsumogiri_win_prob: number;
  recommend_ankan: boolean;
  ev_diff: number;
}

export interface HandAnalysisResult {
  current_shanten: number;
  turn: number;
  max_turns: number;
  best_ev: number;
  candidates: DiscardAnalysis[];
  kita_candidate?: KitaAnalysis | null;
  ankan_candidates?: AnkanAnalysis[];
  states_visited: number;
  truncated: boolean;
}

export interface RiichiDecisionResult {
  is_tenpai: boolean;
  is_furiten?: boolean;
  riichi_ev: number;
  riichi_win_prob: number;
  riichi_avg_win_score: number;
  riichi_stick_cost?: number;
  dama_ev: number;
  dama_win_prob: number;
  dama_avg_win_score: number;
  dama_stick_cost?: number;
  pure_dama_ev?: number;
  pure_dama_win_prob?: number;
  pure_dama_avg_win_score?: number;
  recommend_riichi: boolean;
  ev_diff: number;
}

export interface YakuEntry {
  yaku: string;
  han: number;
}

export interface ScoreResult {
  points: number;
  han: number;
  fu: number;
  yakuman_mult: number;
  tier: string;
  yaku: YakuEntry[];
  dora: number;
  akadora: number;
  uradora: number;
  kita_dora?: number;
}

export type TurnActionKind = 'discard' | 'riichi' | 'dama' | 'ankan' | 'kita';

export interface DiscardEntry {
  tile: Tile;
  isRiichi: boolean;
  turn: number;
}

export interface TurnLogEntry {
  turn: number;
  hand13: Tile[];
  drawn: Tile;
  discards_before: DiscardEntry[];
  chosen_discard: Tile;
  declared_riichi: boolean;
  called_kita?: boolean;
  kita_count_before?: number;
  called_ankan?: boolean;
  ankans_before?: Tile[][];
  dora_indicators_before?: Tile[];
  was_riichi_locked: boolean;
  shanten_before: number;
  shanten_after: number;
  ev_computed: boolean;
  chosen_ev: number | null;
  best_ev: number | null;
  best_discard: Tile | null;
  best_action?: TurnActionKind;
  ev_loss: number;
  grade: AssistGrade | null;
}

export function gradeFromEvRatio(ev: number, bestEv: number): AssistGrade {
  if (bestEv <= 1e-6) return 'optimal';
  const ratio = ev / bestEv;
  if (ratio >= 0.9999) return 'optimal';
  if (ratio >= 0.9) return 'excellent';
  if (ratio >= 0.8) return 'good';
  if (ratio >= 0.7) return 'fair';
  if (ratio >= 0.6) return 'poor';
  return 'blunder';
}

export interface HandRecord {
  id?: number;
  timestamp_ms: number;
  profile_id: string;
  mode: PracticeMode;
  ev_model?: EvModel;
  sanma?: boolean;
  kita_count?: number;
  ankan_count?: number;
  preset_name: string;
  starting_shanten: number;
  ending_shanten: number;
  shanten_by_turn: number[];
  won: boolean;
  tenpai: boolean;
  riichi: boolean;
  riichi_turn: number | null;
  tenpai_turn: number | null;
  win_turn: number | null;
  score: number;
  han: number;
  fu: number;
  yaku: string[];
  dora: number;
  akadora: number;
  uradora: number;
  final_hand_counts: number[];
  winning_tile: number | null;
  dora_indicator: number;
  total_ev_loss: number;
  initial_mpsz: string;
  // Extended client-side replay & turn-by-turn review fields (optional for legacy records)
  dora_indicator_tile?: Tile;
  uradora_indicator_tile?: Tile;
  turn_log?: TurnLogEntry[];
  winning_tile_obj?: Tile;
  final_hand13?: Tile[];
  final_discards?: DiscardEntry[];
  final_ankans?: Tile[][];
  final_dora_indicators?: Tile[];
  final_uradora_indicators?: Tile[];
  seed?: number;
  round_wind?: Wind;
  seat_wind?: Wind;
}

export interface AnalysisFilter {
  recent_n: number | null;
  mode: PracticeMode | null;
  sanma?: boolean | null;
  min_start_shanten: number | null;
  max_start_shanten: number | null;
  min_end_shanten: number | null;
  max_end_shanten: number | null;
  riichi: boolean | null;
  required_yaku: string[];
  yaku_logic: YakuFilterLogic | null;
}

export interface YakuStatRow {
  yaku: string;
  count: number;
  pct_of_wins: number;
  pct_of_all_hands: number;
}

export interface TileStatRow {
  kind: number;
  in_tenpai_count: number;
  in_win_count: number;
  winning_tile_count: number;
}

export interface ScoreBucket {
  label: string;
  min_score: number;
  max_score: number;
  count: number;
  pct_of_wins: number;
}

export interface DetailedAnalysisReport {
  hands_played: number;
  expected_value: number;
  avg_win_score: number;
  win_count: number;
  tenpai_count: number;
  noten_count: number;
  win_rate: number;
  tenpai_rate: number;
  noten_rate: number;
  riichi_count: number;
  riichi_rate: number;
  riichi_win_count: number;
  riichi_success_rate: number;
  avg_riichi_turn: number;
  avg_tenpai_turn: number;
  avg_win_turn: number;
  avg_ev_loss_per_hand: number;
  avg_shanten_by_turn: number[];
  start_shanten_dist: Record<string, number>;
  end_shanten_dist: Record<string, number>;
  yaku_stats: YakuStatRow[];
  score_buckets: ScoreBucket[];
  tile_stats: TileStatRow[];
}

export interface CustomScenario {
  hand: Tile[];
  dora_indicators: Tile[];
  discards: Tile[];
  turn: number;
  kita_count?: number;
  ankans?: Tile[][];
  mode?: PracticeMode;
  sanma?: boolean;
  round_wind?: Wind;
  seat_wind?: Wind;
  ev_model?: EvModel;
}

export const GRADE_SYMBOLS: Record<AssistGrade, string> = {
  optimal: '☆',
  excellent: '◎',
  good: '○',
  fair: '△',
  poor: '×',
  blunder: '－',
};

export function tileKey(tile: Tile): string {
  return `${tile.kind}${tile.is_red ? 'r' : ''}`;
}

export function tileAkadoraBit(tile: Tile): number {
  if (!tile.is_red) return 0;
  if (tile.kind === 4) return 1;
  if (tile.kind === 13) return 2;
  if (tile.kind === 22) return 4;
  return 0;
}

export function kindToMpsz(kind: number, isRed = false): string {
  if (isRed) {
    if (kind === 4) return '0m';
    if (kind === 13) return '0p';
    if (kind === 22) return '0s';
  }
  if (kind < 9) return `${kind + 1}m`;
  if (kind < 18) return `${kind - 8}p`;
  if (kind < 27) return `${kind - 17}s`;
  return `${kind - 26}z`;
}

export function tileSvgFilename(tile: Tile): string {
  const k = tile.kind;
  if (!Number.isInteger(k) || k < 0 || k > 33) return 'Back.svg';
  if (k < 9) return tile.is_red && k === 4 ? 'Man5-Dora.svg' : `Man${k + 1}.svg`;
  if (k < 18) return tile.is_red && k === 13 ? 'Pin5-Dora.svg' : `Pin${k - 8}.svg`;
  if (k < 27) return tile.is_red && k === 22 ? 'Sou5-Dora.svg' : `Sou${k - 17}.svg`;
  const honors = ['Ton.svg', 'Nan.svg', 'Shaa.svg', 'Pei.svg', 'Haku.svg', 'Hatsu.svg', 'Chun.svg'];
  return honors[k - 27] ?? 'Back.svg';
}

export function tileShortIndex(kind: number): string {
  if (kind < 27) return String((kind % 9) + 1);
  return ['E', 'S', 'W', 'N', 'Wh', 'G', 'R'][kind - 27] ?? '?';
}

export function tileAccessibleName(tile: Tile): string {
  const k = tile.kind;
  const redPrefix = tile.is_red ? 'Red ' : '';
  if (k < 9) return `${redPrefix}${k + 1} of Characters (${kindToMpsz(k, tile.is_red)})`;
  if (k < 18) return `${redPrefix}${k - 8} of Circles (${kindToMpsz(k, tile.is_red)})`;
  if (k < 27) return `${redPrefix}${k - 17} of Bamboo (${kindToMpsz(k, tile.is_red)})`;
  const names = [
    'East Wind (1z)',
    'South Wind (2z)',
    'West Wind (3z)',
    'North Wind (4z)',
    'White Dragon (5z)',
    'Green Dragon (6z)',
    'Red Dragon (7z)',
  ];
  return names[k - 27] ?? 'Tile';
}

export function sortTiles(tiles: Tile[]): Tile[] {
  return [...tiles].sort((a, b) => a.kind - b.kind || Number(b.is_red) - Number(a.is_red));
}

/**
 * Mirrors Rust's 2-opponent scaling of the Realistic draw factor `k` in 3-player Sanma:
 * `k_3p = clamp(1 + (k_4p - 1) * (2/3), 1.0, 3.0)`.
 * Keeps the user's saved 4P `k` setting intact while reflecting exact 3P solver calibration.
 */
export function effectiveRealisticK(rawK: number, sanma: boolean): number {
  const clamped = Math.max(1.0, Math.min(4.0, rawK));
  if (!sanma) return clamped;
  return Math.max(1.0, Math.min(3.0, 1.0 + (clamped - 1.0) * (2 / 3)));
}

/**
 * Mirrors Rust's `effective_realistic_k_riichi`: applies 3P 2-opponent scaling (`2/3`),
 * or 4P Houou Oya (`0.75×`) / Ko (`13/12×`) seat adjustment on `(k - 1)` when enabled.
 */
export function effectiveRealisticKRiichi(
  rawK: number,
  sanma: boolean,
  isDealer: boolean,
  seatAdjustments: boolean,
): number {
  const clamped = Math.max(1.0, Math.min(4.0, rawK));
  if (sanma) {
    return Math.max(1.0, Math.min(3.0, 1.0 + (clamped - 1.0) * (2 / 3)));
  }
  if (!seatAdjustments) return clamped;
  const scale = isDealer ? 0.75 : 13 / 12;
  return Math.max(1.0, Math.min(4.0, 1.0 + (clamped - 1.0) * scale));
}

export { encodeQuizUrl, parseQuizHash, type QuizUrlParams } from './quizUrl';

export interface YakuDiscardCandidate {
  discard: Tile;
  target_win_prob: number;
  total_ev: number;
  strict_ev: number;
}

export interface YakuOddsResult {
  incompatible: boolean;
  incompatible_reason: string | null;
  simulations: number;
  target_win_prob: number;
  target_tenpai_prob: number;
  target_avg_score: number;
  target_avg_han: number;
  strict_ev: number;
  strict_ev_std_err?: number;
  total_win_prob: number;
  total_ev: number;
  total_ev_std_err?: number;
  best_discard: Tile | null;
  best_discard_target_prob: number;
  candidate_discards: YakuDiscardCandidate[];
}

export type ExplainActionKind = 'discard' | 'kita' | 'ankan';

export interface YakuBreakdownItem {
  yaku: string;
  prob: number;
}

export interface WaitBreakdownItem {
  waits: number[];
  prob: number;
  avg_remaining: number;
  furiten_prob: number;
}

export interface DiscardYakuBreakdown {
  win_prob: number;
  avg_win_score: number;
  avg_han: number;
  avg_dora: number;
  avg_akadora: number;
  avg_uradora: number;
  avg_kita_dora: number;
  yaku: YakuBreakdownItem[];
  tenpai_prob: number;
  avg_wait_outs: number;
  waits: WaitBreakdownItem[];
}

export interface ChaseableYakuGroup {
  id: 'common' | 'two_three_han' | 'flush' | 'other' | 'yakuman';
  yaku: readonly string[];
}

export const CHASEABLE_YAKU_GROUPS: readonly ChaseableYakuGroup[] = [
  {
    id: 'common',
    yaku: ['tanyao', 'pinfu', 'iipeikou', 'round_wind', 'seat_wind', 'haku', 'hatsu', 'chun'],
  },
  {
    id: 'two_three_han',
    yaku: [
      'chiitoitsu',
      'sanshoku_doujun',
      'ittsu',
      'chanta',
      'junchan',
      'toitoi',
      'sanankou',
      'sanshoku_doukou',
      'honroutou',
      'shousangen',
      'ryanpeikou',
    ],
  },
  {
    id: 'flush',
    yaku: ['honitsu', 'chinitsu'],
  },
  {
    id: 'other',
    yaku: ['riichi', 'double_riichi', 'ippatsu', 'menzen_tsumo', 'haitei', 'houtei'],
  },
  {
    id: 'yakuman',
    yaku: [
      'kokushi_musou',
      'suuankou',
      'daisangen',
      'shousuushii',
      'daisuushii',
      'tsuuiisou',
      'chinroutou',
      'ryuuiisou',
      'chuuren_poutou',
    ],
  },
] as const;

export const ALL_YAKU_KEYS = [
  'menzen_tsumo',
  'riichi',
  'double_riichi',
  'ippatsu',
  'haitei',
  'houtei',
  'rinshan_kaihou',
  'pinfu',
  'tanyao',
  'iipeikou',
  'round_wind',
  'seat_wind',
  'haku',
  'hatsu',
  'chun',
  'sanshoku_doujun',
  'ittsu',
  'chanta',
  'chiitoitsu',
  'toitoi',
  'sanankou',
  'sankantsu',
  'sanshoku_doukou',
  'honroutou',
  'shousangen',
  'honitsu',
  'junchan',
  'ryanpeikou',
  'chinitsu',
  'tenhou',
  'chiihou',
  'chankan',
  'kokushi_musou',
  'kokushi13_wait',
  'suuankou',
  'suuankou_tanki',
  'daisangen',
  'shousuushii',
  'daisuushii',
  'tsuuiisou',
  'chinroutou',
  'ryuuiisou',
  'chuuren_poutou',
  'junsei_chuuren',
  'suukantsu',
] as const;

// ============================================================================
// Phase 5: 4-Player Engine, Safety, Open Call Judgment, and MJAI Log Types
// ============================================================================

export type CallFrom = 'self_seat' | 'kamicha' | 'toimen' | 'shimocha';

export type CalledMeld =
  | { kind: 'chi'; start: number; called_tile: Tile; red_mask: number }
  | { kind: 'pon'; tile: number; from: CallFrom; red_count: number }
  | { kind: 'daiminkan'; tile: number; from: CallFrom; red_count: number }
  | { kind: 'ankan'; tile: number; red_count: number }
  | { kind: 'kakan'; tile: number; from: CallFrom; red_count: number };

export type SafetyCategory =
  'absolute_safe' | 'very_safe' | 'moderate_safe' | 'risky' | 'dangerous';

export interface FlushBias {
  suit: number;
  strength_pct: number;
}

export interface OpponentThreat {
  seat: number;
  is_dealer: boolean;
  is_riichi: boolean;
  open_melds_count: number;
  tenpai_prob: number;
  expected_win_cost: number;
  live_suji_count: number;
  total_suji_count: number;
  flush_bias: FlushBias | null;
}

export interface TileSafety {
  tile_kind: number;
  deal_in_prob: number;
  expected_loss: number;
  category: SafetyCategory;
  reasons: string[];
  per_opponent_prob: [number, number][];
}

export type PushFoldVerdict = 'push' | 'fold' | 'borderline';

export interface PushDiscardEval {
  discard_kind: number;
  shanten_after: number;
  offense_ev: number;
  immediate_loss: number;
  future_push_loss: number;
  net_push_ev: number;
  safety: TileSafety;
}

export interface PushFoldResult {
  verdict: PushFoldVerdict;
  best_push_discard: number;
  best_push_ev: number;
  best_fold_discard: number;
  best_fold_ev: number;
  ev_diff: number;
  passive_loss_on_fold: number;
  threats: OpponentThreat[];
  discards: PushDiscardEval[];
}

export interface CallOptionAnalysis {
  meld: CalledMeld;
  discard: Tile | null;
  shanten_after: number;
  raw_ev: number;
  defense_penalty: number;
  net_ev: number;
  win_prob: number;
  tenpai_prob: number;
  avg_win_score: number;
  ev_diff_vs_pass: number;
}

export interface CallDecisionResult {
  pass_ev: number;
  pass_win_prob: number;
  pass_tenpai_prob: number;
  pass_avg_win_score: number;
  options: CallOptionAnalysis[];
  recommend_call: boolean;
  best_option_index: number | null;
  ev_diff: number;
}

export type BotKind = 'fast' | 'houou_analytical';
export type MatchLength = 'east_only' | 'hanchan';

export interface HandCounts4p {
  counts: number[];
  akadora: number;
}

export interface RiverTile4p {
  tile: Tile;
  is_tedashi: boolean;
  is_riichi: boolean;
  was_called: boolean;
}

export interface SeatState4p {
  seat: number;
  hand: HandCounts4p;
  last_draw?: Tile | null;
  melds: CalledMeld[];
  kita_tiles?: Tile[];
  river: RiverTile4p[];
  riichi_turn?: number | null;
  is_double_riichi: boolean;
  ippatsu_active: boolean;
  temporary_furiten: boolean;
  riichi_furiten: boolean;
  kuikae_forbidden_mask: number;
  post_riichi_passed_mask: number;
  pao_daisangen?: number | null;
  pao_daisuushii?: number | null;
  nagashi_eligible: boolean;
  score: number;
}

export interface Wall136 {
  tiles: Tile[];
  live_cursor: number;
  dead_wall_draws: number;
  dora_count: number;
  seed: number;
}

export interface RonWinner4p {
  seat: number;
  score: ScoreResult;
  pao_seat: number | null;
}

export type AbortiveDrawKind =
  'kyuushu_kyuuhai' | 'suufon_renda' | 'suukaikan' | 'suucha_riichi' | 'sanchahou';

export type RoundOutcome4p =
  | {
      type: 'tsumo';
      winner: number;
      score: ScoreResult;
      point_deltas: [number, number, number, number];
      pao_seat?: number | null;
    }
  | {
      type: 'ron';
      loser: number;
      winners: RonWinner4p[];
      point_deltas: [number, number, number, number];
    }
  | {
      type: 'exhaustive_draw';
      tenpai_seats: [boolean, boolean, boolean, boolean];
      nagashi_seats: [boolean, boolean, boolean, boolean];
      point_deltas: [number, number, number, number];
    }
  | {
      type: 'abortive_draw';
      kind: AbortiveDrawKind;
    };

export type RoundPhase4p =
  | {
      phase: 'awaiting_turn_action';
      seat: number;
      after_rinshan: boolean;
      after_call: boolean;
    }
  | {
      phase: 'awaiting_calls';
      discarder: number;
      tile: Tile;
      pending_riichi: boolean;
      is_chankan: boolean;
      chankan_is_ankan: boolean;
      chankan_is_kita?: boolean;
    }
  | {
      phase: 'round_over';
      outcome: RoundOutcome4p;
    };

export type TurnAction4p =
  | { action: 'discard'; tile: Tile; declare_riichi: boolean }
  | { action: 'tsumo' }
  | { action: 'ankan'; kind: number }
  | { action: 'kakan'; kind: number }
  | { action: 'kita' }
  | { action: 'kyuushu_kyuuhai' };

export type CallAction4p =
  | { action: 'pass' }
  | { action: 'ron' }
  | { action: 'chi'; meld: CalledMeld }
  | { action: 'pon'; meld: CalledMeld }
  | { action: 'daiminkan'; meld: CalledMeld };

export interface RoundState4p {
  round_wind: Wind;
  kyoku: number;
  dealer: number;
  honba: number;
  riichi_sticks: number;
  rules: Rules;
  wall: Wall136;
  seats: [SeatState4p, SeatState4p, SeatState4p, SeatState4p];
  phase: RoundPhase4p;
  any_call_made: boolean;
  kans_by_seat: [number, number, number, number];
  pending_kandora: number;
}

export interface MatchState4p {
  length: MatchLength;
  rules: Rules;
  round_wind: Wind;
  kyoku: number;
  dealer: number;
  honba: number;
  riichi_sticks: number;
  scores: [number, number, number, number];
  round_number: number;
  base_seed: number;
  match_over: boolean;
  round: RoundState4p;
}

export interface Match4pStepOutput {
  match_state: MatchState4p;
  legal_turn_actions: TurnAction4p[];
  legal_call_actions: CallAction4p[];
  acted_seat: number | null;
  acted_summary: string | null;
}

export type TableScoreMode = 'standard' | 'simulated' | 'custom';

export interface MatchStartConfig4p {
  round_wind: Wind;
  kyoku: number;
  honba?: number;
  riichi_sticks?: number;
  scores?: [number, number, number, number] | null;
  simulate_scores?: boolean;
}

export interface SimulatedTableSituation {
  scores: [number, number, number, number];
  honba: number;
  riichi_sticks: number;
  rounds_simulated: number;
}

export interface CustomSeatSpec4p {
  hand: Tile[] | null;
  melds: CalledMeld[];
  river: RiverTile4p[];
  kita_count: number;
  score: number;
}

export interface CustomTableSpec4p {
  rules: Rules;
  round_wind: Wind;
  kyoku: number;
  honba: number;
  riichi_sticks: number;
  active_seat: number;
  dora_indicators: Tile[];
  seats: CustomSeatSpec4p[];
  call_window_discarder: number | null;
}

export interface OpenDiscardCoachRow {
  discard: Tile;
  shanten: number;
  ukeire_count: number;
  ukeire_tiles: { kind: number; remaining: number }[];
  is_furiten: boolean;
  ev_computed: boolean;
  expected_score: number;
  ev_loss: number;
  win_prob: number;
  tenpai_prob: number;
  avg_win_score: number;
  grade: AssistGrade;
}

export interface RiichiDecisionEntry {
  tile: Tile;
  decision: RiichiDecisionResult;
}

export interface Coach4pAnalysis {
  seat: number;
  shanten: number;
  is_open: boolean;
  turn: number;
  kita_dora: number;
  is_double_riichi_eligible: boolean;
  seat_wind: Wind;
  round_wind: Wind;
  dora_indicators: number[];
  remaining_by_kind: number[];
  table_ron_weights?: number[] | null;
  table_cutoff_bonus: number;
  table_renchan_bonus?: number;
  threats: OpponentThreat[];
  tile_safeties: TileSafety[];
  push_fold: PushFoldResult | null;
  discard_analysis: HandAnalysisResult | null;
  open_discards: OpenDiscardCoachRow[];
  call_decision: CallDecisionResult | null;
  riichi_decision: RiichiDecisionResult | null;
  riichi_decisions: RiichiDecisionEntry[];
}

export interface Sim4pReport {
  player_count?: number;
  rounds_played: number;
  matches_played: number;
  wins: number;
  tsumo_wins: number;
  ron_wins: number;
  double_rons: number;
  exhaustive_draws: number;
  abortive_draws: number;
  nagashi_mangan_count: number;
  riichi_declarations: number;
  open_call_seat_rounds: number;
  deal_in_count: number;
  total_win_points: number;
  total_deal_in_points: number;
  total_win_turns: number;
  placement_counts: [number, number, number, number];
  seat_score_totals: [number, number, number, number];
}

export type LogFormat = 'mjai_jsonl' | 'tenhou_json' | 'tenhou_mjlog_xml' | 'futari_recorded';

export interface ParsedKyoku {
  index: number;
  round_wind: Wind;
  kyoku_number: number;
  dealer: number;
  honba: number;
  kyotaku: number;
  start_scores: [number, number, number, number];
  end_scores: [number, number, number, number];
  dora_markers: Tile[];
  events: unknown[];
}

export interface ParsedGameLog {
  format: LogFormat;
  player_names: [string, string, string, string];
  rules: Rules;
  kyokus: ParsedKyoku[];
}

export type SnapshotKind =
  { kind: 'turn_decision' } | { kind: 'call_window'; discarder: number; tile: Tile };

export interface TurnSnapshot {
  turn_index: number;
  actor: number;
  kind: SnapshotKind;
  actual_action_label: string;
  actual_tile: Tile | null;
  round_state: RoundState4p;
}

export interface BranchRolloutReport {
  trials: number;
  actor: number;
  start_score: number;
  avg_end_score: number;
  avg_point_delta: number;
  win_rate: number;
  deal_in_rate: number;
  draw_rate: number;
  other_win_rate: number;
  avg_win_score: number;
}

/** Converts a Rust `HandCounts` (`counts[34]` + `akadora` bitmask) into a sorted `Tile[]` list. */
export function handCountsToTiles(hand: HandCounts4p, lastDraw?: Tile | null): Tile[] {
  const tiles: Tile[] = [];
  const akaBits: Record<number, number> = { 4: 1, 13: 2, 22: 4 };
  let skippedLastDraw = false;

  for (let k = 0; k < 34; k++) {
    const cnt = hand.counts[k] ?? 0;
    if (cnt <= 0) continue;
    const akaBit = akaBits[k] ?? 0;
    let redLeft = akaBit !== 0 && (hand.akadora & akaBit) !== 0 ? 1 : 0;
    for (let i = 0; i < cnt; i++) {
      const isRed = redLeft > 0;
      if (isRed) redLeft -= 1;
      const t: Tile = { kind: k, is_red: isRed };
      if (
        !skippedLastDraw &&
        lastDraw &&
        lastDraw.kind === t.kind &&
        lastDraw.is_red === t.is_red
      ) {
        skippedLastDraw = true;
        continue;
      }
      tiles.push(t);
    }
  }
  if (skippedLastDraw && lastDraw) {
    tiles.push(lastDraw);
  }
  return tiles;
}

/** Extracts the physical `Tile[]` sequence of a `CalledMeld` for UI rendering. */
export function calledMeldToTiles(meld: CalledMeld): Tile[] {
  if (meld.kind === 'chi') {
    return [0, 1, 2].map((off) => ({
      kind: meld.start + off,
      is_red: (meld.red_mask & (1 << off)) !== 0,
    }));
  }
  const len = meld.kind === 'pon' ? 3 : 4;
  return Array.from({ length: len }, (_, i) => ({
    kind: meld.tile,
    is_red: i < meld.red_count,
  }));
}

/** Computes remaining live wall tiles from a `Wall136` snapshot (supports 4P 136-tile and 3P 108-tile walls). */
export function wall136LiveRemaining(wall: Wall136): number {
  const wallLen = wall.tiles.length || 136;
  const liveEnd = Math.max(0, wallLen - 14 - wall.dead_wall_draws);
  return Math.max(0, liveEnd - wall.live_cursor);
}

/** Returns revealed Dora indicator tiles (`1..=5`) from a `Wall136` snapshot (supports 4P & 3P). */
export function wall136DoraIndicators(wall: Wall136): Tile[] {
  const wallLen = wall.tiles.length || 136;
  const start = Math.max(0, wallLen - 10);
  const n = Math.min(5, Math.max(1, wall.dora_count));
  return wall.tiles.slice(start, start + n);
}
