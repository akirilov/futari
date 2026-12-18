/**
 * Dexie (IndexedDB) persistence layer for profiles, hand history records, COM benchmarks,
 * external language packs, and user settings, plus RFC 4180 formula-safe CSV export.
 */

import Dexie, { type Table } from 'dexie';
import type {
  AssistBadgeStyle,
  BotKind,
  EvModel,
  EvOptions,
  HandRecord,
  MatchLength,
  ParsedGameLog,
  Rules,
  TableScoreMode,
  TerminologyPreset,
  ThemeId,
  TileBackId,
  TileIndicesMode,
  TileSetId,
  WindProgressionMode,
} from '../engine/types';
import { RULES_PRESETS } from '../engine/types';
import { APP_VERSION, LEGACY_PREVIOUS_VERSION } from '../data/changelog';

export interface UserProfile {
  id: string;
  name: string;
  createdAt: number;
}

export interface StoredLanguagePack {
  id: string;
  manifest: {
    id: string;
    bcp47: string;
    nativeName: string;
    englishName: string;
    dir: 'ltr' | 'rtl';
    schemaVersion: number;
    authors?: string[];
    version?: string;
  };
  rawJson: string;
  importedAt: number;
}

export interface StoredComBenchmark {
  key: string; // `${preset}:${mode}:${sanma ? '3p' : '4p'}`
  preset: string;
  mode: string;
  updatedAt: number;
  records: HandRecord[];
}

export interface StoredTableGame {
  id: string;
  profileId: string;
  createdAt: number;
  updatedAt: number;
  sanma: boolean;
  length: MatchLength;
  botKind: BotKind;
  humanSeat: number;
  completed: boolean;
  finalScores: [number, number, number, number];
  log: ParsedGameLog;
}

export interface AppSettings {
  id: 'singleton';
  activeProfileId: string;
  rules: Rules;
  theme: ThemeId;
  tileSet: TileSetId;
  tileBack: TileBackId;
  tileIndices: TileIndicesMode;
  colorblindMarkers: boolean;
  soundEnabled: boolean;
  language: string;
  terminology: TerminologyPreset;
  glossaryTooltips: boolean;
  translatorMode: boolean;
  assistEnabled: boolean;
  showHints: boolean;
  assistShantenThreshold: number;
  assistBadgeStyle: AssistBadgeStyle;
  deepTegawari: boolean;
  maxCacheStates: number;
  evModel: EvModel;
  furitenAware: boolean;
  furitenK: number;
  realisticFuriten: boolean;
  realisticRon: boolean;
  realisticCutoff: boolean;
  realisticKRiichi: number;
  realisticKDama: number;
  realisticIppatsuKeep: number;
  realisticWaitWeights: boolean;
  realisticSeatAdjustments: boolean;
  showOpenEvStats: boolean;
  realisticBannerDismissed: boolean;
  windMode: WindProgressionMode;
  windKyokuIndex: number;
  /** Independent `vs. COM` starting wind & progression mode (`tonpuu | hanchan | random | fixed`). */
  table4pWindMode: WindProgressionMode;
  /** Independent `vs. COM` starting score mode (`standard | simulated | custom`). */
  table4pScoreMode: TableScoreMode;
  /** Fixed starting round wind when `table4pWindMode === 'fixed'`. */
  table4pFixedRoundWind: 'east' | 'south';
  /** Fixed starting kyoku index (`0..3` in 4P, `0..2` in 3P) when `table4pWindMode === 'fixed'`. */
  table4pFixedKyoku: number;
  /** Fixed human seat index (`0..3` in 4P, `0..2` in 3P) when `table4pWindMode === 'fixed'`. */
  table4pFixedHumanSeat: number;
  /** Fixed starting honba (`0..8`) when `table4pWindMode === 'fixed'`. */
  table4pFixedHonba: number;
  /** Fixed starting riichi sticks (`0..8`) when `table4pWindMode === 'fixed'`. */
  table4pFixedRiichiSticks: number;
  /** Custom per-seat scores when `table4pScoreMode === 'custom'`. */
  table4pCustomScores: [number, number, number, number];
  showChangelogOnUpdate: boolean;
  lastSeenVersion: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  id: 'singleton',
  activeProfileId: 'default',
  rules: RULES_PRESETS.mahjong_soul,
  theme: 'felt',
  tileSet: 'classic',
  tileBack: 'auto',
  tileIndices: 'all',
  colorblindMarkers: false,
  soundEnabled: true,
  language: 'en',
  terminology: 'romaji',
  glossaryTooltips: true,
  translatorMode: false,
  assistEnabled: true,
  showHints: true,
  assistShantenThreshold: 2,
  assistBadgeStyle: 'classic',
  deepTegawari: false,
  maxCacheStates: 300_000,
  evModel: 'realistic_4p',
  furitenAware: false,
  furitenK: 3.0,
  realisticFuriten: true,
  realisticRon: true,
  realisticCutoff: true,
  realisticKRiichi: 2.2,
  realisticKDama: 3.0,
  realisticIppatsuKeep: 0.85,
  realisticWaitWeights: true,
  realisticSeatAdjustments: true,
  showOpenEvStats: true,
  realisticBannerDismissed: false,
  windMode: 'random',
  windKyokuIndex: 0,
  table4pWindMode: 'tonpuu',
  table4pScoreMode: 'standard',
  table4pFixedRoundWind: 'east',
  table4pFixedKyoku: 0,
  table4pFixedHumanSeat: 0,
  table4pFixedHonba: 0,
  table4pFixedRiichiSticks: 0,
  table4pCustomScores: [25_000, 25_000, 25_000, 25_000],
  showChangelogOnUpdate: true,
  lastSeenVersion: APP_VERSION,
};

