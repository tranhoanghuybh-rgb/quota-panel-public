import { lstat, mkdir, rename } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.mjs';
import { withFileLock } from './file-lock.mjs';
import {
  assertNoSymlinkAncestors, assertNotProtectedPath, normalizePathKey,
  unlinkRegularSafe, writeExclusiveBackup,
} from './path-guard.mjs';
import { formatBackupStamp, readManagedReceipt, readRegularTextSafe, sha256Text } from './rule-upgrade.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const MAX_RETIRE_SUFFIX = 999;
const errWithCode = (message, code) => Object.assign(new Error(message), { code });
const isIterable = v => v != null && typeof v[Symbol.iterator] === 'function';

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} must be a non-empty string`);
}

function buildManagedHashSet(knownManagedHashes, receiptHash) {
  if (knownManagedHashes != null && (typeof knownManagedHashes === 'string' || !isIterable(knownManagedHashes))) {
    throw new TypeError('knownManagedHashes must be an iterable of SHA-256 hex strings');
  }
  const set = new Set();
  for (const item of [...(knownManagedHashes ?? []), receiptHash]) {
    const hex = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (SHA256_RE.test(hex)) set.add(hex);
  }
  return set;
}

function resolveStampAndIso(now) {
  const stamp = formatBackupStamp(now);
  const date = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  return { stamp, updatedAt: date.toISOString() };
}

async function validateCorePaths(targetPath, receiptPath, lockPath) {
  const entries = [['targetPath', targetPath], ['receiptPath', receiptPath], ['lockPath', lockPath]];
  for (const [label, value] of entries) {
    assertNonEmptyString(value, label);
    assertNotProtectedPath(value);
  }
  const keys = entries.map(([, p]) => normalizePathKey(p));
  if (new Set(keys).size !== 3) throw errWithCode('Skill deployment paths must be distinct', 'EINVAL');
  for (const [, p] of entries) await assertNoSymlinkAncestors(p);
  return keys;
}

async function validateLegacyPaths(legacySkillDir, legacyBackupParent, coreKeys) {
  if (legacySkillDir == null) {
    if (legacyBackupParent != null) {
      assertNonEmptyString(legacyBackupParent, 'legacyBackupParent');
      assertNotProtectedPath(legacyBackupParent);
      await assertNoSymlinkAncestors(legacyBackupParent);
    }
    return false;
  }
  const legacyEntries = [['legacySkillDir', legacySkillDir], ['legacyBackupParent', legacyBackupParent]];
  for (const [label, value] of legacyEntries) {
    assertNonEmptyString(value, label);
    assertNotProtectedPath(value);
  }
  const legacyKey = normalizePathKey(legacySkillDir);
  const backupKey = normalizePathKey(legacyBackupParent);
  const nested = key => key === legacyKey || key.startsWith(`${legacyKey}${sep}`);
  if (nested(backupKey) || coreKeys.some(nested)) {
    throw errWithCode('Legacy skill paths must not overlap target or backup paths', 'EINVAL');
  }
  for (const [, p] of legacyEntries) await assertNoSymlinkAncestors(p);
  return true;
}

async function inspectLegacyDir(legacySkillDir, legacyBackupParent) {
  const info = await lstat(legacySkillDir).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!info) return false;
  if (info.isSymbolicLink()) throw errWithCode(`Refusing symlink legacy skill dir: ${legacySkillDir}`, 'ELOOP');
  if (!info.isDirectory()) throw errWithCode(`Legacy skill path is not a directory: ${legacySkillDir}`, 'ENOTDIR');
  const parentInfo = await lstat(legacyBackupParent).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
  if (parentInfo?.isSymbolicLink()) throw errWithCode(`Refusing symlink backup parent: ${legacyBackupParent}`, 'ELOOP');
  if (parentInfo && !parentInfo.isDirectory()) throw errWithCode(`Backup parent is not a directory: ${legacyBackupParent}`, 'ENOTDIR');
  return true;
}

async function retireLegacySkillDir(legacySkillDir, legacyBackupParent, stamp) {
  if (!(await inspectLegacyDir(legacySkillDir, legacyBackupParent))) return null;
  await mkdir(legacyBackupParent, { recursive: true, mode: 0o700 });
  const parentInfo = await lstat(legacyBackupParent);
  if (parentInfo.isSymbolicLink()) throw errWithCode(`Refusing symlink backup parent: ${legacyBackupParent}`, 'ELOOP');
  const baseName = `skills-worker-orchestrator-retired-${stamp}`;
  for (let idx = 0; idx <= MAX_RETIRE_SUFFIX; idx += 1) {
    const dest = join(legacyBackupParent, idx === 0 ? baseName : `${baseName}-${idx}`);
    assertNotProtectedPath(dest);
    const existing = await lstat(dest).catch(err => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (existing?.isSymbolicLink()) throw errWithCode(`Refusing symlink retired path: ${dest}`, 'ELOOP');
    if (existing) continue;
    try {
      await rename(legacySkillDir, dest);
      return dest;
    } catch (error) {
      if (error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') continue;
      throw error;
    }
  }
  throw errWithCode(`Exhausted legacy retirement suffixes for: ${legacySkillDir}`, 'EEXIST');
}

async function executeDeploy(ctx) {
  const { bundledText, targetPath, receiptPath, knownManagedHashes, stamp, updatedAt } = ctx;
  if (ctx.hasLegacy) await inspectLegacyDir(ctx.legacySkillDir, ctx.legacyBackupParent);
  const existing = await readRegularTextSafe(targetPath);
  const receipt = await readManagedReceipt(receiptPath);
  const bundledSha = sha256Text(bundledText);
  const receiptData = { managedSha256: bundledSha, updatedAt };
  let status = 'preserved_custom';
  let backupPath = null;
  if (existing === null) {
    await writeFileAtomic(targetPath, bundledText, { ensureDir: true });
    await writeJsonAtomic(receiptPath, receiptData, { ensureDir: true });
    status = 'installed_fresh';
  } else if (existing === bundledText) {
    if (!receipt.exists || receipt.managedSha256 !== bundledSha) {
      await writeJsonAtomic(receiptPath, receiptData, { ensureDir: true });
    }
    status = 'already_current';
  } else if (buildManagedHashSet(knownManagedHashes, receipt.managedSha256).has(sha256Text(existing))) {
    assertNotProtectedPath(`${targetPath}.bak.${stamp}`);
    backupPath = await writeExclusiveBackup(targetPath, stamp, existing, { ensureDir: true });
    await writeFileAtomic(targetPath, bundledText, { ensureDir: true });
    await writeJsonAtomic(receiptPath, receiptData, { ensureDir: true });
    status = 'upgraded';
  }
  const retiredLegacyPath = ctx.hasLegacy
    ? await retireLegacySkillDir(ctx.legacySkillDir, ctx.legacyBackupParent, stamp)
    : null;
  return { status, targetPath, backupPath, receiptPath, retiredLegacyPath };
}

export async function deployPlaybookSkill({
  bundledText, targetPath, receiptPath, lockPath,
  legacySkillDir = null, legacyBackupParent = null, knownManagedHashes = [], now = new Date(),
} = {}) {
  if (typeof bundledText !== 'string') throw new TypeError('bundledText must be a string');
  const coreKeys = await validateCorePaths(targetPath, receiptPath, lockPath);
  const hasLegacy = await validateLegacyPaths(legacySkillDir, legacyBackupParent, coreKeys);
  buildManagedHashSet(knownManagedHashes, null);
  const { stamp, updatedAt } = resolveStampAndIso(now);
  const ctx = {
    bundledText, targetPath, receiptPath, knownManagedHashes,
    legacySkillDir, legacyBackupParent, hasLegacy, stamp, updatedAt,
  };
  return withFileLock(lockPath, () => executeDeploy(ctx));
}

export async function cleanupPlaybookSkill({
  targetPath, receiptPath, lockPath, knownManagedHashes = [], backupBeforeRemove = true, now = new Date(),
} = {}) {
  await validateCorePaths(targetPath, receiptPath, lockPath);
  buildManagedHashSet(knownManagedHashes, null);
  const stamp = formatBackupStamp(now);
  const shouldBackup = backupBeforeRemove !== false;
  return withFileLock(lockPath, async () => {
    const existing = await readRegularTextSafe(targetPath);
    const receipt = await readManagedReceipt(receiptPath);
    const isManaged = existing !== null
      && buildManagedHashSet(knownManagedHashes, receipt.managedSha256).has(sha256Text(existing));
    let backupPath = null;
    if (isManaged && shouldBackup) {
      assertNotProtectedPath(`${targetPath}.bak.${stamp}`);
      backupPath = await writeExclusiveBackup(targetPath, stamp, existing, { ensureDir: true });
    }
    const removed = isManaged ? await unlinkRegularSafe(targetPath) : false;
    const preservedCustom = existing !== null && !isManaged;
    const receiptRemoved = receipt.exists ? await unlinkRegularSafe(receiptPath) : false;
    return { removed, preservedCustom, targetPath, backupPath, receiptRemoved };
  });
}
