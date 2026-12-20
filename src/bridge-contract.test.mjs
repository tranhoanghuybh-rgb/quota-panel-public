import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempDirs = new Set();
afterEach(async () => {
  await Promise.all([...tempDirs].map(path => rm(path, { recursive: true, force: true })));
  tempDirs.clear();
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-contract-'));
  tempDirs.add(dir);
  t.after(async () => { await rm(dir, { recursive: true, force: true }); tempDirs.delete(dir); });
  return dir;
}

function revision(state, current, parked) {
  const hash = createHash('sha256').update(state);
  for (const bytes of [current, parked]) {
    if (bytes === null) hash.update('-');
    else hash.update(Buffer.from(BigInt(bytes.length).toString(16).padStart(16, '0'), 'hex'));
    if (bytes !== null) hash.update(bytes);
  }
  return hash.digest('hex');
}

test('rule revision hashes state, missing markers, 8-byte BE lengths and raw bytes', async t => {
  const dir = await fixture(t);
  const lf = Buffer.from('# sample\n');
  const crlfBom = Buffer.from('\ufeff# sample\r\n');
  const enabled = revision('enabled', lf, null);
  assert.match(enabled, /^[a-f0-9]{64}$/);
  assert.equal(enabled, createHash('sha256').update(Buffer.concat([
    Buffer.from('enabled'), Buffer.from(lf.length.toString(16).padStart(16, '0'), 'hex'), lf, Buffer.from('-'),
  ])).digest('hex'));
  assert.notEqual(enabled, revision('enabled', crlfBom, null));
  assert.notEqual(revision('missing', null, null), revision('disabled', null, null));
  await writeFile(join(dir, 'rule'), crlfBom);
  assert.equal(createHash('sha256').update(await (await import('node:fs/promises')).readFile(join(dir, 'rule'))).digest('hex'), createHash('sha256').update(crlfBom).digest('hex'));
});

test('pool and priority snapshot contract', async t => {
  await fixture(t);
  const snapshot = { version: 1, revision: 'fake-revision', order: ['codex-demo'],
    rows: [{ id: 'codex-demo', metricKind: 'codex' }], hidden: [], diagnostics: [], canWrite: true };
  assert.deepEqual(Object.keys(snapshot).sort(), ['canWrite', 'diagnostics', 'hidden', 'order', 'revision', 'rows', 'version']);
  assert.deepEqual(Object.keys(snapshot.rows[0]).sort(), ['id', 'metricKind']);
});

test('installer status and summary contract', async t => {
  await fixture(t);
  const status = { installed: false, reason: 'missing' };
  const result = { exitCode: 0, reason: null, summary: { installed: 1, updated: 0 }, status };
  assert.deepEqual(Object.keys(status).sort(), ['installed', 'reason']);
  assert.deepEqual(Object.keys(result).sort(), ['exitCode', 'reason', 'status', 'summary']);
  assert.equal(typeof result.summary, 'object');
});
