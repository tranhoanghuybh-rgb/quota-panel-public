import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIREMENTS_REL = 'docs/specs/requirements.json';
const HEADER_RE = /^(feat|fix|refactor|docs|test|chore|ci|perf|style|build)\(([a-zA-Z0-9._/-]+)\)!?:\s+(.+?)\s+\[([^\]]+)\]$/;
const BYPASS_RE = /^(?:Merge\b|Revert\b)/;

export function loadValidRequirementIds(rootDir = process.cwd()) {
  const ids = new Set();
  const fullPath = resolve(rootDir, REQUIREMENTS_REL);
  if (!existsSync(fullPath)) return ids;
  try {
    const data = JSON.parse(readFileSync(fullPath, 'utf8'));
    for (const core of data.cores || []) {
      const id = typeof core === 'string' ? core : core?.id;
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
    for (const req of data.requirements || []) {
      if (typeof req?.id === 'string' && req.id.trim()) ids.add(req.id.trim());
      if (typeof req?.phase === 'number') ids.add(`Phase-${req.phase}`);
      else if (typeof req?.phase === 'string' && req.phase.trim()) ids.add(req.phase.trim());
    }
  } catch {
    return ids;
  }
  return ids;
}

function extractSubjectLine(msg) {
  const lines = String(msg || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    return line;
  }
  return '';
}

function validateTagList(rawTag, idSet) {
  const trimmedTag = rawTag.trim();
  if (trimmedTag === 'NO-SPEC-CHANGE') {
    return { ok: true, errors: [], tags: ['NO-SPEC-CHANGE'] };
  }
  const parts = trimmedTag.split(',').map(part => part.trim());
  if (parts.length === 0 || parts.some(part => !part)) {
    return { ok: false, errors: [`Malformed commit tag bracket: [${rawTag}]`] };
  }
  const invalid = parts.filter(id => !idSet.has(id));
  if (invalid.length > 0) {
    return { ok: false, errors: [`Unknown Requirement ID(s) in commit tag: ${invalid.join(', ')}`] };
  }
  return { ok: true, errors: [], tags: parts };
}

export function validateCommitMessage(msg, validIds = new Set()) {
  const idSet = validIds instanceof Set ? validIds : new Set(validIds || []);
  const header = extractSubjectLine(msg);
  if (!header) return { ok: false, errors: ['Commit message is empty'] };
  if (BYPASS_RE.test(header)) return { ok: true, errors: [], bypassed: true };

  const match = header.match(HEADER_RE);
  if (!match) {
    return {
      ok: false,
      errors: [
        `Invalid commit message header: "${header}"`,
        'Expected: <type>(<scope>): <subject> [<TAG>] (type: feat|fix|refactor|docs|test|chore|ci|perf|style|build; TAG: NO-SPEC-CHANGE or comma-separated Requirement IDs)',
      ],
    };
  }
  const [, type, scope, subject, rawTag] = match;
  if (!subject.trim()) return { ok: false, errors: ['Commit subject cannot be blank'] };
  const tagRes = validateTagList(rawTag, idSet);
  return tagRes.ok ? { ok: true, errors: [], type, scope, tags: tagRes.tags } : tagRes;
}

function parseArgs(argv) {
  let rootDir = process.cwd();
  let text = null;
  let filePath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--text' && i + 1 < argv.length) {
      text = argv[++i];
    } else if (argv[i] === '--root' && i + 1 < argv.length) {
      rootDir = argv[++i];
    } else if (!argv[i].startsWith('-') && !filePath) {
      filePath = argv[i];
    }
  }
  return { rootDir, text, filePath };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const { rootDir, text, filePath } = parseArgs(process.argv.slice(2));
  let message = text;
  if (message === null) {
    if (!filePath || !existsSync(filePath)) {
      console.error('[check-commit-message] Usage: node scripts/check-commit-message.mjs <msg-file> | --text "<msg>"');
      process.exit(1);
    }
    message = readFileSync(filePath, 'utf8');
  }
  const validIds = loadValidRequirementIds(rootDir);
  const result = validateCommitMessage(message, validIds);
  if (!result.ok) {
    console.error('[check-commit-message] FAILED:');
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log('[check-commit-message] OK');
}
