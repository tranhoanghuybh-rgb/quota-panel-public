import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launchLogin } from './bridge.mjs';
import { createBrowserLogin } from './browser-login.mjs';
import { browserArguments, discoverBrowsers } from './browsers.mjs';
import { createPlatform } from './platform.mjs';
import {
  augmentPosixPath,
  codexPlatformTargets,
  discoverMacBrowsers,
  incognitoShortcut,
  resolvePosixCodexBinary,
  resolveTerminalLaunch,
} from './platform-paths.mjs';

const exec = promisify(execFile);

test('augmentPosixPath augments darwin PATH in priority order without duplicates', () => {
  const home = '/mock-root/dev-mac';
  const existingDirs = new Set([
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    posix.join(home, '.local/bin'),
    posix.join(home, '.volta/bin'),
    posix.join(home, '.fnm/current/bin'),
    posix.join(home, '.nvm/versions/node/v20.19.1/bin'),
    posix.join(home, '.nvm/versions/node/v22.2.0/bin'),
    posix.join(home, '.nvm/versions/node/v22.10.0/bin'),
    posix.join(home, '.nvm/versions/node/v22.10.0-rc.1/bin'),
  ]);
  const filesystem = {
    existsSync: dir => existingDirs.has(dir),
    readdirSync: dir => (dir === posix.join(home, '.nvm/versions/node')
      ? ['v20.19.1', 'v22.2.0', 'v22.10.0-rc.1', 'v22.10.0'] : []),
  };

  const augmented = augmentPosixPath(
    { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/bin' },
    { platform: 'darwin', home, filesystem },
  );
  assert.deepEqual(augmented.split(':'), [
    '/usr/bin',
    '/bin',
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    posix.join(home, '.local/bin'),
    posix.join(home, '.volta/bin'),
    posix.join(home, '.fnm/current/bin'),
    posix.join(home, '.nvm/versions/node/v22.10.0/bin'),
  ]);
});

test('augmentPosixPath adds missing ~/.local/bin on Linux without Homebrew dirs', () => {
  const home = '/mock-root/dev-linux';
  const existingDirs = new Set([
    '/opt/homebrew/bin',
    posix.join(home, '.local/bin'),
    posix.join(home, '.volta/bin'),
  ]);
  const filesystem = { existsSync: dir => existingDirs.has(dir), readdirSync: () => [] };
  const augmented = augmentPosixPath(
    { PATH: '/usr/bin:/bin' },
    { platform: 'linux', home, filesystem },
  );
  assert.deepEqual(augmented.split(':'), [
    '/usr/bin',
    '/bin',
    posix.join(home, '.local/bin'),
    posix.join(home, '.volta/bin'),
  ]);
  assert.equal(augmentPosixPath({ PATH: 'C:\\Tools' }, { platform: 'win32', home, filesystem }), 'C:\\Tools');
});

test('codexPlatformTargets and incognitoShortcut match target platforms', () => {
  assert.equal(codexPlatformTargets('darwin', 'arm64')[0], 'darwin-arm64');
  assert.ok(codexPlatformTargets('darwin', 'arm64').includes('darwin-aarch64'));
  assert.equal(codexPlatformTargets('darwin', 'x64')[0], 'darwin-x64');
  assert.equal(codexPlatformTargets('linux', 'x64')[0], 'linux-x86_64');
  assert.deepEqual(codexPlatformTargets('linux', 'arm64'), ['linux-arm64', 'linux-aarch64']);

  assert.equal(incognitoShortcut('darwin'), 'Cmd+Shift+N');
  assert.equal(incognitoShortcut('linux'), 'Ctrl+Shift+N');
  assert.equal(incognitoShortcut('win32'), 'Ctrl+Shift+N');
});

test('createPlatform on darwin/arm64 resolves extension binaries, Homebrew PATH, and safeEnv', () => {
  const home = '/mock-root/apple-dev';
  const extBin = posix.join(home, '.vscode/extensions/openai.chatgpt-0.5.12/bin/darwin-arm64/codex');
  const brewBin = '/opt/homebrew/bin/codex';
  const dirs = new Set(['/opt/homebrew/bin', posix.join(home, '.local/bin')]);
  const execs = new Set([extBin, brewBin]);

  const filesystem = {
    existsSync: dir => dirs.has(dir),
    readdirSync: dir => {
      if (dir === posix.join(home, '.vscode/extensions')) return ['openai.chatgpt-0.4.0', 'openai.chatgpt-0.5.12'];
      return [];
    },
    accessSync: file => { if (!execs.has(file)) throw new Error('ENOENT'); },
  };

  const mac = createPlatform({
    platform: 'darwin', arch: 'arm64', homeDir: () => home, env: { PATH: '/usr/bin:/bin' }, filesystem,
  });
  assert.equal(mac.resolveCodexBinary().command, extBin);
  assert.ok(mac.safeEnv().PATH.includes('/opt/homebrew/bin'));
  assert.ok(mac.safeEnv().PATH.includes(posix.join(home, '.local/bin')));

  execs.delete(extBin);
  assert.equal(mac.resolveCodexBinary().command, brewBin);

  execs.delete(brewBin);
  assert.equal(mac.resolveCodexBinary().command, 'codex');
});

test('discoverMacBrowsers and discoverBrowsers(darwin) detect .app bundles and profiles', async () => {
  const home = '/mock-root/mac-browser';
  const chromeBin = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const edgeBin = posix.join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  const braveBin = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
  const firefoxBin = '/Applications/Firefox.app/Contents/MacOS/firefox';
  const files = new Set([chromeBin, edgeBin, braveBin, firefoxBin]);

  const chromeState = posix.join(home, 'Library/Application Support/Google/Chrome/Local State');
  const edgeState = posix.join(home, 'Library/Application Support/Microsoft Edge/Local State');
  const firefoxIni = posix.join(home, 'Library/Application Support/Firefox/profiles.ini');
  const contents = new Map([
    [chromeState, JSON.stringify({ profile: { info_cache: { 'Profile 1': { name: 'Work' } } } })],
    [edgeState, JSON.stringify({ profile: { info_cache: { Default: { name: 'Personal' } } } })],
    [firefoxIni, '[Profile0]\nName=dev-edition\nPath=Profiles/abc.dev\n'],
  ]);

  const filesystem = {
    async stat(file) {
      if (!files.has(file)) throw new Error('ENOENT');
      return { isFile: () => true };
    },
    async readFile(file) {
      if (!contents.has(file)) throw new Error('ENOENT');
      return contents.get(file);
    },
  };

  const browsers = await discoverBrowsers({ platform: 'darwin', home, filesystem });
  assert.deepEqual(browsers.map(b => b.id), ['chrome:native', 'edge:native', 'brave:native', 'firefox:native']);

  const [chrome, edge, brave, firefox] = browsers;
  assert.deepEqual(chrome.profiles, [{ id: 'Profile 1', name: 'Work', directory: 'Profile 1' }]);
  assert.deepEqual(browserArguments(chrome, chrome.profiles[0], true), [
    chromeBin, `--user-data-dir=${posix.join(home, 'Library/Application Support/Google/Chrome')}`,
    '--profile-directory=Profile 1', '--incognito',
  ]);
  assert.deepEqual(browserArguments(edge, edge.profiles[0], true), [
    edgeBin, `--user-data-dir=${posix.join(home, 'Library/Application Support/Microsoft Edge')}`,
    '--profile-directory=Default', '--inprivate',
  ]);
  assert.deepEqual(brave.profiles, []);
  assert.equal(brave.config, undefined);
  assert.deepEqual(firefox.profiles, [{ id: 'dev-edition', name: 'dev-edition', directory: 'Profiles/abc.dev' }]);
  assert.deepEqual(browserArguments(firefox, firefox.profiles[0], true), [
    firefoxBin, '-P', 'dev-edition', '--private-window',
  ]);

  const direct = await discoverMacBrowsers({ home, filesystem });
  assert.equal(direct.length, 4);
});

test('resolveTerminalLaunch handles darwin, linux fallback order, and headless null', async () => {
  const script = '/opt/quota/login.sh';
  assert.deepEqual(resolveTerminalLaunch(script, { platform: 'darwin' }), {
    command: 'open', args: ['-a', 'Terminal', script],
  });

  const makeFs = bins => ({
    accessSync: file => { if (!bins.has(file)) throw new Error('ENOENT'); },
  });

  assert.deepEqual(
    resolveTerminalLaunch(script, {
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      filesystem: makeFs(new Set(['/usr/bin/gnome-terminal', '/usr/bin/xterm'])),
    }),
    { command: '/usr/bin/gnome-terminal', args: ['--', 'bash', script] },
  );

  assert.deepEqual(
    resolveTerminalLaunch(script, {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      filesystem: makeFs(new Set(['/usr/bin/wezterm'])),
    }),
    { command: '/usr/bin/wezterm', args: ['start', '--', 'bash', script] },
  );

  assert.equal(
    resolveTerminalLaunch(script, { platform: 'linux', env: { PATH: '/usr/bin' }, filesystem: makeFs(new Set()) }),
    null,
  );

  if (process.platform === 'linux') {
    const emptyPlatform = createPlatform({
      platform: 'linux', homeDir: () => '/nonexistent-quota-home', env: { PATH: '' },
      filesystem: { existsSync: () => false, readdirSync: () => [] },
    });
    await assert.rejects(launchLogin({ platform: emptyPlatform }), { code: 'TERMINAL_UNAVAILABLE' });
  }
});

test('createBrowserLogin supports null/empty args for remote/headless fallback', { skip: process.platform === 'win32' }, async t => {
  let resolveSeen;
  const seenUrl = new Promise(resolve => { resolveSeen = resolve; });
  const login = await createBrowserLogin('/mock/codex-bridge', null, url => resolveSeen(url));
  t.after(() => login.dispose());

  await assert.rejects(login.open('https://auth.openai.com/oauth/authorize?state=1'), {
    code: 'BROWSER_UNAVAILABLE',
  });
  const pathEntries = login.options.env.PATH.split(':');
  assert.equal(pathEntries[0], login.options.env.QUOTA_BROWSER_DIR);
  for (const entry of (process.env.PATH ?? '').split(':').map(s => s.trim()).filter(Boolean)) {
    assert.ok(pathEntries.includes(entry), `expected PATH to preserve ${entry}`);
  }

  const validUrl = 'https://auth.openai.com/oauth/authorize?client_id=test&state=abc';
  await exec(login.options.env.BROWSER, [validUrl], { env: login.options.env });
  const written = await readFile(join(login.options.env.QUOTA_BROWSER_DIR, 'url'), 'utf8');
  assert.equal(written, validUrl);
  assert.equal(await Promise.race([seenUrl, new Promise((_, reject) => setTimeout(() => reject(new Error('watcher timeout')), 2000))]), validUrl);

  await assert.rejects(exec(login.options.env.BROWSER, ['https://evil.example/'], { env: login.options.env }));
});

test('src/rule.mjs supports POSIX save, disable, enable, conflict, and link+unlink fallback', { skip: process.platform === 'win32' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'rule-posix-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const moduleUrl = new URL('./rule.mjs', import.meta.url).href;

  const runScript = async code => {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, HOME: home },
    });
    return JSON.parse(stdout);
  };

  const flow = await runScript(`
    import { readRule, saveRule, setRuleEnabled } from ${JSON.stringify(moduleUrl)};
    const r0 = await readRule();
    const r1 = await saveRule(r0.revision, '# Rule v1\\n');
    const r2 = await setRuleEnabled(r1.revision, false);
    const r3 = await setRuleEnabled(r2.revision, true);
    let conflictErr = null;
    try { await saveRule(r0.revision, '# Stale\\n'); } catch (e) { conflictErr = e.message; }
    console.log(JSON.stringify({ r0, r1, r2, r3, conflictErr }));
  `);

  assert.equal(flow.r0.state, 'missing');
  assert.equal(flow.r1.state, 'enabled');
  assert.equal(flow.r1.text, '# Rule v1\n');
  assert.equal(flow.r2.state, 'disabled');
  assert.equal(flow.r3.state, 'enabled');
  assert.equal(flow.conflictErr, 'Rule conflict');

  // Verify the macOS os.link + os.unlink rename_exclusive fallback directly in Python
  const linkDir = await mkdtemp(join(tmpdir(), 'rule-mac-link-'));
  t.after(() => rm(linkDir, { recursive: true, force: true }));
  const ruleSrc = await readFile(new URL('./rule.mjs', import.meta.url), 'utf8');
  const match = ruleSrc.match(/const worker = String\.raw`([\s\S]*?)`;/);
  assert.ok(match, 'worker script present');
  const helperPy = match[1].split('try:\n    print(')[0] + `
sys.platform = "darwin"
d = os.open(${JSON.stringify(linkDir)}, os.O_RDONLY | os.O_DIRECTORY)
try:
    with open(os.path.join(${JSON.stringify(linkDir)}, "src1"), "w") as f: f.write("a")
    rename_exclusive(d, "src1", d, "dst")
    with open(os.path.join(${JSON.stringify(linkDir)}, "src2"), "w") as f: f.write("b")
    err = None
    try:
        rename_exclusive(d, "src2", d, "dst")
    except ValueError as e:
        err = str(e)
    print(json.dumps({"moved": os.path.exists(os.path.join(${JSON.stringify(linkDir)}, "dst")),
                      "unlinked": not os.path.exists(os.path.join(${JSON.stringify(linkDir)}, "src1")),
                      "conflict": err}))
finally:
    os.close(d)
`;
  const { stdout } = await exec('python3', ['-B', '-c', helperPy]);
  assert.deepEqual(JSON.parse(stdout), { moved: true, unlinked: true, conflict: 'Rule conflict' });
});

