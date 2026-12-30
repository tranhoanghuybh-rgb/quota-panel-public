import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { detectIncognitoShortcut } from './i18n/index.mjs';

const MAC_BROWSERS = [
  { id: 'chrome', name: 'Google Chrome', app: 'Google Chrome.app/Contents/MacOS/Google Chrome', support: 'Google/Chrome', firefox: false },
  { id: 'edge', name: 'Microsoft Edge', app: 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge', support: 'Microsoft Edge', firefox: false },
  { id: 'brave', name: 'Brave', app: 'Brave Browser.app/Contents/MacOS/Brave Browser', support: 'BraveSoftware/Brave-Browser', firefox: false },
  { id: 'firefox', name: 'Firefox', app: 'Firefox.app/Contents/MacOS/firefox', support: 'Firefox', firefox: true },
];

const LINUX_TERMINALS = [
  ['x-terminal-emulator', ['-e', 'bash']], ['gnome-terminal', ['--', 'bash']],
  ['konsole', ['-e', 'bash']], ['xfce4-terminal', ['-x', 'bash']],
  ['alacritty', ['-e', 'bash']], ['kitty', ['--', 'bash']],
  ['wezterm', ['start', '--', 'bash']], ['xterm', ['-e', 'bash']],
];

function parseVersion(name) {
  const clean = String(name).replace(/^v/i, '');
  const [core, pre = ''] = clean.split('-', 2);
  const parts = core.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : -1));
  return { parts, pre };
}

function compareSemverDesc(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  const max = Math.max(va.parts.length, vb.parts.length);
  for (let i = 0; i < max; i += 1) {
    const diff = (vb.parts[i] ?? 0) - (va.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (Boolean(va.pre) !== Boolean(vb.pre)) return va.pre ? 1 : -1;
  return String(b).localeCompare(String(a), 'en', { numeric: true });
}

function dirExists(dir, filesystem) {
  if (!dir) return false;
  try {
    if (typeof filesystem.statSync === 'function') return filesystem.statSync(dir).isDirectory();
    if (typeof filesystem.existsSync === 'function') return Boolean(filesystem.existsSync(dir));
  } catch {}
  return false;
}

function isPosixExecutable(file, filesystem) {
  if (!file) return false;
  try {
    if (typeof filesystem.accessSync === 'function') {
      filesystem.accessSync(file, fs.constants.X_OK);
      return typeof filesystem.statSync === 'function' ? filesystem.statSync(file).isFile() : true;
    }
    if (typeof filesystem.statSync === 'function') return filesystem.statSync(file).isFile();
    if (typeof filesystem.existsSync === 'function') return Boolean(filesystem.existsSync(file));
  } catch {}
  return false;
}

function readDirNames(dir, filesystem) {
  if (!dir || typeof filesystem.readdirSync !== 'function') return [];
  try {
    return filesystem.readdirSync(dir).map(e => (typeof e === 'string' ? e : e?.name)).filter(Boolean);
  } catch { return []; }
}

function latestNvmBin(home, filesystem) {
  if (!home) return null;
  const root = posix.join(home, '.nvm', 'versions', 'node');
  for (const name of readDirNames(root, filesystem).sort(compareSemverDesc)) {
    const bin = posix.join(root, name, 'bin');
    if (dirExists(bin, filesystem)) return bin;
  }
  return null;
}

export function augmentPosixPath(
  env = process.env,
  { platform = process.platform, home = homedir(), filesystem = fs } = {},
) {
  const raw = typeof env === 'string' ? env : (env?.PATH ?? '');
  if (platform === 'win32') return raw;
  const seen = new Set();
  const entries = [];
  const add = dir => { if (dir && !seen.has(dir)) { seen.add(dir); entries.push(dir); } };
  for (const dir of raw.split(':')) add(dir.trim());

  const nvmBin = latestNvmBin(home, filesystem);
  const homeBins = home ? [
    posix.join(home, '.local', 'bin'), posix.join(home, '.volta', 'bin'),
    posix.join(home, '.fnm', 'current', 'bin'), ...(nvmBin ? [nvmBin] : []),
  ] : [];
  const extra = platform === 'darwin'
    ? ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', ...homeBins]
    : [...homeBins, '/usr/local/bin'];
  for (const dir of extra) if (!seen.has(dir) && dirExists(dir, filesystem)) add(dir);
  return entries.join(':');
}

export function codexPlatformTargets(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? ['darwin-arm64', 'darwin-aarch64', 'macos-arm64', 'macos-aarch64']
      : ['darwin-x64', 'darwin-x86_64', 'macos-x64', 'macos-x86_64'];
  }
  if (platform === 'linux') {
    return arch === 'arm64' ? ['linux-arm64', 'linux-aarch64'] : ['linux-x86_64', 'linux-x64'];
  }
  if (platform === 'win32') {
    return [`win32-${arch}`, `windows-${arch === 'arm64' ? 'aarch64' : 'x86_64'}`];
  }
  return [`${platform}-${arch}`];
}

export function resolvePosixCodexBinary({
  platform = process.platform, arch = process.arch, home = homedir(),
  env = process.env, editors = ['.vscode', '.antigravity', '.antigravity-ide', '.vscode-oss'],
  filesystem = fs, executable = file => isPosixExecutable(file, filesystem),
} = {}) {
  if (executable(env?.CODEX_BIN_OVERRIDE)) return { command: env.CODEX_BIN_OVERRIDE, args: [] };
  const targets = codexPlatformTargets(platform, arch);
  const extDirs = editors.flatMap(editor => {
    const root = posix.join(home, editor, 'extensions');
    return readDirNames(root, filesystem)
      .filter(name => /^openai\.chatgpt-/.test(name))
      .map(name => posix.join(root, name));
  }).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));

  const extBins = extDirs.flatMap(dir => targets.map(target => posix.join(dir, 'bin', target, 'codex')));
  const augmented = augmentPosixPath(env, { platform, home, filesystem });
  const pathBins = augmented.split(':').filter(dir => dir && posix.isAbsolute(dir)).map(dir => posix.join(dir, 'codex'));
  const found = [...extBins, ...pathBins].find(executable);
  return { command: found ?? 'codex', args: [] };
}

