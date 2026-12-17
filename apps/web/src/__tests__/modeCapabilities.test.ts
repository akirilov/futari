import { describe, expect, it } from 'vitest';
import {
  effectiveMaxTurnsForRules,
  getModeCapabilities,
  isKindAllowedInDeck,
} from '../engine/modeCapabilities';
import { RULES_PRESETS, type HandRecord } from '../engine/types';
import {
  buildEvOptions,
  buildTableEvOptions,
  DEFAULT_SETTINGS,
  effectiveEvModel,
  exportHandsToCsv,
  type AppSettings,
} from '../storage/db';

function makeSettings(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...patch,
    rules: {
      ...DEFAULT_SETTINGS.rules,
      ...(patch.rules ?? {}),
    },
  };
}

describe('modeCapabilities & Classic isolation', () => {
  it('disables Ankan and Furiten badges in Classic Solo when furitenAware is false', () => {
    const classic = makeSettings({
      evModel: 'solo',
      furitenAware: false,
      realisticFuriten: true,
      rules: { ...RULES_PRESETS.mahjong_soul, ankan: true },
    });
    const caps = getModeCapabilities(classic);
    expect(caps.isClassic).toBe(true);
    expect(caps.isRealistic).toBe(false);
    expect(caps.ankanEnabled).toBe(false);
    expect(caps.showFuritenBadges).toBe(false);
    expect(caps.showRiichiDamaSplit).toBe(false);
    expect(caps.improve1Shanten).toBe(false);
    expect(buildEvOptions(classic, 2).improve_1shanten).toBe(false);

    const classicDeep = makeSettings({ evModel: 'solo', deepTegawari: true });
    expect(getModeCapabilities(classicDeep).improve1Shanten).toBe(true);
    expect(buildEvOptions(classicDeep, 2).improve_1shanten).toBe(true);
  });

  it('enables Furiten badges in Classic Solo only when furitenAware is explicitly turned on', () => {
    const classicFuriten = makeSettings({
      evModel: 'solo',
      furitenAware: true,
      rules: { ...RULES_PRESETS.classic_hmr },
    });
    const caps = getModeCapabilities(classicFuriten);
    expect(caps.showFuritenBadges).toBe(true);
    expect(caps.ankanEnabled).toBe(false);
  });

  it('gates Ankan & Kita properly in Realistic 4P / 3P and reduced-deck drills', () => {
    const real4p = getModeCapabilities(makeSettings({ evModel: 'realistic_4p' }));
    expect(real4p.ankanEnabled).toBe(true);
    expect(real4p.kitaEnabled).toBe(false);
    expect(real4p.showFuritenBadges).toBe(true);
    expect(real4p.showRiichiDamaSplit).toBe(true);
    expect(real4p.improve1Shanten).toBe(true);

    const real3p = getModeCapabilities(
      makeSettings({
        evModel: 'realistic_4p',
        rules: { ...RULES_PRESETS.mahjong_soul, sanma: true, sanma_kita: true },
      }),
    );
    expect(real3p.isSanma).toBe(true);
    expect(real3p.kitaEnabled).toBe(true);
    expect(real3p.ankanEnabled).toBe(true);

    const chinitsu3p = getModeCapabilities(
      makeSettings({
        evModel: 'realistic_4p',
        rules: { ...RULES_PRESETS.mahjong_soul, mode: 'chinitsu', sanma: true, sanma_kita: true },
      }),
    );
    expect(chinitsu3p.evModel).toBe('solo');
    expect(chinitsu3p.kitaEnabled).toBe(false);
    expect(chinitsu3p.ankanEnabled).toBe(false);
  });

  it('computes effectiveMaxTurns matching Rust wall limits', () => {
    expect(effectiveMaxTurnsForRules({ ...RULES_PRESETS.mahjong_soul, max_turns: 18 })).toBe(18);
    expect(effectiveMaxTurnsForRules({ ...RULES_PRESETS.mahjong_soul, max_turns: 24 })).toBe(24);
    expect(
      effectiveMaxTurnsForRules({ ...RULES_PRESETS.mahjong_soul, mode: 'chinitsu', max_turns: 24 }),
    ).toBe(21); // 36 - 15 reserved
  });

  it('builds consistent EvOptions with cache clamping and drill-mode solo override', () => {
    const drill = makeSettings({
      evModel: 'realistic_4p',
      maxCacheStates: 50_000,
      rules: { ...RULES_PRESETS.mahjong_soul, mode: 'honitsu' },
    });
    expect(effectiveEvModel(drill)).toBe('solo');
    const opts = buildEvOptions(drill, 2);
    expect(opts.ev_model).toBe('solo');
    expect(opts.max_cache_states).toBe(100_000);

    const huge = buildEvOptions(makeSettings({ maxCacheStates: 5_000_000 }), 3);
    expect(huge.max_cache_states).toBe(1_000_000);
  });

  it('builds unified table EvOptions honoring 3-shanten, Deep Tegawari, and Realistic flags', () => {
    const custom = makeSettings({
      evModel: 'solo', // even if Solo Trainer is in Classic/Chinitsu, live 4P/3P tables stay realistic_4p
      rules: { ...RULES_PRESETS.mahjong_soul, mode: 'chinitsu' },
      deepTegawari: true,
      maxCacheStates: 300_000,
      realisticFuriten: false,
      realisticRon: false,
      realisticCutoff: true,
      showOpenEvStats: false,
    });
    const tableOpts = buildTableEvOptions(custom, 3);
    expect(tableOpts.ev_model).toBe('realistic_4p');
    expect(tableOpts.max_ev_shanten).toBe(3);
    expect(tableOpts.allow_tegawari).toBe(true);
    expect(tableOpts.max_cache_states).toBe(300_000);
    expect(tableOpts.realistic_furiten).toBe(false);
    expect(tableOpts.realistic_ron).toBe(false);
    expect(tableOpts.realistic_cutoff).toBe(true);
    expect(tableOpts.compute_open_ev).toBe(false);
  });

  it('exports extended HandRecord metadata cleanly to CSV with formula neutralization', () => {
    const rec: HandRecord = {
      id: 7,
      timestamp_ms: 1_700_000_000_000,
      profile_id: '=CMD()',
      mode: 'normal',
      ev_model: 'realistic_4p',
      sanma: true,
      preset_name: 'mahjong_soul',
      round_wind: 'south',
      seat_wind: 'west',
      starting_shanten: 2,
      ending_shanten: -1,
      shanten_by_turn: [2, 1, 0, -1],
      won: true,
      tenpai: true,
      riichi: true,
      riichi_turn: 4,
      tenpai_turn: 4,
      win_turn: 6,
      score: 8000,
      han: 4,
      fu: 30,
      yaku: ['riichi', 'pinfu'],
      dora: 1,
      akadora: 1,
      uradora: 0,
      final_hand_counts: new Array(34).fill(0),
      winning_tile: 0,
      dora_indicator: 2,
      total_ev_loss: 12.34,
      initial_mpsz: '123m456p789s1122z',
    };
    const csv = exportHandsToCsv([rec]);
    const [header, row] = csv.split('\n');
    expect(header).toContain('sanma,ev_model,preset,round_wind,seat_wind');
    expect(row).toContain('"\'=CMD()"');
    expect(row).toContain(',true,"realistic_4p","mahjong_soul","south","west",');
  });

  it('matches Rust Rules::allows_kind across 4P, 3P, Chinitsu, Honitsu, and Kokushi', () => {
    // 4P normal allows 0..33, rejects out-of-range
    expect(isKindAllowedInDeck(0, 'normal', false)).toBe(true);
    expect(isKindAllowedInDeck(33, 'normal', false)).toBe(true);
    expect(isKindAllowedInDeck(34, 'normal', false)).toBe(false);
    // 3P normal drops 2m..8m (kinds 1..7)
    expect(isKindAllowedInDeck(0, 'normal', true)).toBe(true);
    expect(isKindAllowedInDeck(1, 'normal', true)).toBe(false);
    expect(isKindAllowedInDeck(7, 'normal', true)).toBe(false);
    expect(isKindAllowedInDeck(8, 'normal', true)).toBe(true);
    // Chinitsu: Manzu in 4P, Pinzu in 3P
    expect(isKindAllowedInDeck(4, 'chinitsu', false)).toBe(true);
    expect(isKindAllowedInDeck(9, 'chinitsu', false)).toBe(false);
    expect(isKindAllowedInDeck(4, 'chinitsu', true)).toBe(false);
    expect(isKindAllowedInDeck(9, 'chinitsu', true)).toBe(true);
    // Kokushi: terminals + honors only
    expect(isKindAllowedInDeck(0, 'kokushi', false)).toBe(true);
    expect(isKindAllowedInDeck(4, 'kokushi', false)).toBe(false);
    expect(isKindAllowedInDeck(30, 'kokushi', false)).toBe(true);
  });
});