test('extension.mjs chooseBrowser() discovers browsers on darwin and generalizes empty fallback', async () => {
  const extensionUrl = new URL('./extension.mjs', import.meta.url).href;
  const script = `
    import { register } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const disposable = () => ({ dispose() {} });
    const quickPicks = [];
    let provider;
    globalThis.__testVscode = {
      StatusBarAlignment: { Left: 1 },
      commands: { registerCommand: disposable },
      window: {
        createStatusBarItem: () => ({ ...disposable(), show() {} }),
        createOutputChannel: () => ({ ...disposable(), appendLine() {} }),
        onDidCloseTerminal: disposable,
        registerWebviewViewProvider(_id, value) { provider = value; return disposable(); },
        async showQuickPick(items, options) {
          quickPicks.push({ labels: items.map(item => item.label), title: options?.title });
          return undefined;
        },
        showErrorMessage() {},
      },
      env: { language: 'vi', clipboard: { writeText: async () => {} } },
    };
    let discoverCalls = 0;
    let nextBrowsers = [{ id: 'chrome:native', name: 'Google Chrome', profiles: [] }];
    globalThis.__testDiscoverBrowsers = async () => {
      discoverCalls += 1;
      return nextBrowsers;
    };
    const stubs = {
      vscode: 'export default {}; export const { StatusBarAlignment, commands, window, env } = globalThis.__testVscode;',
      './browsers.mjs': 'export const discoverBrowsers = () => globalThis.__testDiscoverBrowsers(); export const browserArguments = () => []; export const windowsBrowserArguments = () => [];',
      './bridge.mjs': 'export const listAccounts = async () => [];',
      './cline.mjs': 'export const readCline = async () => null;',
      './antigravity.mjs': 'export const readAntigravityPools = async () => null;',
      './priority.mjs': 'export const readSnapshot = async () => ({ revision: "r1", rows: [], hidden: [], canWrite: false }); export const savePriority = async () => ({});',
    };
    const loader = \`
      let targetUrl, map;
      export function initialize(data) { ({ targetUrl, map } = data); }
      export function resolve(specifier, context, next) {
        if (context.parentURL === targetUrl && Object.hasOwn(map, specifier)) {
          return { url: 'data:text/javascript,' + encodeURIComponent(map[specifier]), shortCircuit: true };
        }
        return next(specifier, context);
      }
    \`;
    register('data:text/javascript,' + encodeURIComponent(loader), { data: { targetUrl: ${JSON.stringify(extensionUrl)}, map: stubs } });
    const { activate } = await import(${JSON.stringify(extensionUrl)});
    const subscriptions = [];
    const context = {
      extensionPath: '/nonexistent-quota-ext',
      subscriptions,
      globalState: { get: () => undefined, update: async () => {} },
    };
    activate(context, {
      platform: { isWindows: false, codexProfiles: () => [], resolveCodexBinary: () => ({ command: 'codex', args: [] }) },
      makeInstaller: () => ({ bridgeStatus: async () => ({}), installBridge: async () => ({}) }),
    });
    let receive;
    const posted = [];
    const panel = {
      onDidReceiveMessage(fn) { receive = fn; return disposable(); },
      async postMessage(msg) { posted.push(msg); },
    };
    await provider.resolveWebviewView({ webview: panel, visible: true, onDidChangeVisibility: disposable, onDidDispose() {} });
    await receive({ type: 'addAccount' });
    nextBrowsers = [];
    await receive({ type: 'addAccount' });
    for (const item of subscriptions) item.dispose();
    const addResults = posted.filter(m => m.type === 'addResult').map(m => m.message);
    console.log(JSON.stringify({ platform: process.platform, discoverCalls, quickPicks, addResults }));
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script]);
  const res = JSON.parse(stdout);
  assert.equal(res.platform, 'darwin');
  assert.equal(res.discoverCalls, 2);
  assert.deepEqual(res.quickPicks, [{ labels: ['Google Chrome'], title: 'Thêm tài khoản · Trình duyệt' }]);
  assert.equal(res.addResults[0], '');
  assert.equal(res.addResults[1], 'Không tìm thấy trình duyệt được hỗ trợ trên máy này.');
  assert.doesNotMatch(res.addResults[1], /Linux/i);
});

function findPosixBin(name) {
  for (const dir of ['/usr/bin', '/bin', ...(process.env.PATH ?? '').split(':')]) {
    if (!dir) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile() && (st.mode & 0o111) !== 0) return full;
    } catch {}
  }
  throw new Error(`Missing required POSIX binary: ${name}`);
}

function runInteractiveScript(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(scriptPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end('\n');
  });
}

test('src/login.sh is executable and handles mkdir lock fallback without flock', { skip: process.platform === 'win32' }, async t => {
  const loginSh = fileURLToPath(new URL('./login.sh', import.meta.url));
  assert.notEqual(statSync(loginSh).mode & 0o111, 0, 'login.sh must have executable bit set');

  const root = await mkdtemp(join(tmpdir(), 'login-sh-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const minimalBin = join(root, 'bin');
  await mkdir(minimalBin, { recursive: true });
  for (const cmd of ['mkdir', 'rm', 'rmdir', 'cat', 'bash', 'env', 'find']) {
    await symlink(findPosixBin(cmd), join(minimalBin, cmd));
  }

  const home = join(root, 'home');
  const localBin = join(home, '.local', 'bin');
  const lockDir = join(home, '.local', 'state', 'agent-bridge', 'quota-panel-login.lock.d');
  const bridgePath = join(localBin, 'codex-bridge');
  const bridgeLog = join(home, 'bridge.log');
  await mkdir(localBin, { recursive: true });

  // 1. Clean execution without flock
  await writeFile(bridgePath, '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> "$HOME/bridge.log"\n');
  await chmod(bridgePath, 0o755);

  const clean = await runInteractiveScript(loginSh, { HOME: home, PATH: minimalBin });
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /Mã thoát của Codex Bridge: 0/);
  assert.equal((await readFile(bridgeLog, 'utf8')).trim(), '--add-account');
  assert.equal(existsSync(lockDir), false, 'lock dir must be cleaned up after exit');

  // 2. Rejects concurrent invocation while lock dir is held by live PID (without flock)
  await rm(bridgeLog, { force: true });
  const readyFile = join(root, 'ready');
  const releaseFile = join(root, 'release');
  await writeFile(bridgePath, [
    '#!/usr/bin/env bash',
    'printf \'%s\\n\' "$*" >> "$HOME/bridge.log"',
    'exec "$NODE_BIN" -e \'const fs=require("node:fs");fs.writeFileSync(process.env.READY_FILE,"1");const d=Date.now()+5000;(function poll(){if(fs.existsSync(process.env.RELEASE_FILE)||Date.now()>d)process.exit(0);setTimeout(poll,20);})();\'',
    '',
  ].join('\n'));
  await chmod(bridgePath, 0o755);

  const firstEnv = { HOME: home, PATH: minimalBin, NODE_BIN: process.execPath, READY_FILE: readyFile, RELEASE_FILE: releaseFile };
  const first = spawn(loginSh, [], { env: firstEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const firstClosed = new Promise((resolve, reject) => {
    let stdout = '';
    first.stdout.setEncoding('utf8');
    first.stdout.on('data', chunk => { stdout += chunk; });
    first.once('error', reject);
    first.once('close', code => resolve({ code, stdout }));
  });
  t.after(() => { try { first.kill(); } catch {} });

  const deadline = Date.now() + 5000;
  while (!existsSync(readyFile) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(existsSync(readyFile), true, 'first login.sh did not reach codex-bridge');
  assert.equal(existsSync(join(lockDir, 'pid')), true, 'live lock pid file must exist');

  const second = await runInteractiveScript(loginSh, { HOME: home, PATH: minimalBin });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /Đang có phiên thêm tài khoản khác/);
  assert.equal((await readFile(bridgeLog, 'utf8')).trim().split('\n').length, 1);

  await writeFile(releaseFile, '1');
  first.stdin.end('\n');
  const firstResult = await firstClosed;
  assert.equal(firstResult.code, 0);
  assert.equal(existsSync(lockDir), false, 'lock dir must be removed after first exits');
  assert.equal(existsSync(`${lockDir}.recover`), false);

  // 3. Recovers stale lock dir left by a dead PID (without flock)
  await rm(bridgeLog, { force: true });
  await writeFile(bridgePath, '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> "$HOME/bridge.log"\n');
  await chmod(bridgePath, 0o755);

  const deadChild = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const deadPid = deadChild.pid;
  await new Promise(resolve => deadChild.once('close', resolve));
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, 'pid'), `${deadPid}\n`);

  const recovered = await runInteractiveScript(loginSh, { HOME: home, PATH: minimalBin });
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.match(recovered.stdout, /Mã thoát của Codex Bridge: 0/);
  assert.equal((await readFile(bridgeLog, 'utf8')).trim(), '--add-account');
  assert.equal(existsSync(lockDir), false, 'recovered lock dir must be cleaned up');
  assert.equal(existsSync(`${lockDir}.recover`), false, 'recover sentinel dir must be cleaned up');

  // 4. Fresh pid-less lock dir is respected (not clobbered), while stale pid-less lock dir & stale .recover recover cleanly
  await rm(bridgeLog, { force: true });
  await mkdir(lockDir, { recursive: true });
  const freshPidless = await runInteractiveScript(loginSh, { HOME: home, PATH: minimalBin });
  assert.equal(freshPidless.code, 0, freshPidless.stderr);
  assert.match(freshPidless.stdout, /Đang có phiên thêm tài khoản khác/);
  assert.equal(existsSync(lockDir), true, 'fresh pid-less lock dir must not be deleted');

  const staleTime = new Date(Date.now() - 5 * 60_000);
  await mkdir(`${lockDir}.recover`, { recursive: true });
  await utimes(`${lockDir}.recover`, staleTime, staleTime);
  await utimes(lockDir, staleTime, staleTime);
  const staleRecovered = await runInteractiveScript(loginSh, { HOME: home, PATH: minimalBin });
  assert.equal(staleRecovered.code, 0, staleRecovered.stderr);
  assert.match(staleRecovered.stdout, /Mã thoát của Codex Bridge: 0/);
  assert.equal((await readFile(bridgeLog, 'utf8')).trim(), '--add-account');
  assert.equal(existsSync(lockDir), false, 'stale pid-less lock dir must be cleaned up');
  assert.equal(existsSync(`${lockDir}.recover`), false, 'stale recover sentinel must be cleaned up');

  // 5. Signals (SIGTERM/SIGINT/SIGHUP) terminate cleanly at read prompt and during codex-bridge without leaking lock dirs
  for (const [sigName, expectedCode] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
    const ptyAtRead = await exec('python3', ['-c', `
import os, pty, select, signal, subprocess, time
master, slave = pty.openpty()
proc = subprocess.Popen(
    [${JSON.stringify(loginSh)}],
    stdin=slave, stdout=slave, stderr=slave,
    env={"HOME": ${JSON.stringify(home)}, "PATH": ${JSON.stringify(minimalBin)}},
    start_new_session=True,
)
os.close(slave)
buf = b""
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline and b"Enter" not in buf:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try: buf += os.read(master, 4096)
        except OSError: break
os.killpg(proc.pid, getattr(signal, ${JSON.stringify(sigName)}))
rc = proc.wait(timeout=3.0)
os.close(master)
print(rc)
`]);
    assert.equal(Number(ptyAtRead.stdout.trim()), expectedCode, `expected ${sigName} at read prompt to exit ${expectedCode}`);
    assert.equal(existsSync(lockDir), false);
    assert.equal(existsSync(`${lockDir}.recover`), false);
  }

  // Signal (SIGHUP / SIGINT) mid-codex-bridge must clean up lockDir and exit without falling through to read
  const midReady = join(root, 'mid-ready');
  await writeFile(bridgePath, [
    '#!/usr/bin/env bash',
    'exec "$NODE_BIN" -e \'const fs=require("node:fs");fs.writeFileSync(process.env.READY_FILE,"1");setTimeout(()=>process.exit(0),5000);\'',
    '',
  ].join('\n'));
  await chmod(bridgePath, 0o755);

  for (const [sigName, expectedCode] of [['SIGHUP', 129], ['SIGINT', 130]]) {
    await rm(midReady, { force: true });
    const ptyMid = await exec('python3', ['-c', `
import os, pty, signal, subprocess, time
master, slave = pty.openpty()
proc = subprocess.Popen(
    [${JSON.stringify(loginSh)}],
    stdin=slave, stdout=slave, stderr=slave,
    env={
        "HOME": ${JSON.stringify(home)},
        "PATH": ${JSON.stringify(minimalBin)},
        "NODE_BIN": ${JSON.stringify(process.execPath)},
        "READY_FILE": ${JSON.stringify(midReady)},
    },
    start_new_session=True,
)
os.close(slave)
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline and not os.path.exists(${JSON.stringify(midReady)}):
    time.sleep(0.02)
os.killpg(proc.pid, getattr(signal, ${JSON.stringify(sigName)}))
rc = proc.wait(timeout=3.0)
os.close(master)
print(rc)
`]);
    assert.equal(Number(ptyMid.stdout.trim()), expectedCode, `expected ${sigName} mid-bridge to exit ${expectedCode}`);
    assert.equal(existsSync(lockDir), false, `${sigName} mid-bridge leaked lockDir`);
    assert.equal(existsSync(`${lockDir}.recover`), false, `${sigName} mid-bridge leaked lockDir.recover`);
  }
});

test('createBrowserLogin uses per-PID url.tmp.$$ and concurrent open-browser calls leave no temp files', { skip: process.platform === 'win32' }, async t => {
  const src = await readFile(new URL('./browser-login.mjs', import.meta.url), 'utf8');
  assert.match(src, /url\.tmp\.\$\$/);
  assert.doesNotMatch(src, /url\.tmp(?:"|'|\s|$)/);

  const login = await createBrowserLogin('/mock/codex-bridge', null, () => {});
  t.after(() => login.dispose());
  const launcherSrc = await readFile(login.options.env.BROWSER, 'utf8');
  assert.match(launcherSrc, /url\.tmp\.\$\$/);
  assert.match(login.options.shellArgs[1], /url\.tmp\.\$\$/);

  const urls = Array.from({ length: 8 }, (_, i) => `https://auth.openai.com/oauth/authorize?client_id=test&state=run-${i}`);
  await Promise.all(urls.map(url => exec(login.options.env.BROWSER, [url], { env: login.options.env })));

  const dir = login.options.env.QUOTA_BROWSER_DIR;
  const finalUrl = await readFile(join(dir, 'url'), 'utf8');
  assert.ok(urls.includes(finalUrl), `expected valid captured URL, got: ${finalUrl}`);
  const leftovers = (await readdir(dir)).filter(name => name.startsWith('url.tmp'));
  assert.deepEqual(leftovers, []);
});

