import { constants } from 'node:fs';
import { access, open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, win32 } from 'node:path';
import { discoverMacBrowsers } from './platform-paths.mjs';

const definitions = [
  { id: 'chrome', name: 'Google Chrome', commands: ['google-chrome', 'google-chrome-stable'], app: 'com.google.Chrome', config: 'google-chrome' },
  { id: 'chromium', name: 'Chromium', commands: ['chromium', 'chromium-browser'], app: 'org.chromium.Chromium', config: 'chromium', snap: 'common/chromium' },
  { id: 'brave', name: 'Brave', commands: ['brave-browser', 'brave'], app: 'com.brave.Browser', config: 'BraveSoftware/Brave-Browser' },
  { id: 'edge', name: 'Microsoft Edge', commands: ['microsoft-edge', 'microsoft-edge-stable'], app: 'com.microsoft.Edge', config: 'microsoft-edge' },
  { id: 'firefox', name: 'Firefox', commands: ['firefox', 'firefox-esr'], app: 'org.mozilla.firefox', snap: 'common/.mozilla/firefox' },
];

async function executable(command, paths) {
  for (const candidate of isAbsolute(command) ? [command] : paths.map(path => join(path, command))) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {}
  }
}

function desktopCommand(contents) {
  const entry = contents.split(/^\[/m).find(section => section.startsWith('Desktop Entry]'));
  const raw = entry?.match(/^Exec=(.+)$/m)?.[1];
  return raw?.match(/"(?:\\.|[^"\\])*"|[^\s"]+/g)
    ?.map(arg => arg.startsWith('"') ? arg.slice(1, -1).replace(/\\(["`$\\])/g, '$1') : arg)
    .filter(arg => arg !== '--file-forwarding' && !/^(?:%[fFuUick]|@@u?)$/.test(arg))
    .map(arg => arg.replaceAll('%%', '%'));
}

async function usesSnap(browser, path) {
  if (path.startsWith('/snap/bin/')) return true;
  if (!browser.snap || !path.startsWith('/usr/bin/')) return false;
  const file = await open(path).catch(() => undefined);
  if (!file) return false;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096));
    const prefix = buffer.subarray(0, bytesRead).toString();
    return prefix.startsWith('#!') && prefix.includes(`exec /snap/bin/${browser.id} "`);
  } finally {
    await file.close();
  }
}

async function findLaunchers(browser, paths, desktopDirs) {
  const launchers = new Map();
  for (const command of browser.commands) {
    const path = await executable(command, paths);
    if (!path) continue;
    const kind = await usesSnap(browser, path) ? 'snap' : 'native';
    launchers.set(kind, launchers.get(kind) ?? [path]);
  }
  const desktopNames = [...browser.commands, browser.app, ...browser.commands.map(name => `${name}_${name}`)];
  for (const directory of desktopDirs) {
    for (const name of desktopNames) {
      const contents = await readFile(join(directory, `${name}.desktop`), 'utf8').catch(() => '');
      const args = desktopCommand(contents);
      if (!args?.length) continue;
      const path = await executable(args[0], paths);
      if (!path) continue;
      const kind = args.includes(browser.app) ? 'flatpak'
        : args.includes('/snap/bin/' + browser.id) || await usesSnap(browser, path) ? 'snap' : 'native';
      if (!launchers.has(kind)) launchers.set(kind, [path, ...args.slice(1)]);
    }
  }
  return launchers;
}

export function chromiumProfiles(contents) {
  try {
    const cache = JSON.parse(contents)?.profile?.info_cache;
    return Object.entries(cache ?? {}).flatMap(([directory, profile]) => {
      if (!directory || directory === '.' || directory === '..' || /[/\0]/.test(directory)) return [];
      const name = typeof profile?.name === 'string' && profile.name.trim() ? profile.name : directory;
      return [{ id: directory, name, directory }];
    });
  } catch {
    return [];
  }
}

export function firefoxProfiles(contents) {
  return contents.split(/^\[/m).flatMap(section => {
    if (!/^Profile\d+\]\r?\n/.test(section)) return [];
    const name = section.match(/^Name=(.+)$/m)?.[1].trim();
    const directory = section.match(/^Path=(.+)$/m)?.[1].trim();
    return name && directory ? [{ id: name, name, directory }] : [];
  });
}

