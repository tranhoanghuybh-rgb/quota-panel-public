import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { assertNoSymlinkAncestors } from './path-guard.mjs';

const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MAX_RENAME_ATTEMPTS = 6;

async function assertNotSymlink(filePath) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw Object.assign(new Error(`Refusing to write through symlink: ${filePath}`), {
      code: 'ELOOP',
    });
  }
  if (info.isDirectory()) {
    throw Object.assign(new Error(`Target path is a directory: ${filePath}`), {
      code: 'EISDIR',
    });
  }
  if (!info.isFile()) {
    throw Object.assign(new Error(`Target path is not a regular file: ${filePath}`), {
      code: 'EINVAL',
    });
  }
}

async function renameWithRetry(src, dest) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      if (!RETRY_CODES.has(error?.code) || attempt >= MAX_RENAME_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt * 15));
    }
  }
}

function buildTempPath(filePath) {
  const dir = dirname(filePath);
  const name = basename(filePath).slice(0, 48) || 'file';
  return join(dir, `.tmp-${name}-${randomBytes(8).toString('hex')}`);
}

export async function writeFileAtomic(filePath, content, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('filePath must be a non-empty string');
  }
  const { mode = 0o600, encoding = 'utf8', ensureDir = false, dirMode = 0o700 } = opts;
  await assertNoSymlinkAncestors(filePath);
  await assertNotSymlink(filePath);
  if (ensureDir) await mkdir(dirname(filePath), { recursive: true, mode: dirMode });

  const tmpPath = buildTempPath(filePath);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let created = false;

  try {
    const handle = await open(tmpPath, flags, mode);
    created = true;
    try {
      if (Buffer.isBuffer(content) || ArrayBuffer.isView(content)) {
        await handle.writeFile(content);
      } else {
        await handle.writeFile(String(content), encoding);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertNoSymlinkAncestors(filePath);
    await assertNotSymlink(filePath);
    await renameWithRetry(tmpPath, filePath);
    created = false;
  } finally {
    if (created) await unlink(tmpPath).catch(() => {});
  }
}

export async function writeJsonAtomic(filePath, data, opts = {}) {
  const { space = 2, ...rest } = opts;
  const serialized = JSON.stringify(data, null, space);
  if (serialized === undefined) {
    throw new TypeError('data cannot be serialized to JSON');
  }
  await writeFileAtomic(filePath, `${serialized}\n`, rest);
}
