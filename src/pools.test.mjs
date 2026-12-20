import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const deepseek = {
  version: 1, id: 'deepseek-official', name: 'DeepSeek Official',
  engine: 'openai-compatible', provider: 'deepseek', model: null,
  base_url: 'https://api.deepseek.com', key_env: null, max_parallel: 1, enabled: false,
};
const cline = {
  ...deepseek, id: 'cline', name: 'Cline', engine: 'cline', provider: 'cline',
  base_url: null, max_parallel: 64, enabled: true,
};

test('starts with no cards and adds DeepSeek Official only after saving', async t => {
  const { pools, state, readSnapshot, savePool, deletePool } = await registryFixture(t, { clean: true });
  const clean = await readSnapshot();
  assert.deepEqual(clean.rows, []);
  assert.deepEqual(clean.order, []);
  assert.ok(clean.canWrite);

  const saved = await savePool(clean.revision, deepseek, { create: true });
  assert.deepEqual(saved.order, [deepseek.id]);
  assert.equal(saved.rows[0].metricKind, 'deepseekBalance');
  assert.deepEqual(await readSnapshot(), saved);
  const config = join(pools, deepseek.id + '.json');
  const raw = await readFile(config, 'utf8');
  assert.deepEqual(JSON.parse(raw), deepseek);

  const deleted = await deletePool(saved.revision, deepseek.id);
  assert.deepEqual(deleted.rows, []);
  assert.deepEqual(await readSnapshot(), deleted);
  await assert.rejects(readFile(config), { code: 'ENOENT' });
  assert.equal(await readFile(config + '.bak', 'utf8'), raw);

  await writeFile(join(state, 'priority.json'), JSON.stringify({
    version: 1, order: ['codex', 'cline', deepseek.id],
  }), { mode: 0o600 });
  const legacy = await readSnapshot();
  assert.deepEqual(legacy.rows, []);
  assert.deepEqual(legacy.diagnostics, []);
  assert.ok(legacy.canWrite);
});

test('publishes metric kinds and public key_env metadata', async t => {
  const { home, pools, readSnapshot, savePool, validatePool } = await registryFixture(t);
  const codex = join(home, '.codex-acc2');
  const clineProfile = join(home, '.cline-work', 'data');
  await mkdir(codex, { mode: 0o700 });
  await mkdir(clineProfile, { recursive: true, mode: 0o700 });
  for (const file of [join(codex, 'auth.json'), join(clineProfile, 'globalState.json'), join(clineProfile, 'secrets.json')]) {
    await writeFile(file, '{}', { mode: 0o600 });
  }
  await writeFile(join(pools, 'custom.json'), JSON.stringify({ ...deepseek, id: 'custom' }), { mode: 0o600 });
  await writeFile(join(pools, deepseek.id + '.json'), JSON.stringify(deepseek), { mode: 0o600 });
  const snapshot = await readSnapshot();
  assert.ok(snapshot.canWrite);
  assert.deepEqual(Object.fromEntries(snapshot.rows.map(row => [row.id, row.metricKind])), {
    codex2: 'codex', 'cline-profile-work': 'cline', 'deepseek-official': 'deepseekBalance', custom: 'unsupported',
  });
  assert.equal(snapshot.rows.find(row => row.id === 'cline-profile-work').key_env, null);
  for (const row of snapshot.rows) {
    assert.ok(row.key_env === null || /^[A-Z_][A-Z0-9_]*$/.test(row.key_env));
  }
  assert.equal(await validatePool({ ...deepseek, key_env: 'DEEPSEEK_API_KEY' }), true);
  for (const base_url of ['https://api.deepseek.com.evil.example', 'https://api.deepseek.com:444']) {
    const saved = await savePool((await readSnapshot()).revision, { ...deepseek, base_url });
    assert.equal(saved.rows.find(row => row.id === deepseek.id).metricKind, 'unsupported');
    assert.deepEqual(await readSnapshot(), saved);
  }
});

test('validates full pools with the bridge registry schema', async t => {
  const { validatePool } = await registryFixture(t);
  assert.equal(await validatePool(deepseek), true);
  for (const pool of [
    cline,
    { ...deepseek, id: 'codex-acc2' },
    { ...deepseek, id: 'cline-profile-test' },
    { ...cline, id: 'cline1' },
    { ...cline, max_parallel: 65 },
    { ...cline, id: 'codex', name: 'Codex', engine: 'codex', provider: 'codex', max_parallel: 5 },
    { ...deepseek, extra: true },
    { ...deepseek, base_url: 'http://api.deepseek.com' },
  ]) {
    await assert.rejects(validatePool(pool), /Invalid pool or priority schema/);
  }
});

test('rejects stale revisions and duplicate IDs without changing the registry', async t => {
  const { readSnapshot, savePriority, savePool } = await registryFixture(t);
  const before = await savePool((await readSnapshot()).revision, deepseek, { create: true });
  assert.ok(before.canWrite);
  const stale = before.revision === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
  await assert.rejects(savePool(stale, deepseek), /Registry revision conflict/);
  await assert.rejects(savePriority(stale, before.order), /Registry revision conflict/);
  await assert.rejects(savePool(before.revision, deepseek, { create: true }), /Pool ID already exists/);
  await assert.rejects(savePriority(before.revision, []), /every pool ID exactly once/);
  assert.equal((await readSnapshot()).revision, before.revision);
});