async function isFileAsync(file, filesystem) {
  try {
    if (typeof filesystem.stat === 'function') return (await filesystem.stat(file)).isFile();
    if (typeof filesystem.statSync === 'function') return filesystem.statSync(file).isFile();
  } catch {}
  return false;
}

async function readTextAsync(file, filesystem) {
  try {
    if (typeof filesystem.readFile === 'function') return await filesystem.readFile(file, 'utf8');
    if (typeof filesystem.readFileSync === 'function') return filesystem.readFileSync(file, 'utf8');
  } catch {}
  return undefined;
}

export async function discoverMacBrowsers({
  home = homedir(), filesystem = fs.promises,
  chromiumProfiles = () => [], firefoxProfiles = () => [],
} = {}) {
  const appRoots = ['/Applications', ...(home ? [posix.join(home, 'Applications')] : [])];
  const results = await Promise.all(MAC_BROWSERS.map(async browser => {
    let binaryPath;
    for (const root of appRoots) {
      const candidate = posix.join(root, browser.app);
      if (await isFileAsync(candidate, filesystem)) { binaryPath = candidate; break; }
    }
    if (!binaryPath) return null;
    const supportDir = home ? posix.join(home, 'Library', 'Application Support', browser.support) : undefined;
    const metaFile = supportDir ? posix.join(supportDir, browser.firefox ? 'profiles.ini' : 'Local State') : undefined;
    const metadata = metaFile ? await readTextAsync(metaFile, filesystem) : undefined;
    const profiles = metadata !== undefined
      ? (browser.firefox ? firefoxProfiles(metadata) : chromiumProfiles(metadata))
      : [];
    return {
      id: `${browser.id}:native`, name: browser.name, command: [binaryPath],
      firefox: browser.firefox, config: metadata !== undefined ? supportDir : undefined, profiles,
    };
  }));
  return results.filter(Boolean);
}

export function resolveTerminalLaunch(
  scriptPath,
  { platform = process.platform, env = process.env, filesystem = fs } = {},
) {
  if (!scriptPath) return null;
  if (platform === 'darwin') return { command: 'open', args: ['-a', 'Terminal', scriptPath] };
  if (platform !== 'linux') return null;
  const pathDirs = (env?.PATH ?? '').split(':').filter(dir => dir && posix.isAbsolute(dir));
  for (const [name, prefix] of LINUX_TERMINALS) {
    for (const dir of pathDirs) {
      const candidate = posix.join(dir, name);
      if (isPosixExecutable(candidate, filesystem)) return { command: candidate, args: [...prefix, scriptPath] };
    }
  }
  return null;
}

export const incognitoShortcut = (platform = process.platform) => detectIncognitoShortcut(platform);
