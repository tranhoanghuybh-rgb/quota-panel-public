import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { measureFunctions } from './js-function-metrics.mjs';

export { measureFunctions };

const SCAN_ROOTS = ['src', 'scripts', 'worker-orchestrator'];
const CODE_EXTS = new Set(['.mjs', '.js', '.html', '.css', '.py', '.sh']);
const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.git']);
const LOC_EX = new Set(['file-size', 'loc', 'max-lines', 'max-file-lines']);
const FN_EX = new Set(['function-length', 'func-length', 'max-function-lines', 'max-lines-per-function', 'file-size']);
const REQUIRED_EX_FIELDS = ['path', 'rule', 'reason', 'owner', 'approved_by'];

const toPosix = p => p.replace(/\\/g, '/');
const normalizeExPath = p => toPosix(p.trim()).replace(/^(\.\/)+/, '');
const countLoc = s => (s ? s.replace(/\r?\n$/, '').split(/\r?\n/).length : 0);
const isBusiness = rel => !rel.endsWith('.test.mjs') && (CODE_EXTS.has(extname(rel)) || /(?:^|\/)bin\/[^/]+$/.test(rel));

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function walkDir(rootDir, dir, out) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) walkDir(rootDir, full, out);
    else if (e.isFile()) out.push(toPosix(relative(rootDir, full)));
  }
}

