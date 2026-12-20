import assert from 'node:assert/strict';
import test from 'node:test';
import { createBalanceReader } from './deepseek.mjs';

const ID = 'deepseek-official';
const REV = 'a'.repeat(64);
const NEXT_REV = 'b'.repeat(64);
const MINUTE = 60_000;

function fixture(random = () => 0) {
  let time = Date.UTC(2026, 0, 1);
  const calls = [];
  const replies = [];
  const reader = createBalanceReader({
    now: () => time,
    random,
    bridge: (id, revision) => new Promise(resolve => {
      calls.push({ id, revision });
      replies.push(resolve);
    }),
  });
  return {
    calls,
    read: (options, revision = REV) => reader.readAccountBalance(ID, revision, options),
    clear: reader.clearBalanceCache,
    advance: elapsed => { time += elapsed; },
    async reply(state = 'ok', fields = {}) {
      await Promise.resolve();
      assert.ok(replies.length, 'expected a pending bridge request');
      replies.shift()({
        state,
        ...(state === 'ok' ? {
          asOf: new Date(time).toISOString(), isAvailable: false,
          balances: [{ currency: 'USD', total: '0.0000001', granted: '0', toppedUp: '0.0000001' }],
        } : {}),
        ...fields,
      });
    },
  };
}

test('coalesces duplicate requests, caches for five minutes and throttles manual refresh', async () => {
  const f = fixture();
  const first = f.read();
  assert.equal(f.read({ manual: true }), first);
  await f.reply();
  const value = await first;
  assert.equal(value.isAvailable, false);
  assert.equal(value.balances[0].total, '0.0000001');
  assert.deepEqual(f.calls, [{ id: ID, revision: REV }]);
  f.advance(29_999);
  assert.deepEqual(await f.read({ manual: true }), value);
  f.advance(1);
  const manual = f.read({ manual: true });
  await f.reply('ok', { balances: [] });
  assert.deepEqual((await manual).balances, []);
  f.advance(5 * MINUTE - 1);
  assert.deepEqual(await f.read(), await manual);
  f.advance(1);
  const expired = f.read();
  await f.reply();
  assert.equal((await expired).state, 'ok');
  assert.equal(f.calls.length, 3);
});

test('keeps good values on temporary errors and expires stale values at thirty minutes', async () => {
  const f = fixture();
  const first = f.read();
  await f.reply();
  const value = await first;
  f.advance(5 * MINUTE);
  const limited = f.read();
  await f.reply('limited', { retryAfterMs: 26 * MINUTE });
  assert.deepEqual(await limited, { ...value, state: 'stale', reason: 'limited', ageMs: 5 * MINUTE });
  f.advance(25 * MINUTE - 1);
  assert.equal((await f.read({ manual: true })).ageMs, 30 * MINUTE - 1);
  f.advance(1);
  assert.deepEqual(await f.read(), { state: 'limited', asOf: null, isAvailable: null, balances: [] });
  assert.equal(f.calls.length, 2);
  f.advance(MINUTE);
  const retry = f.read();
  await f.reply();
  assert.equal((await retry).state, 'ok');
});

test('backs off exponentially with jitter and caps the delay at thirty minutes', async () => {
  const f = fixture(() => 0.5);
  let pending = f.read();
  for (const minutes of [1, 2, 4, 8, 16, 32, 32]) {
    await f.reply('offline');
    assert.equal((await pending).state, 'offline');
    f.advance(Math.min(30 * MINUTE, Math.floor(minutes * MINUTE * 1.1)) - 1);
    assert.equal((await f.read({ manual: true })).state, 'offline');
    f.advance(1);
    pending = f.read();
  }
  await f.reply();
  assert.equal((await pending).state, 'ok');
  assert.equal(f.calls.length, 8);
});

test('validates bridge data and preserves the last good result on bad schema', async () => {
  const f = fixture();
  const first = f.read();
  await f.reply();
  const value = await first;
  f.advance(30_000);
  const refresh = f.read({ manual: true });
  await f.reply('ok', {
    balances: [{ currency: 'USD', total: 'Infinity', granted: '0', toppedUp: '0' }],
  });
  assert.deepEqual(await refresh, { ...value, state: 'stale', reason: 'invalid', ageMs: 30_000 });
});

test('reports payment separately and blocks auth/forbidden/missing until invalidated', async () => {
  const f = fixture();
  for (const state of ['auth', 'forbidden', 'missing']) {
    const pending = f.read();
    await f.reply(state);
    assert.equal((await pending).state, state);
    f.advance(60 * MINUTE);
    assert.equal((await f.read({ manual: true })).state, state);
    f.clear();
  }
  const payment = f.read();
  await f.reply('invalid', { reason: 'payment', balances: [{ total: '0' }] });
  assert.deepEqual(await payment, {
    state: 'invalid', reason: 'payment', asOf: null, isAvailable: null, balances: [],
  });
  assert.equal(f.calls.length, 4);
});

test('serializes requests across invalidation and discards late results for obsolete revisions', async () => {
  const f = fixture();
  const old = f.read({ credentialGeneration: 1 });
  await Promise.resolve();
  const newer = f.read({ credentialGeneration: 1 }, NEXT_REV);
  assert.equal(f.calls.length, 1);
  await f.reply();
  assert.equal((await old).state, 'stale');
  assert.equal(f.read({ credentialGeneration: 1 }, NEXT_REV), newer);
  await f.reply();
  assert.equal((await newer).state, 'ok');
  assert.deepEqual(f.calls, [{ id: ID, revision: REV }, { id: ID, revision: NEXT_REV }]);
});

test('gates disabled and hidden reads and replaces cache on a credential change', async () => {
  const f = fixture();
  assert.equal((await f.read({ enabled: false })).state, 'disabled');
  assert.equal((await f.read({ visible: false })).state, 'loading');
  assert.equal((await f.read({ origin: 'https://api.deepseek.com.example' })).state, 'invalid');
  assert.equal(f.calls.length, 0);
  const enable = f.read({ credentialGeneration: 1 });
  await f.reply();
  await enable;
  assert.equal((await f.read({ credentialGeneration: 1, enabled: false })).ageMs, 0);
  const rotated = f.read({ credentialGeneration: 2 });
  await f.reply('missing');
  assert.equal((await rotated).state, 'missing');
  f.clear();
  const fresh = f.read({ credentialGeneration: 2 });
  await f.reply('ok');
  assert.equal((await fresh).state, 'ok');
});
