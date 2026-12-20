import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { readRule, saveRule, setRuleEnabled } from './rule.mjs';

const missing = {
  state: 'missing',
  revision: '4f6a0e21dfe73e61c9dd038ab6ffbfc0ba59c9fef5831f19d06bbe8c457deccf',
  text: null,
};

test('Windows rule read, save, disable and enable use the RPC contract', async t => {
  const enabled = { state: 'enabled', revision: 'a'.repeat(64), text: '# Rule' };
  const disabled = { ...enabled, state: 'disabled', revision: 'b'.repeat(64) };
  const replies = [missing, enabled, disabled, enabled];
  const call = t.mock.fn(async () => ({ ...replies.shift(), extra: true }));
  const options = { platform: 'win32', workerClient: { call } };

  assert.deepEqual(await readRule(options), missing);
  assert.deepEqual(await saveRule(missing.revision, enabled.text, options), enabled);
  assert.deepEqual(await setRuleEnabled(enabled.revision, false, options), disabled);
  assert.deepEqual(await setRuleEnabled(disabled.revision, true, options), enabled);
  assert.deepEqual(call.mock.calls.map(({ arguments: args }) => args), [
    ['rule.read', {}],
    ['rule.save', { revision: missing.revision, text: enabled.text }],
    ['rule.enable', { revision: enabled.revision, enabled: false }],
    ['rule.enable', { revision: disabled.revision, enabled: true }],
  ]);
});

test('Windows rule conflicts match the POSIX mutation error', async () => {
  const options = code => ({
    platform: 'win32',
    workerClient: { async call() { throw Object.assign(new Error('Dữ liệu đã thay đổi.'), { code }); } },
  });
  await assert.rejects(saveRule(missing.revision, 'Rule', options('CONFLICT')), /^Error: Rule conflict$/);
  await assert.rejects(setRuleEnabled(missing.revision, true, options('REVISION_MISMATCH')), /^Error: Rule conflict$/);
  const conflict = { state: 'conflict', revision: 'c'.repeat(64), text: null };
  assert.deepEqual(await readRule({
    platform: 'win32',
    workerClient: { async call() { return conflict; } },
  }), conflict);
});

test('Windows operations report an unavailable orchestrator', async () => {
  const options = { platform: 'win32' };
  const expected = { code: 'ORCHESTRATOR_UNAVAILABLE', message: 'ORCHESTRATOR_UNAVAILABLE' };
  await assert.rejects(readRule(options), expected);
  await assert.rejects(saveRule(missing.revision, 'Rule', options), expected);
  await assert.rejects(setRuleEnabled(missing.revision, false, options), expected);
  await assert.rejects(readRule({
    ...options,
    workerClient: { async call() { throw Object.assign(new Error(), { code: 'RPC_SPAWN_ERROR' }); } },
  }), expected);
});

test('Linux keeps the legacy missing-rule response and revision', { skip: process.platform !== 'linux' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'rule-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const moduleUrl = new URL('./rule.mjs', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--input-type=module', '-e',
    `import { readRule } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await readRule()));`,
  ], { env: { ...process.env, HOME: home } });
  assert.deepEqual(JSON.parse(stdout), missing);
});
