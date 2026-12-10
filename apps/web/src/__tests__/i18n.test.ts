import { describe, expect, it } from 'vitest';
import {
  computePackCompletion,
  createMissingKeysTemplate,
  parseAndValidateLanguagePack,
} from '../i18n/schema';
import { encodeQuizUrl, parseQuizHash } from '../engine/types';

describe('Language Pack Schema & Translator Tools', () => {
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

  it('rejects packs with unbalanced ICU braces', () => {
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
    expect(() => parseAndValidateLanguagePack(bad)).toThrow(/Unbalanced ICU braces/);
  });

  it('parses shareable quiz URL hash round-trip', () => {
    const hash = '#h=234m406p235678s11z&d=5m&t=7&p=tenhou&quiz=1';
    const parsed = parseQuizHash(hash);
    expect(parsed).toEqual({
      handMpsz: '234m406p235678s11z',
      doraMpsz: '5m',
      turn: 7,
      preset: 'tenhou',
      quiz: true,
    });
    expect(typeof encodeQuizUrl).toBe('function');
  });
});
