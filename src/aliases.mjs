import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeJsonAtomic } from './atomic-write.mjs';
import { withFileLock } from './file-lock.mjs';
import { assertNoSymlinkAncestors, normalizePathKey, writeExclusiveBackup } from './path-guard.mjs';

const CARD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CONTROL_WS_RE = /[\t\r\n]/g;
const STRIP_CTRL_FMT_RE = /[\p{Cc}\p{Cf}]/gu;
const COLLAPSE_WS_RE = /\s+/gu;
const MAX_ALIAS_LENGTH = 48;
const MAX_ALIAS_BYTES = 1_048_576;
const ALIASES_SCHEMA_VERSION = 1;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const errWithCode = (message, code) => Object.assign(new Error(message), { code });
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function assertNonEmptyPath(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function assertRegularFileStat(info, filePath) {
  if (info.isSymbolicLink()) throw errWithCode(`Refusing symlink alias file: ${filePath}`, 'ELOOP');
  if (info.isDirectory()) throw errWithCode(`Alias path is a directory: ${filePath}`, 'EISDIR');
  if (!info.isFile()) throw errWithCode(`Alias path is not a regular file: ${filePath}`, 'EINVAL');
  if (info.size > MAX_ALIAS_BYTES) throw errWithCode(`Alias file exceeds size limit: ${filePath}`, 'EFBIG');
}

async function statRegularIfExists(filePath) {
  const info = await lstat(filePath).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (info) assertRegularFileStat(info, filePath);
  return info;
}

async function readRegularUtf8(filePath) {
  if (!await statRegularIfExists(filePath)) return null;

  let handle;
  try {
    handle = await open(filePath, READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') {
      throw errWithCode(`Refusing symlink alias file: ${filePath}`, 'ELOOP');
    }
    throw error;
  }

  try {
    assertRegularFileStat(await handle.stat(), filePath);
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}

function trySanitizeAlias(raw) {
  try {
    return sanitizeAlias(raw);
  } catch {
    return null;
  }
}

function parseAliasPayload(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, aliases: {} };
  }
  const badVersion = parsed?.version !== undefined && parsed.version !== ALIASES_SCHEMA_VERSION;
  if (!isPlainObject(parsed) || badVersion || !isPlainObject(parsed.aliases)) {
    return { ok: false, aliases: {} };
  }

  const aliases = {};
  for (const [key, val] of Object.entries(parsed.aliases)) {
    if (!isValidCardId(key) || typeof val !== 'string') continue;
    const cleaned = trySanitizeAlias(val);
    if (cleaned !== null) defineOwn(aliases, key, cleaned);
  }
  return { ok: true, aliases };
}

async function backupCorruptAliases(filePath, raw, platform) {
  const stamp = `corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    await writeExclusiveBackup(filePath, stamp, raw, { mode: 0o600, dirMode: 0o700, platform });
  } catch {
    // Best-effort backup; never block recovery write.
  }
}

function buildSortedAliases(map) {
  const sorted = {};
  for (const key of Object.keys(map).sort()) defineOwn(sorted, key, map[key]);
  return sorted;
}

export function isValidCardId(id) {
  return typeof id === 'string' && CARD_ID_RE.test(id);
}

export function sanitizeAlias(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new TypeError('Alias must be a string or null'), { code: 'EINVAL' });
  }
  const cleaned = raw
    .replace(CONTROL_WS_RE, ' ')
    .replace(STRIP_CTRL_FMT_RE, '')
    .replace(COLLAPSE_WS_RE, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_ALIAS_LENGTH) {
    throw errWithCode(`Alias exceeds maximum length of ${MAX_ALIAS_LENGTH} characters`, 'EINVAL');
  }
  return cleaned;
}

export async function readAliases(filePath, opts = {}) {
  assertNonEmptyPath(filePath, 'filePath');
  const platform = opts?.platform;
  await assertNoSymlinkAncestors(filePath, { platform });
  const raw = await readRegularUtf8(filePath);
  return raw === null ? {} : parseAliasPayload(raw).aliases;
}

export async function setAlias(filePath, lockPath, cardId, rawAlias, opts = {}) {
  assertNonEmptyPath(filePath, 'filePath');
  assertNonEmptyPath(lockPath, 'lockPath');
  const platform = opts?.platform;
  if (normalizePathKey(filePath, platform) === normalizePathKey(lockPath, platform)) {
    throw errWithCode('filePath and lockPath must be distinct', 'EINVAL');
  }
  if (!isValidCardId(cardId)) throw errWithCode(`Invalid cardId: ${String(cardId)}`, 'EINVAL');
  const cleaned = sanitizeAlias(rawAlias);
  await assertNoSymlinkAncestors(filePath, { platform });
  await assertNoSymlinkAncestors(lockPath, { platform });
  await statRegularIfExists(filePath);
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  return withFileLock(lockPath, async () => {
    await assertNoSymlinkAncestors(filePath, { platform });
    const raw = await readRegularUtf8(filePath);
    const loaded = raw === null ? { ok: true, aliases: {} } : parseAliasPayload(raw);
    if (raw !== null && !loaded.ok) await backupCorruptAliases(filePath, raw, platform);
    const current = loaded.aliases;
    if (cleaned === null && Object.hasOwn(current, cardId)) delete current[cardId];
    else if (cleaned !== null) defineOwn(current, cardId, cleaned);
    const aliases = buildSortedAliases(current);
    await writeJsonAtomic(filePath, { version: ALIASES_SCHEMA_VERSION, aliases }, {
      mode: 0o600, ensureDir: true, dirMode: 0o700, platform,
    });
    return aliases;
  }, { platform });
}

export async function removeAlias(filePath, lockPath, cardId, opts = {}) {
  const platform = opts?.platform;
  return setAlias(filePath, lockPath, cardId, null, { platform });
}

export function resolveDisplayName(cardId, fallbackName, aliases = {}) {
  const hasOwnAlias = isPlainObject(aliases) && typeof cardId === 'string' && Object.hasOwn(aliases, cardId);
  const cleaned = hasOwnAlias && typeof aliases[cardId] === 'string' ? trySanitizeAlias(aliases[cardId]) : null;
  if (cleaned) return cleaned;
  if (typeof fallbackName === 'string' && fallbackName.trim()) return fallbackName.trim();
  return typeof cardId === 'string' ? cardId : '';
}
