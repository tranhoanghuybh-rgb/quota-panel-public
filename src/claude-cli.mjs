import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { augmentPosixPath } from './platform-paths.mjs';

export const CLAUDE_CAPABILITIES = Object.freeze({
  file_read: true, file_edit: true, shell: true,
  view_image: false, gen_image: false, chat_only: false,
});

const AUTH_MARKERS = Object.freeze(['.credentials.json', 'credentials.json', 'settings.json', 'oauth_creds.json']);
const CLAUDE_ID_RE = /^claude([1-9]\d*)$/;
const CLAUDE_DIR_RE = /^\.claude-acc([2-9]|[1-9]\d+)$/;
const VALID_STATUSES = new Set(['READY', 'COOLDOWN', 'UNAVAILABLE']);

export function parseClaudeProfileId(id) {
  const match = typeof id === 'string' ? CLAUDE_ID_RE.exec(id) : null;
  const number = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { id, kind: 'claude', number, account: `acc${number}` };
}

export function claudeProfileHome(home, number, platform = process.platform) {
  if (!home || typeof home !== 'string') throw new Error('Home directory must be a non-empty string');
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Claude profile number must be a positive integer');
  const pathApi = platform === 'win32' ? win32 : posix;
  return pathApi.join(home, number === 1 ? '.claude' : `.claude-acc${number}`);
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

function hasAuthMarker(profileDir, pathApi, filesystem) {
  return AUTH_MARKERS.some(marker => {
    const info = statNoFollow(pathApi.join(profileDir, marker), filesystem);
    return Boolean(info && !info.isSymbolicLink?.() && info.isFile() && info.size > 0);
  });
}

export function discoverClaudeProfiles({ home = homedir(), filesystem = fs, platform = process.platform } = {}) {
  if (!isSafeDirectory(home, filesystem)) return [];
  const isWin = platform === 'win32';
  const pathApi = isWin ? win32 : posix;
  let entries = [];
  try {
    entries = filesystem.readdirSync(home, { withFileTypes: true });
  } catch {
    return [];
  }
  const profiles = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink?.() || !entry.isDirectory?.()) continue;
    const name = isWin ? entry.name.toLowerCase() : entry.name;
    const number = name === '.claude' ? 1 : Number(CLAUDE_DIR_RE.exec(name)?.[1] ?? NaN);
    if (!Number.isSafeInteger(number) || number < 1) continue;
    const fullPath = pathApi.join(home, entry.name);
    if (!isSafeDirectory(fullPath, filesystem)) continue;
    profiles.push({
      id: `claude${number}`,
      kind: 'claude',
      number,
      account: `acc${number}`,
      home: fullPath,
      hasAuth: hasAuthMarker(fullPath, pathApi, filesystem),
      envVar: 'CLAUDE_CONFIG_DIR',
    });
  }
  return profiles.sort((a, b) => a.number - b.number);
}

function parseAccountNumber(account) {
  if (Number.isSafeInteger(account) && account >= 1) return account;
  if (typeof account !== 'string') return null;
  const fromCard = parseClaudeProfileId(account);
  if (fromCard) return fromCard.number;
  const match = /^acc([1-9]\d*)$/.exec(account);
  return match ? Number(match[1]) : null;
}

function resolveClaudeBinary({ home, binary, platform, env, filesystem }) {
  if (typeof binary === 'string' && binary.trim()) return binary.trim();
  const override = env?.CLAUDE_BIN_OVERRIDE;
  if (typeof override === 'string' && override.trim()) return override.trim();
  if (platform === 'win32') return 'claude';
  const aug = augmentPosixPath(env, { platform, home, filesystem });
  for (const dir of aug.split(':').filter(d => d && posix.isAbsolute(d))) {
    const candidate = posix.join(dir, 'claude');
    try {
      if (typeof filesystem.accessSync === 'function') {
        filesystem.accessSync(candidate, fs.constants.X_OK);
        if (filesystem.statSync(candidate).isFile()) return candidate;
      }
    } catch {}
  }
  return 'claude';
}

export function buildClaudeLoginCommand({
  account = 'acc1', home = homedir(), binary,
  platform = process.platform, env = process.env, filesystem = fs,
} = {}) {
  const number = parseAccountNumber(account);
  if (number === null) throw new Error(`Invalid Claude account identifier: ${String(account)}`);
  const profileHome = claudeProfileHome(home, number, platform);
  const command = resolveClaudeBinary({ home, binary, platform, env, filesystem });
  return {
    id: `claude${number}`,
    kind: 'claude',
    account: `acc${number}`,
    profileHome,
    command,
    args: ['auth', 'login'],
    env: { CLAUDE_CONFIG_DIR: profileHome },
  };
}

function normalizeEntry(item) {
  const parsed = parseClaudeProfileId(item?.id);
  if (!parsed) return null;
  const rawStatus = String(item?.status || 'UNAVAILABLE').toUpperCase();
  const status = VALID_STATUSES.has(rawStatus) ? rawStatus : 'UNAVAILABLE';
  const rawCd = item?.cooldown_remaining_seconds ?? item?.cooldownRemainingSeconds ?? 0;
  return {
    id: parsed.id,
    pool: 'claude',
    engine: 'claude',
    account: parsed.account,
    home: typeof item?.home === 'string' ? item.home : '',
    hasAuth: Boolean(item?.has_auth ?? item?.hasAuth),
    status,
    cooldownRemainingSeconds: Number.isFinite(rawCd) && rawCd > 0 ? Math.floor(rawCd) : 0,
    caps: { ...CLAUDE_CAPABILITIES, ...(item?.caps && typeof item.caps === 'object' ? item.caps : {}) },
  };
}

export function normalizeClaudeStatus(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : (raw?.id ? [raw] : []));
  const entries = list
    .map(normalizeEntry)
    .filter(Boolean)
    .sort((a, b) => parseClaudeProfileId(a.id).number - parseClaudeProfileId(b.id).number);
  const binary = typeof raw?.binary === 'string' && raw.binary ? raw.binary : null;
  return { engine: 'claude', available: entries.some(e => e.status === 'READY'), binary, entries };
}
