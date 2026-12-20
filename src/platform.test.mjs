import assert from 'node:assert/strict';
import { test } from 'node:test';
import { win32 } from 'node:path';
import { createPlatform, codexProfileNumber } from './platform.mjs';
import { browserArguments, discoverBrowsers } from './browsers.mjs';

test('Windows platform uses win32 paths, discovers profiles and limits capabilities', () => {
  const files = new Set(['C:\\Users\\Test\\.codex-acc2', 'C:\\Tools\\codex.exe']);
  const filesystem = {
    readdirSync: root => root.endsWith('Test') ? ['.codex', '.codex-acc2'].map(name => ({ name, isDirectory: () => true })) : [],
    statSync: path => { if (!files.has(path)) throw Error('missing'); return { isFile: () => true }; },
  };
  const platform = createPlatform({ platform: 'win32', arch: 'x64', homeDir: () => 'C:\\Users\\Test',
    env: { Path: 'C:\\Tools', CODEX_BIN_OVERRIDE: 'C:\\Tools\\codex.exe' }, filesystem });
  assert.equal(platform.pathApi, win32);
  assert.deepEqual(platform.codexProfiles(), [
    { id: 'codex1', home: 'C:\\Users\\Test\\.codex' },
    { id: 'codex2', home: 'C:\\Users\\Test\\.codex-acc2' },
  ]);
  assert.equal(platform.resolveCodexBinary().command, 'C:\\Tools\\codex.exe');
  assert.deepEqual(platform.capabilities(), { canReadQuota: true, canReadBalance: true, canLogin: true, canInstall: true, canOrchestrate: false, canWrite: false, canToggleRule: true });
  assert.equal(codexProfileNumber('codex2'), 2);
});

test('Windows browser discovery checks standard installs and reads only Local State', async () => {
  const env = { ProgramFiles: 'C:/Programs', 'ProgramFiles(x86)': 'C:/Programs32', LOCALAPPDATA: 'C:/Local' };
  const chrome = win32.join(env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe');
  const edge = win32.join(env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe');
  const config = win32.join(env.LOCALAPPDATA, 'Google/Chrome/User Data');
  const chromeState = win32.join(config, 'Local State');
  const edgeState = win32.join(env.LOCALAPPDATA, 'Microsoft/Edge/User Data/Local State');
  const reads = [];
  const filesystem = {
    async stat(path) {
      return { isFile: () => path === chrome || path === edge };
    },
    async readFile(path) {
      reads.push(path);
      if (path === chromeState) return JSON.stringify({
        profile: { info_cache: { 'Profile 2': { name: 'Công việc' } } },
      });
      if (path === edgeState) return '{';
      throw Error('missing');
    },
  };
  const [system, chromeBrowser, edgeBrowser] = await discoverBrowsers({ platform: 'win32', env, filesystem });
  assert.equal(system.id, 'system');
  assert.deepEqual(chromeBrowser.profiles, [{ id: 'Profile 2', directory: 'Profile 2', name: 'Công việc' }]);
  assert.deepEqual(browserArguments(chromeBrowser, chromeBrowser.profiles[0], false), [
    chrome, `--user-data-dir=${config}`, '--profile-directory=Profile 2',
  ]);
  assert.deepEqual(edgeBrowser.command, [edge]);
  assert.deepEqual(edgeBrowser.profiles, []);
  assert.deepEqual(reads.sort(), [chromeState, edgeState].sort());
  assert.deepEqual(await discoverBrowsers({ platform: 'win32', env: {}, filesystem }), [system]);
});
