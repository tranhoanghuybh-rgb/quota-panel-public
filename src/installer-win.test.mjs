import { buildWindowsManifest } from './windows-payload.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createBridgeInstaller } from './installer.mjs';
import { createWindowsInstaller } from './windows-installer.mjs';
import { WINDOWS_ALLOWLIST } from './windows-payload.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const summary = { installed: 23, skipped: 0, backedUp: 0 };
const writeJson = (file, data) => writeFile(file, JSON.stringify(data));
const flags = ['-I', '-B', '-X', 'utf8'];

async function fixture(t, { bundled = false } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'quota-installer-win-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const payloadDir = join(temp, 'payload');
  const root = join(temp, 'AgentBridge');
  const active = join(temp, 'active.md');
  const disabled = join(temp, 'disabled.md');
  const systemPython = join(temp, 'python.exe');
  const pythonExe = bundled ? join(payloadDir, 'runtime', 'python.exe') : systemPython;
  const current = join(root, 'current.json');
  const shim = join(root, 'launch.py');
  const env = Object.freeze({ PATH: 'C:\\Existing' });
  await mkdir(payloadDir);
  const files = await Promise.all(WINDOWS_ALLOWLIST.map(async path => {
    const bytes = Buffer.from('# fixture ' + path);
    await writeFile(join(payloadDir, path), bytes);
    return { path, sha256: sha256(bytes), size: bytes.length };
  }));
  let runtime = null;
  if (bundled) {
    await mkdir(join(payloadDir, 'runtime'));
    const assets = {
      'runtime/LICENSE.txt': 'fixture license',
      'runtime/python.exe': 'fixture executable',
      'runtime/python311._pth': 'python311.zip\n.\n#import site\n',
      'runtime/python311.zip': 'fixture zip',
    };
    for (const [path, bytes] of Object.entries(assets)) {
      await writeFile(join(payloadDir, path), bytes);
      files.push({ path, sha256: sha256(bytes), size: Buffer.byteLength(bytes) });
    }
    files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    runtime = { license: 'runtime/LICENSE.txt', sha256: 'a'.repeat(64),
      url: 'https://www.python.org/fixture.zip', version: '3.11.9' };
  }
  const manifest = bundled
    ? { arch: 'x64', files, protocol: 1, runtime, schema: 1, version: '1.2.3' }
    : buildWindowsManifest(payloadDir, { arch: 'x64', version: '1.2.3' });
  await writeJson(join(payloadDir, 'manifest.json'), manifest);
  const digest = sha256(await readFile(join(payloadDir, 'manifest.json')));
  await writeFile(systemPython, 'fixture executable');
  const platform = {
    isWindows: true, pathApi: { join }, agentBridgeRoot: () => root,
    agentBridgeCurrentJson: () => current, agentBridgeLaunchPy: () => shim,
    agentBridgeVersionsDir: () => join(root, 'versions'),
    ruleActivePath: () => active, ruleDisabledPath: () => disabled, safeEnv: () => env,
  };

  async function publish() {
    await mkdir(join(root, 'receipts'), { recursive: true });
    await mkdir(join(root, 'versions'), { recursive: true });
    await cp(payloadDir, join(root, 'versions', digest), { recursive: true });
    const shimText = '# stable fixture shim';
    await writeFile(shim, shimText);
    await writeJson(join(root, 'receipts', digest + '.json'), {
      schema: 1, protocol: 1, digest, version: '1.2.3', previous: null, ruleHash: null,
      files: [
        ...files.map(({ path, sha256 }) => ({ path: 'versions/' + digest + '/' + path, sha256 })),
        { path: 'versions/' + digest + '/manifest.json', sha256: digest },
        { path: 'launch.py', sha256: sha256(shimText) },
      ],
    });
    await writeJson(current, { schema: 1, digest });
  }

  const calls = [];
  function spawnFn(file, args, options) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => child.emit('close', null);
    calls.push({ file, args, options, complete(output, code = 0) {
      child.stdout.end(output);
      child.emit('close', code);
    } });
    return child;
  }
  return { options: { platform, payloadDir, expectedDigest: digest, expectedArch: 'x64',
    pythonExe: systemPython, spawnFn }, calls, pythonExe, publish, active, disabled, shim, env };
}

