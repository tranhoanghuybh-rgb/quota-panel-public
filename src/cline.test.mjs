import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readUsage } from './cline.mjs';

test('Cline deduplicates within each session and charges uncached input separately', async t => {
  const sessions = await mkdtemp(join(tmpdir(), 'quota-cline-'));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  const { pricesUsdPerMillion } = JSON.parse(await readFile(new URL('../quota.config.json', import.meta.url), 'utf8'));
  const message = {
    id: 'response',
    ts: Date.now(),
    modelInfo: { provider: 'openai-compatible', id: 'deepseek-ai/deepseek-v4.1-flash-1214' },
    metrics: { inputTokens: 120, cacheReadTokens: 100, outputTokens: 10 },
  };
  const clamped = {
    ...message,
    id: 'other-response',
    metrics: { inputTokens: 5, cacheReadTokens: 8, outputTokens: 4 },
  };
  await mkdir(join(sessions, 'first'));
  await mkdir(join(sessions, 'second'));
  await writeFile(join(sessions, 'first', 'main.messages.json'), JSON.stringify([message, clamped]));
  await writeFile(join(sessions, 'first', 'copy.messages.json'), JSON.stringify([message]));
  await writeFile(join(sessions, 'second', 'main.messages.json'), JSON.stringify([message]));

  const { today, total } = await readUsage(pricesUsdPerMillion, sessions);
  assert.deepEqual(today, total);
  assert.equal(total.inputTokens, 40);
  assert.equal(total.cacheReadTokens, 208);
  assert.equal(total.outputTokens, 24);
  assert.equal(total.unpriced, false);
  assert.ok(Math.abs(total.estimatedUsd - (40 * 0.1 + 208 * 0.003 + 24 * 0.35) / 1_000_000) < 1e-15);
});

test('adds logged reasoning once to matched usage and cost, tolerating partial logs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quota-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  await mkdir(join(sessions, 's'), { recursive: true });
  await mkdir(join(root, 'logs'));
  const message = {
    id: 'a', ts: Date.now(), modelInfo: { provider: 'p', id: 'm' },
    metrics: { inputTokens: 12, cacheReadTokens: 10, outputTokens: 3 },
  };
  await writeFile(join(sessions, 's', 'main.messages.json'), JSON.stringify({
    sessionId: 's', messages: [message, message, { ...message, id: 'b' }],
  }));
  const event = overrides => JSON.stringify({ event: 'task.tokens', properties: {
    ulid: 's', model: 'm', tokensIn: 2, tokensOut: 3, cacheReadTokens: 10,
    cacheWriteTokens: 0, reasoningTokenCount: 7, ...overrides,
  } });
  const log = join(root, 'logs', 'cline.log');
  await writeFile(log, [event(), event(), event({ ulid: 'other' }), event({ model: 'other' }),
    event({ tokensIn: 12 }), '{"event":"task.tokens"'].join('\n'));
  const { today, total } = await readUsage({ p: { m: { cacheHit: 0, cacheMiss: 0, output: 1 } } }, sessions);
  assert.deepEqual(today, total);
  assert.equal(total.outputTokens, 13);
  assert.ok(Math.abs(total.estimatedUsd - 13 / 1e6) < 1e-15);
  await writeFile(log, [event(), event({ reasoningTokenCount: 9 })].join('\n'));
  assert.equal((await readUsage({}, sessions)).total.outputTokens, 6);
});

test('refreshes today at local midnight and totals when session files change', async t => {
  const sessions = await mkdtemp(join(tmpdir(), 'quota-cline-day-'));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  const midnight = +new Date(2026, 11, 20);
  const file = join(sessions, 's', 'main.messages.json');
  await mkdir(join(sessions, 's'));
  const messages = [
    { ts: midnight - 1, metrics: { outputTokens: 2 } },
    { ts: midnight, metrics: { outputTokens: 3 } },
  ];
  await writeFile(file, JSON.stringify(messages));
  const before = await readUsage({}, sessions, midnight - 1);
  assert.equal(before.today.outputTokens, 2);
  assert.equal(before.total.outputTokens, 5);
  const after = await readUsage({}, sessions, midnight);
  assert.equal(after.today.outputTokens, 3);
  assert.deepEqual(after.total, before.total);

  await writeFile(file, JSON.stringify([messages[1]]));
  assert.equal((await readUsage({}, sessions, midnight)).total.outputTokens, 3);
  await rm(file);
  assert.equal((await readUsage({}, sessions, midnight)).total.outputTokens, 0);
});

test('reports partial prices and avoids double charging included cache writes', async t => {
  const sessions = await mkdtemp(join(tmpdir(), 'quota-cline-price-'));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  await mkdir(join(sessions, 's'));
  const message = {
    ts: Date.now(), modelInfo: { provider: 'p', id: 'm' },
    metrics: { inputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 4, outputTokens: 2 },
  };
  await writeFile(join(sessions, 's', 'main.messages.json'), JSON.stringify([message]));
  const { total } = await readUsage({
    p: { m: { cacheHit: 0, cacheMiss: 1, cacheWrite: 2, inputIncludesCache: true } },
  }, sessions);
  assert.equal(total.inputTokens, 10);
  assert.equal(total.cacheWriteTokens, 4);
  assert.equal(total.unpriced, true);
  assert.equal(total.estimatedUsd, 14 / 1_000_000);

  const missing = (await readUsage({}, sessions)).total;
  assert.equal(missing.unpriced, true);
  assert.equal(missing.estimatedUsd, null);
});

test('distinguishes an unreadable sessions path from an empty directory', async t => {
  const sessions = await mkdtemp(join(tmpdir(), 'quota-cline-read-'));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  const { today, total } = await readUsage({}, sessions);
  assert.deepEqual(today, total);
  assert.equal(total.outputTokens, 0);
  assert.equal(total.unpriced, false);
  await rm(sessions, { recursive: true });
  await assert.rejects(readUsage({}, sessions), { code: 'ENOENT' });
  await writeFile(sessions, '');
  await assert.rejects(readUsage({}, sessions), { code: 'ENOTDIR' });
});
