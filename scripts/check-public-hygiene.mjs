import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET_RULES = [
  { name: 'anthropic-key', re: new RegExp('\\b' + 'sk' + '-ant-[A-Za-z0-9_-]{16,}') },
  { name: 'openai-proj-key', re: new RegExp('\\b' + 'sk' + '-proj-[A-Za-z0-9_-]{16,}') },
  { name: 'openrouter-key', re: new RegExp('\\b' + 'sk' + '-or-v1-[A-Za-z0-9]{20,}') },
  { name: 'api-sk-key', re: new RegExp('\\b' + 'sk' + '-[A-Za-z0-9]{20,}') },
  { name: 'github-pat', re: new RegExp('\\b' + 'github' + '_pat_[A-Za-z0-9_]{20,}') },
  { name: 'github-token', re: new RegExp('\\b' + 'gh' + '[pousr]_[A-Za-z0-9]{20,}') },
  { name: 'google-api-key', re: new RegExp('\\b' + 'AI' + 'za[0-9A-Za-z_-]{20,}') },
  { name: 'private-key', re: new RegExp('-----' + 'BEGIN [A-Z0-9 ]*PRIVATE KEY' + '-----') },
];

const TRACE_RULES = [
  { name: 'personal-user', re: new RegExp('\\b' + 'tran' + 'huy\\b', 'i') },
  { name: 'personal-local-port', re: new RegExp('127\\.0\\.0\\.1' + ':4174') },
  { name: 'personal-donor-dir', re: new RegExp('_don' + 'ors/') },
  { name: 'personal-project-ref', re: new RegExp('\\bLead' + 'Hunter\\b') },
];

