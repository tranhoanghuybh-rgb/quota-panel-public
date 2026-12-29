import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g;

function extractPlaceholders(value) {
  const set = new Set();
  for (const match of value.matchAll(PLACEHOLDER_RE)) {
    set.add(match[1]);
  }
  return [...set].sort();
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function extractModuleDict(mod) {
  if (isPlainObject(mod.default)) return mod.default;
  for (const key of ['messages', 'strings', 'dict', 'vi', 'en']) {
    if (isPlainObject(mod[key])) return mod[key];
  }
  const named = {};
  let found = false;
  for (const [k, v] of Object.entries(mod)) {
    if (typeof v === 'string') {
      named[k] = v;
      found = true;
    }
  }
  return found ? named : null;
}

function compareDicts(labelA, dictA, labelB, dictB, errors) {
  const keysA = new Set(Object.keys(dictA));
  const keysB = new Set(Object.keys(dictB));

  for (const key of [...keysA].sort()) {
    if (!keysB.has(key)) {
      errors.push(`Missing key "${key}" in ${labelB} (present in ${labelA})`);
    }
  }
  for (const key of [...keysB].sort()) {
    if (!keysA.has(key)) {
      errors.push(`Missing key "${key}" in ${labelA} (present in ${labelB})`);
    }
  }

  for (const key of [...keysA].sort()) {
    if (!keysB.has(key)) continue;
    const valA = dictA[key];
    const valB = dictB[key];
    if (typeof valA !== 'string') {
      errors.push(`Non-string flat value for "${key}" in ${labelA}`);
      continue;
    }
    if (typeof valB !== 'string') {
      errors.push(`Non-string flat value for "${key}" in ${labelB}`);
      continue;
    }
    const phA = extractPlaceholders(valA);
    const phB = extractPlaceholders(valB);
    if (phA.join(',') !== phB.join(',')) {
      errors.push(
        `Placeholder mismatch for "${key}": ${labelA} has [${phA.join(', ')}] vs ${labelB} has [${phB.join(', ')}]`,
      );
    }
  }
}

async function checkEsmPair(rootDir, errors) {
  const relA = 'src/i18n/vi.mjs';
  const relB = 'src/i18n/en.mjs';
  const pathA = resolve(rootDir, relA);
  const pathB = resolve(rootDir, relB);
  const hasA = existsSync(pathA);
  const hasB = existsSync(pathB);
  if (!hasA && !hasB) return false;
  if (!hasA || !hasB) {
    errors.push(`Incomplete i18n module pair: missing ${hasA ? relB : relA}`);
    return true;
  }
  try {
    const bust = `?t=${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const modA = await import(pathToFileURL(pathA).href + bust);
    const modB = await import(pathToFileURL(pathB).href + bust);
    const dictA = extractModuleDict(modA);
    const dictB = extractModuleDict(modB);
    if (!dictA) errors.push(`Could not extract flat string dictionary from ${relA}`);
    if (!dictB) errors.push(`Could not extract flat string dictionary from ${relB}`);
    if (dictA && dictB) compareDicts(relA, dictA, relB, dictB, errors);
  } catch (err) {
    errors.push(`Failed loading i18n modules: ${err.message}`);
  }
  return true;
}

function checkNlsPair(rootDir, errors) {
  const relA = 'package.nls.json';
  const relB = 'package.nls.vi.json';
  const pathA = resolve(rootDir, relA);
  const pathB = resolve(rootDir, relB);
  const hasA = existsSync(pathA);
  const hasB = existsSync(pathB);
  if (!hasA && !hasB) return false;
  if (!hasA || !hasB) {
    errors.push(`Incomplete NLS JSON pair: missing ${hasA ? relB : relA}`);
    return true;
  }
  try {
    const dictA = JSON.parse(readFileSync(pathA, 'utf8'));
    const dictB = JSON.parse(readFileSync(pathB, 'utf8'));
    if (!isPlainObject(dictA)) errors.push(`${relA} must be a JSON object`);
    if (!isPlainObject(dictB)) errors.push(`${relB} must be a JSON object`);
    if (isPlainObject(dictA) && isPlainObject(dictB)) {
      compareDicts(relA, dictA, relB, dictB, errors);
    }
  } catch (err) {
    errors.push(`Failed parsing NLS JSON files: ${err.message}`);
  }
  return true;
}

export async function checkI18nParity(rootDir = process.cwd()) {
  const errors = [];
  const info = [];
  const checkedEsm = await checkEsmPair(rootDir, errors);
  const checkedNls = checkNlsPair(rootDir, errors);
  if (!checkedEsm && !checkedNls) {
    info.push('No i18n (src/i18n/{vi,en}.mjs) or package.nls JSON pairs present yet; skipping parity check.');
  }
  return { ok: errors.length === 0, errors, info, checkedEsm, checkedNls };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const result = await checkI18nParity(process.cwd());
  for (const msg of result.info) console.log(`[check-i18n-parity] INFO: ${msg}`);
  if (!result.ok) {
    console.error('[check-i18n-parity] FAILED:');
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log('[check-i18n-parity] OK');
}
