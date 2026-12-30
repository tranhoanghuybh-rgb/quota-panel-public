import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.mjs';
import { withFileLock } from './file-lock.mjs';
import {
  assertNoSymlinkAncestors, assertNotProtectedPath, normalizePathKey, writeExclusiveBackup,
} from './path-guard.mjs';

const MAX_RULE_BYTES = 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const pad2 = n => String(n).padStart(2, '0');
const errWithCode = (msg, code) => Object.assign(new Error(msg), { code });
const isIterable = v => v != null && typeof v[Symbol.iterator] === 'function';

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
}
function assertOptionalString(value, name) {
  if (value != null && typeof value !== 'string') throw new TypeError(`${name} must be a string or null`);
}
function assertInstallAs(installAs) {
  if (installAs !== 'disabled' && installAs !== 'active') throw new TypeError('installAs must be "disabled" or "active"');
}

function toValidDate(value) {
  const isNum = typeof value === 'number' && Number.isFinite(value);
  if (!(value instanceof Date) && !isNum && typeof value !== 'string') throw new RangeError('Invalid date');
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError('Invalid date');
  return date;
}

function assertRegularFileStat(info, filePath) {
  if (info.isSymbolicLink()) throw errWithCode(`Refusing symlink path: ${filePath}`, 'ELOOP');
  if (info.isDirectory()) throw errWithCode(`Path is a directory: ${filePath}`, 'EISDIR');
  if (!info.isFile()) throw errWithCode(`Path is not a regular file: ${filePath}`, 'EINVAL');
  if (info.size > MAX_RULE_BYTES) throw errWithCode(`File exceeds 1 MiB limit: ${filePath}`, 'EFBIG');
}

function normalizeHashSet(managedHashes) {
  const set = new Set();
  if (managedHashes == null || typeof managedHashes === 'string') return set;
  if (!isIterable(managedHashes)) throw new TypeError('managedHashes must be an iterable');
  for (const item of managedHashes) {
    const hex = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (SHA256_RE.test(hex)) set.add(hex);
  }
  return set;
}

async function readBoundedUtf8(handle, filePath) {
  const buf = Buffer.allocUnsafe(MAX_RULE_BYTES + 1);
  let total = 0;
  while (total < buf.length) {
    const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > MAX_RULE_BYTES) throw errWithCode(`File exceeds 1 MiB limit: ${filePath}`, 'EFBIG');
  return buf.subarray(0, total).toString('utf8');
}