test('rule.mjs rename_exclusive passes follow_symlinks=False and falls back on EINVAL and EOPNOTSUPP', { skip: process.platform === 'win32' }, async t => {
  const ruleSrc = await readFile(new URL('./rule.mjs', import.meta.url), 'utf8');
  assert.match(ruleSrc, /os\.link\([^)]*follow_symlinks=False/);
  const match = ruleSrc.match(/const worker = String\.raw`([\s\S]*?)`;/);
  assert.ok(match, 'worker script present');

  const workDir = await mkdtemp(join(tmpdir(), 'rule-fallback-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const helperPy = match[1].split('try:\n    print(')[0] + `
recorded_follow = []
real_link = os.link
def tracked_link(*args, **kwargs):
    recorded_follow.append(kwargs.get("follow_symlinks"))
    return real_link(*args, **kwargs)
os.link = tracked_link

work_dir = ${JSON.stringify(workDir)}
results = {}
for label, fail_code in [("EINVAL", errno.EINVAL), ("EOPNOTSUPP", errno.EOPNOTSUPP)]:
    class FakeLib:
        def renameat2(self, *_args):
            ctypes.set_errno(fail_code)
            return -1
    ctypes.CDLL = lambda *_a, **_kw: FakeLib()
    sys.platform = "linux"
    d = os.open(work_dir, os.O_RDONLY | os.O_DIRECTORY)
    try:
        src = f"src-{label}"
        dst = f"dst-{label}"
        dup = f"dup-{label}"
        with open(os.path.join(work_dir, src), "w") as f: f.write(label)
        rename_exclusive(d, src, d, dst)
        with open(os.path.join(work_dir, dup), "w") as f: f.write("dup")
        conflict = None
        try:
            rename_exclusive(d, dup, d, dst)
        except ValueError as e:
            conflict = str(e)
        results[label] = {
            "moved": os.path.exists(os.path.join(work_dir, dst)),
            "unlinked": not os.path.exists(os.path.join(work_dir, src)),
            "conflict": conflict,
        }
    finally:
        os.close(d)

print(json.dumps({"results": results, "follow_symlinks": recorded_follow}))
`;
  const { stdout } = await exec('python3', ['-B', '-c', helperPy]);
  assert.deepEqual(JSON.parse(stdout), {
    results: {
      EINVAL: { moved: true, unlinked: true, conflict: 'Rule conflict' },
      EOPNOTSUPP: { moved: true, unlinked: true, conflict: 'Rule conflict' },
    },
    follow_symlinks: [false, false, false, false],
  });
});

test('platform & platform-paths skip directory codex, ignore relative PATH, reject file dirs, and normalize DARWIN shortcut', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'platform-edge-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dirWithCodexDir = join(root, 'fake-bin');
  const dirWithRealCodex = join(root, 'real-bin');
  await mkdir(join(dirWithCodexDir, 'codex'), { recursive: true });
  await mkdir(dirWithRealCodex, { recursive: true });
  const realCodex = join(dirWithRealCodex, 'codex');
  await writeFile(realCodex, '#!/bin/sh\nexit 0\n');
  await chmod(realCodex, 0o755);

  const platOnlyDir = createPlatform({
    platform: 'linux', homeDir: () => join(root, 'nohome'), env: { PATH: dirWithCodexDir },
  });
  assert.equal(platOnlyDir.resolveCodexBinary().command, 'codex');

  const platSkipDir = createPlatform({
    platform: 'linux', homeDir: () => join(root, 'nohome'), env: { PATH: `${dirWithCodexDir}:${dirWithRealCodex}` },
  });
  assert.equal(platSkipDir.resolveCodexBinary().command, realCodex);

  const directPosix = resolvePosixCodexBinary({
    platform: 'linux', home: join(root, 'nohome'), env: { PATH: `${dirWithCodexDir}:${dirWithRealCodex}` },
  });
  assert.equal(directPosix.command, realCodex);

  // Relative '.' entries in PATH must never resolve ./codex
  const checked = [];
  const relRes = resolvePosixCodexBinary({
    platform: 'linux',
    home: '/mock-home',
    env: { PATH: '.:./relbin:/usr/bin' },
    filesystem: { existsSync: () => false, readdirSync: () => [] },
    executable: file => {
      checked.push(file);
      return file === 'codex' || file === 'relbin/codex' || file === '/usr/bin/codex';
    },
  });
  assert.equal(relRes.command, '/usr/bin/codex');
  assert.ok(!checked.includes('codex'), 'must not probe relative ./codex');
  assert.ok(!checked.includes('relbin/codex'), 'must not probe relative relbin/codex');

  // Regular file must be rejected by dirExists() via augmentPosixPath() when statSync is provided
  const mockHome = '/mock-file-dir';
  const fileAtLocalBin = posix.join(mockHome, '.local/bin');
  const realLocalDir = '/usr/local/bin';
  const augmented = augmentPosixPath(
    { PATH: '/usr/bin' },
    {
      platform: 'linux',
      home: mockHome,
      filesystem: {
        existsSync: p => p === fileAtLocalBin || p === realLocalDir,
        statSync: p => {
          if (p === fileAtLocalBin) return { isDirectory: () => false };
          if (p === realLocalDir) return { isDirectory: () => true };
          throw new Error('ENOENT');
        },
        readdirSync: () => [],
      },
    },
  );
  assert.deepEqual(augmented.split(':'), ['/usr/bin', realLocalDir]);

  assert.equal(incognitoShortcut('DARWIN'), 'Cmd+Shift+N');
  assert.equal(incognitoShortcut(' Darwin '), 'Cmd+Shift+N');
});
