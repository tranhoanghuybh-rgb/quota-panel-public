import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { assertNoSymlinkAncestors } from './path-guard.mjs';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_RETRY_MS = 25;
const DEFAULT_STALE_MS = 30_000;
const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_FS_OPS = { lstat, mkdir, open, unlink };
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0);
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const errWithCode = (msg, code) => Object.assign(new Error(msg), { code });
const makeLockPayload = token => JSON.stringify({
  pid: process.pid, host: hostname(), createdAt: Date.now(), token,
});

async function retryTransient(fn, attempts = 6, delayMs = 15) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!TRANSIENT_CODES.has(error?.code) || attempt >= attempts) throw error;
      await sleep(delayMs * attempt);
    }
  }
}

async function unlinkWithRetry(targetPath, fsOps) {
  try {
    await retryTransient(() => fsOps.unlink(targetPath));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

function parseLockRecord(raw) {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function isLockStale(record, mtimeMs, staleMs, raw, now = Date.now()) {
  if (raw === '\0') return true;
  if (record) {
    const sameHost = !record.host || record.host === hostname();
    if (process.platform !== 'win32' && sameHost && isPidDead(record.pid)) return true;
  }
  const timestamp = record && Number.isFinite(record.createdAt) ? record.createdAt : mtimeMs;
  return now - timestamp > staleMs;
}

function assertRegularLockStat(info, lockPath) {
  if (info.isSymbolicLink()) throw errWithCode(`Refusing symlink lock path: ${lockPath}`, 'ELOOP');
  if (info.isDirectory()) throw errWithCode(`Lock path is a directory: ${lockPath}`, 'EISDIR');
  if (!info.isFile()) throw errWithCode(`Lock path is not a regular file: ${lockPath}`, 'EINVAL');
}

async function readLockHandle(lockPath, fsOps) {
  if (!NOFOLLOW) assertRegularLockStat(await fsOps.lstat(lockPath), lockPath);
  const handle = await fsOps.open(lockPath, READ_FLAGS);
  try {
    const info = await handle.stat();
    assertRegularLockStat(info, lockPath);
    const raw = await handle.readFile({ encoding: 'utf8' });
    return { raw, record: parseLockRecord(raw), mtimeMs: info.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function inspectLock(lockPath, fsOps) {
  try {
    return await retryTransient(() => readLockHandle(lockPath, fsOps));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') throw errWithCode(`Refusing symlink lock path: ${lockPath}`, 'ELOOP');
    throw error;
  }
}

async function tryCreateLock(lockPath, payload, fsOps) {
  if (!NOFOLLOW) {
    const info = await fsOps.lstat(lockPath).catch(e => (e?.code === 'ENOENT' ? null : Promise.reject(e)));
    if (info?.isSymbolicLink()) throw errWithCode(`Refusing symlink lock path: ${lockPath}`, 'ELOOP');
  }
  let handle;
  try {
    handle = await fsOps.open(lockPath, CREATE_FLAGS, 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') throw errWithCode(`Refusing symlink lock path: ${lockPath}`, 'ELOOP');
    throw error;
  }
  let wrote = false;
  try {
    await handle.writeFile(payload, 'utf8');
    wrote = true;
  } finally {
    await handle.close().catch(() => {});
    if (!wrote) await unlinkWithRetry(lockPath, fsOps).catch(() => {});
  }
  return true;
}

function createRelease(lockPath, token, fsOps) {
  let released = false;
  return async function release() {
    if (released) return;
    released = true;
    const current = await inspectLock(lockPath, fsOps).catch(() => null);
    if (!current || current.record?.token !== token) return;
    await unlinkWithRetry(lockPath, fsOps);
  };
}

async function inspectForRecovery(lockPath, fsOps) {
  try {
    return await inspectLock(lockPath, fsOps);
  } catch (error) {
    if (TRANSIENT_CODES.has(error?.code)) return 'busy';
    throw error;
  }
}

async function recoverStaleLock(lockPath, staleMs, fsOps) {
  const snapshot = await inspectForRecovery(lockPath, fsOps);
  if (!snapshot) return true;
  if (snapshot === 'busy' || !isLockStale(snapshot.record, snapshot.mtimeMs, staleMs, snapshot.raw)) return false;

  const recoverPath = `${lockPath}.recover`;
  const recoverToken = randomBytes(16).toString('hex');
  if (!(await tryCreateLock(recoverPath, makeLockPayload(recoverToken), fsOps))) {
    const rec = await inspectLock(recoverPath, fsOps).catch(err => {
      if (err?.code === 'ELOOP' || err?.code === 'EISDIR' || err?.code === 'EINVAL') throw err;
      return null;
    });
    if (rec && isLockStale(rec.record, rec.mtimeMs, staleMs, rec.raw)) {
      await unlinkWithRetry(recoverPath, fsOps).catch(() => {});
    }
    return false;
  }

  const releaseRecover = createRelease(recoverPath, recoverToken, fsOps);
  try {
    const confirm = await inspectForRecovery(lockPath, fsOps);
    if (!confirm) return true;
    if (confirm === 'busy' || !isLockStale(confirm.record, confirm.mtimeMs, staleMs, confirm.raw)
        || confirm.raw !== snapshot.raw) {
      return false;
    }
    return await unlinkWithRetry(lockPath, fsOps).then(() => true, () => false);
  } finally {
    await releaseRecover().catch(() => {});
  }
}

export async function acquireLock(lockPath, opts = {}) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) throw new TypeError('lockPath must be a non-empty string');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryMs = Math.max(1, opts.retryMs ?? DEFAULT_RETRY_MS);
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const fsOps = opts.fsOps
    ? { ...DEFAULT_FS_OPS, ...opts.fsOps, lstat: typeof opts.fsOps.lstat === 'function' ? opts.fsOps.lstat : lstat }
    : DEFAULT_FS_OPS;

  await assertNoSymlinkAncestors(lockPath, { lstatFn: fsOps.lstat });
  await fsOps.mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (await tryCreateLock(lockPath, makeLockPayload(token), fsOps)) {
      return { lockPath, token, release: createRelease(lockPath, token, fsOps) };
    }
    const recovered = await recoverStaleLock(lockPath, staleMs, fsOps);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw errWithCode(`Timed out acquiring lock: ${lockPath}`, 'ELOCKTIMEOUT');
    if (recovered) continue;
    await sleep(Math.min(retryMs, remaining));
  }
}

export async function withFileLock(lockPath, fn, opts = {}) {
  const lock = await acquireLock(lockPath, opts);
  try {
    return await fn(lock);
  } finally {
    await lock.release();
  }
}