/** Returns the effective EV model for a ruleset (reduced-deck drills always use Classic/solo). */
export function effectiveEvModel(settings: Pick<AppSettings, 'evModel' | 'rules'>): EvModel {
  return settings.rules.mode === 'normal' ? settings.evModel : 'solo';
}

/** Builds consistent Rust/WASM EvOptions from persisted AppSettings. */
export function buildEvOptions(
  settings: AppSettings,
  maxEvShanten: number,
  maxCacheStates?: number,
): EvOptions {
  const effectiveCacheStates = Math.max(
    100_000,
    Math.min(
      1_000_000,
      maxCacheStates ?? settings.maxCacheStates ?? DEFAULT_SETTINGS.maxCacheStates,
    ),
  );
  const evModel = effectiveEvModel(settings);
  return {
    evaluate_backtrack_at_root: true,
    allow_tegawari: settings.deepTegawari,
    // Classic Solo uses HMR v1.52's strictly shanten-advancing DP unless Deep Tegawari is toggled on.
    improve_1shanten: evModel === 'realistic_4p' || settings.deepTegawari,
    max_ev_shanten: maxEvShanten,
    max_cache_states: effectiveCacheStates,
    ev_model: evModel,
    furiten_mode: settings.furitenAware ? 'penalize' : 'ignore',
    furiten_k: settings.furitenK,
    realistic_furiten: settings.realisticFuriten,
    realistic_ron: settings.realisticRon,
    realistic_cutoff: settings.realisticCutoff,
    realistic_k_riichi: settings.realisticKRiichi,
    realistic_k_dama: settings.realisticKDama,
    realistic_ippatsu_keep: settings.realisticIppatsuKeep,
    realistic_wait_weights: settings.realisticWaitWeights,
    realistic_seat_adjustments: settings.realisticSeatAdjustments,
    compute_open_ev: evModel === 'realistic_4p' && settings.showOpenEvStats !== false,
  };
}

/**
 * Builds consistent `EvOptions` for live 4P/3P tables (`Table4pView`) and `LogReviewView`.
 * Mirrors `buildEvOptions` (`deepTegawari`, `maxCacheStates`, `realistic_*`, `showOpenEvStats`)
 * while always staying in `realistic_4p` on a normal deck so Classic Solo stays isolated.
 */
export function buildTableEvOptions(
  settings: AppSettings,
  maxEvShanten: number,
  maxCacheStates?: number,
): EvOptions {
  return buildEvOptions(
    {
      ...settings,
      evModel: 'realistic_4p',
      rules: { ...settings.rules, mode: 'normal' },
    },
    maxEvShanten,
    maxCacheStates,
  );
}

