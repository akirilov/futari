/**
 * i18next + ICU MessageFormat initialization, built-in EN/JA bundle registration,
 * terminology preset switching, and IndexedDB-backed external language pack management.
 */

import i18n from 'i18next';
import ICU from 'i18next-icu';
import { initReactI18next } from 'react-i18next';

import enManifest from '@locales/en/manifest.json';
import enCommon from '@locales/en/common.json';
import enMahjong from '@locales/en/mahjong.json';
import enYaku from '@locales/en/yaku.json';
import enGlossary from '@locales/en/glossary.json';
import enTermsRomaji from '@locales/en/terms/romaji.json';
import enTermsTranslated from '@locales/en/terms/translated.json';
import enTermsJpKanji from '@locales/en/terms/jp_kanji.json';

import jaManifest from '@locales/ja/manifest.json';
import jaCommon from '@locales/ja/common.json';
import jaMahjong from '@locales/ja/mahjong.json';
import jaYaku from '@locales/ja/yaku.json';
import jaGlossary from '@locales/ja/glossary.json';
import jaTermsJpKanji from '@locales/ja/terms/jp_kanji.json';

import type { TerminologyPreset } from '../engine/types';
import { db } from '../storage/db';
import {
  computePackCompletion,
  createMissingKeysTemplate,
  parseAndValidateLanguagePack,
  type GlossaryEntry,
  type LanguagePack,
  type LanguagePackManifest,
  type PackCompletionStats,
} from './schema';

export const EN_BASE_RESOURCES = {
  common: enCommon as Record<string, string>,
  mahjong: enMahjong as Record<string, string>,
  yaku: enYaku as Record<string, string>,
};

const EN_TERMS_BY_PRESET: Record<TerminologyPreset, Record<string, string>> = {
  romaji: enTermsRomaji as Record<string, string>,
  translated: enTermsTranslated as Record<string, string>,
  jp_kanji: enTermsJpKanji as Record<string, string>,
};

export const JA_BASE_RESOURCES = {
  common: jaCommon as Record<string, string>,
  mahjong: jaMahjong as Record<string, string>,
  yaku: jaYaku as Record<string, string>,
};

const JA_TERMS_KANJI = jaTermsJpKanji as Record<string, string>;

const BUILTIN_PACK_IDS = new Set(['en', 'ja']);

const registry = new Map<string, LanguagePack>();

registry.set('en', {
  manifest: enManifest as LanguagePackManifest,
  namespaces: {
    common: EN_BASE_RESOURCES.common,
    mahjong: EN_BASE_RESOURCES.mahjong,
    yaku: EN_BASE_RESOURCES.yaku,
    glossary: enGlossary as Record<string, GlossaryEntry>,
  },
  terms: EN_TERMS_BY_PRESET,
});

registry.set('ja', {
  manifest: jaManifest as LanguagePackManifest,
  namespaces: {
    common: JA_BASE_RESOURCES.common,
    mahjong: JA_BASE_RESOURCES.mahjong,
    yaku: JA_BASE_RESOURCES.yaku,
    glossary: jaGlossary as Record<string, GlossaryEntry>,
  },
  terms: {
    romaji: JA_TERMS_KANJI,
    translated: JA_TERMS_KANJI,
    jp_kanji: JA_TERMS_KANJI,
  },
});

// Synchronously initialize i18next with bundled English & Japanese resources BEFORE React renders
// so useTranslation() never encounters an uninitialized instance.
void i18n
  .use(ICU)
  .use(initReactI18next)
  .init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'common',
    ns: ['common', 'mahjong', 'yaku', 'terms'],
    initAsync: false,
    interpolation: {
      escapeValue: false,
    },
    react: {
      useSuspense: false,
    },
    resources: {
      en: {
        common: EN_BASE_RESOURCES.common,
        mahjong: EN_BASE_RESOURCES.mahjong,
        yaku: EN_BASE_RESOURCES.yaku,
        terms: EN_TERMS_BY_PRESET.romaji,
      },
      ja: {
        common: JA_BASE_RESOURCES.common,
        mahjong: JA_BASE_RESOURCES.mahjong,
        yaku: JA_BASE_RESOURCES.yaku,
        terms: JA_TERMS_KANJI,
      },
    },
  });

export async function initI18n(
  initialLanguage: string,
  initialTerminology: TerminologyPreset,
): Promise<void> {
  // Load any user-imported external packs persisted in IndexedDB (graceful fallback if IDB unavailable)
  try {
    const stored = await db.languagePacks.toArray();
    for (const item of stored) {
      try {
        const pack = parseAndValidateLanguagePack(item.rawJson);
        if (BUILTIN_PACK_IDS.has(pack.manifest.id.toLowerCase())) continue;
        registerPackInMemory(pack, initialTerminology);
      } catch {
        // Ignore corrupted persisted pack
      }
    }
  } catch {
    // IndexedDB unavailable (e.g. restricted private mode); stick with bundled English
  }

  await applyLanguageAndTerminology(initialLanguage, initialTerminology);
}

