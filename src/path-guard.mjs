import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { posix, resolve, win32 } from 'node:path';

export const PROTECTED_USER_DATA = Object.freeze(['pools.d', 'priority.json', 'secrets', '.codex*', '.cline*']);

const PROTECTED_EXACT = new Set(['pools.d', 'priority.json', 'secrets']);
const PROTECTED_PREFIX_RE = /^\.(?:codex|cline)/i;
const DRIVE_ROOT_RE = /^[A-Za-z]:$/;
const WIN_EXT_UNC_RE = /^([\\/]{2}[?.][\\/]UNC[\\/][^\\/]+[\\/][^\\/]+)(?:[\\/]|$)/i;
const WIN_EXT_DRIVE_RE = /^([\\/]{2}[?.][\\/][A-Za-z]:)(?:[\\/]|$)/;
const WIN_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/;
const STAMP_RE = /^[A-Za-z0-9._-]+$/;
const DARWIN_SIP_MAP = new Map([['/var', '/private/var'], ['/tmp', '/private/tmp'], ['/etc', '/private/etc']]);
const CREATE_EXCL_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
const TRANSIENT_UNLINK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const MAX_BACKUP_SUFFIX = 999;

const errWithCode = (message, code) => Object.assign(new Error(message), { code });
const pickPathMod = (platform = process.platform) => (platform === 'win32' ? win32 : posix);
const splitSegs = (value, pathMod) => value.split(pathMod === win32 ? /[\\/]+/ : /\/+/);
const hasTrailingSep = (value, pathMod) => (pathMod === win32 ? /[\\/]$/.test(value) : value.endsWith('/'));
const isDirectoryTarget = (value, pathMod) => hasTrailingSep(value, pathMod)
  || (pathMod === win32 && DRIVE_ROOT_RE.test(value))
  || (pathMod === win32 ? /^(?:[A-Za-z]:)?\.{1,2}$|[\\/]\.{1,2}$/ : /(?:^|\/)\.{1,2}$/).test(value);
const isDriveRootSegment = (seg, idx, parts) => DRIVE_ROOT_RE.test(seg)
  && (idx === 0 || (idx === 2 && Boolean(parts) && parts[0] === '' && (parts[1] === '?' || parts[1] === '.')));

export function normalizePathKey(filePath, platform = process.platform) {
  const resolved = resolve(filePath);
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function matchesProtectedName(raw) {
  const clean = raw.replace(/[. ]+$/, '').toLowerCase();
  return Boolean(clean) && (PROTECTED_EXACT.has(clean) || PROTECTED_PREFIX_RE.test(clean));
}

export function isProtectedSegment(seg, index = 1) {
  if (typeof seg !== 'string' || !seg) return false;
  if (index === 0 && DRIVE_ROOT_RE.test(seg)) return false;
  if (matchesProtectedName(seg)) return true;
  const colonIdx = seg.indexOf(':');
  return colonIdx !== -1 && matchesProtectedName(seg.slice(0, colonIdx));
}

export function assertSegmentsSafe(candidate, filePath = candidate, allowBareColon = false) {
  const parts = String(candidate).split(/[\\/]+/);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (!seg || isDriveRootSegment(seg, i, parts)) continue;
    if ((!allowBareColon && seg.includes(':')) || isProtectedSegment(seg, i)) {
      throw errWithCode(`Refusing to access protected user data path: ${filePath}`, 'EACCES');
    }
  }
}

export function assertNotProtectedPath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('filePath must be a non-empty string');
  const pathMod = pickPathMod(platform);
  assertSegmentsSafe(filePath, filePath);
  assertSegmentsSafe(pathMod.resolve(filePath), filePath, platform !== 'win32');
}