class FutariDB extends Dexie {
  profiles!: Table<UserProfile, string>;
  hands!: Table<HandRecord, number>;
  comBenchmarks!: Table<StoredComBenchmark, string>;
  languagePacks!: Table<StoredLanguagePack, string>;
  settings!: Table<AppSettings, string>;
  tableGames!: Table<StoredTableGame, string>;

  constructor() {
    super('FutariMahjongDB');
    this.version(1).stores({
      profiles: 'id, name',
      hands: '++id, profile_id, mode, timestamp_ms, total_ev_loss',
      comBenchmarks: 'key, preset, mode',
      languagePacks: 'id',
      settings: 'id',
    });
    this.version(2).stores({
      profiles: 'id, name',
      hands: '++id, profile_id, [profile_id+timestamp_ms], mode, timestamp_ms, total_ev_loss',
      comBenchmarks: 'key, preset, mode',
      languagePacks: 'id',
      settings: 'id',
    });
    this.version(3).stores({
      profiles: 'id, name',
      hands: '++id, profile_id, [profile_id+timestamp_ms], mode, timestamp_ms, total_ev_loss',
      comBenchmarks: 'key, preset, mode',
      languagePacks: 'id',
      settings: 'id',
      tableGames: 'id, profileId, [profileId+updatedAt], updatedAt',
    });
  }
}

export const db = new FutariDB();

