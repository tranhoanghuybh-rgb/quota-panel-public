import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { assertNoSymlinkAncestors, normalizePathKey } from './path-guard.mjs';

const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;
const B64URL_SEG_RE = /^[A-Za-z0-9_-]+$/;
const LOCAL_RE = /^[^\s@.<>()[\]\\,;:"\p{Cc}\p{Cf}](?:[^\s@<>()[\]\\,;:"\p{Cc}\p{Cf}]*[^\s@.<>()[\]\\,;:"\p{Cc}\p{Cf}])?$/u;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const SECRET_PREFIX_RE = /^(?:sk-|gh[pousr]_|github_pat_|aiza|gsk_|xai-|hf_|ya29\.|akia|sess-)/i;
const TWO_SEG_JWT_RE = /^eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}$/;
const MAX_JWT_LEN = 32_768;
const MAX_AUTH_BYTES = 1_048_576;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';
const OPENAI_PROFILE_CLAIM = 'https://api.openai.com/profile';

const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const asObject = v => (isPlainObject(v) ? v : null);
const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex');
const nonEmpty = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
const resolveRealKey = dir => realpath(dir).then(p => normalizePathKey(p), () => null);

function isValidDomain(domain) {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && TLD_RE.test(labels.at(-1)) && labels.every(l => DOMAIN_LABEL_RE.test(l));
}

function normalizeEmail(raw) {
  if (typeof raw !== 'string' || CONTROL_RE.test(raw)) return null;
  const clean = raw.trim().toLowerCase();
  const parts = clean.split('@');
  if (!clean || clean.length > 254 || parts.length !== 2 || /\s/u.test(clean)) return null;
  const [local, domain] = parts;
  if (!local || local.length > 64 || local.includes('..') || !LOCAL_RE.test(local)) return null;
  return isValidDomain(domain) ? { local, domain, full: clean } : null;
}

function maskParsedEmail({ local, domain }) {
  const chars = [...local];
  return chars.length <= 1 ? `***@${domain}` : `${chars[0]}***@${domain}`;
}

