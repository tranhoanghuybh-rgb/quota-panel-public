import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { withFileLock } from './file-lock.mjs';
import {
  assertNoSymlinkAncestors,
  assertNotProtectedPath,
  assertSegmentsSafe,
  normalizePathKey,
  PROTECTED_USER_DATA,
  unlinkRegularSafe,
  writeExclusiveBackup,
} from './path-guard.mjs';
import { formatBackupStamp, readManagedReceipt, readRegularTextSafe, sha256Text } from './rule-upgrade.mjs';

export { PROTECTED_USER_DATA };

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const errWithCode = (message, code) => Object.assign(new Error(message), { code });

async function assertRealAncestorsNotProtected(filePath) {
  for (let cur = dirname(resolve(filePath)); ;) {
    try {
      assertSegmentsSafe(await realpath(cur), filePath);
      return;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = dirname(cur);
      if (parent === cur) return;
      cur = parent;
    }
  }
}

async function validateCleanupPaths({ activePath, disabledPath, receiptPath, lockPath }, includeLock = false) {
  const pairs = [['activePath', activePath], ['disabledPath', disabledPath], ['receiptPath', receiptPath]];
  if (includeLock) pairs.push(['lockPath', lockPath]);
  for (const [label, value] of pairs) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
    assertNotProtectedPath(value);
  }
  const [a, d, r, l] = pairs.map(([, p]) => normalizePathKey(p));
  const rules = new Set([a, d]);
  if (rules.has(r) || (includeLock && (rules.has(l) || l === r))) {
    throw errWithCode(includeLock
      ? 'Cleanup paths must be distinct from receiptPath and lockPath'
      : 'Cleanup paths must not collide with receiptPath', 'EINVAL');
  }
  for (const [, p] of pairs) {
    await assertRealAncestorsNotProtected(p);
    await assertNoSymlinkAncestors(p);
  }
  return [a, d, r];
}

function assertAllowedPath(allowedPaths, filePath) {
  assertNotProtectedPath(filePath);
  if (!allowedPaths.has(normalizePathKey(filePath))) {
    throw errWithCode(`Refusing to modify path outside cleanup allowlist: ${filePath}`, 'EACCES');
  }
}

function buildManagedHashSet(knownManagedHashes, receiptHash) {
  if (knownManagedHashes != null && (typeof knownManagedHashes === 'string'
    || typeof knownManagedHashes[Symbol.iterator] !== 'function')) {
    throw new TypeError('knownManagedHashes must be an iterable of SHA-256 hex strings');
  }
  const set = new Set();
  for (const item of [...(knownManagedHashes ?? []), receiptHash]) {
    const hex = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (HEX_SHA256_RE.test(hex)) set.add(hex);
  }
  return set;
}

async function removeRuleEntry(entry, { allowedPaths, shouldBackup, stamp }) {
  assertAllowedPath(allowedPaths, entry.path);
  const content = await readRegularTextSafe(entry.path);
  if (content === null) return { removedPath: null, backupPath: null };
  let backupPath = null;
  if (shouldBackup) {
    assertNotProtectedPath(`${entry.path}.bak.${stamp}`);
    backupPath = await writeExclusiveBackup(entry.path, stamp, content, { ensureDir: true });
  }
  return { removedPath: (await unlinkRegularSafe(entry.path)) ? entry.path : null, backupPath };
}

export async function planManagedRuleCleanup({
  activePath, disabledPath, receiptPath, knownManagedHashes = [],
} = {}) {
  await validateCleanupPaths({ activePath, disabledPath, receiptPath });
  const receipt = await readManagedReceipt(receiptPath);
  const managedSet = buildManagedHashSet(knownManagedHashes, receipt?.managedSha256 ?? null);
  const targets = [];
  const preservedCustom = [];
  const seen = new Set();

  for (const [role, path] of [['active', activePath], ['disabled', disabledPath]]) {
    const key = normalizePathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    const text = await readRegularTextSafe(path);
    if (text === null) continue;
    const sha256 = sha256Text(text).toLowerCase();
    const managed = managedSet.has(sha256);
    (managed ? targets : preservedCustom).push({ role, path, sha256, managed });
  }
  return {
    targets, preservedCustom,
    receiptExists: Boolean(receipt?.exists), protectedUntouched: [...PROTECTED_USER_DATA],
  };
}

async function runLockedCleanup(opts) {
  const { activePath, disabledPath, receiptPath, knownManagedHashes } = opts;
  const { allowedPaths, shouldRemoveCustom, shouldBackup, stamp } = opts;
  const plan = await planManagedRuleCleanup({ activePath, disabledPath, receiptPath, knownManagedHashes });
  const toRemove = shouldRemoveCustom ? [...plan.targets, ...plan.preservedCustom] : [...plan.targets];
  const removed = [];
  const backups = [];

  for (const entry of toRemove) {
    const res = await removeRuleEntry(entry, { allowedPaths, shouldBackup, stamp });
    if (res.backupPath) backups.push(res.backupPath);
    if (res.removedPath) removed.push(res.removedPath);
  }
  let receiptRemoved = false;
  if (plan.receiptExists) {
    assertAllowedPath(allowedPaths, receiptPath);
    receiptRemoved = await unlinkRegularSafe(receiptPath);
  }
  return {
    removed, backups,
    preservedCustom: shouldRemoveCustom ? [] : [...plan.preservedCustom],
    receiptRemoved, protectedUntouched: [...PROTECTED_USER_DATA],
  };
}

export async function cleanupManagedRule({
  activePath, disabledPath, receiptPath, lockPath,
  knownManagedHashes = [], removeCustom = false, backupBeforeRemove = true, now = new Date(),
} = {}) {
  const allowedPaths = new Set(await validateCleanupPaths({ activePath, disabledPath, receiptPath, lockPath }, true));
  const shouldRemoveCustom = removeCustom === true;
  const shouldBackup = backupBeforeRemove !== false;
  const stamp = formatBackupStamp(now);
  return withFileLock(lockPath, () => runLockedCleanup({
    activePath, disabledPath, receiptPath, knownManagedHashes,
    allowedPaths, shouldRemoveCustom, shouldBackup, stamp,
  }));
}