export async function loadOrCreateSettings(): Promise<AppSettings> {
  try {
    const existing = await db.settings.get('singleton');
    if (existing) {
      const normalizedTileSet: TileSetId =
        (existing.tileSet as string) === 'black_gold'
          ? 'black'
          : (existing.tileSet ?? DEFAULT_SETTINGS.tileSet);
      const presetBase =
        existing.rules?.preset && existing.rules.preset !== 'custom'
          ? (RULES_PRESETS[existing.rules.preset] ?? DEFAULT_SETTINGS.rules)
          : DEFAULT_SETTINGS.rules;
      return {
        ...DEFAULT_SETTINGS,
        ...existing,
        tileSet: normalizedTileSet,
        // Returning users upgrading from a build before changelog tracking existed
        // get treated as coming from LEGACY_PREVIOUS_VERSION so they see the latest update popup.
        lastSeenVersion:
          typeof existing.lastSeenVersion === 'string' && existing.lastSeenVersion.length > 0
            ? existing.lastSeenVersion
            : LEGACY_PREVIOUS_VERSION,
        rules: { ...presetBase, ...existing.rules },
      };
    }
    await db.profiles.put({
      id: 'default',
      name: 'Default Player',
      createdAt: Date.now(),
    });
    await db.settings.put(DEFAULT_SETTINGS);
    return DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function saveSettings(next: AppSettings): Promise<void> {
  try {
    await db.settings.put(next);
  } catch {
    // Graceful degradation if IndexedDB is restricted or quota-full
  }
}

/**
 * Atomically merges a partial settings patch into IndexedDB so concurrent tabs
 * do not overwrite unrelated fields (e.g., activeProfileId or rules changed in another tab).
 */
export async function patchSettings(
  patch: Partial<AppSettings>,
  fallback: AppSettings,
): Promise<AppSettings> {
  try {
    return await db.transaction('rw', db.settings, async () => {
      const existing = await db.settings.get('singleton');
      const base = existing ? { ...DEFAULT_SETTINGS, ...existing } : fallback;
      const merged: AppSettings = { ...base, ...patch, id: 'singleton' };
      await db.settings.put(merged);
      return merged;
    });
  } catch {
    return { ...fallback, ...patch, id: 'singleton' };
  }
}

export async function listProfiles(): Promise<UserProfile[]> {
  try {
    const rows = await db.profiles.toArray();
    if (rows.length === 0) {
      const def = { id: 'default', name: 'Default Player', createdAt: Date.now() };
      await db.profiles.put(def);
      return [def];
    }
    return rows;
  } catch {
    return [{ id: 'default', name: 'Default Player', createdAt: Date.now() }];
  }
}

export async function saveHandRecord(record: HandRecord): Promise<number> {
  try {
    const copy = { ...record };
    delete copy.id;
    return await db.hands.add(copy);
  } catch {
    return -1;
  }
}

export async function updateHandRecord(record: HandRecord): Promise<void> {
  if (record.id === undefined || record.id < 0) return;
  try {
    await db.hands.put(record);
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export async function loadProfileHands(profileId: string): Promise<HandRecord[]> {
  try {
    return await db.hands
      .where('[profile_id+timestamp_ms]')
      .between([profileId, Dexie.minKey], [profileId, Dexie.maxKey])
      .toArray();
  } catch {
    return [];
  }
}

export async function clearProfileHands(profileId: string): Promise<void> {
  try {
    await db.hands.where('profile_id').equals(profileId).delete();
  } catch {
    // Graceful degradation if IndexedDB is restricted
  }
}

export async function saveComBenchmark(
  preset: string,
  mode: string,
  records: HandRecord[],
  sanma = false,
): Promise<boolean> {
  try {
    const key = `${preset}:${mode}:${sanma ? '3p' : '4p'}`;
    await db.comBenchmarks.put({
      key,
      preset,
      mode,
      updatedAt: Date.now(),
      records,
    });
    return true;
  } catch {
    return false;
  }
}

export async function loadComBenchmark(
  preset: string,
  mode: string,
  sanma = false,
): Promise<StoredComBenchmark | undefined> {
  try {
    const typed = await db.comBenchmarks.get(`${preset}:${mode}:${sanma ? '3p' : '4p'}`);
    if (typed || sanma) return typed;
    // Backwards-compatible fallback for 4P benchmarks saved before 3P support existed
    return await db.comBenchmarks.get(`${preset}:${mode}`);
  } catch {
    return undefined;
  }
}

export async function upsertTableGame(game: StoredTableGame): Promise<void> {
  try {
    await db.tableGames.put(game);
  } catch {
    // Graceful degradation if IndexedDB is restricted or quota-full
  }
}

export async function listTableGames(profileId: string, limit = 40): Promise<StoredTableGame[]> {
  try {
    const all = await db.tableGames
      .where('[profileId+updatedAt]')
      .between([profileId, Dexie.minKey], [profileId, Dexie.maxKey])
      .reverse()
      .limit(limit)
      .toArray();
    return all;
  } catch {
    try {
      const fallback = await db.tableGames.where('profileId').equals(profileId).toArray();
      return fallback.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    } catch {
      return [];
    }
  }
}

export async function deleteTableGame(id: string): Promise<void> {
  try {
    await db.tableGames.delete(id);
  } catch {
    // Graceful degradation
  }
}

/**
 * RFC 4180 CSV cell escaping with spreadsheet formula injection neutralization.
 */
export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r\n]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function exportHandsToCsv(records: HandRecord[]): string {
  const header = [
    'id',
    'timestamp',
    'profile',
    'mode',
    'sanma',
    'ev_model',
    'preset',
    'round_wind',
    'seat_wind',
    'start_shanten',
    'end_shanten',
    'won',
    'tenpai',
    'riichi',
    'riichi_turn',
    'tenpai_turn',
    'win_turn',
    'score',
    'han',
    'fu',
    'yaku',
    'dora',
    'akadora',
    'uradora',
    'total_ev_loss',
    'initial_mpsz',
  ].join(',');

  const lines = records.map((r) => {
    const iso = Number.isFinite(r.timestamp_ms) ? new Date(r.timestamp_ms).toISOString() : '';
    const evLoss = Number.isFinite(r.total_ev_loss) ? r.total_ev_loss.toFixed(1) : '0.0';
    return [
      r.id ?? '',
      escapeCsvCell(iso),
      escapeCsvCell(r.profile_id),
      escapeCsvCell(r.mode),
      Boolean(r.sanma),
      escapeCsvCell(r.ev_model ?? ''),
      escapeCsvCell(r.preset_name),
      escapeCsvCell(r.round_wind ?? ''),
      escapeCsvCell(r.seat_wind ?? ''),
      r.starting_shanten,
      r.ending_shanten,
      r.won,
      r.tenpai,
      r.riichi,
      r.riichi_turn ?? '',
      r.tenpai_turn ?? '',
      r.win_turn ?? '',
      r.score,
      r.han,
      r.fu,
      escapeCsvCell((r.yaku ?? []).join(';')),
      r.dora,
      r.akadora,
      r.uradora,
      evLoss,
      escapeCsvCell(r.initial_mpsz),
    ].join(',');
  });
  return [header, ...lines].join('\n');
}