function extractPathRoot(p, pathMod) {
  if (pathMod === win32) {
    const ext = WIN_EXT_UNC_RE.exec(p) || WIN_EXT_DRIVE_RE.exec(p);
    if (ext) return { root: `${ext[1].replace(/\//g, '\\')}\\`, consumed: ext[0].length };
  }
  const { root } = pathMod.parse(p);
  return { root: pathMod === win32 ? root.replace(/\//g, '\\') : root, consumed: root.length };
}

function stepUpDir(cur, root, pathMod) {
  if (cur === root) return root;
  const parent = pathMod.dirname(cur);
  return parent.length < root.length ? root : parent;
}

async function inspectDir(cur, root, lstatFn, realpathFn, platform, verified) {
  if (cur === root) return cur;
  if (verified.has(cur)) return verified.get(cur);
  const info = await lstatFn(cur).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!info) return cur;
  if (info.isSymbolicLink()) {
    const sipTarget = platform === 'darwin' ? DARWIN_SIP_MAP.get(cur) : undefined;
    if (sipTarget && await realpathFn(cur).then(real => real === sipTarget, () => false)) {
      verified.set(cur, sipTarget);
      verified.set(sipTarget, sipTarget);
      return sipTarget;
    }
    throw errWithCode(`Refusing symlink ancestor directory: ${cur}`, 'ELOOP');
  }
  if (!info.isDirectory()) throw errWithCode(`Ancestor path is not a directory: ${cur}`, 'ENOTDIR');
  verified.set(cur, cur);
  return cur;
}

async function walkSegments(startCur, root, segs, ctx) {
  const { lstatFn, realpathFn, platform, pathMod, verified } = ctx;
  let cur = startCur;
  for (const seg of segs) {
    if (!seg) continue;
    if (seg === '.') {
      cur = await inspectDir(cur, root, lstatFn, realpathFn, platform, verified);
    } else if (seg === '..') {
      cur = await inspectDir(cur, root, lstatFn, realpathFn, platform, verified);
      cur = stepUpDir(cur, root, pathMod);
    } else {
      cur = pathMod.join(cur, seg);
      cur = await inspectDir(cur, root, lstatFn, realpathFn, platform, verified);
    }
  }
  return cur;
}

export async function assertNoSymlinkAncestors(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('filePath must be a non-empty string');
  const { lstatFn = lstat, realpathFn = realpath, platform = process.platform } = opts;
  const pathMod = pickPathMod(platform);
  const dir = hasTrailingSep(filePath, pathMod) ? filePath : pathMod.dirname(filePath);
  const isAbs = pathMod.isAbsolute(dir);
  const driveRel = !isAbs && pathMod === win32 && WIN_DRIVE_REL_RE.test(dir);
  const ctx = { lstatFn, realpathFn, platform, pathMod, verified: new Map() };
  if (isAbs) {
    const { root, consumed } = extractPathRoot(dir, pathMod);
    await walkSegments(root, root, splitSegs(dir.slice(consumed), pathMod), ctx);
    return;
  }
  const base = pathMod.resolve(driveRel ? `${dir.slice(0, 2)}.` : '.');
  const { root, consumed } = extractPathRoot(base, pathMod);
  const baseCur = await walkSegments(root, root, splitSegs(base.slice(consumed), pathMod), ctx);
  await walkSegments(baseCur, root, splitSegs(driveRel ? dir.slice(2) : dir, pathMod), ctx);
}

async function openExclusiveBackupHandle(candidate, mode, noFollowFlag = constants.O_NOFOLLOW) {
  if (!noFollowFlag) {
    const existing = await lstat(candidate).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (existing?.isSymbolicLink()) throw errWithCode(`Refusing symlink backup path: ${candidate}`, 'ELOOP');
    if (existing) return null;
  }
  try {
    return await open(candidate, CREATE_EXCL_FLAGS, mode);
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') {
      throw errWithCode(`Refusing symlink backup path: ${candidate}`, 'ELOOP');
    }
    if (error?.code !== 'EEXIST') throw error;
    const info = await lstat(candidate).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (info?.isSymbolicLink()) throw errWithCode(`Refusing symlink backup path: ${candidate}`, 'ELOOP');
    return null;
  }
}

async function writeAndSyncHandle(handle, content, encoding) {
  try {
    const isBytes = Buffer.isBuffer(content) || ArrayBuffer.isView(content);
    await (isBytes ? handle.writeFile(content) : handle.writeFile(String(content), encoding));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeExclusiveBackup(targetPath, stamp, content, opts = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) throw new TypeError('targetPath must be a non-empty string');
  if (typeof stamp !== 'string' || !stamp.trim()) throw new TypeError('stamp must be a non-empty string');
  if (!STAMP_RE.test(stamp) || stamp === '.' || stamp === '..' || stamp.endsWith('.')) {
    throw Object.assign(new TypeError('stamp must match /^[A-Za-z0-9._-]+$/ and not end with "."'), { code: 'EINVAL' });
  }
  const {
    ensureDir = false, dirMode = 0o700, mode = 0o600, encoding = 'utf8',
    platform = process.platform, noFollowFlag = constants.O_NOFOLLOW,
  } = opts;
  const pathMod = pickPathMod(platform);
  await assertNoSymlinkAncestors(targetPath, { platform });
  if (isDirectoryTarget(targetPath, pathMod)) {
    throw errWithCode(`Refusing directory backup target: ${targetPath}`, 'EISDIR');
  }
  if (ensureDir) await mkdir(pathMod.dirname(targetPath), { recursive: true, mode: dirMode });
  const base = `${targetPath}.bak.${stamp}`;
  for (let idx = 0; idx <= MAX_BACKUP_SUFFIX; idx += 1) {
    const candidate = idx === 0 ? base : `${base}-${idx}`;
    const handle = await openExclusiveBackupHandle(candidate, mode, noFollowFlag);
    if (!handle) continue;
    try {
      await writeAndSyncHandle(handle, content, encoding);
      return candidate;
    } catch (error) {
      await unlink(candidate).catch(() => {});
      throw error;
    }
  }
  throw errWithCode(`Exhausted backup suffixes for: ${targetPath}`, 'EEXIST');
}

export async function unlinkRegularSafe(filePath) {
  await assertNoSymlinkAncestors(filePath);
  const info = await lstat(filePath).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!info) return false;
  if (info.isSymbolicLink()) throw errWithCode(`Refusing to unlink symlink: ${filePath}`, 'ELOOP');
  if (info.isDirectory()) throw errWithCode(`Refusing to unlink directory: ${filePath}`, 'EISDIR');
  if (!info.isFile()) throw errWithCode(`Refusing to unlink non-regular file: ${filePath}`, 'EINVAL');
  for (let attempt = 1; ; attempt += 1) {
    try {
      await unlink(filePath);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      if (!TRANSIENT_UNLINK_CODES.has(error?.code) || attempt >= 6) throw error;
      await new Promise(resolveWait => setTimeout(resolveWait, 15 * attempt));
    }
  }
}