let lastAppliedKey: string | null = 'en::romaji';

function registerPackInMemory(pack: LanguagePack, terminology: TerminologyPreset): void {
  const id = pack.manifest.id;
  registry.set(id, pack);
  for (const ns of ['common', 'mahjong', 'yaku'] as const) {
    i18n.removeResourceBundle(id, ns);
    const data = pack.namespaces[ns];
    if (data) {
      i18n.addResourceBundle(id, ns, data, false, true);
    }
  }
  const termMap = pack.terms?.[terminology] ?? EN_TERMS_BY_PRESET[terminology];
  i18n.removeResourceBundle(id, 'terms');
  i18n.addResourceBundle(id, 'terms', termMap, false, true);
  lastAppliedKey = null;
}

export async function applyLanguageAndTerminology(
  languageId: string,
  terminology: TerminologyPreset,
): Promise<void> {
  const activeId = registry.has(languageId) ? languageId : 'en';
  const pack = registry.get(activeId)!;
  const applyKey = `${activeId}::${terminology}`;

  if (lastAppliedKey !== applyKey || i18n.language !== activeId) {
    // Replace active terminology bundles cleanly so partial packs never retain stale keys
    i18n.removeResourceBundle('en', 'terms');
    i18n.addResourceBundle('en', 'terms', EN_TERMS_BY_PRESET[terminology], false, true);
    const packTerms = pack.terms?.[terminology] ?? EN_TERMS_BY_PRESET[terminology];
    i18n.removeResourceBundle(activeId, 'terms');
    i18n.addResourceBundle(activeId, 'terms', packTerms, false, true);

    await i18n.changeLanguage(activeId);
    lastAppliedKey = applyKey;
  }

  if (typeof document !== 'undefined') {
    document.documentElement.lang = pack.manifest.bcp47;
    document.documentElement.dir = pack.manifest.dir;
  }
}

export async function importExternalLanguagePack(
  rawJson: string,
  terminology: TerminologyPreset,
): Promise<LanguagePack> {
  const pack = parseAndValidateLanguagePack(rawJson);
  if (BUILTIN_PACK_IDS.has(pack.manifest.id.toLowerCase())) {
    throw new Error(
      `Cannot overwrite built-in "${pack.manifest.id}" pack; use a distinct manifest.id.`,
    );
  }
  await db.languagePacks.put({
    id: pack.manifest.id,
    manifest: pack.manifest,
    rawJson,
    importedAt: Date.now(),
  });
  registerPackInMemory(pack, terminology);
  await applyLanguageAndTerminology(pack.manifest.id, terminology);
  return pack;
}

export async function removeExternalLanguagePack(
  id: string,
  terminology: TerminologyPreset,
): Promise<void> {
  if (BUILTIN_PACK_IDS.has(id.toLowerCase())) return;
  try {
    await db.languagePacks.delete(id);
  } catch {
    // Continue cleaning in-memory registry even if IndexedDB is restricted
  }
  registry.delete(id);
  for (const ns of ['common', 'mahjong', 'yaku', 'terms']) {
    i18n.removeResourceBundle(id, ns);
  }
  lastAppliedKey = null;
  if (i18n.language === id) {
    await applyLanguageAndTerminology('en', terminology);
  }
}

export function listInstalledPacks(): LanguagePackManifest[] {
  return Array.from(registry.values()).map((p) => p.manifest);
}

export function getPackCompletion(languageId: string): PackCompletionStats {
  const pack = registry.get(languageId);
  if (!pack || languageId === 'en') {
    return computePackCompletion(EN_BASE_RESOURCES, EN_BASE_RESOURCES);
  }
  return computePackCompletion(EN_BASE_RESOURCES, pack.namespaces);
}

export function getMissingKeysTemplateJson(languageId: string): string {
  const pack = languageId === 'en' ? undefined : registry.get(languageId);
  const template = createMissingKeysTemplate(EN_BASE_RESOURCES, pack);
  return JSON.stringify(template, null, 2);
}

export function getGlossaryEntry(termId: string, languageId: string): GlossaryEntry | undefined {
  const pack = registry.get(languageId);
  const packGloss = pack?.namespaces.glossary;
  if (packGloss && Object.hasOwn(packGloss, termId)) {
    return packGloss[termId];
  }
  const enGloss = registry.get('en')?.namespaces.glossary;
  return enGloss && Object.hasOwn(enGloss, termId) ? enGloss[termId] : undefined;
}

export default i18n;