async function awaitCall(calls, count) {
  for (let attempt = 0; attempt < 200 && calls.length < count; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(calls.length, count);
  return calls[count - 1];
}

test('Windows adapter moves from absent through installing to ready and guards double-clicks', async t => {
  const { options, calls, pythonExe, publish, env, active, disabled } = await fixture(t);
  const installer = createBridgeInstaller({ ...options, confirm: async () => true });
  assert.equal((await installer.bridgeStatus()).state, 'absent');
  await writeFile(disabled, 'custom parked rule');
  const pending = installer.installBridge();
  assert.equal((await installer.bridgeStatus()).state, 'installing');
  assert.deepEqual(await installer.installBridge(), { exitCode: null, reason: 'busy' });
  const probe = await awaitCall(calls, 1);
  assert.equal(probe.file, pythonExe);
  assert.deepEqual(probe.args.slice(0, 5), [...flags, '-c']);
  probe.complete('quota-panel-python-ok\n');
  const setup = await awaitCall(calls, 2);
  assert.deepEqual(setup.args, [...flags, join(options.payloadDir, 'setup.py'), 'install']);
  assert.equal(setup.options.shell, false);
  assert.equal(setup.options.env.PATH, env.PATH);
  await publish();
  setup.complete(JSON.stringify({ exitCode: 0, reason: null, summary }));
  const result = await pending;
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.summary, summary);
  assert.match(result.message, /Đã cài 23/);
  assert.deepEqual(result.status, await installer.bridgeStatus());
  assert.equal(result.status.state, 'ready');
  assert.equal(result.status.version, '1.2.3');
  assert.equal(await readFile(disabled, 'utf8'), 'custom parked rule');
  await assert.rejects(readFile(active), { code: 'ENOENT' });
});

test('Windows rejects tampered payload before launching Python', async t => {
  const { options, calls } = await fixture(t);
  await writeFile(join(options.payloadDir, 'setup.py'), 'changed fixture');
  const result = await createWindowsInstaller(options).install();
  assert.equal(result.reason, 'INTEGRITY');
  assert.equal(result.exitCode, null);
  assert.deepEqual(calls, []);
});

test('Windows reports PYTHON_MISSING and releases the guard', async t => {
  const { options, calls } = await fixture(t);
  await rm(options.pythonExe);
  const installer = createWindowsInstaller(options);
  const result = await installer.install();
  assert.equal(result.reason, 'PYTHON_MISSING');
  assert.match(result.message, /Cần Python 3\.11/);
  assert.equal((await installer.status()).state, 'absent');
  assert.deepEqual(calls, []);
});

test('Windows uses verified bundled Python before a supplied system executable', async t => {
  const { options, calls, pythonExe, publish } = await fixture(t, { bundled: true });
  const pending = createWindowsInstaller(options).install();
  const probe = await awaitCall(calls, 1);
  assert.equal(probe.file, pythonExe);
  probe.complete('quota-panel-python-ok');
  const setup = await awaitCall(calls, 2);
  assert.equal(setup.file, pythonExe);
  await publish();
  setup.complete(JSON.stringify({ exitCode: 0, summary }));
  assert.equal((await pending).status.state, 'ready');
});

test('Windows detects a changed shim and conflicting rules without starting setup', async t => {
  const { options, calls, publish, active, disabled, shim } = await fixture(t);
  const installer = createWindowsInstaller(options);
  await publish();
  await writeFile(shim, 'tampered fixture shim');
  assert.equal((await installer.status()).state, 'damaged');
  await Promise.all([writeFile(active, 'active'), writeFile(disabled, 'disabled')]);
  assert.equal((await installer.status()).state, 'conflict');
  assert.equal((await installer.install()).reason, 'CONFLICT');
  assert.deepEqual(calls, []);
});

test('Linux and macOS advertise bridge installation and preserve cancellation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'quota-installer-linux-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const options = { home, confirm: async () => false };
  for (const platform of ['linux', 'darwin', ...(process.platform === 'win32' ? [] : [undefined])]) {
    const installer = createBridgeInstaller({ ...options, platform });
    assert.deepEqual(await installer.bridgeStatus(), { installed: false, canInstall: true, reason: 'missing' });
    assert.deepEqual(await installer.installBridge(), { exitCode: null, reason: 'cancelled' });
  }
});

test('Windows uses the default package digest and rejects explicit canonical digest overrides', async t => {
  const { options, calls, publish } = await fixture(t);
  const manifestPath = join(options.payloadDir, 'manifest.json');
  const bytes = await readFile(manifestPath);
  const { digest } = JSON.parse(bytes);
  const key = '__WINDOWS_PAYLOAD_DIGEST__';
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete globalThis[key];
  });
  globalThis[key] = options.expectedDigest;

  const override = createWindowsInstaller({ ...options, expectedDigest: digest });
  assert.equal((await override.install()).reason, 'INTEGRITY');
  const installer = createWindowsInstaller({ ...options, expectedDigest: undefined });
  await writeFile(manifestPath, Buffer.concat([bytes, Buffer.from(' ')]));
  assert.equal((await installer.install()).reason, 'INTEGRITY');
  assert.deepEqual(calls, []);

  await writeFile(manifestPath, bytes);
  const pending = installer.install();
  (await awaitCall(calls, 1)).complete('quota-panel-python-ok');
  await publish();
  (await awaitCall(calls, 2)).complete(JSON.stringify({ exitCode: 0, summary }));
  assert.equal((await pending).exitCode, 0);
});