function readJsonOptional(filePath, fallback, errors) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${filePath}: ${err.message}`);
    return fallback;
  }
}

function loadExceptions(rootDir, today, errors) {
  const data = readJsonOptional(resolve(rootDir, 'docs/specs/exceptions.json'), { exceptions: [] }, errors);
  const valid = new Map();
  if (data.exceptions !== undefined && !Array.isArray(data.exceptions)) {
    errors.push('Invalid docs/specs/exceptions.json: "exceptions" must be an array');
    return valid;
  }
  for (const ex of data.exceptions || []) {
    if (!ex || typeof ex !== 'object' || Array.isArray(ex)) {
      errors.push('Malformed exception entry in docs/specs/exceptions.json: expected object');
      continue;
    }
    const missing = REQUIRED_EX_FIELDS.filter(k => typeof ex[k] !== 'string' || !ex[k].trim());
    if (missing.length > 0) {
      errors.push(`Malformed exception for ${ex.path || '<unknown>'}: missing/empty ${missing.join(', ')}`);
      continue;
    }
    const key = normalizeExPath(ex.path);
    if (!key) {
      errors.push(`Malformed exception: invalid path "${ex.path}"`);
      continue;
    }
    if (!isValidIsoDate(ex.review_date)) {
      errors.push(`Malformed exception for ${key} (rule: ${ex.rule}): invalid review_date "${String(ex.review_date ?? 'missing')}"`);
      continue;
    }
    if (ex.review_date < today) {
      errors.push(`Expired exception for ${key} (rule: ${ex.rule}, review_date: ${ex.review_date})`);
      continue;
    }
    if (!valid.has(key)) valid.set(key, new Set());
    valid.get(key).add(ex.rule.trim());
  }
  return valid;
}

function hasRule(validMap, rel, allowedRules) {
  const set = validMap.get(rel);
  return Boolean(set && [...allowedRules].some(r => set.has(r)));
}

function buildImportGraph(rootDir, mjsFiles) {
  const nodeSet = new Set(mjsFiles);
  const graph = new Map();
  const re = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const rel of mjsFiles) {
    const clean = readFileSync(resolve(rootDir, rel), 'utf8').replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const dir = posix.dirname(rel);
    const deps = [];
    for (const m of clean.matchAll(re)) {
      const target = posix.normalize(posix.join(dir, m[1]));
      if (nodeSet.has(target)) deps.push(target);
      else if (nodeSet.has(`${target}.mjs`)) deps.push(`${target}.mjs`);
    }
    graph.set(rel, [...new Set(deps)].sort());
  }
  return graph;
}

function detectCircularImports(rootDir, mjsFiles, errors) {
  const graph = buildImportGraph(rootDir, mjsFiles);
  const state = new Map();
  const stack = [];
  const seen = new Set();
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      const st = state.get(dep) || 0;
      if (st === 1) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep].join(' -> ');
        if (!seen.has(cycle)) {
          seen.add(cycle);
          errors.push(`Circular ESM import detected: ${cycle}`);
        }
      } else if (st === 0) dfs(dep);
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const rel of [...graph.keys()].sort()) if (!state.has(rel)) dfs(rel);
}

function evaluateFile(rel, content, cfg, errors, warnings) {
  const loc = countLoc(content);
  const isLegacy = Object.hasOwn(cfg.baseFiles, rel);
  const baseLoc = isLegacy ? cfg.baseFiles[rel] : null;
  const locExempt = hasRule(cfg.validEx, rel, LOC_EX);
  if (isLegacy && baseLoc > cfg.hardLimit) {
    if (loc > baseLoc && !locExempt) errors.push(`Legacy file ${rel} grew from ${baseLoc} to ${loc} LOC (ratchet violation)`);
    else if (loc > cfg.softLimit) warnings.push(`Legacy file ${rel} is ${loc} LOC (baseline ${baseLoc}, soft limit ${cfg.softLimit})`);
  } else if (loc > cfg.hardLimit) {
    if (locExempt) warnings.push(`Exempted file ${rel} is ${loc} LOC (hard limit ${cfg.hardLimit})`);
    else errors.push(`File ${rel} has ${loc} LOC (exceeds hard limit ${cfg.hardLimit})`);
  } else if (loc > cfg.softLimit) {
    warnings.push(`File ${rel} has ${loc} LOC (exceeds soft limit ${cfg.softLimit})`);
  }
  if (!isLegacy && rel.endsWith('.mjs')) {
    const fnExempt = hasRule(cfg.validEx, rel, FN_EX);
    for (const fn of measureFunctions(content)) {
      if (fn.length > cfg.fnHard && !fnExempt) errors.push(`Function "${fn.name}" in ${rel}:${fn.startLine} is ${fn.length} lines (hard limit ${cfg.fnHard})`);
      else if (fn.length > cfg.fnSoft) warnings.push(`Function "${fn.name}" in ${rel}:${fn.startLine} is ${fn.length} lines (soft limit ${cfg.fnSoft})`);
    }
  }
}

export function checkFileSize(rootDir = process.cwd(), opts = {}) {
  const errors = [];
  const warnings = [];
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const base = readJsonOptional(resolve(rootDir, 'docs/specs/loc-baseline.json'), {}, errors);
  const cfg = {
    softLimit: base.softLimit ?? 200,
    hardLimit: base.hardLimit ?? 300,
    fnSoft: base.functionSoftLimit ?? 40,
    fnHard: base.functionHardLimit ?? 80,
    baseFiles: base.files || {},
    validEx: loadExceptions(rootDir, today, errors),
  };
  const allFiles = [];
  for (const dir of SCAN_ROOTS) walkDir(rootDir, resolve(rootDir, dir), allFiles);
  const businessFiles = allFiles.filter(isBusiness).sort();
  for (const rel of businessFiles) evaluateFile(rel, readFileSync(resolve(rootDir, rel), 'utf8'), cfg, errors, warnings);
  const mjsForCycles = allFiles.filter(r => r.endsWith('.mjs') && (r.startsWith('src/') || r.startsWith('scripts/'))).sort();
  detectCircularImports(rootDir, mjsForCycles, errors);
  return { ok: errors.length === 0, errors, warnings, scanned: businessFiles.length };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const result = checkFileSize(process.cwd());
  for (const w of result.warnings) console.warn(`[check-file-size] WARN: ${w}`);
  if (!result.ok) {
    console.error('[check-file-size] FAILED:');
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log(`[check-file-size] OK (${result.scanned} business file(s) scanned, ${result.warnings.length} warning(s))`);
}
