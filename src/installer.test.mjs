import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createBridgeInstaller } from './installer.mjs';

async function fixture(t, confirm = async () => true) {
  const temp = await mkdtemp(join(tmpdir(), 'quota-installer-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const extensionPath = join(temp, 'extension');
  const home = join(temp, 'home');
  const packageDir = join(extensionPath, 'resources', 'worker-orchestrator');
  const bridge = join(home, '.local', 'bin', 'worker-bridge');
  const installer = join(packageDir, 'install.sh');
  const manifest = join(packageDir, 'manifest.json');
  await mkdir(packageDir, { recursive: true });
  await mkdir(dirname(bridge), { recursive: true });
  return { ...createBridgeInstaller({ extensionPath, home, confirm }), temp, home, packageDir, bridge, installer, manifest };
}

async function script(path, body) {
  const text = '#!/bin/sh\nset -eu\n' + body + '\n';
  await writeFile(path, text, { mode: 0o755 });
  return createHash('sha256').update(text).digest('hex');
}

function manifest(path, sha256) {
  return writeFile(path, JSON.stringify({ sha256 }));
}

test('bridgeStatus reports a missing bridge', async t => {
  const host = await fixture(t);
  assert.deepEqual(await host.bridgeStatus(), { installed: false, reason: 'missing', canInstall: true });
});

test('bridgeStatus checks executability and runs only --status in an isolated HOME', { skip: process.platform === 'win32' }, async t => {
  const host = await fixture(t);
  await writeFile(host.bridge, '', { mode: 0o644 });
  assert.deepEqual(await host.bridgeStatus(), { installed: false, reason: 'not-executable', canInstall: true });
  await rm(host.bridge);
  await script(host.bridge, 'test "$#" -eq 1 && test "$1" = --status && test "$PWD" = "$HOME" && touch "$HOME/probe"');
  assert.deepEqual(await host.bridgeStatus(), { installed: true, canInstall: true });
  await assert.rejects(access(join(host.home, 'probe')), { code: 'ENOENT' });
});

test('installBridge requires explicit confirmation before touching the package', async t => {
  const host = await fixture(t, async () => undefined);
  assert.deepEqual(await host.installBridge(), { exitCode: null, reason: 'cancelled' });
});

test('installBridge rejects an installer symlink outside the extension even with a matching hash', async t => {
  const host = await fixture(t);
  const outside = join(host.temp, 'outside.sh');
  await manifest(host.manifest, await script(outside, 'exit 0'));
  await symlink(outside, host.installer);
  assert.deepEqual(await host.installBridge(), { exitCode: null, reason: 'outside-package' });
});

test('installBridge rejects a mismatched hash', async t => {
  const host = await fixture(t);
  await script(host.installer, 'exit 0');
  await manifest(host.manifest, '0'.repeat(64));
  assert.deepEqual(await host.installBridge(), { exitCode: null, reason: 'hash-mismatch' });
});

test('installBridge uses fixed arguments, returns counts only and refreshes bridge status', { skip: process.platform === 'win32' }, async t => {
  const host = await fixture(t);
  await manifest(host.manifest, await script(host.installer, [
    'test "$#" -eq 1 && test "$1" = --no-global && test "$PWD" = "${0%/*}" || exit 42',
    'printf \'#!/bin/sh\\nexit 0\\n\' > "$HOME/.local/bin/worker-bridge"',
    'chmod +x "$HOME/.local/bin/worker-bridge"',
    "printf '%s\\n' 'ignored detail' 'Đã cài 1, bỏ qua 2, sao lưu 3.'",
  ].join('\n')));
  const result = await host.installBridge({ args: ['--force'] });
  assert.equal(result.exitCode, 0);
  assert.equal(result.reason, undefined);
  assert.deepEqual(result.summary, { installed: 1, skipped: 2, backedUp: 3 });
  assert.deepEqual(result.status, { installed: true });
});

test('installBridge stops at the stdout limit and discards raw output', async t => {
  const host = await fixture(t);
  await manifest(host.manifest, await script(host.installer, 'head -c 65537 /dev/zero; sleep 30'));
  assert.deepEqual(await host.installBridge(), {
    exitCode: null,
    reason: 'output-limit',
    summary: null,
    status: { installed: false, reason: 'missing' },
  });
});
