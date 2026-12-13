/**
 * Zod validation schema, UTF-8 byte-size guard, prototype-pollution key checks,
 * ICU balanced-brace checks, and translation-completion helpers for external language packs.
 */

import { z } from 'zod';

export const MAX_LANGUAGE_PACK_BYTES = 512 * 1024; // 512 KB
const MAX_KEYS_PER_NAMESPACE = 1000;
const MAX_STRING_LEN = 2000;
const MAX_ICU_BRACE_DEPTH = 8;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_LOCALE_ID_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;

function isSafeStringMap(obj: Record<string, string>): boolean {
  const keys = Object.keys(obj);
  if (keys.length > MAX_KEYS_PER_NAMESPACE) return false;
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k) || k.length > 120) return false;
  }
  return true;
}

const SafeStringMapSchema = z
  .record(z.string(), z.string().max(MAX_STRING_LEN))
  .refine(isSafeStringMap, 'Namespace exceeds key limits or contains forbidden keys');

const GlossaryEntrySchema = z.object({
  romaji: z.string().max(120).optional(),
  english: z.string().max(120).optional(),
  kanji: z.string().max(64).optional(),
  definition: z.string().min(1).max(600),
});

const SafeGlossaryMapSchema = z
  .record(z.string(), GlossaryEntrySchema)
  .refine(
    (obj) =>
      Object.keys(obj).length <= MAX_KEYS_PER_NAMESPACE &&
      Object.keys(obj).every((k) => !FORBIDDEN_KEYS.has(k) && k.length <= 120),
    'Glossary exceeds key limits or contains forbidden keys',
  );

export const LanguagePackManifestSchema = z.object({
  id: z
    .string()
    .min(2)
    .max(32)
    .regex(SAFE_LOCALE_ID_RE, 'Invalid pack ID (must match BCP-47 style tag without dots)')
    .refine((id) => !FORBIDDEN_KEYS.has(id), 'Forbidden pack ID'),
  bcp47: z.string().min(2).max(35).regex(SAFE_LOCALE_ID_RE, 'Invalid BCP-47 language tag'),
  nativeName: z.string().min(1).max(80),
  englishName: z.string().min(1).max(80),
  dir: z.enum(['ltr', 'rtl']).default('ltr'),
  schemaVersion: z.literal(1),
  authors: z.array(z.string().max(80)).max(20).optional(),
  version: z.string().max(32).optional(),
});

export const LanguagePackSchema = z.object({
  manifest: LanguagePackManifestSchema,
  namespaces: z.object({
    common: SafeStringMapSchema.optional(),
    mahjong: SafeStringMapSchema.optional(),
    yaku: SafeStringMapSchema.optional(),
    glossary: SafeGlossaryMapSchema.optional(),
  }),
  terms: z
    .object({
      romaji: SafeStringMapSchema.optional(),
      translated: SafeStringMapSchema.optional(),
      jp_kanji: SafeStringMapSchema.optional(),
    })
    .optional(),
});

export type LanguagePackManifest = z.infer<typeof LanguagePackManifestSchema>;
export type LanguagePack = z.infer<typeof LanguagePackSchema>;
export type GlossaryEntry = z.infer<typeof GlossaryEntrySchema>;

function validateIcuBraces(str: string): boolean {
  let depth = 0;
  for (const ch of str) {
    if (ch === '{') {
      depth++;
      if (depth > MAX_ICU_BRACE_DEPTH) return false;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function parseAndValidateLanguagePack(rawJson: string): LanguagePack {
  const byteLength = new TextEncoder().encode(rawJson).length;
  if (byteLength > MAX_LANGUAGE_PACK_BYTES) {
    throw new Error('Language pack exceeds 512 KB size limit');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid JSON syntax: ${(err as Error).message}`);
  }
  const pack = LanguagePackSchema.parse(parsed);

  // Dry-run ICU balanced-brace & depth checks across all namespaces including terms
  const stringNamespaces = [
    ['common', pack.namespaces.common],
    ['mahjong', pack.namespaces.mahjong],
    ['yaku', pack.namespaces.yaku],
    ['terms.romaji', pack.terms?.romaji],
    ['terms.translated', pack.terms?.translated],
    ['terms.jp_kanji', pack.terms?.jp_kanji],
  ] as const;

  for (const [nsName, dict] of stringNamespaces) {
    if (!dict) continue;
    for (const [k, v] of Object.entries(dict)) {
      if (!validateIcuBraces(v)) {
        throw new Error(`Unbalanced or overly nested ICU braces in ${nsName}.${k}`);
      }
    }
  }

  return pack;
}

export interface PackCompletionStats {
  totalKeys: number;
  translatedKeys: number;
  missingCount: number;
  percent: number;
  missingByNamespace: {
    common: Record<string, string>;
    mahjong: Record<string, string>;
    yaku: Record<string, string>;
  };
}

export function computePackCompletion(
  baseEn: {
    common: Record<string, string>;
    mahjong: Record<string, string>;
    yaku: Record<string, string>;
  },
  target: {
    common?: Record<string, string>;
    mahjong?: Record<string, string>;
    yaku?: Record<string, string>;
  },
): PackCompletionStats {
  const missingByNamespace = {
    common: {} as Record<string, string>,
    mahjong: {} as Record<string, string>,
    yaku: {} as Record<string, string>,
  };

  let totalKeys = 0;
  let translatedKeys = 0;

  for (const ns of ['common', 'mahjong', 'yaku'] as const) {
    const ref = baseEn[ns];
    const loc = target[ns] ?? {};
    for (const [k, v] of Object.entries(ref)) {
      totalKeys++;
      const val = Object.hasOwn(loc, k) ? loc[k] : undefined;
      if (typeof val === 'string' && val.trim().length > 0) {
        translatedKeys++;
      } else {
        missingByNamespace[ns][k] = v;
      }
    }
  }

  const missingCount = totalKeys - translatedKeys;
  const percent = totalKeys > 0 ? Math.round((translatedKeys / totalKeys) * 100) : 100;

  return {
    totalKeys,
    translatedKeys,
    missingCount,
    percent,
    missingByNamespace,
  };
}

export function createMissingKeysTemplate(
  baseEn: {
    common: Record<string, string>;
    mahjong: Record<string, string>;
    yaku: Record<string, string>;
  },
  currentPack?: LanguagePack,
): LanguagePack {
  const stats = computePackCompletion(
    baseEn,
    currentPack?.namespaces ?? { common: {}, mahjong: {}, yaku: {} },
  );

  return {
    manifest: currentPack?.manifest ?? {
      id: 'xx',
      bcp47: 'xx',
      nativeName: 'My Language',
      englishName: 'My Language',
      dir: 'ltr',
      schemaVersion: 1,
      version: '0.1.0',
      authors: ['Your Name'],
    },
    namespaces: {
      common: currentPack ? stats.missingByNamespace.common : { ...baseEn.common },
      mahjong: currentPack ? stats.missingByNamespace.mahjong : { ...baseEn.mahjong },
      yaku: currentPack ? stats.missingByNamespace.yaku : { ...baseEn.yaku },
    },
  };
}
