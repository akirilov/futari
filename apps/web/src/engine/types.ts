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

export function indicatorToDoraKind(ind: number, sanma = false): number {
  if (ind < 9) {
    if (sanma && ind === 0) return 8;
    return ind === 8 ? 0 : ind + 1;
  }
  if (ind < 18) return ind === 17 ? 9 : ind + 1;
  if (ind < 27) return ind === 26 ? 18 : ind + 1;
  if (ind < 31) return ind === 30 ? 27 : ind + 1;
  return ind === 33 ? 31 : ind + 1;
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

export interface QuizUrlParams {
  handMpsz: string;
  doraMpsz: string;
  turn: number;
  preset: RulePreset;
  quiz: boolean;
  discardsMpsz?: string;
  mode?: PracticeMode;
  evModel?: EvModel;
  roundWind?: Wind;
  seatWind?: Wind;
  sanma?: boolean;
  kitaCount?: number;
  ankansMpsz?: string;
}

export function encodeQuizUrl(params: QuizUrlParams): string {
  const sp = new URLSearchParams();
  sp.set('h', params.handMpsz);
  sp.set('d', params.doraMpsz);
  sp.set('t', String(params.turn));
  sp.set('p', params.preset);
  if (params.discardsMpsz) sp.set('r', params.discardsMpsz);
  if (params.mode && params.mode !== 'normal') sp.set('m', params.mode);
  if (params.evModel && (params.evModel !== 'solo' || (params.mode ?? 'normal') === 'normal')) {
    sp.set('e', params.evModel);
  }
  if (params.roundWind && params.roundWind !== 'east') sp.set('rw', params.roundWind);
  if (params.seatWind && params.seatWind !== 'east') sp.set('sw', params.seatWind);
  if (params.sanma) sp.set('s', '1');
  if (params.kitaCount && params.kitaCount > 0) sp.set('k', String(Math.min(4, params.kitaCount)));
  if (params.ankansMpsz) sp.set('ak', params.ankansMpsz);
  if (params.quiz) sp.set('quiz', '1');
  return `${window.location.origin}${window.location.pathname}#${sp.toString()}`;
}

export function parseQuizHash(hash: string): QuizUrlParams | null {
  const clean = hash.replace(/^#/, '');
  if (clean.length > 512 || !clean.includes('h=')) return null;
  const sp = new URLSearchParams(clean);
  const handMpsz = (sp.get('h') || '').trim();
  if (!handMpsz || handMpsz.length > 64) return null;
  const doraMpsz = (sp.get('d') || '1m').trim().slice(0, 24);
  const parsedTurn = Math.trunc(Number(sp.get('t') || '6'));
  const turn = Number.isFinite(parsedTurn) ? Math.max(1, Math.min(18, parsedTurn)) : 6;
  const presetRaw = sp.get('p') as RulePreset | null;
  const preset: RulePreset =
    presetRaw && ['mahjong_soul', 'tenhou', 'classic_hmr'].includes(presetRaw)
      ? presetRaw
      : 'mahjong_soul';
  const quiz = sp.get('quiz') === '1';

  const result: QuizUrlParams = { handMpsz, doraMpsz, turn, preset, quiz };

  const discardsMpsz = (sp.get('r') || '').trim();
  if (discardsMpsz && discardsMpsz.length <= 96) {
    result.discardsMpsz = discardsMpsz;
  }
  const modeRaw = sp.get('m') as PracticeMode | null;
  if (modeRaw && ['normal', 'chinitsu', 'honitsu', 'kokushi'].includes(modeRaw)) {
    result.mode = modeRaw;
  }
  const evRaw = sp.get('e');
  if (evRaw === 'realistic_4p' || evRaw === 'solo') {
    result.evModel = evRaw;
  }
  const rwRaw = sp.get('rw') as Wind | null;
  if (rwRaw && ['east', 'south', 'west', 'north'].includes(rwRaw)) {
    result.roundWind = rwRaw;
  }
  const swRaw = sp.get('sw') as Wind | null;
  if (swRaw && ['east', 'south', 'west', 'north'].includes(swRaw)) {
    result.seatWind = swRaw;
  }
  if (sp.get('s') === '1') {
    result.sanma = true;
  }
  const kitaRaw = Math.trunc(Number(sp.get('k') || '0'));
  if (Number.isFinite(kitaRaw) && kitaRaw > 0) {
    result.kitaCount = Math.min(4, kitaRaw);
  }
  const ankansMpsz = (sp.get('ak') || '').trim();
  if (ankansMpsz && ankansMpsz.length <= 16) {
    result.ankansMpsz = ankansMpsz;
  }
  return result;
}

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
  'sanshoku_doukou',
  'honroutou',
  'shousangen',
  'honitsu',
  'junchan',
  'ryanpeikou',
  'chinitsu',
  'tenhou',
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
] as const;
