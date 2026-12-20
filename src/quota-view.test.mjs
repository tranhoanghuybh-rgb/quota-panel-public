import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildReadOnlySnapshot } from './quota-view.mjs';

test('empty Windows snapshot is stable, read only, and has no cards', () => {
  const a = buildReadOnlySnapshot();
  const b = buildReadOnlySnapshot({ deepseekConfigured: false });
  assert.deepEqual(a.rows, []);
  assert.deepEqual(a.order, []);
  assert.equal(a.revision, b.revision);
  assert.equal(a.canWrite, false);
});

test('snapshot exposes all supported metric kinds as read only rows', () => {
  const snapshot = buildReadOnlySnapshot({ codexProfiles: ['codex1'], clineFound: true, deepseekConfigured: true });
  assert.deepEqual(new Set(snapshot.rows.map(row => row.metricKind)), new Set(['codex', 'cline', 'deepseekBalance']));
  assert.equal(snapshot.canWrite, false);
});
