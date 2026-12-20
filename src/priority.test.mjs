import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { movePool, validateOrder } from './priority.mjs';

test('validates and reorders a temporary registry without persisting changes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'quota-priority-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fakePools = join(home, 'pools.mjs');
  await (await import('node:fs/promises')).writeFile(fakePools, `export async function registryRequest() { return ${JSON.stringify({ version: 1, revision: 'a'.repeat(64), order: ['alpha', 'beta'], rows: [{ id: 'alpha' }, { id: 'beta' }], hidden: [], diagnostics: [], canWrite: true })}; }`);
  const source = (await readFile(new URL('./priority.mjs', import.meta.url), 'utf8')).replace("'./pools.mjs'", JSON.stringify(fakePools));
  const priorityFile = join(home, 'priority.mjs');
  await (await import('node:fs/promises')).writeFile(priorityFile, source);
  const priorityModule = await import(`${new URL(`file://${priorityFile}`).href}?fixture`);
  const priority = join(home, 'priority.json');
  const snapshot = await priorityModule.readSnapshot();
  assert.equal(snapshot.canWrite, true, snapshot.diagnostics.join('\n'));
  assert.equal(snapshot.version, 1);
  assert.ok(snapshot.revision);

  const { order, rows } = snapshot;
  const ids = rows.map(row => row.id);
  assert.ok(order.length >= 2);
  assert.deepEqual(validateOrder(order, ids), order);

  const first = order[0];
  const last = order.length - 1;
  const moved = movePool(order, first, last);
  assert.deepEqual(moved, [...order.slice(1), first]);
  assert.deepEqual(movePool(moved, first, 0), order);

  let reversed = order;
  for (const id of order) reversed = movePool(reversed, id, 0);
  assert.deepEqual(reversed, [...order].reverse());
  let restored = reversed;
  for (const [index, id] of order.entries()) restored = movePool(restored, id, index);
  assert.deepEqual(restored, order);

  const unknown = order.join(':');
  assert.throws(() => validateOrder([first, ...order.slice(0, -1)], ids));
  assert.throws(() => validateOrder(order.slice(1), ids));
  assert.throws(() => validateOrder([unknown, ...order.slice(1)], ids));
  assert.throws(() => movePool(order, unknown, 0));
  assert.throws(() => movePool(order, first, order.length));
  assert.deepEqual(order, snapshot.order);

  const current = await priorityModule.readSnapshot();
  assert.equal(current.revision, snapshot.revision);
  assert.deepEqual(current.order, order);
  await assert.rejects(readFile(priority), { code: 'ENOENT' });
});
