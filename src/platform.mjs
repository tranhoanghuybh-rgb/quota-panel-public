import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { augmentPosixPath, resolvePosixCodexBinary } from './platform-paths.mjs';

export function codexProfileNumber(id) {
  const match = typeof id === 'string' && /^codex([1-9]\d*)$/.exec(id);
  const number = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(number) ? number : null;
}

export function createPlatform({ platform = process.platform, arch = process.arch,
  homeDir = homedir, env = process.env, filesystem = fs,
  orchestratorReady = false, writable = false } = {}) {
  const isWindows = platform === 'win32';
  const pathApi = isWindows ? win32 : posix;
  const { join } = pathApi;
  const editors = ['.vscode', '.antigravity', '.antigravity-ide', '.vscode-oss'];
  const envValue = name => env[Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase())];

  function directories(root) {
    try {
      return filesystem.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory());
    } catch {
      return [];
    }
  }

  function codexProfiles() {
    const home = homeDir();
    return directories(home).flatMap(({ name }) => {
      const normalized = isWindows ? name.toLowerCase() : name;
      const suffix = /^\.codex-acc([1-9]\d*)$/.exec(normalized)?.[1];
      const id = normalized === '.codex' ? 'codex1' : `codex${suffix}`;
      const number = codexProfileNumber(id);
      if (number === null || (suffix && number === 1)) return [];
      return [{ id, home: join(home, name) }];
    }).sort((a, b) => codexProfileNumber(a.id) - codexProfileNumber(b.id));
  }

  function executable(file) {
    if (!file) return false;
    try {
      if (isWindows) return filesystem.statSync(file).isFile();
      filesystem.accessSync(file, fs.constants.X_OK);
      return typeof filesystem.statSync === 'function' ? filesystem.statSync(file).isFile() : true;
    } catch {
      return false;
    }
  }

  // Windows also accepts rooted paths relative to the current drive. Exclude them.
  const absoluteWindowsPath = file => typeof file === 'string' && /^[a-z]:[\\/]/i.test(file);
  const pathDirectories = () => (envValue('PATH') ?? '').split(';')
    .map(directory => directory.trim().replace(/^"(.*)"$/, '$1')).filter(absoluteWindowsPath);
  const newestFirst = (a, b) => b.localeCompare(a, 'en', { numeric: true });

  function resolveCodexBinary() {
    const home = homeDir();
    if (!isWindows) {
      return resolvePosixCodexBinary({ platform, arch, home, env, editors, filesystem, executable });
    }

    const paths = pathDirectories();
    const override = envValue('CODEX_BIN_OVERRIDE');
    if (absoluteWindowsPath(override) && /\.exe$/i.test(override) && executable(override)) {
      return { command: override, args: [] };
    }

    const extensionBins = editors.flatMap(editor => {
      const root = join(home, editor, 'extensions');
      return directories(root).filter(({ name }) => /^openai\.chatgpt-/i.test(name))
        .map(({ name }) => join(root, name));
    }).sort(newestFirst).flatMap(root => [`win32-${arch}`, `windows-${arch === 'arm64' ? 'aarch64' : 'x86_64'}`]
      .map(target => join(root, 'bin', target, 'codex.exe')));
    const shims = paths.map(directory => join(directory, 'codex.cmd'));
    if (absoluteWindowsPath(override) && /\.cmd$/i.test(override)) shims.unshift(override);
    const npmBins = shims.filter(executable).map(shim => pathApi.dirname(shim));
    const packages = npmBins.map(directory => join(directory, 'node_modules', '@openai'));
    const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const npmExecutables = packages.flatMap(root => [`codex-win32-${arch}`, 'codex'].flatMap(name => {
      const vendor = join(root, name, 'vendor', triple);
      return [join(vendor, 'bin', 'codex.exe'), join(vendor, 'codex', 'codex.exe')];
    }));
    const command = [...extensionBins, ...paths.map(directory => join(directory, 'codex.exe')),
      ...npmExecutables].find(executable);
    if (command) return { command, args: [] };

    // Resolve the npm shim's known package entry directly without interpreting batch text.
    const scripts = packages.map((root, index) => ({ script: join(root, 'codex', 'bin', 'codex.js'),
      directory: npmBins[index] }));
    if (absoluteWindowsPath(override) && /\.[cm]?js$/i.test(override)) {
      scripts.unshift({ script: override, directory: pathApi.dirname(override) });
    }
    for (const { script, directory } of scripts) {
      if (!executable(script)) continue;
      const node = [directory, ...paths].map(root => join(root, 'node.exe')).find(executable);
      if (node) return { command: node, args: [script] };
    }
    return null;
  }

  function safeEnv() {
    if (!isWindows) {
      const cleaned = Object.fromEntries(
        Object.entries(env).filter(([key]) => !/^PYTHON/i.test(key)),
      );
      return { ...cleaned, PATH: augmentPosixPath(env, { platform, home: homeDir(), filesystem }) };
    }
    const allowed = ['SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
      'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'LANG',
      'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ComSpec',
      'npm_config_prefix', 'CLAUDE_BIN_OVERRIDE', 'GEMINI_BIN_OVERRIDE'];
    const selected = allowed.flatMap(name => {
      const value = envValue(name);
      return typeof value === 'string' ? [[name, value]] : [];
    });
    return Object.fromEntries([...selected, ['PATH', pathDirectories().join(';')]]);
  }

  const profileDir = () => (isWindows && envValue('USERPROFILE')) || homeDir();
  const configDir = () => join(profileDir(), '.config', 'agent-bridge');

  function agentBridgeRoot() {
    const localAppData = isWindows && envValue('LOCALAPPDATA');
    if (absoluteWindowsPath(localAppData)) return win32.join(localAppData, 'AgentBridge');
    return undefined;
  }

  function agentBridgePath(name) {
    const root = agentBridgeRoot();
    return root && win32.join(root, name);
  }

  return {
    platform, isWindows, pathApi, homeDir, codexProfiles, resolveCodexBinary, safeEnv,
    clineDataDir: () => join(homeDir(), '.cline', 'data'),
    antigravityDaemonDir: () => join(homeDir(), '.gemini', 'antigravity', 'daemon'),
    agentBridgeRoot,
    agentBridgeVersionsDir: () => agentBridgePath('versions'),
    agentBridgeCurrentJson: () => agentBridgePath('current.json'),
    agentBridgeLaunchPy: () => agentBridgePath('launch.py'),
    agentBridgeStateDir: () => agentBridgePath('state'),
    configDir,
    ruleActivePath: () => join(profileDir(), '.gemini', 'config', 'rules', 'worker-orchestrator.md'),
    ruleDisabledPath: () => join(configDir(), 'rule.disabled.md'),
    capabilities: () => ({ canReadQuota: true, canReadBalance: true,
      canLogin: true, canInstall: true, canOrchestrate: !isWindows || orchestratorReady === true,
      ...(isWindows && { canWrite: writable === true, canToggleRule: true }) }),
  };
}

export const { isWindows, pathApi, homeDir, codexProfiles, clineDataDir,
  antigravityDaemonDir, resolveCodexBinary, safeEnv, capabilities,
  agentBridgeRoot, agentBridgeVersionsDir, agentBridgeCurrentJson, agentBridgeLaunchPy,
  agentBridgeStateDir, configDir, ruleActivePath, ruleDisabledPath } = createPlatform();
