import { z } from 'zod';

const GlossaryEntrySchema = z.object({
  romaji: z.string().optional(),
  english: z.string().optional(),
  kanji: z.string().optional(),
  definition: z.string().min(1),
});

export const LanguagePackManifestSchema = z.object({
  id: z.string().min(2).max(32),
  bcp47: z
    .string()
    .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/, 'Invalid BCP-47 language tag'),
  nativeName: z.string().min(1),
  englishName: z.string().min(1),
  dir: z.enum(['ltr', 'rtl']).default('ltr'),
  schemaVersion: z.literal(1),
  authors: z.array(z.string()).optional(),
  version: z.string().optional(),
});

export const LanguagePackSchema = z.object({
  manifest: LanguagePackManifestSchema,
  namespaces: z.object({
    common: z.record(z.string()).optional(),
    mahjong: z.record(z.string()).optional(),
    yaku: z.record(z.string()).optional(),
    glossary: z.record(GlossaryEntrySchema).optional(),
  }),
  terms: z
    .object({
      romaji: z.record(z.string()).optional(),
      translated: z.record(z.string()).optional(),
      jp_kanji: z.record(z.string()).optional(),
    })
    .optional(),
});

export type LanguagePackManifest = z.infer<typeof LanguagePackManifestSchema>;
export type LanguagePack = z.infer<typeof LanguagePackSchema>;
export type GlossaryEntry = z.infer<typeof GlossaryEntrySchema>;

function hasBalancedBraces(str: string): boolean {
  let depth = 0;
  for (const ch of str) {
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function parseAndValidateLanguagePack(rawJson: string): LanguagePack {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid JSON syntax: ${(err as Error).message}`);
  }
  const pack = LanguagePackSchema.parse(parsed);

  // Dry-run ICU balanced-brace check across all translated strings
  const stringNamespaces = [
    ['common', pack.namespaces.common],
    ['mahjong', pack.namespaces.mahjong],
    ['yaku', pack.namespaces.yaku],
  ] as const;

  for (const [nsName, dict] of stringNamespaces) {
    if (!dict) continue;
    for (const [k, v] of Object.entries(dict)) {
      if (!hasBalancedBraces(v)) {
        throw new Error(`Unbalanced ICU braces in ${nsName}.${k}`);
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
      if (typeof loc[k] === 'string' && loc[k].trim().length > 0) {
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
