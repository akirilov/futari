import { describe, expect, it } from 'vitest';
import i18n, { applyLanguageAndTerminology } from '../i18n/i18n';
import {
  computePackCompletion,
  createMissingKeysTemplate,
  parseAndValidateLanguagePack,
} from '../i18n/schema';
import { encodeQuizUrl, parseQuizHash } from '../engine/types';
import { escapeCsvCell } from '../storage/db';
import enCommon from '@locales/en/common.json';
import enMahjong from '@locales/en/mahjong.json';
import enYaku from '@locales/en/yaku.json';
import enGlossary from '@locales/en/glossary.json';
import jaCommon from '@locales/ja/common.json';
import jaMahjong from '@locales/ja/mahjong.json';
import jaYaku from '@locales/ja/yaku.json';
import jaGlossary from '@locales/ja/glossary.json';

describe('Language Pack Schema, Security & Translator Tools', () => {
  const baseEn = {
    common: { app_name: 'Futari', btn_new_hand: 'Next Hand' },
    mahjong: { turn_counter: 'Turn {turn} / {max}' },
    yaku: { riichi: 'Riichi' },
  };

  it('validates a well-formed external JSON pack and computes completion %', () => {
    const raw = JSON.stringify({
      manifest: {
        id: 'ja',
        bcp47: 'ja',
        nativeName: '日本語',
        englishName: 'Japanese',
        dir: 'ltr',
        schemaVersion: 1,
      },
      namespaces: {
        common: { app_name: 'ふたり' },
        mahjong: { turn_counter: '{turn} / {max}巡目' },
      },
    });
    const pack = parseAndValidateLanguagePack(raw);
    expect(pack.manifest.id).toBe('ja');

    const stats = computePackCompletion(baseEn, pack.namespaces);
    expect(stats.totalKeys).toBe(4);
    expect(stats.translatedKeys).toBe(2);
    expect(stats.missingCount).toBe(2);
    expect(stats.percent).toBe(50);

    const template = createMissingKeysTemplate(baseEn, pack);
    expect(template.namespaces.common).toEqual({ btn_new_hand: 'Next Hand' });
    expect(template.namespaces.yaku).toEqual({ riichi: 'Riichi' });
  });

  it('rejects dotted manifest IDs (en.common overwrite bypass) and prototype keys', () => {
    const dotted = JSON.stringify({
      manifest: {
        id: 'en.common',
        bcp47: 'en',
        nativeName: 'Evil',
        englishName: 'Evil',
        dir: 'ltr',
        schemaVersion: 1,
      },
      namespaces: { common: { app_name: 'Hacked' } },
    });
    expect(() => parseAndValidateLanguagePack(dotted)).toThrow();

    const protoKey =
      '{"manifest":{"id":"fr","bcp47":"fr","nativeName":"Français","englishName":"French","dir":"ltr","schemaVersion":1},"namespaces":{"common":{"constructor":"evil"}}}';
    expect(() => parseAndValidateLanguagePack(protoKey)).toThrow();
  });

  it('rejects packs with unbalanced or deeply nested ICU braces', () => {
    const bad = JSON.stringify({
      manifest: {
        id: 'es',
        bcp47: 'es',
        nativeName: 'Español',
        englishName: 'Spanish',
        dir: 'ltr',
        schemaVersion: 1,
      },
      namespaces: {
        mahjong: { turn_counter: 'Turno {turn / {max}' },
      },
    });
    expect(() => parseAndValidateLanguagePack(bad)).toThrow(
      /Unbalanced or overly nested ICU braces/,
    );
  });

  it('parses shareable quiz URL hash safely and truncates fractional turn values', () => {
    const hash = '#h=234m406p235678s11z&d=5m&t=7.8&p=tenhou&quiz=1';
    const parsed = parseQuizHash(hash);
    expect(parsed).toEqual({
      handMpsz: '234m406p235678s11z',
      doraMpsz: '5m',
      turn: 7,
      preset: 'tenhou',
      quiz: true,
    });

    const extended = parseQuizHash(
      '#h=23456m456p789s234s&d=4m&t=6&p=mahjong_soul&r=3m1z7z&m=normal&e=realistic_4p&rw=south&sw=west&quiz=1',
    );
    expect(extended).toEqual({
      handMpsz: '23456m456p789s234s',
      doraMpsz: '4m',
      turn: 6,
      preset: 'mahjong_soul',
      quiz: true,
      discardsMpsz: '3m1z7z',
      mode: 'normal',
      evModel: 'realistic_4p',
      roundWind: 'south',
      seatWind: 'west',
    });
    expect(typeof encodeQuizUrl).toBe('function');
  });

  it('neutralizes CSV formula injection and escapes quotes per RFC 4180', () => {
    expect(escapeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(escapeCsvCell('+1+1')).toBe('"\'+1+1"');
    expect(escapeCsvCell('-2+3')).toBe('"\'-2+3"');
    expect(escapeCsvCell('@SUM(A1)')).toBe('"\'@SUM(A1)"');
    expect(escapeCsvCell('Normal "Player"')).toBe('"Normal ""Player"""');
  });

  it('maintains 100% key parity between bundled English and Japanese locales', () => {
    const stats = computePackCompletion(
      { common: enCommon, mahjong: enMahjong, yaku: enYaku },
      { common: jaCommon, mahjong: jaMahjong, yaku: jaYaku },
    );
    expect(stats.missingCount).toBe(0);
    expect(stats.percent).toBe(100);
    expect(Object.keys(jaCommon).sort()).toEqual(Object.keys(enCommon).sort());
    expect(Object.keys(jaMahjong).sort()).toEqual(Object.keys(enMahjong).sort());
    expect(Object.keys(jaYaku).sort()).toEqual(Object.keys(enYaku).sort());
    expect(Object.keys(jaGlossary).sort()).toEqual(Object.keys(enGlossary).sort());
  });

  it('is idempotent when re-applying the active language and terminology (no store churn)', async () => {
    await applyLanguageAndTerminology('en', 'romaji');
    let storeEvents = 0;
    const onStore = () => {
      storeEvents += 1;
    };
    i18n.store.on('added', onStore);
    i18n.store.on('removed', onStore);
    try {
      await applyLanguageAndTerminology('en', 'romaji');
      expect(storeEvents).toBe(0);

      await applyLanguageAndTerminology('en', 'translated');
      expect(storeEvents).toBeGreaterThan(0);

      const afterSwitch = storeEvents;
      await applyLanguageAndTerminology('en', 'translated');
      expect(storeEvents).toBe(afterSwitch);
    } finally {
      i18n.store.off('added', onStore);
      i18n.store.off('removed', onStore);
      await applyLanguageAndTerminology('en', 'romaji');
    }
  });
});
