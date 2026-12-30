import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { readUsage } from './cline.mjs';
import { createBalanceReader, readDirectBalance } from './deepseek.mjs';
import { registryRequest, savePool, validatePool } from './pools.mjs';
import { probeApiConnection } from './providers/models.mjs';
import { createWindowsInstaller } from './windows-installer.mjs';
import { buildWindowsManifest, WINDOWS_ALLOWLIST } from './windows-payload.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const writeJson = (file, data) => writeFile(file, JSON.stringify(data));
const PY_FLAGS = ['-I', '-B', '-X', 'utf8'];

test('cline.mjs skips broken symlinks in sessions while preserving root ENOENT rejection', async t => {
  const sessions = await mkdtemp(join(tmpdir(), 'quota-wave2-cline-'));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  await mkdir(join(sessions, 's1'));
  await writeFile(join(sessions, 's1', 'valid.messages.json'), JSON.stringify([
    { id: 'm1', ts: Date.now(), modelInfo: { provider: 'deepseek', id: 'deepseek-chat' }, metrics: { inputTokens: 100, outputTokens: 20 } },
  ]));
  await symlink(join(sessions, 's1', 'missing-target.json'), join(sessions, 's1', 'broken.messages.json'));

  const { total } = await readUsage({}, sessions);
  assert.equal(total.inputTokens, 100);
  assert.equal(total.outputTokens, 20);

  await rm(sessions, { recursive: true, force: true });
  await assert.rejects(readUsage({}, sessions), { code: 'ENOENT' });
});

test('cline.mjs falls back across providers for openai and openai-compatible pricing', async t => {
  const sessions = await mkdtemp(join(tmpdir(), 'quota-wave2-cline-price-'));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  const { pricesUsdPerMillion } = JSON.parse(await readFile(new URL('../quota.config.json', import.meta.url), 'utf8'));
  await mkdir(join(sessions, 's1'));
  const now = Date.now();
  await writeFile(join(sessions, 's1', 'main.messages.json'), JSON.stringify([
    {
      id: 'chat-1',
      ts: now,
      modelInfo: { provider: 'openai', id: 'deepseek-chat' },
      metrics: { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 1_000_000 },
    },
    {
      id: 'reasoner-1',
      ts: now,
      modelInfo: { provider: 'openai-compatible', id: 'deepseek-reasoner' },
      metrics: { inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 1_000_000 },
    },
  ]));

  const { total, today } = await readUsage(pricesUsdPerMillion, sessions, now);
  assert.equal(total.unpriced, false);
  assert.equal(today.unpriced, false);
  // deepseek-chat: 0.27 + 1.10 = 1.37; deepseek-reasoner: 0.55 + 2.19 = 2.74 -> total 4.11
  assert.ok(Math.abs(total.estimatedUsd - 4.11) < 1e-9, `expected 4.11, got ${total.estimatedUsd}`);
});

test('deepseek.mjs caps Retry-After at 24 hours (86_400_000 ms)', async () => {
  const now = () => Date.UTC(2026, 0, 1);
  const resNumeric = await readDirectBalance({
    getSecret: async () => 'sk-test-valid-key',
    now,
    fetchImpl: async () => ({
      status: 429,
      headers: new Headers({ 'Retry-After': '999999999999' }),
      body: { cancel: async () => {} },
    }),
  });
  assert.equal(resNumeric.state, 'limited');
  assert.equal(resNumeric.retryAfterMs, 86_400_000);

  const resDate = await readDirectBalance({
    getSecret: async () => 'sk-test-valid-key',
    now,
    fetchImpl: async () => ({
      status: 429,
      headers: new Headers({ 'Retry-After': 'Wed, 01 Jan 2031 00:00:00 GMT' }),
      body: { cancel: async () => {} },
    }),
  });
  assert.equal(resDate.state, 'limited');
  assert.equal(resDate.retryAfterMs, 86_400_000);

  // Also verify createBalanceReader enforces the 24h cap on bridge retryAfterMs
  let time = Date.UTC(2026, 0, 1);
  let calls = 0;
  const reader = createBalanceReader({
    now: () => time,
    random: () => 0,
    bridge: async () => {
      calls += 1;
      if (calls === 1) return { state: 'limited', retryAfterMs: 999_999_999_999 };
      return {
        state: 'ok',
        asOf: new Date(time).toISOString(),
        isAvailable: true,
        balances: [],
      };
    },
  });
  const rev = 'a'.repeat(64);
  assert.equal((await reader.readAccountBalance('deepseek-official', rev)).state, 'limited');
  time += 86_400_000 - 1;
  assert.equal((await reader.readAccountBalance('deepseek-official', rev)).state, 'limited');
  assert.equal(calls, 1);
  time += 1;
  assert.equal((await reader.readAccountBalance('deepseek-official', rev)).state, 'ok');
  assert.equal(calls, 2);
});

test('deepseek.mjs rejects malformed API keys as auth before calling fetch', async () => {
  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called');
  };
  for (const badKey of ['sk-bad\r\nX-Inject: 1', 'sk-bad\nkey', 'sk-bad\x00key', 'sk-bad\x7fkey', 'sk-tést-nonascii']) {
    const res = await readDirectBalance({ getSecret: async () => badKey, fetchImpl });
    assert.equal(res.state, 'auth', `expected auth for ${JSON.stringify(badKey)}`);
  }
  assert.equal(fetchCalled, false);
});

