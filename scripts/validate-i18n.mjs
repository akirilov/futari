/**
 * Validates bundled Futari locale packs under `locales/<lang>/` against `locales/en/`.
 *
 * Checks:
 * - Required manifest fields and safe BCP-47/ID format
 * - Key parity across `common.json`, `mahjong.json`, `yaku.json` (strict 100% parity on bundled `ja`)
 * - Balanced ICU braces and exact placeholder variable match (flags missing AND extra/typo placeholders)
 * - Optional `glossary.json` key parity & non-empty definitions
 * - Optional `terms/*.json` key parity against `locales/en/terms/romaji.json`
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.resolve(__dirname, '..', 'locales');
const baseDir = path.join(localesDir, 'en');

const REQUIRED_NAMESPACES = ['common.json', 'mahjong.json', 'yaku.json'];
const OPTIONAL_NAMESPACES = ['glossary.json'];
const STRICT_FULL_PARITY_LOCALES = new Set(['en', 'ja']);
const SAFE_LOCALE_ID_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/;

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function checkBalancedBraces(str) {
  let depth = 0;
  for (const ch of str) {
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function extractPlaceholders(str) {
  const matches = new Set();
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '{') {
      if (depth === 0) {
        const rest = str.slice(i + 1);
        const m = /^([a-zA-Z0-9_]+)(?:\s*,|\s*\})/.exec(rest);
        if (m) matches.add(m[1]);
      }
      depth++;
    } else if (ch === '}') {
      depth--;
    }
  }
  return matches;
}

const baseData = {};
for (const ns of [...REQUIRED_NAMESPACES, ...OPTIONAL_NAMESPACES]) {
  baseData[ns] = loadJson(path.join(baseDir, ns));
}
const baseTerms = loadJson(path.join(baseDir, 'terms', 'romaji.json'));
const baseTermKeys = new Set(Object.keys(baseTerms));

let hasErrors = false;
const entries = fs.readdirSync(localesDir, { withFileTypes: true }).filter((d) => d.isDirectory());

for (const entry of entries) {
  const locDir = path.join(localesDir, entry.name);
  const manifestPath = path.join(locDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`[i18n] ${entry.name}: missing manifest.json`);
    hasErrors = true;
    continue;
  }
  const manifest = loadJson(manifestPath);
  for (const field of ['id', 'bcp47', 'nativeName', 'englishName', 'dir', 'schemaVersion']) {
    if (!manifest[field]) {
      console.error(`[i18n] ${entry.name}/manifest.json: missing required field "${field}"`);
      hasErrors = true;
    }
  }
  if (typeof manifest.id === 'string' && !SAFE_LOCALE_ID_RE.test(manifest.id)) {
    console.error(`[i18n] ${entry.name}/manifest.json: invalid id "${manifest.id}"`);
    hasErrors = true;
  }
  if (typeof manifest.bcp47 === 'string' && !SAFE_LOCALE_ID_RE.test(manifest.bcp47)) {
    console.error(`[i18n] ${entry.name}/manifest.json: invalid bcp47 "${manifest.bcp47}"`);
    hasErrors = true;
  }

  const strictLocale = STRICT_FULL_PARITY_LOCALES.has(entry.name);
  let totalKeys = 0;
  let presentKeys = 0;

  for (const ns of REQUIRED_NAMESPACES) {
    const filePath = path.join(locDir, ns);
    const ref = baseData[ns];
    const refKeys = Object.keys(ref);
    const refKeySet = new Set(refKeys);
    totalKeys += refKeys.length;

    if (!fs.existsSync(filePath)) {
      if (strictLocale) {
        console.error(`[i18n] ${entry.name}: missing required namespace ${ns}`);
        hasErrors = true;
      } else {
        console.warn(`[i18n] ${entry.name}: missing namespace ${ns} (will fallback to en)`);
      }
      continue;
    }
    const loc = loadJson(filePath);
    for (const extraKey of Object.keys(loc)) {
      if (!refKeySet.has(extraKey)) {
        console.error(`[i18n] ${entry.name}/${ns}: unknown extra key "${extraKey}"`);
        hasErrors = true;
      }
    }
    for (const key of refKeys) {
      if (typeof loc[key] === 'string' && loc[key].trim().length > 0) {
        presentKeys++;
        if (!checkBalancedBraces(loc[key])) {
          console.error(`[i18n] ${entry.name}/${ns}:${key} has unbalanced ICU braces`);
          hasErrors = true;
        }
        const refVars = extractPlaceholders(ref[key]);
        const locVars = extractPlaceholders(loc[key]);
        for (const v of refVars) {
          if (!locVars.has(v)) {
            console.error(`[i18n] ${entry.name}/${ns}:${key} missing placeholder "{${v}}"`);
            hasErrors = true;
          }
        }
        for (const v of locVars) {
          if (!refVars.has(v)) {
            console.error(
              `[i18n] ${entry.name}/${ns}:${key} unexpected extra placeholder "{${v}}"`,
            );
            hasErrors = true;
          }
        }
      } else if (strictLocale) {
        console.error(`[i18n] ${entry.name}/${ns}: missing required key "${key}"`);
        hasErrors = true;
      }
    }
  }

  // Validate optional glossary.json structure & key parity when present
  const glossaryPath = path.join(locDir, 'glossary.json');
  if (fs.existsSync(glossaryPath)) {
    const refGlossary = baseData['glossary.json'];
    const refKeys = Object.keys(refGlossary);
    const refKeySet = new Set(refKeys);
    const locGlossary = loadJson(glossaryPath);
    for (const k of Object.keys(locGlossary)) {
      if (!refKeySet.has(k)) {
        console.error(`[i18n] ${entry.name}/glossary.json: unknown extra key "${k}"`);
        hasErrors = true;
      }
      const item = locGlossary[k];
      if (!item || typeof item.definition !== 'string' || item.definition.trim().length === 0) {
        console.error(`[i18n] ${entry.name}/glossary.json:${k} missing non-empty definition`);
        hasErrors = true;
      }
    }
    if (strictLocale) {
      for (const k of refKeys) {
        if (!Object.hasOwn(locGlossary, k)) {
          console.error(`[i18n] ${entry.name}/glossary.json: missing key "${k}"`);
          hasErrors = true;
        }
      }
    }
  } else if (strictLocale) {
    console.error(`[i18n] ${entry.name}: missing glossary.json`);
    hasErrors = true;
  }

  // Validate optional terms/*.json files against locales/en/terms/romaji.json
  const termsDir = path.join(locDir, 'terms');
  if (fs.existsSync(termsDir)) {
    const termFiles = fs.readdirSync(termsDir).filter((f) => f.endsWith('.json'));
    for (const tf of termFiles) {
      const termData = loadJson(path.join(termsDir, tf));
      for (const k of Object.keys(termData)) {
        if (!baseTermKeys.has(k)) {
          console.error(`[i18n] ${entry.name}/terms/${tf}: unknown extra term "${k}"`);
          hasErrors = true;
        }
        if (typeof termData[k] !== 'string' || termData[k].trim().length === 0) {
          console.error(`[i18n] ${entry.name}/terms/${tf}:${k} must be a non-empty string`);
          hasErrors = true;
        }
      }
      if (strictLocale) {
        for (const k of baseTermKeys) {
          if (!Object.hasOwn(termData, k)) {
            console.error(`[i18n] ${entry.name}/terms/${tf}: missing term "${k}"`);
            hasErrors = true;
          }
        }
      }
    }
  }

  const pct = totalKeys > 0 ? Math.round((presentKeys / totalKeys) * 100) : 100;
  console.log(
    `[i18n] ${entry.name} (${manifest.nativeName}): ${presentKeys}/${totalKeys} keys (${pct}%)`,
  );
}

// Verify every static `t('ns:key')` call in apps/web/src/ resolves to an existing English key
const webSrcDir = path.resolve(__dirname, '..', 'apps', 'web', 'src');
function walkTsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'wasm' || ent.name === '__tests__') continue;
      out.push(...walkTsFiles(full));
    } else if (ent.name.endsWith('.ts') || ent.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

const nsKeySets = {
  common: new Set(Object.keys(baseData['common.json'])),
  mahjong: new Set(Object.keys(baseData['mahjong.json'])),
  yaku: new Set(Object.keys(baseData['yaku.json'])),
  terms: baseTermKeys,
};
const STATIC_T_RE = /\bt\(\s*['"](common|mahjong|yaku|terms):([a-zA-Z0-9_.-]+)['"]/g;
let checkedRefs = 0;
for (const file of walkTsFiles(webSrcDir)) {
  const src = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = STATIC_T_RE.exec(src)) !== null) {
    checkedRefs++;
    const [, ns, key] = m;
    if (!nsKeySets[ns].has(key)) {
      const rel = path.relative(path.resolve(__dirname, '..'), file);
      console.error(`[i18n] ${rel}: missing translation key "${ns}:${key}"`);
      hasErrors = true;
    }
  }
}
console.log(`[i18n] Verified ${checkedRefs} static t('ns:key') references in apps/web/src.`);

if (hasErrors) {
  process.exit(1);
}
console.log('[i18n] All language packs validated successfully.');
