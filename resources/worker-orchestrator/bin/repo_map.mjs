import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next',
  '__pycache__', '.venv', 'venv', 'target', '.cache', 'coverage',
]);

const MAX_FILE_BYTES = 512 * 1024;
const NUL_SCAN_BYTES = 4096;
const MAX_SYMBOLS = 20;
const USAGE = 'Usage: repo-map [dir] [--max-depth N] [--max-files N] [--json] [-h|--help]';
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const JS_DECL_RE = /^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const JS_BRACE_RE = /^export\s*\{([^}]+)\}/;
const JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PY_DEF_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)/;
const GO_FUNC_RE = /^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\(/;
const GO_DECL_RE = /^(?:type|const|var)\s+([A-Z][A-Za-z0-9_]*)\b/;
const RS_PUB_RE = /^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const LANG_PATTERNS = {
  '.py': [PY_DEF_RE], '.pyw': [PY_DEF_RE], '.pyi': [PY_DEF_RE],
  '.go': [GO_FUNC_RE, GO_DECL_RE], '.rs': [RS_PUB_RE],
};
const BOOL_FLAGS = { '-h': 'help', '--help': 'help', '--json': 'json' };
const INT_FLAGS = { '--max-depth': ['maxDepth', 0], '--max-files': ['maxFiles', 1] };

const cliError = (msg, exitCode) => Object.assign(new Error(msg), { exitCode });
const compareEntries = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function extOf(filePath) {
  const ext = extname(filePath);
  if (ext) return ext.toLowerCase();
  return filePath.startsWith('.') && !filePath.includes('/') && !filePath.includes('\\') ? filePath.toLowerCase() : '';
}

function addSymbol(seen, out, name) {
  if (!name || seen.has(name) || out.length >= MAX_SYMBOLS) return;
  seen.add(name);
  out.push(name);
}

function extractJsLine(line, seen, out) {
  const decl = JS_DECL_RE.exec(line);
  if (decl) return addSymbol(seen, out, decl[1]);
  const braced = JS_BRACE_RE.exec(line);
  if (!braced) return;
  for (const part of braced[1].split(',')) {
    const pieces = part.trim().split(/\s+as\s+/);
    const name = pieces.length === 2 ? pieces[1] : (pieces.length === 1 ? pieces[0] : '');
    if (JS_IDENT_RE.test(name)) addSymbol(seen, out, name);
  }
}

export function extractSymbols(content, filePath) {
  if (!content) return [];
  const ext = extOf(filePath);
  const isJs = JS_EXTS.has(ext);
  const patterns = LANG_PATTERNS[ext] || null;
  if (!isJs && !patterns) return [];
  const seen = new Set();
  const out = [];
  for (const line of content.split(/\r?\n/)) {
    if (out.length >= MAX_SYMBOLS) break;
    if (isJs) {
      extractJsLine(line, seen, out);
      continue;
    }
    const match = patterns.map(re => re.exec(line)).find(Boolean);
    if (match) addSymbol(seen, out, match[1]);
  }
  return out;
}

function inspectFile(fullPath, relPath) {
  const empty = { path: relPath, lines: 0, symbols: [] };
  try {
    if (statSync(fullPath).size > MAX_FILE_BYTES) return empty;
    const buf = readFileSync(fullPath);
    if (buf.subarray(0, NUL_SCAN_BYTES).includes(0)) return empty;
    const content = buf.toString('utf8');
    const lines = content === '' ? 0 : content.replace(/\r?\n$/, '').split(/\r?\n/).length;
    return { path: relPath, lines, symbols: extractSymbols(content, relPath) };
  } catch {
    return empty;
  }
}

function walkDir(dir, prefix, depth, maxDepth, maxFiles, state) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort(compareEntries);
  } catch {
    if (depth === 0) throw cliError(`Cannot read directory: ${dir}`, 1);
    return;
  }
  for (const entry of entries) {
    if (state.truncated) return;
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && depth < maxDepth) walkDir(full, rel, depth + 1, maxDepth, maxFiles, state);
    } else if (entry.isFile()) {
      if (state.files.length >= maxFiles) {
        state.truncated = true;
        return;
      }
      state.files.push(inspectFile(full, rel));
    }
  }
}

export function buildRepoMap(dir = '.', opts = {}) {
  const maxDepth = opts.maxDepth ?? 4;
  const maxFiles = opts.maxFiles ?? 200;
  const root = resolve(dir);
  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw cliError(`Directory not found: ${root}`, 1);
  }
  if (!stat.isDirectory()) throw cliError(`Not a directory: ${root}`, 1);
  const state = { files: [], truncated: false };
  walkDir(root, '', 0, maxDepth, maxFiles, state);
  const totalLines = state.files.reduce((sum, f) => sum + f.lines, 0);
  return { root, maxDepth, maxFiles, truncated: state.truncated, fileCount: state.files.length, totalLines, files: state.files };
}

export function formatRepoMap(data, opts = {}) {
  if (opts?.json) return JSON.stringify(data, null, 2);
  const name = basename(data.root) || data.root;
  const trunc = data.truncated ? `, truncated at ${data.maxFiles}` : '';
  const rows = [`# repo-map: ${name} (${data.fileCount} files, ${data.totalLines} lines${trunc})`];
  for (const f of data.files) rows.push(`${f.path} (${f.lines}L)${f.symbols.length ? `: ${f.symbols.join(', ')}` : ''}`);
  return rows.join('\n');
}

function parseIntFlag(argv, idx, flag, min) {
  const arg = argv[idx];
  const inline = arg.startsWith(`${flag}=`);
  const raw = inline ? arg.slice(flag.length + 1) : argv[idx + 1];
  if (raw === undefined || !/^[0-9]+$/.test(raw)) throw cliError(`Invalid integer for ${flag}: ${raw || '(missing)'}`, 2);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) throw cliError(`${flag} must be an integer >= ${min}`, 2);
  return [value, inline ? idx : idx + 1];
}

function parseFlag(argv, idx, opts) {
  const arg = argv[idx];
  if (BOOL_FLAGS[arg]) {
    opts[BOOL_FLAGS[arg]] = true;
    return idx;
  }
  const flag = arg.split('=', 1)[0];
  const spec = INT_FLAGS[flag];
  if (!spec) throw cliError(`Unknown flag: ${arg}`, 2);
  const [value, nextIdx] = parseIntFlag(argv, idx, flag, spec[1]);
  opts[spec[0]] = value;
  return nextIdx;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = { dir: '.', maxDepth: 4, maxFiles: 200, json: false, help: false };
  let hasDir = false;
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!positionalOnly && arg === '--') {
      positionalOnly = true;
    } else if (!positionalOnly && arg.startsWith('-')) {
      i = parseFlag(argv, i, opts);
    } else if (hasDir) {
      throw cliError(`Unexpected extra argument: ${arg}`, 2);
    } else {
      opts.dir = arg;
      hasDir = true;
    }
  }
  return opts;
}

const isMain = () => Boolean(process.argv[1]) && (
  process.platform === 'win32'
    ? resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
    : resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
);

if (isMain()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    console.log(opts.help ? USAGE : formatRepoMap(buildRepoMap(opts.dir, opts), { json: opts.json }));
  } catch (err) {
    console.error(`repo-map: ${err.message}`);
    process.exit(err.exitCode || 1);
  }
}