test('probeApiConnection rejects HTTP 200 JSON responses containing truthy error field', async () => {
  for (const bodyText of [
    JSON.stringify({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }),
    JSON.stringify({ error: 'unauthorized', data: [] }),
  ]) {
    const result = await probeApiConnection({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-valid-123456',
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => bodyText,
      }),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.models, []);
    assert.ok(result.error?.code);
  }
});

test('pools.mjs Windows schema allows null fields and embedded Python guards os.getxattr', async () => {
  const calls = [];
  const workerClient = {
    call: async (action, args) => {
      calls.push({ action, args });
      return { ok: true };
    },
  };
  const poolWithNulls = {
    version: 1,
    id: 'deepseek-official',
    name: 'DeepSeek Official',
    engine: 'openai-compatible',
    provider: 'deepseek',
    model: null,
    base_url: null,
    key_env: null,
    max_parallel: 1,
    enabled: false,
  };
  await validatePool(poolWithNulls, { platform: 'win32', workerClient });
  await savePool('a'.repeat(64), poolWithNulls, { create: true, platform: 'win32', workerClient });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].action, 'pools.validate');
  assert.equal(calls[0].args.pool.key_env, null);
  assert.equal(calls[1].action, 'pools.save');
  assert.equal(calls[1].args.pool.model, null);

  await assert.rejects(
    registryRequest({ action: 'validate', pool: { ...poolWithNulls, nested: { bad: 1 } } }, { platform: 'win32', workerClient }),
    /Invalid pool schema/,
  );

  const source = await readFile(new URL('./pools.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('hasattr(os, "getxattr")'));
});

async function makeWinFixture(t, { bundled = false, expectedArch = 'arm64' } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'quota-wave2-win-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const payloadDir = join(temp, 'payload');
  const root = join(temp, 'AgentBridge');
  const systemPython = join(temp, 'python.exe');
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
    runtime = {
      license: 'runtime/LICENSE.txt',
      sha256: 'a'.repeat(64),
      url: 'https://www.python.org/fixture.zip',
      version: '3.11.9',
    };
  }
  const manifest = bundled
    ? { arch: 'x64', files, protocol: 1, runtime, schema: 1, version: '1.2.3' }
    : buildWindowsManifest(payloadDir, { arch: 'x64', version: '1.2.3' });
  await writeJson(join(payloadDir, 'manifest.json'), manifest);
  const digest = sha256(await readFile(join(payloadDir, 'manifest.json')));
  await writeFile(systemPython, 'fixture executable');
  const platform = {
    isWindows: true,
    pathApi: { join },
    agentBridgeRoot: () => root,
    agentBridgeCurrentJson: () => current,
    agentBridgeLaunchPy: () => shim,
    agentBridgeVersionsDir: () => join(root, 'versions'),
    ruleActivePath: () => join(temp, 'active.md'),
    ruleDisabledPath: () => join(temp, 'disabled.md'),
    safeEnv: () => env,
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
        ...files.map(({ path, sha256: hash }) => ({ path: 'versions/' + digest + '/' + path, sha256: hash })),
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
    calls.push({
      file, args, options,
      complete(output, code = 0) {
        child.stdout.end(output);
        child.emit('close', code);
      },
    });
    return child;
  }

  return {
    options: { platform, payloadDir, expectedDigest: digest, expectedArch, pythonExe: systemPython, spawnFn },
    calls, publish, shim,
  };
}

async function awaitCall(calls, count) {
  for (let i = 0; i < 200 && calls.length < count; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(calls.length, count);
  return calls[count - 1];
}

test('windows-installer.mjs allows ARM64 for pure-Python payload and rejects mismatched bundled runtime', async t => {
  const { options, calls, publish } = await makeWinFixture(t, { bundled: false, expectedArch: 'arm64' });
  const installer = createWindowsInstaller(options);
  assert.equal((await installer.status()).state, 'absent');
  const pending = installer.install();
  const probe = await awaitCall(calls, 1);
  assert.ok(probe.args.some(arg => arg.includes("sysconfig.get_platform() == 'win-arm64'")));
  probe.complete('quota-panel-python-ok\n');
  const setup = await awaitCall(calls, 2);
  assert.deepEqual(setup.args, [...PY_FLAGS, join(options.payloadDir, 'setup.py'), 'install']);
  await publish();
  setup.complete(JSON.stringify({ exitCode: 0, reason: null, summary: { installed: 34, skipped: 0, backedUp: 0 } }));
  const res = await pending;
  assert.equal(res.exitCode, 0);
  assert.equal(res.status.state, 'ready');

  const bundledArm = await makeWinFixture(t, { bundled: true, expectedArch: 'arm64' });
  const rejected = await createWindowsInstaller(bundledArm.options).install();
  assert.equal(rejected.reason, 'UNSUPPORTED');
  assert.deepEqual(bundledArm.calls, []);
});

test('windows-installer.mjs runs setup.py repair when current status is damaged', async t => {
  const { options, calls, publish, shim } = await makeWinFixture(t, { bundled: false, expectedArch: 'x64' });
  const installer = createWindowsInstaller(options);
  await publish();
  await writeFile(shim, '# tampered shim');
  assert.equal((await installer.status()).state, 'damaged');

  const pending = installer.install();
  (await awaitCall(calls, 1)).complete('quota-panel-python-ok\n');
  const setup = await awaitCall(calls, 2);
  assert.deepEqual(setup.args, [...PY_FLAGS, join(options.payloadDir, 'setup.py'), 'repair']);
  await publish();
  setup.complete(JSON.stringify({ exitCode: 0, reason: null, summary: { installed: 1, skipped: 33, backedUp: 0 } }));
  const res = await pending;
  assert.equal(res.exitCode, 0);
  assert.equal(res.status.state, 'ready');
});
