import { lstat, realpath, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

const PURGEABLE_ID_RE = /^(codex|claude|gemini)([1-9]\d*)$/;
const CLAUDE_AUTH_FILES = Object.freeze(['.credentials.json', 'credentials.json', 'oauth_creds.json']);
const DEFAULT_GEMINI_BASE = Object.freeze(['.config', 'agent-bridge']);

export function isPurgeableNativeId(id) {
  return typeof id === 'string' && PURGEABLE_ID_RE.test(id);
}

export function isPrimaryNativeId(id) {
  return id === 'codex1' || id === 'claude1';
}

async function lstatOptional(target) {
  try {
    return await lstat(target);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function isSameOrInside(base, target, ci = false) {
  const a = ci ? base.toLowerCase() : base;
  const b = ci ? target.toLowerCase() : target;
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function relativeSegmentsInside(base, target, ci = false) {
  const a = ci ? base.toLowerCase() : base;
  const b = ci ? target.toLowerCase() : target;
  const rel = relative(a, b);
  if (rel === '') return [];
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  const relParts = rel.split(/[\\/]+/).filter(Boolean);
  if (relParts.some(p => p === '.' || p === '..')) return null;
  if (!ci) return relParts;
  const targetParts = target.split(/[\\/]+/).filter(Boolean);
  const tail = targetParts.slice(targetParts.length - relParts.length);
  return tail.length === relParts.length && tail.every((p, i) => p.toLowerCase() === relParts[i]) ? tail : null;
}

async function assertSafeChild(parentReal, candidate, expectedKind, ci = false) {
  const st = await lstatOptional(candidate);
  if (!st) return null;
  if (st.isSymbolicLink()) return { unsafe: true };
  if (expectedKind === 'dir' && !st.isDirectory()) return { unsafe: true };
  if (expectedKind === 'file' && !st.isFile()) return { unsafe: true };
  const real = await realpath(candidate);
  const rel = relative(ci ? parentReal.toLowerCase() : parentReal, ci ? real.toLowerCase() : real);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.includes('/') || rel.includes('\\')) {
    return { unsafe: true };
  }
  return { unsafe: false, real, stat: st };
}

async function inspectPrimaryAuthFiles(realHome, id, dirName, fileNames, ci) {
  const dirCheck = await assertSafeChild(realHome, join(realHome, dirName), 'dir', ci);
  if (!dirCheck) return { ok: true, id, exists: false, mode: 'already_absent', kind: 'files', targets: [] };
  if (dirCheck.unsafe) return { ok: false, reason: 'unsafe_path' };

  const targets = [];
  for (const name of fileNames) {
    const fileCheck = await assertSafeChild(dirCheck.real, join(dirCheck.real, name), 'file', ci);
    if (!fileCheck) continue;
    if (fileCheck.unsafe) return { ok: false, reason: 'unsafe_path' };
    targets.push(fileCheck.real);
  }
  return { ok: true, id, exists: targets.length > 0, mode: 'cleared_auth', kind: 'files', targets };
}

async function inspectIsolatedDir(parentReal, id, childName, ci) {
  const dirCheck = await assertSafeChild(parentReal, join(parentReal, childName), 'dir', ci);
  if (!dirCheck) return { ok: true, id, exists: false, mode: 'already_absent', kind: 'dir', targets: [] };
  if (dirCheck.unsafe) return { ok: false, reason: 'unsafe_path' };
  return { ok: true, id, exists: true, mode: 'removed_dir', kind: 'dir', targets: [dirCheck.real] };
}

function resolveGeminiSegments(home, realHome, configDir, ci) {
  const customCfg = typeof configDir === 'string' && configDir.trim() ? configDir.trim() : null;
  if (!customCfg) return [...DEFAULT_GEMINI_BASE, 'gemini-profiles'];
  if (!isAbsolute(customCfg) || customCfg.split(/[\\/]+/).includes('..')) return null;
  const rawHome = resolve(home);
  const rawCfg = resolve(customCfg);
  const baseParts = relativeSegmentsInside(realHome, rawCfg, ci) ?? relativeSegmentsInside(rawHome, rawCfg, ci);
  return baseParts ? [...baseParts, 'gemini-profiles'] : null;
}

async function resolveSafeGeminiRoot(home, realHome, { configDir, ci }) {
  const segments = resolveGeminiSegments(home, realHome, configDir, ci);
  if (!segments) return { unsafe: true };
  if ((ci ? segments[0].toLowerCase() : segments[0]) === '.gemini') return { unsafe: true };

  const geminiDir = join(realHome, '.gemini');
  const realGemini = await realpath(geminiDir).catch(() => geminiDir);
  const plannedRoot = join(realHome, ...segments);
  if (isSameOrInside(geminiDir, plannedRoot, ci) || isSameOrInside(realGemini, plannedRoot, ci)) {
    return { unsafe: true };
  }

  let curReal = realHome;
  for (const seg of segments) {
    const step = await assertSafeChild(curReal, join(curReal, seg), 'dir', ci);
    if (!step) return { absent: true };
    if (step.unsafe) return { unsafe: true };
    curReal = step.real;
    if (!isSameOrInside(realHome, curReal, ci) || isSameOrInside(realGemini, curReal, ci) || isSameOrInside(curReal, realGemini, ci)) {
      return { unsafe: true };
    }
  }
  return { realRoot: curReal };
}

export async function validatePurgeTarget(id, {
  home = homedir(),
  configDir = null,
  isWindows = process.platform === 'win32',
} = {}) {
  const match = typeof id === 'string' ? PURGEABLE_ID_RE.exec(id) : null;
  if (!match) return { ok: false, reason: 'invalid_id' };
  const [, kind, numStr] = match;
  const num = Number(numStr);
  if (!Number.isSafeInteger(num) || num < 1) return { ok: false, reason: 'invalid_id' };
  if (typeof home !== 'string' || !home.trim()) return { ok: false, reason: 'purge_failed' };

  try {
    const realHome = await realpath(home);
    if (!(await lstat(realHome)).isDirectory()) return { ok: false, reason: 'purge_failed' };
    const ci = Boolean(isWindows || process.platform === 'darwin');
    if (kind === 'codex') {
      return num === 1
        ? await inspectPrimaryAuthFiles(realHome, id, '.codex', ['auth.json'], ci)
        : await inspectIsolatedDir(realHome, id, `.codex-acc${num}`, ci);
    }
    if (kind === 'claude') {
      return num === 1
        ? await inspectPrimaryAuthFiles(realHome, id, '.claude', CLAUDE_AUTH_FILES, ci)
        : await inspectIsolatedDir(realHome, id, `.claude-acc${num}`, ci);
    }
    const rootRes = await resolveSafeGeminiRoot(home, realHome, { configDir, ci });
    if (rootRes.unsafe) return { ok: false, reason: 'unsafe_path' };
    if (rootRes.absent) return { ok: true, id, exists: false, mode: 'already_absent', kind: 'dir', targets: [] };
    return await inspectIsolatedDir(rootRes.realRoot, id, `acc${num}`, ci);
  } catch {
    return { ok: false, reason: 'purge_failed' };
  }
}

export async function purgeNativeProfile(id, opts = {}) {
  const plan = await validatePurgeTarget(id, opts);
  if (!plan.ok) return plan;
  try {
    if (plan.kind === 'files') {
      for (const filePath of plan.targets) await unlink(filePath);
    } else if (plan.kind === 'dir' && plan.targets.length) {
      await rm(plan.targets[0], { recursive: true, force: true });
    }
    return { ok: true, id: plan.id, mode: plan.mode };
  } catch {
    return { ok: false, reason: 'purge_failed' };
  }
}