const HOME_RULES = [
  { label: 'hardcoded personal path', re: /(?:^|[\s'"`(\[{,=:]|file:\/\/)\/home\/([a-zA-Z0-9._-]+)(?=\/|[\s'"`),;:\]}]|$)/g, fmt: u => `/${'ho'}me/${u}` },
  { label: 'hardcoded macOS user path', re: /(?:^|[\s'"`(\[{,=:]|file:\/\/)(?<!\b[A-Za-z]:)\/Users\/([a-zA-Z0-9._-]+)(?=\/|[\s'"`),;:\]}]|$)/g, fmt: u => `/${'Us'}ers/${u}` },
  { label: 'hardcoded Windows user path', re: /(?:^|[\s'"`(\[{,=:]|file:\/\/\/?)[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([a-zA-Z0-9._-]+(?: [a-zA-Z0-9._-]+)?)(?=\\{1,2}|\/|[\s'"`),;:\]}]|$)/gi, fmt: u => u },
];

const SAFE_USERS = new Set(['user', 'username', 'name', 'example', 'test', 'test user', 'fallback']);
const HYGIENE_EXCEPTION_RULES = new Set(['public-hygiene', 'hygiene', 'personal-trace']);
const REQUIRED_EX_FIELDS = ['path', 'rule', 'reason', 'owner', 'approved_by'];
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist']);

const toPosix = p => p.replace(/\\/g, '/');

function isBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function loadHygieneExceptions(rootDir, today) {
  const exPath = resolve(rootDir, 'docs/specs/exceptions.json');
  const exemptPaths = new Set();
  const errors = [];
  if (!existsSync(exPath)) return { exemptPaths, errors };
  try {
    const data = JSON.parse(readFileSync(exPath, 'utf8'));
    for (const ex of data.exceptions || []) {
      if (!ex || typeof ex !== 'object' || !HYGIENE_EXCEPTION_RULES.has(ex.rule)) continue;
      const missing = REQUIRED_EX_FIELDS.filter(k => typeof ex[k] !== 'string' || !ex[k].trim());
      if (missing.length > 0) {
        errors.push(`Malformed hygiene exception for ${ex.path || '<unknown>'}: missing ${missing.join(', ')}`);
      } else if (!isValidIsoDate(ex.review_date) || ex.review_date < today) {
        errors.push(`Expired hygiene exception for ${ex.path} (review_date: ${ex.review_date || 'missing'})`);
      } else {
        exemptPaths.add(toPosix(ex.path.trim()).replace(/^(\.\/)+/, ''));
      }
    }
  } catch (err) {
    errors.push(`Failed to parse docs/specs/exceptions.json: ${err.message}`);
  }
  return { exemptPaths, errors };
}

function runGit(rootDir, args) {
  return execFileSync('git', args, { cwd: rootDir, maxBuffer: 64 * 1024 * 1024 });
}

function walkFiles(rootDir, dir = rootDir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(rootDir, full, out);
    else if (entry.isFile()) out.push(toPosix(relative(rootDir, full)));
  }
  return out;
}

function collectStagedEntries(rootDir) {
  const allStaged = runGit(rootDir, ['diff', '--cached', '--name-only', '-z']).toString('utf8').split('\0').filter(Boolean).map(toPosix);
  const distErrors = allStaged
    .filter(p => p === 'dist' || p.startsWith('dist/'))
    .map(p => `Direct staged edit to dist/ is forbidden: ${p}`);
  const acmrRaw = runGit(rootDir, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']).toString('utf8');
  const files = [];
  for (const rel of acmrRaw.split('\0').filter(Boolean).map(toPosix)) {
    if (rel === 'dist' || rel.startsWith('dist/')) continue;
    const buf = runGit(rootDir, ['show', `:${rel}`]);
    if (!isBinary(buf)) files.push({ path: rel, content: buf.toString('utf8') });
  }
  return { files, distErrors };
}

function splitNullPaths(buf) {
  return buf.toString('utf8').split('\0').filter(Boolean).map(toPosix);
}

function collectTrackedEntries(rootDir) {
  let paths;
  const distErrors = [];
  try {
    for (const rel of splitNullPaths(runGit(rootDir, ['ls-files', '-z']))) {
      if (rel === 'dist' || rel.startsWith('dist/')) {
        distErrors.push(`Tracked file under dist/ is forbidden: ${rel}`);
      }
    }
    paths = [...new Set(splitNullPaths(runGit(rootDir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])))];
  } catch {
    paths = walkFiles(rootDir);
  }
  const files = [];
  for (const rel of paths) {
    if (rel === 'dist' || rel.startsWith('dist/')) continue;
    const full = resolve(rootDir, rel);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const buf = readFileSync(full);
    if (!isBinary(buf)) files.push({ path: rel, content: buf.toString('utf8') });
  }
  return { files, distErrors };
}

function scanHomePaths(rel, line, lineNo, errors) {
  for (const rule of HOME_RULES) {
    for (const m of line.matchAll(rule.re)) {
      if (!SAFE_USERS.has(m[1].toLowerCase())) {
        errors.push(`${rel}:${lineNo}: ${rule.label} "${rule.fmt(m[1])}"`);
      }
    }
  }
}

function scanContent(rel, content, exemptTrace, errors) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    for (const rule of SECRET_RULES) {
      if (rule.re.test(line)) errors.push(`${rel}:${lineNo}: potential secret matched (${rule.name})`);
    }
    if (exemptTrace) continue;
    for (const rule of TRACE_RULES) {
      if (rule.re.test(line)) errors.push(`${rel}:${lineNo}: personal trace matched (${rule.name})`);
    }
    scanHomePaths(rel, line, lineNo, errors);
  }
}

export function checkPublicHygiene(opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const staged = Boolean(opts.staged);
  const today = opts.today || new Date().toISOString().slice(0, 10);
  const { exemptPaths, errors } = loadHygieneExceptions(rootDir, today);
  let entries;
  if (Array.isArray(opts.files)) {
    entries = opts.files
      .filter(f => !Buffer.isBuffer(f.content) || !isBinary(f.content))
      .map(f => ({ path: toPosix(f.path), content: Buffer.isBuffer(f.content) ? f.content.toString('utf8') : String(f.content) }));
  } else {
    const res = staged ? collectStagedEntries(rootDir) : collectTrackedEntries(rootDir);
    errors.push(...res.distErrors);
    entries = res.files;
  }
  for (const entry of entries) scanContent(entry.path, entry.content, exemptPaths.has(entry.path), errors);
  return { ok: errors.length === 0, errors, scanned: entries.length, mode: staged ? 'staged' : 'tracked' };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const staged = process.argv.includes('--staged');
  const result = checkPublicHygiene({ rootDir: process.cwd(), staged });
  if (!result.ok) {
    console.error(`[check-public-hygiene] FAILED (${result.mode}, ${result.errors.length} issue(s)):`);
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log(`[check-public-hygiene] OK (${result.mode}, ${result.scanned} file(s) scanned)`);
}
