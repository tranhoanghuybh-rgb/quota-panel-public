import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { discoverClaudeProfiles, normalizeClaudeStatus } from './claude-cli.mjs';
import { discoverGeminiProfiles, normalizeGeminiStatus } from './gemini-cli.mjs';

const WIN_ABS_RE = /^[a-z]:[\\/]/i;
const NPM_PACKAGES = Object.freeze({
  claude: { pkg: ['@anthropic-ai', 'claude-code'], fallbacks: ['cli.js', 'bin/cli.js'] },
  gemini: { pkg: ['@google', 'gemini-cli'], fallbacks: ['dist/index.js', 'bundle/gemini.js', 'bin/gemini.js'] },
});
const BIN_OVERRIDES = Object.freeze({ claude: 'CLAUDE_BIN_OVERRIDE', gemini: 'GEMINI_BIN_OVERRIDE' });

function envValue(env, name) {
  if (!env || typeof env !== 'object') return '';
  const hit = Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase());
  return hit && typeof env[hit] === 'string' ? env[hit] : '';
}

function statNoFollow(target, filesystem) {
  try {
    if (typeof filesystem.lstatSync === 'function') return filesystem.lstatSync(target);
    if (typeof filesystem.statSync === 'function') return filesystem.statSync(target);
  } catch {}
  return null;
}

function isFile(target, isWin, filesystem) {
  if (!target) return false;
  try {
    if (!isWin && typeof filesystem.accessSync === 'function') filesystem.accessSync(target, fs.constants.X_OK);
    return typeof filesystem.statSync === 'function' ? filesystem.statSync(target).isFile() : Boolean(filesystem.existsSync?.(target));
  } catch {
    return false;
  }
}