async function registryFixture(t, { fakeBalance = false, clean = false } = {}) {
  const realHome = userInfo().homedir;
  const home = await mkdtemp(join(realHome, '.quota-pool-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const pools = join(home, '.config', 'agent-bridge', 'pools.d');
  const state = join(home, '.local', 'state', 'agent-bridge');
  const bin = join(home, '.local', 'bin');
  for (const dir of clean ? [bin] : [pools, state, bin]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await copyFile(new URL('../worker-orchestrator/bin/bridge_pools.py', import.meta.url), join(bin, 'bridge_pools.py'));

  // Keep the host's fixed production home and redirect only the test copy.
  const source = await readFile(new URL('./pools.mjs', import.meta.url), 'utf8');
  const productionHome = 'home = Path(pwd.getpwuid(os.getuid()).pw_dir)';
  assert.ok(source.includes(productionHome));
  const writer = join(home, 'pools.mjs');
  const fixtureSource = source.replace(productionHome, `home = Path(${JSON.stringify(home)})`);
  await writeFile(writer, fakeBalance ? fixtureSource.replace('    action = request["action"]', `
    action = request["action"]
    if action == "balance":
        return request`) : fixtureSource);
  const priorityModule = join(home, 'priority.mjs');
  await copyFile(new URL('./priority.mjs', import.meta.url), priorityModule);
  return {
    home, pools, state,
    ...await import(pathToFileURL(writer).href),
    ...await import(pathToFileURL(priorityModule).href),
  };
}

test('forwards only the registered balance ID and revision', async t => {
  const { registryRequest } = await registryFixture(t, { fakeBalance: true });
  const request = { action: 'balance', id: deepseek.id, revision: '0'.repeat(64) };
  assert.deepEqual(await registryRequest({ ...request, origin: 'https://evil.example' }), request);
  await assert.rejects(registryRequest({ ...request, id: 'custom' }), /Invalid registry request/);
  await assert.rejects(registryRequest({ ...request, revision: 'stale' }), /Invalid registry request/);
});

test('reads legacy snapshot rows and rejects invalid metric kinds and IDs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'quota-snapshot-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const writer = join(home, 'pools.mjs');
  const priority = join(home, 'priority.mjs');
  await writeFile(writer, 'export let snapshot; export function setSnapshot(value) { snapshot = value; } export function registryRequest() { return snapshot; }');
  await copyFile(new URL('./priority.mjs', import.meta.url), priority);
  const { setSnapshot } = await import(pathToFileURL(writer).href);
  const { readSnapshot } = await import(pathToFileURL(priority).href);
  const snapshot = { version: 1, revision: '0'.repeat(64), hidden: [], diagnostics: [], canWrite: true };
  setSnapshot({ ...snapshot, order: ['codex1'], rows: [{ id: 'codex1' }] });
  assert.deepEqual((await readSnapshot()).rows, [{ id: 'codex1', metricKind: 'unsupported' }]);
  for (const row of [
    { id: 'codex1', metricKind: 'invalid' },
    { id: '../outside', metricKind: 'unsupported' },
    { id: 'custom', metricKind: 'deepseekBalance' },
  ]) {
    setSnapshot({ ...snapshot, order: [row.id], rows: [row] });
    assert.equal((await readSnapshot()).canWrite, false);
  }
});

test('backs up deleted API configs and hides built-in cards without deleting their files', async t => {
  const { home, pools, state, deletePool, restoreCard, registryRequest,
    readSnapshot: readRegistry, savePriority: saveFixturePriority } = await registryFixture(t);
  const { chmod, unlink } = await import('node:fs/promises');

  const id = 'user-test-1';
  const custom = JSON.stringify({ ...deepseek, id }, null, 2) + '\n';
  const config = join(pools, id + '.json');
  const templateId = 'deepseek-official';
  const templateConfig = join(pools, templateId + '.json');
  const templateRaw = JSON.stringify(deepseek);
  await writeFile(templateConfig, templateRaw, { mode: 0o600 });
  const other = join(home, 'outside.json');
  for (const name of [config, other]) await writeFile(name, custom, { mode: 0o600 });
  for (const nativeId of ['codex-acc2', 'cline-profile-test']) {
    await writeFile(join(pools, nativeId + '.json'), JSON.stringify({ ...deepseek, id: nativeId }), { mode: 0o600 });
  }
  await symlink(other, join(pools, 'linked.json'));
  const profile = join(home, '.codex');
  const authFile = join(profile, 'auth.json');
  await mkdir(profile, { mode: 0o700 });
  await writeFile(authFile, '{}', { mode: 0o600 });
  const priority = join(state, 'priority.json');
  const order = [id, 'codex1', 'deepseek-official', 'codex-acc2', 'cline-profile-test'];
  const priorityRaw = JSON.stringify({ version: 2, order, hidden: [] }) + '\n';
  await writeFile(priority, priorityRaw, { mode: 0o600 });
  const before = await readRegistry();

  assert.equal(before.rows.find(row => row.id === id).canDelete, true);
  assert.equal(before.rows.find(row => row.id === 'codex1').canDelete, true);
  await assert.rejects(deletePool(before.revision, '../outside'), /Invalid pool ID/);
  await assert.rejects(registryRequest({ action: 'delete', revision: before.revision, id: '../outside' }), /Invalid pool ID/);
  await assert.rejects(deletePool(before.revision, 'linked'), /Unsafe pool target/);
  assert.equal(before.rows.find(row => row.id === 'deepseek-official').canDelete, true);
  for (const nativeId of ['codex', 'cline', 'codex-acc2', 'cline-profile-test']) {
    assert.ok(!before.rows.some(row => row.id === nativeId));
    await assert.rejects(deletePool(before.revision, nativeId), /Pool cannot be deleted/);
  }
  const stale = before.revision === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
  await assert.rejects(deletePool(stale, id), /Registry revision conflict/);
  assert.equal((await readRegistry()).revision, before.revision);

  const secrets = join(home, '.config', 'agent-bridge', 'secrets');
  await mkdir(secrets, { mode: 0o700 });
  const keyFile = join(secrets, id + '.key');
  await writeFile(keyFile, JSON.stringify(['https://api.deepseek.com', 'synthetic-fixture']), { mode: 0o600 });
  const after = await deletePool(before.revision, id);
  await assert.rejects(readFile(keyFile), { code: 'ENOENT' });
  const remaining = order.slice(1);
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(after.order, ['codex1', 'deepseek-official']);
  assert.deepEqual(await readRegistry(), after);
  await assert.rejects(readFile(config), { code: 'ENOENT' });
  assert.equal(await readFile(config + '.bak', 'utf8'), custom);
  assert.equal(await readFile(priority + '.bak', 'utf8'), priorityRaw);
  assert.deepEqual(JSON.parse(await readFile(priority, 'utf8')), { version: 2, order: remaining, hidden: [] });
  assert.equal(await readFile(other, 'utf8'), custom);

  const hidden = await deletePool(after.revision, 'codex1');
  assert.deepEqual(hidden.order, ['deepseek-official']);
  assert.deepEqual(hidden.hidden, ['codex1']);
  assert.deepEqual(await readRegistry(), hidden);
  assert.deepEqual(JSON.parse(await readFile(priority, 'utf8')), {
    version: 2, order: remaining, hidden: ['codex1'],
  });
  assert.equal(await readFile(authFile, 'utf8'), '{}');

  const restored = await restoreCard(hidden.revision, hidden.hidden[0]);
  assert.deepEqual(restored.hidden, []);
  assert.deepEqual(restored.order, after.order);
  assert.deepEqual(await readRegistry(), restored);

  await writeFile(priority, JSON.stringify({ version: 1, order: ['codex', 'cline', templateId] }), { mode: 0o600 });
  const legacy = await readRegistry();
  assert.deepEqual(legacy.order, restored.order);
  await writeFile(priority, JSON.stringify({ version: 2, order: remaining, hidden: [templateId] }), { mode: 0o600 });
  const hiddenTemplate = await readRegistry();
  assert.deepEqual(hiddenTemplate.hidden, [templateId]);
  assert.deepEqual(hiddenTemplate.order, ['codex1']);
  assert.equal(await readFile(templateConfig, 'utf8'), templateRaw);
  const restoredTemplate = await restoreCard(hiddenTemplate.revision, templateId);
  assert.deepEqual(restoredTemplate.hidden, []);
  assert.deepEqual(restoredTemplate.order, legacy.order);
  assert.deepEqual(await readRegistry(), restoredTemplate);

  await chmod(state, 0o500);
  try {
    const readOnly = await readRegistry();
    assert.equal(readOnly.canWrite, false);
    assert.match(readOnly.diagnostics.join(' '), /directory is not writable/);
    await assert.rejects(saveFixturePriority(readOnly.revision, readOnly.order), /directory is not writable/);
  } finally {
    await chmod(state, 0o700);
  }

  const invalid = '{invalid';
  await writeFile(priority, invalid);
  const broken = await readRegistry();
  assert.equal(broken.canWrite, false);
  assert.match(broken.diagnostics.join(' '), /priority\.json is invalid/);
  const backupPath = priority + '.bak';
  const backup = await readFile(backupPath, 'utf8');
  await assert.rejects(saveFixturePriority(broken.revision, broken.order), /priority\.json is invalid/);
  assert.equal(await readFile(priority, 'utf8'), invalid);
  assert.equal(await readFile(backupPath, 'utf8'), backup);

  await unlink(backupPath);
  await assert.rejects(saveFixturePriority(broken.revision, broken.order), /priority\.json is invalid/);
  assert.equal(await readFile(priority, 'utf8'), invalid);
  assert.equal(await readFile(backupPath, 'utf8'), invalid);
});