async function discoverWindowsBrowsers(env, filesystem) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
    .filter(root => root && win32.isAbsolute(root));
  const localAppData = env.LOCALAPPDATA;
  const installed = await Promise.all([
    ['chrome', 'Google Chrome', 'Google\\Chrome', 'chrome.exe'],
    ['edge', 'Microsoft Edge', 'Microsoft\\Edge', 'msedge.exe'],
  ].map(async ([id, name, product, executableName]) => {
    for (const root of roots) {
      const executablePath = win32.join(root, product, 'Application', executableName);
      if (!(await filesystem.stat(executablePath).catch(() => undefined))?.isFile()) continue;
      const config = localAppData && win32.isAbsolute(localAppData)
        ? win32.join(localAppData, product, 'User Data') : undefined;
      const metadata = config
        ? await filesystem.readFile(win32.join(config, 'Local State'), 'utf8').catch(() => '') : '';
      const profiles = chromiumProfiles(metadata).filter(({ id }) => isWindowsProfileId(id));
      return { id: `${id}:native`, name, command: [executablePath], firefox: false, config, profiles };
    }
  }));
  return [
    { id: 'system', name: 'Trình duyệt mặc định của hệ thống', profiles: [] },
    ...installed.filter(Boolean),
  ];
}

export async function discoverBrowsers({
  home = homedir(), env = process.env, platform = process.platform, filesystem = { stat, readFile },
} = {}) {
  if (platform === 'win32') return discoverWindowsBrowsers(env, filesystem);
  if (platform === 'darwin') return discoverMacBrowsers({ home, filesystem, chromiumProfiles, firefoxProfiles });
  const paths = (env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const desktopDirs = [
    env.XDG_DATA_HOME || join(home, '.local/share'),
    ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(delimiter),
    join(home, '.local/share/flatpak/exports/share'),
    '/var/lib/flatpak/exports/share',
    '/var/lib/snapd/desktop',
  ].filter(isAbsolute).map(path => join(path, 'applications'));
  const installed = await Promise.all(definitions.map(async browser => {
    const launchers = await findLaunchers(browser, paths, desktopDirs);
    const firefox = browser.id === 'firefox';
    const entries = await Promise.all([...launchers].map(async ([kind, command]) => {
      const flatpak = join(home, '.var/app', browser.app);
      const snap = browser.snap && join(home, 'snap', browser.id, browser.snap);
      const native = firefox ? join(home, '.mozilla/firefox')
        : join(env.XDG_CONFIG_HOME || join(home, '.config'), browser.config);
      const flatpakConfig = firefox ? join(flatpak, '.mozilla/firefox') : join(flatpak, 'config', browser.config);
      const candidates = kind === 'flatpak' ? [flatpakConfig] : kind === 'snap' ? [snap] : [native, snap];
      let profiles = [];
      let config;
      for (const directory of candidates.filter(Boolean)) {
        const metadata = await readFile(join(directory, firefox ? 'profiles.ini' : 'Local State'), 'utf8').catch(() => undefined);
        if (metadata === undefined) continue;
        config = directory;
        profiles = firefox ? firefoxProfiles(metadata) : chromiumProfiles(metadata);
        break;
      }
      return {
        id: `${browser.id}:${kind}`,
        name: kind === 'native' ? browser.name : `${browser.name} (${kind === 'snap' ? 'Snap' : 'Flatpak'})`,
        command, firefox, config, profiles,
      };
    }));
    return entries;
  }));
  return installed.flat();
}

function isWindowsProfileId(id) {
  return typeof id === 'string' && id.length > 0 && id.trim() === id &&
    !id.endsWith('.') && !/[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(id) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(id);
}

export function windowsBrowserArguments(browser, profile, privateWindow) {
  const args = [...browser.command];
  if (profile) {
    if (!isWindowsProfileId(profile.id)) throw new Error('Invalid Windows browser profile');
    args.push(`--profile-directory=${profile.id}`);
  }
  if (privateWindow) args.push(browser.id === 'edge:native' ? '--inprivate' : '--incognito');
  return args;
}

export function browserArguments(browser, profile, privateWindow) {
  const args = [...browser.command];
  const urlIndex = args.indexOf('--');
  if (urlIndex !== -1) args.splice(urlIndex, 1);
  const isFlatpak = browser.id?.endsWith(':flatpak')
    || (/(?:^|[/\\])flatpak$/i.test(browser.command?.[0] || '') && browser.command?.includes('run'));
  if (browser.firefox) {
    if (profile) args.push('-P', profile.id);
    if (privateWindow) args.push('--private-window');
  } else {
    if (profile && browser.config && !isFlatpak) args.push(`--user-data-dir=${browser.config}`);
    if (profile) args.push(`--profile-directory=${profile.id}`);
    if (privateWindow) args.push(browser.id?.startsWith('edge:') ? '--inprivate' : '--incognito');
  }
  return args;
}