function uniqueWinDirs(values) {
  const seen = new Set();
  return values
    .map(raw => (typeof raw === 'string' ? raw.trim().replace(/^"(.*)"$/, '$1') : ''))
    .filter(dir => {
      if (!dir || !WIN_ABS_RE.test(dir)) return false;
      const key = dir.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function collectWinDirs(provider, home, env) {
  const appData = envValue(env, 'APPDATA');
  const localAppData = envValue(env, 'LOCALAPPDATA');
  return uniqueWinDirs([
    ...envValue(env, 'PATH').split(';'),
    envValue(env, 'npm_config_prefix'),
    WIN_ABS_RE.test(appData) ? win32.join(appData, 'npm') : '',
    WIN_ABS_RE.test(home) ? win32.join(home, 'AppData', 'Roaming', 'npm') : '',
    WIN_ABS_RE.test(localAppData) ? win32.join(localAppData, 'Programs', provider) : '',
    WIN_ABS_RE.test(home) ? win32.join(home, 'AppData', 'Local', 'Programs', provider) : '',
  ]);
}

function findWinNode(extraDir, dirs, env, filesystem) {
  const progDirs = ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']
    .map(k => envValue(env, k))
    .filter(d => WIN_ABS_RE.test(d))
    .map(d => win32.join(d, 'nodejs'));
  const local = envValue(env, 'LOCALAPPDATA');
  if (WIN_ABS_RE.test(local)) progDirs.push(win32.join(local, 'Programs', 'nodejs'), win32.join(local, 'nodejs'));
  for (const dir of uniqueWinDirs([extraDir, ...dirs, ...progDirs])) {
    const candidate = win32.join(dir, 'node.exe');
    if (isFile(candidate, true, filesystem)) return candidate;
  }
  return null;
}

function readPackageBinRel(pkgRoot, provider, filesystem) {
  if (typeof filesystem.readFileSync !== 'function') return null;
  try {
    const pkgPath = win32.join(pkgRoot, 'package.json');
    if (!isFile(pkgPath, true, filesystem)) return null;
    const data = JSON.parse(filesystem.readFileSync(pkgPath, 'utf8'));
    const bin = data?.bin;
    const rel = typeof bin === 'string' ? bin : (bin && typeof bin === 'object' ? bin[provider] : null);
    if (typeof rel !== 'string' || !rel || /[\x00]|^[\\/]|^[a-z]:/i.test(rel) || rel.split(/[\\/]/).includes('..')) return null;
    return rel;
  } catch {
    return null;
  }
}

function resolveNpmJsEntry(provider, binDir, dirs, env, filesystem) {
  const meta = NPM_PACKAGES[provider];
  if (!meta) return null;
  const pkgRoot = win32.join(binDir, 'node_modules', ...meta.pkg);
  const declared = readPackageBinRel(pkgRoot, provider, filesystem);
  const rels = declared ? [declared, ...meta.fallbacks] : meta.fallbacks;
  for (const rel of rels) {
    const entry = win32.join(pkgRoot, ...rel.split('/'));
    if (!isFile(entry, true, filesystem)) continue;
    const node = findWinNode(binDir, dirs, env, filesystem);
    if (node) return { shellPath: node, shellArgs: [entry] };
  }
  return null;
}

function findWinComSpec(env, filesystem) {
  const candidates = [envValue(env, 'ComSpec')];
  const sysRoot = envValue(env, 'SystemRoot') || envValue(env, 'WINDIR');
  if (WIN_ABS_RE.test(sysRoot)) candidates.push(win32.join(sysRoot, 'System32', 'cmd.exe'));
  candidates.push('C:\\Windows\\System32\\cmd.exe');
  for (const candidate of candidates) {
    if (WIN_ABS_RE.test(candidate) && isFile(candidate, true, filesystem)) return candidate;
  }
  return null;
}

function resolveExplicitWin(explicit, provider, args, dirs, env, filesystem) {
  if (/\.exe$/i.test(explicit)) return { shellPath: explicit, shellArgs: [...args] };
  if (/\.[cm]?js$/i.test(explicit)) {
    const node = findWinNode(win32.dirname(explicit), dirs, env, filesystem);
    return node ? { shellPath: node, shellArgs: [explicit, ...args] } : null;
  }
  if (!/\.(?:cmd|bat)$/i.test(explicit)) return null;
  const fromNpm = resolveNpmJsEntry(provider, win32.dirname(explicit), dirs, env, filesystem);
  if (fromNpm) return { shellPath: fromNpm.shellPath, shellArgs: [...fromNpm.shellArgs, ...args] };
  const comspec = findWinComSpec(env, filesystem);
  return comspec ? { shellPath: comspec, shellArgs: ['/d', '/c', explicit, ...args] } : null;
}

function resolveWinLaunch({ provider, command, args, home, env, filesystem }) {
  const dirs = collectWinDirs(provider, home, env);
  const override = envValue(env, BIN_OVERRIDES[provider]);
  const explicit = WIN_ABS_RE.test(command) ? command : (WIN_ABS_RE.test(override) ? override : '');
  if (explicit && isFile(explicit, true, filesystem)) {
    const hit = resolveExplicitWin(explicit, provider, args, dirs, env, filesystem);
    if (hit) return hit;
  }
  const exe = dirs.map(d => win32.join(d, `${provider}.exe`)).find(p => isFile(p, true, filesystem));
  if (exe) return { shellPath: exe, shellArgs: [...args] };
  for (const dir of dirs) {
    const fromNpm = resolveNpmJsEntry(provider, dir, dirs, env, filesystem);
    if (fromNpm) return { shellPath: fromNpm.shellPath, shellArgs: [...fromNpm.shellArgs, ...args] };
  }
  const shim = dirs.flatMap(d => ['.cmd', '.bat'].map(ext => win32.join(d, `${provider}${ext}`))).find(p => isFile(p, true, filesystem));
  const comspec = shim ? findWinComSpec(env, filesystem) : null;
  return comspec ? { shellPath: comspec, shellArgs: ['/d', '/c', shim, ...args] } : null;
}

export function resolveNativeCliLaunch({ provider, command, args = [], home = homedir(), isWin = false, env = process.env, filesystem = fs } = {}) {
  if (!command || typeof command !== 'string') return null;
  if (!isWin) {
    return posix.isAbsolute(command) && isFile(command, false, filesystem)
      ? { shellPath: command, shellArgs: [...args] }
      : null;
  }
  return resolveWinLaunch({ provider, command, args, home, env, filesystem });
}

function removeEmptyDirTree(dir, pathApi, filesystem) {
  const st = statNoFollow(dir, filesystem);
  if (!st || st.isSymbolicLink?.() || !st.isDirectory?.()) return false;
  let entries;
  try {
    entries = filesystem.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink?.() || !entry.isDirectory?.()) return false;
    if (!removeEmptyDirTree(pathApi.join(dir, entry.name), pathApi, filesystem)) return false;
  }
  try {
    if (typeof filesystem.rmdirSync === 'function') filesystem.rmdirSync(dir);
    else if (typeof filesystem.rmSync === 'function') filesystem.rmSync(dir, { recursive: false, force: true });
    else return false;
    return true;
  } catch {
    return false;
  }
}

export function cleanupEmptyProfileDir(targetDir, filesystem = fs, isWin = false) {
  if (!targetDir || typeof targetDir !== 'string' || typeof filesystem.readdirSync !== 'function') return false;
  return removeEmptyDirTree(targetDir, isWin ? win32 : posix, filesystem);
}

export function discoverAuthedNativeCliProfiles({ home = homedir(), platform = process.platform, filesystem = fs } = {}) {
  return {
    claudeProfiles: discoverClaudeProfiles({ home, platform, filesystem }).filter(p => p.hasAuth),
    geminiProfiles: discoverGeminiProfiles({ home, platform, filesystem }).filter(p => p.hasAuth),
  };
}

function readCooldownRemaining(stateDir, key, nowMs, filesystem) {
  if (!stateDir || typeof filesystem.readFileSync !== 'function') return 0;
  const pathApi = WIN_ABS_RE.test(stateDir) ? win32 : posix;
  const file = pathApi.join(stateDir, 'cooldowns', `${key}.until`);
  const st = statNoFollow(file, filesystem);
  if (!st || st.isSymbolicLink?.() || !st.isFile?.() || st.size > 64) return 0;
  try {
    const raw = String(filesystem.readFileSync(file, 'utf8')).trim();
    if (!/^[1-9]\d{0,11}$/.test(raw)) return 0;
    return Math.max(0, Number(raw) - Math.floor(nowMs / 1000));
  } catch {
    return 0;
  }
}

export function listWindowsNativeCliAccounts({ home, env = {}, stateDir = null, filesystem = fs, now = Date.now } = {}) {
  if (!home || typeof home !== 'string') return [];
  const observedAt = now();
  const discoverPlatform = WIN_ABS_RE.test(home) ? 'win32' : process.platform;
  const kinds = [
    { kind: 'claude', discover: discoverClaudeProfiles, normalize: normalizeClaudeStatus },
    { kind: 'gemini', discover: discoverGeminiProfiles, normalize: normalizeGeminiStatus },
  ];
  const out = [];
  for (const { kind, discover, normalize } of kinds) {
    const authed = discover({ home, filesystem, platform: discoverPlatform }).filter(p => p.hasAuth);
    if (!authed.length) continue;
    const launch = resolveNativeCliLaunch({ provider: kind, command: kind, args: [], home, isWin: true, env, filesystem });
    const rawEntries = authed.map(p => {
      const rem = readCooldownRemaining(stateDir, `${kind}-${p.account}`, observedAt, filesystem);
      return {
        id: p.id, home: p.home, has_auth: true,
        status: !launch ? 'UNAVAILABLE' : (rem > 0 ? 'COOLDOWN' : 'READY'),
        cooldown_remaining_seconds: rem,
      };
    });
    const normalized = normalize({ engine: kind, binary: launch?.shellPath ?? null, entries: rawEntries });
    for (const entry of normalized.entries) {
      out.push({
        id: entry.id, engine: entry.engine, pool: entry.pool, quota: [],
        status: entry.status, load: 0, capacity: 2,
        cooldownUntil: entry.cooldownRemainingSeconds > 0 ? observedAt + entry.cooldownRemainingSeconds * 1000 : null,
        reason: entry.status === 'READY' ? null : (entry.status === 'COOLDOWN' ? 'quota' : 'native-cli-unavailable'),
      });
    }
  }
  return out;
}
