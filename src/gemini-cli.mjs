import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { augmentPosixPath } from './platform-paths.mjs';

export const GEMINI_CAPABILITIES = Object.freeze({
  file_read: true, file_edit: true, shell: true,
  view_image: false, gen_image: false, chat_only: false,
});

const PROFILE_SEGMENTS = Object.freeze(['.config', 'agent-bridge', 'gemini-profiles']);
const AUTH_MARKERS = Object.freeze(['oauth_creds.json', 'credentials.json', '.credentials.json', 'settings.json']);
const GEMINI_ID_RE = /^gemini([1-9]\d*)$/;
const GEMINI_ACC_RE = /^acc([1-9]\d*)$/;
const VALID_STATUSES = new Set(['READY', 'COOLDOWN', 'UNAVAILABLE']);

export function parseGeminiProfileId(id) {
  const match = typeof id === 'string' ? GEMINI_ID_RE.exec(id) : null;
  const number = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { id, kind: 'gemini', number, account: `acc${number}` };
}

export function geminiProfileHome(home, number, platform = process.platform) {
  if (!home || typeof home !== 'string') throw new Error('Home directory must be a non-empty string');
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Gemini profile number must be a positive integer');
  const pathApi = platform === 'win32' ? win32 : posix;
  return pathApi.join(home, ...PROFILE_SEGMENTS, `acc${number}`);
}

function statNoFollow(target, filesystem) {
  try {
    if (typeof filesystem.lstatSync === 'function') return filesystem.lstatSync(target);
    if (typeof filesystem.statSync === 'function') return filesystem.statSync(target);
  } catch {}
  return null;
}

function isSafeDirectory(dir, filesystem) {
  const info = dir ? statNoFollow(dir, filesystem) : null;
  return Boolean(info && !info.isSymbolicLink?.() && info.isDirectory());
}

function hasMarkerIn(dir, pathApi, filesystem) {
  if (!isSafeDirectory(dir, filesystem)) return false;
  return AUTH_MARKERS.some(marker => {
    const info = statNoFollow(pathApi.join(dir, marker), filesystem);
    return Boolean(info && !info.isSymbolicLink?.() && info.isFile() && info.size > 0);
  });
}

function safeProfilesRoot(home, pathApi, filesystem) {
  if (!isSafeDirectory(home, filesystem)) return null;
  let current = home;
  for (const segment of PROFILE_SEGMENTS) {
    current = pathApi.join(current, segment);
    if (!isSafeDirectory(current, filesystem)) return null;
  }
  return current;
}

export function discoverGeminiProfiles({ home = homedir(), filesystem = fs, platform = process.platform } = {}) {
  const isWin = platform === 'win32';
  const pathApi = isWin ? win32 : posix;
  const root = safeProfilesRoot(home, pathApi, filesystem);
  if (!root) return [];
  let entries = [];
  try {
    entries = filesystem.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const profiles = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink?.() || !entry.isDirectory?.()) continue;
    const name = isWin ? entry.name.toLowerCase() : entry.name;
    const number = Number(GEMINI_ACC_RE.exec(name)?.[1] ?? NaN);
    if (!Number.isSafeInteger(number) || number < 1) continue;
    const fullPath = pathApi.join(root, entry.name);
    if (!isSafeDirectory(fullPath, filesystem)) continue;
    const hasAuth = hasMarkerIn(fullPath, pathApi, filesystem)
      || hasMarkerIn(pathApi.join(fullPath, '.gemini'), pathApi, filesystem);
    profiles.push({
      id: `gemini${number}`, kind: 'gemini', number, account: `acc${number}`,
      home: fullPath, hasAuth, envVar: 'GEMINI_CLI_HOME',
    });
  }
  return profiles.sort((a, b) => a.number - b.number);
}

function parseAccountNumber(account) {
  if (Number.isSafeInteger(account) && account >= 1) return account;
  if (typeof account !== 'string') return null;
  const fromCard = parseGeminiProfileId(account);
  if (fromCard) return fromCard.number;
  const match = GEMINI_ACC_RE.exec(account);
  return match ? Number(match[1]) : null;
}

function resolveGeminiBinary({ home, binary, platform, env, filesystem }) {
  if (typeof binary === 'string' && binary.trim()) return binary.trim();
  const override = env?.GEMINI_BIN_OVERRIDE;
  if (typeof override === 'string' && override.trim()) return override.trim();
  if (platform === 'win32') return 'gemini';
  const aug = augmentPosixPath(env, { platform, home, filesystem });
  for (const dir of aug.split(':').filter(d => d && posix.isAbsolute(d))) {
    const candidate = posix.join(dir, 'gemini');
    try {
      if (typeof filesystem.accessSync === 'function') {
        filesystem.accessSync(candidate, fs.constants.X_OK);
        if (filesystem.statSync(candidate).isFile()) return candidate;
      }
    } catch {}
  }
  return 'gemini';
}

export function buildGeminiLoginCommand({
  account = 'acc1', home = homedir(), binary,
  platform = process.platform, env = process.env, filesystem = fs,
} = {}) {
  const number = parseAccountNumber(account);
  if (number === null) throw new Error(`Invalid Gemini account identifier: ${String(account)}`);
  const profileHome = geminiProfileHome(home, number, platform);
  const command = resolveGeminiBinary({ home, binary, platform, env, filesystem });
  return {
    id: `gemini${number}`, kind: 'gemini', account: `acc${number}`,
    profileHome, command, args: [], env: { GEMINI_CLI_HOME: profileHome },
  };
}

function normalizeEntry(item) {
  const parsed = parseGeminiProfileId(item?.id);
  if (!parsed) return null;
  const rawStatus = String(item?.status || 'UNAVAILABLE').toUpperCase();
  const status = VALID_STATUSES.has(rawStatus) ? rawStatus : 'UNAVAILABLE';
  const rawCd = item?.cooldown_remaining_seconds ?? item?.cooldownRemainingSeconds ?? 0;
  return {
    id: parsed.id, pool: 'gemini', engine: 'gemini', account: parsed.account,
    home: typeof item?.home === 'string' ? item.home : '',
    hasAuth: Boolean(item?.has_auth ?? item?.hasAuth),
    status,
    cooldownRemainingSeconds: Number.isFinite(rawCd) && rawCd > 0 ? Math.floor(rawCd) : 0,
    caps: { ...GEMINI_CAPABILITIES, ...(item?.caps && typeof item.caps === 'object' ? item.caps : {}) },
  };
}

export function normalizeGeminiStatus(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : (raw?.id ? [raw] : []));
  const entries = list
    .map(normalizeEntry)
    .filter(Boolean)
    .sort((a, b) => parseGeminiProfileId(a.id).number - parseGeminiProfileId(b.id).number);
  const binary = typeof raw?.binary === 'string' && raw.binary ? raw.binary : null;
  return { engine: 'gemini', available: entries.some(e => e.status === 'READY'), binary, entries };
}
