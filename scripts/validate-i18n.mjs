import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localesDir = path.resolve(__dirname, '..', 'locales');
const baseDir = path.join(localesDir, 'en');

const REQUIRED_NAMESPACES = ['common.json', 'mahjong.json', 'yaku.json'];
const OPTIONAL_NAMESPACES = ['glossary.json'];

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

  let totalKeys = 0;
  let presentKeys = 0;

  for (const ns of REQUIRED_NAMESPACES) {
    const filePath = path.join(locDir, ns);
    const ref = baseData[ns];
    const refKeys = Object.keys(ref);
    const refKeySet = new Set(refKeys);
    totalKeys += refKeys.length;

    if (!fs.existsSync(filePath)) {
      console.warn(`[i18n] ${entry.name}: missing namespace ${ns} (will fallback to en)`);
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
      if (typeof loc[key] === 'string' && loc[key].length > 0) {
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
      }
    }
  }

  // Validate optional glossary.json structure & key parity when present
  const glossaryPath = path.join(locDir, 'glossary.json');
  if (fs.existsSync(glossaryPath)) {
    const refGlossary = baseData['glossary.json'];
    const refKeys = new Set(Object.keys(refGlossary));
    const locGlossary = loadJson(glossaryPath);
    for (const k of Object.keys(locGlossary)) {
      if (!refKeys.has(k)) {
        console.error(`[i18n] ${entry.name}/glossary.json: unknown extra key "${k}"`);
        hasErrors = true;
      }
      const item = locGlossary[k];
      if (!item || typeof item.definition !== 'string' || item.definition.trim().length === 0) {
        console.error(`[i18n] ${entry.name}/glossary.json:${k} missing non-empty definition`);
        hasErrors = true;
      }
    }
  }

  const pct = totalKeys > 0 ? Math.round((presentKeys / totalKeys) * 100) : 100;
  console.log(
    `[i18n] ${entry.name} (${manifest.nativeName}): ${presentKeys}/${totalKeys} keys (${pct}%)`,
  );
}

if (hasErrors) {
  process.exit(1);
}
console.log('[i18n] All language packs validated successfully.');