export function formatBackupStamp(date = new Date()) {
  const d = toValidDate(date);
  const y = String(d.getFullYear()).padStart(4, '0');
  return `${y}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

export function sha256Text(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export async function readRegularTextSafe(filePath) {
  assertNonEmptyString(filePath, 'filePath');
  await assertNoSymlinkAncestors(filePath);
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  assertRegularFileStat(info, filePath);
  let handle;
  try {
    handle = await open(filePath, READ_FLAGS);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') throw errWithCode(`Refusing symlink path: ${filePath}`, 'ELOOP');
    throw error;
  }
  try {
    assertRegularFileStat(await handle.stat(), filePath);
    return await readBoundedUtf8(handle, filePath);
  } finally {
    await handle.close();
  }
}

export async function readManagedReceipt(receiptPath) {
  const raw = await readRegularTextSafe(receiptPath);
  if (raw === null) return { exists: false, managedSha256: null, updatedAt: null };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { exists: true, managedSha256: null, updatedAt: null }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, managedSha256: null, updatedAt: null };
  }
  const rawSha = parsed.managedSha256;
  const sha = typeof rawSha === 'string' && SHA256_RE.test(rawSha) ? rawSha.toLowerCase() : null;
  return { exists: true, managedSha256: sha, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null };
}

export function planRuleUpgrade(
  { activeText = null, disabledText = null, bundledText, managedHashes = [], installAs = 'disabled' } = {},
) {
  if (typeof bundledText !== 'string') throw new TypeError('bundledText must be a string');
  assertOptionalString(activeText, 'activeText');
  assertOptionalString(disabledText, 'disabledText');
  assertInstallAs(installAs);
  const hashSet = normalizeHashSet(managedHashes);
  const hasActive = activeText != null;
  const hasDisabled = disabledText != null;
  if (hasActive && hasDisabled) return { action: 'conflict' };
  if (!hasActive && !hasDisabled) return { action: 'install_fresh', target: installAs };
  const target = hasActive ? 'active' : 'disabled';
  const existingText = hasActive ? activeText : disabledText;
  if (existingText === bundledText) return { action: 'already_current', target };
  if (hashSet.has(sha256Text(existingText))) return { action: 'upgrade_managed', target };
  return { action: 'preserve_custom', target };
}

const makeResult = (status, action, target, targetPath, backupPath, receiptPath, needsMergePrompt) => ({
  status, action, target, targetPath, backupPath, receiptPath, needsMergePrompt,
});

async function executeUpgradePlan(ctx) {
  const { activePath, disabledPath, receiptPath, bundledText, baseHashes, installAs, stamp, updatedAt } = ctx;
  const activeText = await readRegularTextSafe(activePath);
  const disabledText = await readRegularTextSafe(disabledPath);
  const receipt = await readManagedReceipt(receiptPath);
  const managedHashes = receipt.managedSha256 ? [...baseHashes, receipt.managedSha256] : baseHashes;
  const plan = planRuleUpgrade({ activeText, disabledText, bundledText, managedHashes, installAs });
  if (plan.action === 'conflict') return makeResult('conflict', 'conflict', null, null, null, receiptPath, false);
  const targetPath = plan.target === 'active' ? activePath : disabledPath;
  const existingText = plan.target === 'active' ? activeText : disabledText;
  const receiptData = { managedSha256: sha256Text(bundledText), updatedAt };
  if (plan.action === 'already_current') {
    if (!receipt.exists || receipt.managedSha256 !== receiptData.managedSha256) {
      await writeJsonAtomic(receiptPath, receiptData, { ensureDir: true });
    }
    return makeResult('already_current', 'already_current', plan.target, targetPath, null, receiptPath, false);
  }
  if (plan.action === 'preserve_custom') {
    return makeResult('preserved_custom', 'preserve_custom', plan.target, targetPath, null, receiptPath, true);
  }
  if (plan.action === 'install_fresh') {
    await writeFileAtomic(targetPath, bundledText, { ensureDir: true });
    await writeJsonAtomic(receiptPath, receiptData, { ensureDir: true });
    return makeResult('installed_fresh', 'install_fresh', plan.target, targetPath, null, receiptPath, false);
  }
  assertNotProtectedPath(`${targetPath}.bak.${stamp}`);
  const backupPath = await writeExclusiveBackup(targetPath, stamp, existingText, { ensureDir: true });
  await writeFileAtomic(targetPath, bundledText, { ensureDir: true });
  await writeJsonAtomic(receiptPath, receiptData, { ensureDir: true });
  return makeResult('upgraded', 'upgrade_managed', plan.target, targetPath, backupPath, receiptPath, false);
}

export async function applyRuleUpgrade({
  activePath, disabledPath, receiptPath, lockPath, bundledText,
  knownManagedHashes = [], installAs = 'disabled', now = new Date(),
} = {}) {
  assertNonEmptyString(activePath, 'activePath');
  assertNonEmptyString(disabledPath, 'disabledPath');
  assertNonEmptyString(receiptPath, 'receiptPath');
  assertNonEmptyString(lockPath, 'lockPath');
  const paths = [activePath, disabledPath, receiptPath, lockPath];
  for (const p of paths) assertNotProtectedPath(p);
  if (new Set(paths.map(p => normalizePathKey(p))).size !== 4) {
    throw errWithCode('Rule upgrade paths must be distinct', 'EINVAL');
  }
  if (typeof bundledText !== 'string') throw new TypeError('bundledText must be a string');
  assertInstallAs(installAs);
  if (knownManagedHashes != null && (typeof knownManagedHashes === 'string' || !isIterable(knownManagedHashes))) {
    throw new TypeError('knownManagedHashes must be an iterable of SHA-256 hex strings');
  }
  const baseHashes = [...normalizeHashSet(knownManagedHashes)];
  const stampDate = toValidDate(now);
  for (const p of paths) await assertNoSymlinkAncestors(p);
  const ctx = {
    activePath, disabledPath, receiptPath, bundledText, baseHashes, installAs,
    stamp: formatBackupStamp(stampDate), updatedAt: stampDate.toISOString(),
  };
  return withFileLock(lockPath, () => executeUpgradePlan(ctx));
}