export function maskEmail(email) {
  const parsed = normalizeEmail(email);
  return parsed ? maskParsedEmail(parsed) : null;
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string' || !token || token.length > MAX_JWT_LEN) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[1].length % 4 === 1 || !parts.every(s => B64URL_SEG_RE.test(s))) return null;
  try {
    return asObject(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}

function cleanAccountId(raw) {
  if (typeof raw !== 'string' || CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 96 || /\s/u.test(trimmed) || SECRET_PREFIX_RE.test(trimmed) || TWO_SEG_JWT_RE.test(trimmed)) return null;
  return trimmed.split('.').length >= 3 ? null : trimmed;
}

function cleanSub(raw) {
  if (typeof raw !== 'string' || CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= 128 ? trimmed : null;
}

function firstValid(values, parse) {
  for (const value of values) {
    const parsed = parse(value);
    if (parsed) return parsed;
  }
  return null;
}

export function extractCodexIdentity(authData) {
  if (!isPlainObject(authData)) return null;
  const tokens = asObject(authData.tokens);
  const user = asObject(authData.user);
  const jwt = decodeJwtPayload(tokens?.id_token);
  const authClaim = asObject(jwt?.[OPENAI_AUTH_CLAIM]);
  const profileClaim = asObject(jwt?.[OPENAI_PROFILE_CLAIM]);
  const accountId = firstValid([tokens?.account_id, authData.account_id, authClaim?.chatgpt_account_id, jwt?.account_id], cleanAccountId);
  const emailInfo = firstValid([jwt?.email, profileClaim?.email, authData.email, user?.email], normalizeEmail);
  const sub = firstValid([jwt?.sub, authClaim?.chatgpt_user_id, authClaim?.user_id, authData.sub, user?.sub], cleanSub);
  if (!accountId && !sub && !emailInfo) return null;
  const key = accountId ? `account:${accountId.toLowerCase()}` : (sub ? `sub:${sub}` : `email:${emailInfo.full}`);
  return {
    identityHash: sha256Hex(key),
    accountIdHint: accountId ?? null,
    maskedEmail: emailInfo ? maskParsedEmail(emailInfo) : null,
    emailHash: emailInfo ? sha256Hex(`email:${emailInfo.full}`) : null,
  };
}

function sameNonEmpty(leftRaw, rightRaw, lower = false) {
  const left = nonEmpty(leftRaw);
  const right = nonEmpty(rightRaw);
  if (!left || !right) return false;
  return lower ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function identitiesMatch(candidate, existing) {
  const candAcct = nonEmpty(candidate.accountIdHint)?.toLowerCase() ?? null;
  const existAcct = nonEmpty(existing.accountIdHint)?.toLowerCase() ?? null;
  if (candAcct && existAcct) return candAcct === existAcct;
  return sameNonEmpty(candidate.identityHash, existing.identityHash)
    || sameNonEmpty(candidate.emailHash, existing.emailHash);
}

export function findDuplicateAccount(candidateIdentity, existingEntries) {
  if (!isPlainObject(candidateIdentity)) return { duplicate: false, matchedId: null, maskedEmail: null };
  const fallbackMasked = nonEmpty(candidateIdentity.maskedEmail);
  if (!Array.isArray(existingEntries) || !existingEntries.length) {
    return { duplicate: false, matchedId: null, maskedEmail: fallbackMasked };
  }
  for (const entry of existingEntries) {
    if (!isPlainObject(entry)) continue;
    const existing = asObject(entry.identity) ?? entry;
    if (!identitiesMatch(candidateIdentity, existing)) continue;
    return { duplicate: true, matchedId: entry.id ?? null, maskedEmail: fallbackMasked ?? nonEmpty(existing.maskedEmail) ?? null };
  }
  return { duplicate: false, matchedId: null, maskedEmail: fallbackMasked };
}

async function readRegularAuthText(authPath) {
  await assertNoSymlinkAncestors(authPath);
  const info = await lstat(authPath);
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_AUTH_BYTES) return null;
  const handle = await open(authPath, READ_FLAGS);
  try {
    const fdInfo = await handle.stat();
    return fdInfo.isFile() && fdInfo.size <= MAX_AUTH_BYTES ? await handle.readFile('utf8') : null;
  } finally {
    await handle.close();
  }
}

async function readAuthIdentity(dir, readFileFn) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const authPath = join(dir, 'auth.json');
  try {
    const raw = readFileFn === readFile ? await readRegularAuthText(authPath) : await readFileFn(authPath, 'utf8');
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_AUTH_BYTES) return null;
    return extractCodexIdentity(JSON.parse(text.replace(/^\uFEFF/, '')));
  } catch {
    return null;
  }
}

async function buildCandidateKeys(candidateDir, useFs) {
  const keys = new Set([normalizePathKey(candidateDir)]);
  const realKey = useFs ? await resolveRealKey(candidateDir) : null;
  if (realKey) keys.add(realKey);
  return keys;
}

const isSameDirectory = async (dir, candidateKeys, useFs) => candidateKeys.has(normalizePathKey(dir))
  || (useFs && candidateKeys.has(await resolveRealKey(dir)));

export async function checkDuplicateCodexLogin(opts = {}) {
  const { candidateDir, existingProfiles = [], readFileFn = readFile } = asObject(opts) ?? {};
  const candidateIdentity = await readAuthIdentity(candidateDir, readFileFn);
  if (!candidateIdentity) return { duplicate: false, matchedId: null, maskedEmail: null, shouldRemoveCandidate: false };
  const useFs = readFileFn === readFile;
  const candidateKeys = await buildCandidateKeys(candidateDir, useFs);
  const existingEntries = [];
  for (const profile of Array.isArray(existingProfiles) ? existingProfiles : []) {
    if (!isPlainObject(profile) || typeof profile.home !== 'string' || !profile.home.trim()) continue;
    if (await isSameDirectory(profile.home, candidateKeys, useFs)) continue;
    const identity = await readAuthIdentity(profile.home, readFileFn);
    if (identity) existingEntries.push({ id: profile.id ?? null, identity });
  }
  const match = findDuplicateAccount(candidateIdentity, existingEntries);
  return { ...match, shouldRemoveCandidate: match.duplicate };
}
