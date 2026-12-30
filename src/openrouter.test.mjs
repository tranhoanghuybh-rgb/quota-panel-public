import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OPENROUTER_ORIGIN,
  createOpenRouterBalanceReader,
  readOpenRouterBalance,
} from './openrouter.mjs';
import { isOpenRouterOrigin } from './openrouter-http.mjs';

const ID = 'openrouter-primary';
const POOL_A = 'openrouter-a';
const POOL_B = 'openrouter-b';
const REV = 'a'.repeat(64);
const NEXT_REV = 'b'.repeat(64);
const CRED = 'test-cred-openrouter-001';
const CRED_A = 'test-cred-openrouter-pool-a';
const CRED_B = 'test-cred-openrouter-pool-b';
const MINUTE = 60_000;
const BALANCE_LIMIT = 32 * 1024;
const BASE_TIME = Date.UTC(2026, 3, 15, 12, 0, 0);

function emptyStatus(state, extra = {}) {
  return {
    state,
    asOf: null,
    currency: 'USD',
    totalCredits: null,
    totalUsage: null,
    remaining: null,
    balances: [],
    ...extra,
  };
}

function makeBody(chunks, { onReadError } = {}) {
  const spy = {
    bodyCanceled: false,
    readerCanceled: false,
    released: false,
    reads: 0,
  };
  const body = {
    cancel() {
      spy.bodyCanceled = true;
      return Promise.resolve();
    },
    getReader() {
      let idx = 0;
      return {
        async read() {
          spy.reads += 1;
          if (onReadError && spy.reads === 1) throw onReadError;
          if (idx >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: chunks[idx++] };
        },
        cancel() {
          spy.readerCanceled = true;
          return Promise.resolve();
        },
        releaseLock() {
          spy.released = true;
        },
      };
    },
  };
  return { body, spy };
}

function makeResponse(payload, { status = 200, headers = {}, chunks, onReadError } = {}) {
  const bytes = chunks ?? [new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload))];
  const { body, spy } = makeBody(bytes, { onReadError });
  return {
    response: { status, headers: new Headers(headers), body },
    spy,
  };
}

function okReply(time, { totalCredits = 25.5, totalUsage = 4.125 } = {}) {
  const remaining = Math.max(0, totalCredits - totalUsage);
  return {
    state: 'ok',
    asOf: new Date(time).toISOString(),
    currency: 'USD',
    totalCredits,
    totalUsage,
    remaining,
    balances: [{
      currency: 'USD',
      total: remaining.toFixed(4),
      granted: totalCredits.toFixed(4),
      used: totalUsage.toFixed(4),
    }],
  };
}

function fixture(random = () => 0) {
  let time = BASE_TIME;
  const calls = [];
  const pending = [];
  const reader = createOpenRouterBalanceReader({
    now: () => time,
    random,
    bridge: (id, revision) => new Promise((resolve, reject) => {
      calls.push({ id, revision });
      pending.push({ id, revision, resolve, reject });
    }),
  });
  function takePending(id) {
    const idx = id === undefined ? 0 : pending.findIndex(item => item.id === id);
    assert.ok(idx >= 0 && idx < pending.length, `expected a pending bridge request${id ? ` for ${id}` : ''}`);
    return pending.splice(idx, 1)[0];
  }
  return {
    calls,
    pending,
    now: () => time,
    read: (options, revision = REV, id = ID) => reader.readAccountBalance(id, revision, options),
    readPool: (id, options, revision = REV) => reader.readAccountBalance(id, revision, options),
    clear: reader.clearBalanceCache,
    advance: elapsed => { time += elapsed; },
    async reply(state = 'ok', fields = {}, id) {
      await Promise.resolve();
      const req = takePending(id);
      req.resolve(state === 'ok' ? { ...okReply(time), ...fields } : { state, ...fields });
    },
    async reject(err, id) {
      await Promise.resolve();
      const req = takePending(id);
      req.reject(err);
    },
  };
}

test('readOpenRouterBalance: valid 200 sends exact request and returns formatted balances', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 12, 30, 45, 500);
  const requests = [];
  const { response, spy } = makeResponse({ data: { total_credits: 25.5, total_usage: 4.125 } });

  const result = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    timeoutMs: 4000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return response;
    },
  });

  assert.equal(OPENROUTER_ORIGIN, 'https://openrouter.ai');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/credits');
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.headers.Authorization, `Bearer ${CRED}`);
  assert.equal(requests[0].init.redirect, 'error');
  assert.ok(requests[0].init.signal instanceof AbortSignal);
  assert.equal(requests[0].init.signal.aborted, false);
  assert.equal(spy.released, true);
  assert.equal(spy.readerCanceled, false);
  assert.deepEqual(result, {
    state: 'ok',
    asOf: new Date(fixedNow).toISOString(),
    currency: 'USD',
    totalCredits: 25.5,
    totalUsage: 4.125,
    remaining: 21.375,
    balances: [{ currency: 'USD', total: '21.3750', granted: '25.5000', used: '4.1250' }],
  });
});

test('readOpenRouterBalance: clamps remaining to zero when total_usage exceeds total_credits', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 13, 0, 0);
  const { response } = makeResponse({ data: { total_credits: 10, total_usage: 12.75 } });

  const result = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => response,
  });

  assert.deepEqual(result, {
    state: 'ok',
    asOf: new Date(fixedNow).toISOString(),
    currency: 'USD',
    totalCredits: 10,
    totalUsage: 12.75,
    remaining: 0,
    balances: [{ currency: 'USD', total: '0.0000', granted: '10.0000', used: '12.7500' }],
  });
  assert.ok(Object.is(result.remaining, 0));
});

test('readOpenRouterBalance: missing secret or getSecret returns missing without calling fetchImpl', async () => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return makeResponse({ data: { total_credits: 1, total_usage: 0 } }).response;
  };

  assert.deepEqual(await readOpenRouterBalance(), emptyStatus('missing'));
  assert.deepEqual(await readOpenRouterBalance({ getSecret: null, fetchImpl }), emptyStatus('missing'));
  assert.deepEqual(await readOpenRouterBalance({ getSecret: async () => '', fetchImpl }), emptyStatus('missing'));
  assert.deepEqual(await readOpenRouterBalance({ getSecret: async () => null, fetchImpl }), emptyStatus('missing'));
  assert.deepEqual(await readOpenRouterBalance({ getSecret: async () => undefined, fetchImpl }), emptyStatus('missing'));
  assert.equal(fetched, 0);

  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    let secretCalls = 0;
    const res = await readOpenRouterBalance({
      getSecret: async () => { secretCalls += 1; return CRED; },
      fetchImpl,
      timeoutMs,
    });
    assert.deepEqual(res, emptyStatus('invalid'));
    assert.equal(secretCalls, 0);
  }
  assert.equal(fetched, 0);
});

test('readOpenRouterBalance: maps HTTP error status codes and Retry-After headers', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 14, 0, 0);
  const futureDate = new Date(fixedNow + 90_000).toUTCString();
  const pastDate = new Date(fixedNow - 10_000).toUTCString();

  const cases = [
    { status: 401, expected: emptyStatus('auth') },
    { status: 402, expected: emptyStatus('invalid', { reason: 'payment' }) },
    { status: 403, expected: emptyStatus('forbidden') },
    { status: 429, headers: { 'Retry-After': '120' }, expected: emptyStatus('limited', { retryAfterMs: 120_000 }) },
    { status: 429, headers: { 'Retry-After': ' 45 ' }, expected: emptyStatus('limited', { retryAfterMs: 45_000 }) },
    { status: 429, headers: { 'Retry-After': futureDate }, expected: emptyStatus('limited', { retryAfterMs: 90_000 }) },
    { status: 429, headers: { 'Retry-After': pastDate }, expected: emptyStatus('limited', { retryAfterMs: 0 }) },
    { status: 429, headers: { 'Retry-After': 'not-a-date' }, expected: emptyStatus('limited', { retryAfterMs: undefined }) },
    { status: 429, headers: { 'Retry-After': '9'.repeat(129) }, expected: emptyStatus('limited', { retryAfterMs: undefined }) },
    { status: 429, expected: emptyStatus('limited', { retryAfterMs: undefined }) },
    { status: 500, expected: emptyStatus('offline') },
    { status: 503, expected: emptyStatus('offline') },
    { status: 404, expected: emptyStatus('invalid') },
    { status: 400, expected: emptyStatus('invalid') },
  ];

  for (const tc of cases) {
    const { response, spy } = makeResponse({ error: 'failed' }, { status: tc.status, headers: tc.headers });
    const result = await readOpenRouterBalance({
      getSecret: async () => CRED,
      now: () => fixedNow,
      fetchImpl: async () => response,
    });
    assert.deepEqual(result, tc.expected, `status ${tc.status}`);
    assert.equal(spy.bodyCanceled, true, `status ${tc.status} should cancel body`);
  }
});

test('readOpenRouterBalance: enforces 32 KiB bounded body read and validates UTF-8, JSON, and schema', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 15, 0, 0);
  const coreJson = JSON.stringify({ data: { total_credits: 50, total_usage: 12.5 } });
  const exactBytes = Buffer.from(`${coreJson}${' '.repeat(BALANCE_LIMIT - Buffer.byteLength(coreJson))}`);
  assert.equal(exactBytes.byteLength, BALANCE_LIMIT);

  const exactRes = makeResponse('', {
    chunks: [exactBytes.subarray(0, 16_384), new Uint8Array(0), exactBytes.subarray(16_384)],
  });
  const okExact = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => exactRes.response,
  });
  assert.equal(okExact.state, 'ok');
  assert.equal(okExact.totalCredits, 50);
  assert.equal(okExact.totalUsage, 12.5);
  assert.equal(okExact.remaining, 37.5);
  assert.equal(exactRes.spy.readerCanceled, false);
  assert.equal(exactRes.spy.released, true);

  const overSingle = makeResponse('', {
    chunks: [Buffer.concat([exactBytes, Buffer.from(' ')])],
  });
  assert.deepEqual(
    await readOpenRouterBalance({ getSecret: async () => CRED, now: () => fixedNow, fetchImpl: async () => overSingle.response }),
    emptyStatus('invalid'),
  );
  assert.equal(overSingle.spy.readerCanceled, true);
  assert.equal(overSingle.spy.released, true);

  const overMulti = makeResponse('', {
    chunks: [exactBytes.subarray(0, 20_000), exactBytes.subarray(20_000), Buffer.from(' '), Buffer.from('extra')],
  });
  assert.deepEqual(
    await readOpenRouterBalance({ getSecret: async () => CRED, now: () => fixedNow, fetchImpl: async () => overMulti.response }),
    emptyStatus('invalid'),
  );
  assert.equal(overMulti.spy.readerCanceled, true);
  assert.equal(overMulti.spy.released, true);
  assert.equal(overMulti.spy.reads, 3);

  const noBodyResult = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => ({ status: 200, headers: new Headers(), body: null }),
  });
  assert.deepEqual(noBodyResult, emptyStatus('invalid'));

  const invalidUtf8 = makeResponse('', { chunks: [new Uint8Array([0xff, 0xfe, 0x80])] });
  assert.deepEqual(
    await readOpenRouterBalance({ getSecret: async () => CRED, now: () => fixedNow, fetchImpl: async () => invalidUtf8.response }),
    emptyStatus('invalid'),
  );

  const invalidPayloads = [
    '{"data": {',
    '',
    'null',
    '{}',
    '{"data":null}',
    '{"data":[]}',
    '{"data":{"total_credits":-1,"total_usage":0}}',
    '{"data":{"total_credits":10,"total_usage":-0.01}}',
    '{"data":{"total_credits":"25.5","total_usage":4.125}}',
    '{"data":{"total_credits":25.5,"total_usage":"4.125"}}',
    '{"data":{"total_credits":"NaN","total_usage":1}}',
    '{"data":{"total_credits":1,"total_usage":null}}',
    '{"data":{"total_credits":1e309,"total_usage":1}}',
    '{"data":{"total_credits":1,"total_usage":1e309}}',
    '{"data":{"total_credits":10}}',
    '{"data":{"total_usage":10}}',
  ];

  for (const payload of invalidPayloads) {
    const { response } = makeResponse(payload);
    const result = await readOpenRouterBalance({
      getSecret: async () => CRED,
      now: () => fixedNow,
      fetchImpl: async () => response,
    });
    assert.deepEqual(result, emptyStatus('invalid'), `payload should be invalid: ${payload}`);
  }
});

test('readOpenRouterBalance: rejects scientific-notation amounts (>= 1e21) as invalid', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 15, 30, 0);
  const scientificPayloads = [
    { data: { total_credits: 1e21, total_usage: 0 } },
    { data: { total_credits: 1e21, total_usage: 1e21 } },
    { data: { total_credits: 10, total_usage: 1e21 } },
    { data: { total_credits: 1e25, total_usage: 5 } },
  ];

  for (const payload of scientificPayloads) {
    const { response } = makeResponse(payload);
    const result = await readOpenRouterBalance({
      getSecret: async () => CRED,
      now: () => fixedNow,
      fetchImpl: async () => response,
    });
    assert.deepEqual(result, emptyStatus('invalid'), `expected invalid for ${JSON.stringify(payload)}`);
  }

  // Reader in fallback getSecret mode returns the same invalid status consistently
  const reader = createOpenRouterBalanceReader({
    now: () => fixedNow,
    random: () => 0,
    getSecret: async () => CRED,
    fetchImpl: async () => makeResponse({ data: { total_credits: 1e21, total_usage: 0 } }).response,
  });
  assert.deepEqual(await reader.readAccountBalance(ID, REV), emptyStatus('invalid'));

  // Boundary below 1e21 formats as fixed decimal and remains valid
  const belowThreshold = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => makeResponse({ data: { total_credits: 1e20, total_usage: 0 } }).response,
  });
  assert.equal(belowThreshold.state, 'ok');
  assert.equal(belowThreshold.balances[0].granted, '100000000000000000000.0000');
});

test('readOpenRouterBalance: network errors, AbortError, and rejections return offline without leaking secret', async () => {
  const errors = [
    new TypeError(`network failure while sending ${CRED}`),
    new DOMException(`aborted request ${CRED}`, 'AbortError'),
    new DOMException(`timeout ${CRED}`, 'TimeoutError'),
  ];

  for (const err of errors) {
    const result = await readOpenRouterBalance({
      getSecret: async () => CRED,
      fetchImpl: async () => { throw err; },
    });
    assert.deepEqual(result, emptyStatus('offline'));
    assert.equal(JSON.stringify(result).includes(CRED), false);
  }

  const secretReject = await readOpenRouterBalance({
    getSecret: async () => { throw new Error(`keychain error ${CRED}`); },
    fetchImpl: async () => assert.fail('fetchImpl should not be called'),
  });
  assert.deepEqual(secretReject, emptyStatus('offline'));
  assert.equal(JSON.stringify(secretReject).includes(CRED), false);

  const streamReject = makeResponse('', { onReadError: new Error(`stream dropped ${CRED}`) });
  const streamRes = await readOpenRouterBalance({
    getSecret: async () => CRED,
    fetchImpl: async () => streamReject.response,
  });
  assert.deepEqual(streamRes, emptyStatus('offline'));
  assert.equal(streamReject.spy.released, true);
  assert.equal(JSON.stringify(streamRes).includes(CRED), false);
});

test('createOpenRouterBalanceReader: caches for 5m TTL, throttles manual refresh for 30s, and forces refresh on ok and payment', async () => {
  const f = fixture();
  const first = f.read();
  assert.equal(f.read({ manual: true }), first);
  await f.reply();
  const value = await first;
  assert.equal(value.state, 'ok');
  assert.equal(value.remaining, 21.375);
  assert.deepEqual(f.calls, [{ id: ID, revision: REV }]);

  f.advance(29_999);
  assert.deepEqual(await f.read({ manual: true }), value);
  assert.equal(f.calls.length, 1);

  f.advance(1);
  const manualOk = f.read({ manual: true });
  await f.reply('ok', okReply(f.now(), { totalCredits: 30, totalUsage: 5 }));
  const updated = await manualOk;
  assert.equal(updated.remaining, 25);
  assert.equal(f.calls.length, 2);

  f.advance(5 * MINUTE - 1);
  assert.deepEqual(await f.read(), updated);
  assert.equal(f.calls.length, 2);

  f.advance(1);
  const ttlRefresh = f.read();
  await f.reply('invalid', { reason: 'payment' });
  const payment = await ttlRefresh;
  assert.deepEqual(payment, emptyStatus('invalid', { reason: 'payment' }));
  assert.equal(f.calls.length, 3);

  f.advance(29_999);
  assert.deepEqual(await f.read({ manual: true }), payment);
  assert.equal(f.calls.length, 3);

  f.advance(1);
  const manualPayment = f.read({ manual: true });
  await f.reply('invalid', { reason: 'payment' });
  assert.deepEqual(await manualPayment, payment);
  assert.equal(f.calls.length, 4);

  f.advance(5 * MINUTE - 1);
  assert.deepEqual(await f.read(), payment);
  assert.equal(f.calls.length, 4);

  f.advance(1);
  const afterPaymentTtl = f.read();
  await f.reply('ok', okReply(f.now(), { totalCredits: 100, totalUsage: 1 }));
  assert.equal((await afterPaymentTtl).remaining, 99);
  assert.equal(f.calls.length, 5);
});

test('createOpenRouterBalanceReader: soft-degrades retryable errors as stale until 30m max age', async () => {
  const f = fixture();
  const initial = f.read();
  await f.reply();
  const good = await initial;

  f.advance(5 * MINUTE);
  const offlineRefresh = f.read();
  await f.reply('offline');
  assert.deepEqual(await offlineRefresh, {
    ...good,
    state: 'stale',
    reason: 'offline',
    ageMs: 5 * MINUTE,
  });

  f.advance(MINUTE);
  const invalidRefresh = f.read();
  await f.reply('ok', {
    balances: [{ currency: 'USD', total: 'Infinity', granted: '0', used: '0' }],
  });
  assert.deepEqual(await invalidRefresh, {
    ...good,
    state: 'stale',
    reason: 'invalid',
    ageMs: 6 * MINUTE,
  });

  f.advance(2 * MINUTE);
  const nonUsdRefresh = f.read();
  await f.reply('ok', {
    balances: [{ currency: 'EUR', total: '10.0000', granted: '10.0000', used: '0.0000' }],
  });
  assert.deepEqual(await nonUsdRefresh, {
    ...good,
    state: 'stale',
    reason: 'invalid',
    ageMs: 8 * MINUTE,
  });

  f.advance(4 * MINUTE);
  const unknownStateRefresh = f.read();
  await f.reply('unexpected');
  assert.deepEqual(await unknownStateRefresh, {
    ...good,
    state: 'stale',
    reason: 'invalid',
    ageMs: 12 * MINUTE,
  });

  f.advance(8 * MINUTE);
  const limitedRefresh = f.read();
  await f.reply('limited', { retryAfterMs: 18 * MINUTE });
  assert.deepEqual(await limitedRefresh, {
    ...good,
    state: 'stale',
    reason: 'limited',
    ageMs: 20 * MINUTE,
  });

  f.advance(10 * MINUTE - 1);
  assert.deepEqual(await f.read({ manual: true }), {
    ...good,
    state: 'stale',
    reason: 'limited',
    ageMs: 30 * MINUTE - 1,
  });
  assert.equal(f.calls.length, 6);

  f.advance(1);
  assert.deepEqual(await f.read(), emptyStatus('limited'));
  assert.equal(f.calls.length, 6);

  f.advance(8 * MINUTE);
  const recovered = f.read();
  await f.reply('ok', okReply(f.now(), { totalCredits: 40, totalUsage: 10 }));
  assert.equal((await recovered).state, 'ok');
  assert.equal((await recovered).remaining, 30);
  assert.equal(f.calls.length, 7);
});

test('createOpenRouterBalanceReader: backs off exponentially with jitter and honors retryAfterMs precedence on 429', async () => {
  const f = fixture(() => 0.5);
  let pending = f.read();
  for (const minutes of [1, 2, 4, 8, 16, 32, 32]) {
    await f.reply('offline');
    assert.deepEqual(await pending, emptyStatus('offline'));
    const expectedDelay = Math.min(30 * MINUTE, Math.floor(minutes * MINUTE * 1.1));
    f.advance(expectedDelay - 1);
    assert.deepEqual(await f.read({ manual: true }), emptyStatus('offline'));
    f.advance(1);
    pending = f.read();
  }
  await f.reply();
  assert.equal((await pending).state, 'ok');
  assert.equal(f.calls.length, 8);

  // Recovery resets failure count: next 429 with retryAfterMs > 66s backoff uses retryAfterMs
  f.advance(5 * MINUTE);
  const longLimited = f.read();
  await f.reply('limited', { retryAfterMs: 10 * MINUTE });
  assert.equal((await longLimited).state, 'stale');
  assert.equal((await longLimited).reason, 'limited');

  f.advance(10 * MINUTE - 1);
  assert.equal((await f.read({ manual: true })).state, 'stale');
  assert.equal(f.calls.length, 9);

  f.advance(1);
  // 2nd consecutive failure has backoff 2m * 1.1 = 132s, which exceeds retryAfterMs: 5_000
  const shortLimited = f.read();
  await f.reply('limited', { retryAfterMs: 5_000 });
  assert.equal((await shortLimited).state, 'stale');

  f.advance(5_000);
  assert.equal((await f.read({ manual: true })).state, 'stale');
  f.advance(Math.floor(2 * MINUTE * 1.1) - 5_000 - 1);
  assert.equal((await f.read({ manual: true })).state, 'stale');
  assert.equal(f.calls.length, 10);

  f.advance(1);
  const retryAfterBackoff = f.read();
  await f.reply();
  assert.equal((await retryAfterBackoff).state, 'ok');
  assert.equal(f.calls.length, 11);
});

test('createOpenRouterBalanceReader: caches terminal states until clearBalanceCache, credentialGeneration, or revision change', async () => {
  const f = fixture();
  for (const state of ['auth', 'forbidden', 'missing']) {
    const okReq = f.read({ credentialGeneration: 1 });
    await f.reply();
    assert.equal((await okReq).state, 'ok');

    f.advance(5 * MINUTE);
    const termReq = f.read({ credentialGeneration: 1 });
    await f.reply(state);
    assert.deepEqual(await termReq, emptyStatus(state));

    f.advance(60 * MINUTE);
    assert.deepEqual(await f.read({ credentialGeneration: 1, manual: true }), emptyStatus(state));
    // Same credentialGeneration with different revision keeps terminal cache
    assert.deepEqual(await f.read({ credentialGeneration: 1, manual: true }, NEXT_REV), emptyStatus(state));

    f.clear(ID);
  }
  const callsAfterClearLoop = f.calls.length;
  assert.equal(callsAfterClearLoop, 6);

  // Changing credentialGeneration invalidates terminal state
  const authReq = f.read({ credentialGeneration: 1 });
  await f.reply('auth');
  assert.equal((await authReq).state, 'auth');
  const rotatedGen = f.read({ credentialGeneration: 2 });
  await f.reply('ok');
  assert.equal((await rotatedGen).state, 'ok');

  // Changing revision (when credentialGeneration defaults to revision) invalidates terminal state
  f.clear();
  const forbiddenReq = f.read({}, REV);
  await f.reply('forbidden');
  assert.equal((await forbiddenReq).state, 'forbidden');
  const rotatedRev = f.read({}, NEXT_REV);
  await f.reply('ok');
  assert.equal((await rotatedRev).state, 'ok');
  assert.equal(f.calls.length, callsAfterClearLoop + 4);
});

test('createOpenRouterBalanceReader: coalesces in-flight calls and serializes revision invalidation', async () => {
  const f = fixture();
  const old = f.read({ credentialGeneration: 1 }, REV);
  assert.equal(f.read({ credentialGeneration: 1, manual: true }, REV), old);
  await Promise.resolve();

  const newer = f.read({ credentialGeneration: 1 }, NEXT_REV);
  assert.equal(f.calls.length, 1);
  assert.equal(f.read({ credentialGeneration: 1 }, NEXT_REV), newer);

  await f.reply();
  assert.deepEqual(await old, emptyStatus('stale', { reason: 'revision' }));

  await f.reply('ok', okReply(f.now(), { totalCredits: 80, totalUsage: 20 }));
  const fresh = await newer;
  assert.equal(fresh.state, 'ok');
  assert.equal(fresh.remaining, 60);
  assert.deepEqual(f.calls, [{ id: ID, revision: REV }, { id: ID, revision: NEXT_REV }]);

  // Clearing cache while in-flight returns stale and allows next request cleanly
  f.advance(5 * MINUTE);
  const inFlight = f.read({ credentialGeneration: 1 }, NEXT_REV);
  await Promise.resolve();
  f.clear(ID);
  const afterClear = f.read({ credentialGeneration: 1 }, NEXT_REV);
  await f.reply();
  assert.deepEqual(await inFlight, emptyStatus('stale', { reason: 'revision' }));
  await f.reply('ok', okReply(f.now(), { totalCredits: 90, totalUsage: 5 }));
  assert.equal((await afterClear).remaining, 85);

  // Superseded queued revision skips bridge and returns stale immediately;
  // hiding a queued revision before it runs returns display without calling bridge
  f.clear(ID);
  const thirdRev = 'c'.repeat(64);
  const firstInQueue = f.read({ credentialGeneration: 2 }, REV);
  await Promise.resolve();
  const supersededMiddle = f.read({ credentialGeneration: 2 }, NEXT_REV);
  const hiddenTail = f.read({ credentialGeneration: 2 }, thirdRev);
  assert.deepEqual(await f.read({ credentialGeneration: 2, visible: false }, thirdRev), emptyStatus('loading'));
  await f.reply();
  assert.deepEqual(await firstInQueue, emptyStatus('stale', { reason: 'revision' }));
  assert.deepEqual(await supersededMiddle, emptyStatus('stale', { reason: 'revision' }));
  assert.deepEqual(await hiddenTail, emptyStatus('loading'));
});

test('createOpenRouterBalanceReader: isolates multi-pool soft degradation, failures, throws, and cache clears', async () => {
  const f = fixture();
  // Pool A hangs in-flight while Pool B completes immediately without blocking
  const pendingA = f.readPool(POOL_A);
  const pendingB = f.readPool(POOL_B);
  await f.reply('ok', okReply(f.now(), { totalCredits: 50, totalUsage: 10 }), POOL_B);
  const okB1 = await pendingB;
  assert.equal(okB1.state, 'ok');
  assert.equal(okB1.remaining, 40);

  // Pool A throwing never rejects caller and never pollutes Pool B
  await f.reject(new Error('pool-a connection refused'), POOL_A);
  assert.deepEqual(await pendingA, emptyStatus('offline'));
  assert.deepEqual(await f.readPool(POOL_B), okB1);

  // Establish good on Pool A after backoff, then degrade Pool A while Pool B refreshes ok
  f.advance(MINUTE);
  const goodAReq = f.readPool(POOL_A);
  await f.reply('ok', okReply(f.now(), { totalCredits: 12, totalUsage: 2 }), POOL_A);
  const goodA = await goodAReq;
  assert.equal(goodA.remaining, 10);

  f.advance(5 * MINUTE);
  const degradedA = f.readPool(POOL_A);
  const refreshedB = f.readPool(POOL_B);
  await f.reject(new Error('pool-a transient throw'), POOL_A);
  await f.reply('ok', okReply(f.now(), { totalCredits: 60, totalUsage: 15 }), POOL_B);

  assert.deepEqual(await degradedA, {
    ...goodA,
    state: 'stale',
    reason: 'offline',
    ageMs: 5 * MINUTE,
  });
  const okB2 = await refreshedB;
  assert.equal(okB2.state, 'ok');
  assert.equal(okB2.remaining, 45);

  // Clearing Pool A cache leaves Pool B cache intact
  f.clear(POOL_A);
  assert.deepEqual(await f.readPool(POOL_B), okB2);
  const reFetchedA = f.readPool(POOL_A);
  await f.reply('auth', {}, POOL_A);
  assert.deepEqual(await reFetchedA, emptyStatus('auth'));
  assert.deepEqual(await f.readPool(POOL_B), okB2);
});

test('createOpenRouterBalanceReader: handles enabled=false, visible=false, wrong origin, and invalid ids/revisions', async () => {
  const f = fixture();
  assert.deepEqual(await f.read({ enabled: false }), emptyStatus('disabled'));
  assert.deepEqual(await f.read({ visible: false }), emptyStatus('loading'));
  assert.deepEqual(await f.read({ origin: 'https://openrouter.ai.example' }), emptyStatus('invalid'));
  assert.deepEqual(await f.readPool('INVALID POOL'), emptyStatus('invalid'));
  assert.deepEqual(await f.read({}, 'bad rev with space'), emptyStatus('invalid'));
  assert.equal(f.calls.length, 0);

  const reqA = f.readPool(POOL_A, { credentialGeneration: 1 });
  const reqB = f.readPool(POOL_B, { credentialGeneration: 1 });
  await f.reply('ok', okReply(f.now(), { totalCredits: 20, totalUsage: 5 }), POOL_A);
  await f.reply('ok', okReply(f.now(), { totalCredits: 40, totalUsage: 5 }), POOL_B);
  const goodA = await reqA;
  const goodB = await reqB;

  f.advance(10 * MINUTE);
  assert.deepEqual(
    await f.readPool(POOL_A, { credentialGeneration: 1, enabled: false }),
    { ...goodA, state: 'disabled', ageMs: 10 * MINUTE },
  );
  // Hidden read past TTL preserves cached good without triggering a fetch
  assert.deepEqual(
    await f.readPool(POOL_B, { credentialGeneration: 1, visible: false }),
    goodB,
  );
  assert.equal(f.calls.length, 2);

  f.advance(20 * MINUTE);
  assert.deepEqual(
    await f.readPool(POOL_A, { credentialGeneration: 1, enabled: false }),
    emptyStatus('disabled'),
  );

  // Wrong origin returns invalid and clears only that pool's cache
  f.clear();
  const cachedA = f.readPool(POOL_A);
  const cachedB = f.readPool(POOL_B);
  await f.reply('ok', okReply(f.now(), { totalCredits: 15, totalUsage: 0 }), POOL_A);
  await f.reply('ok', okReply(f.now(), { totalCredits: 25, totalUsage: 0 }), POOL_B);
  await cachedA;
  const freshB = await cachedB;

  assert.deepEqual(
    await f.readPool(POOL_A, { origin: 'https://evil.example' }),
    emptyStatus('invalid'),
  );
  // Pool B remains cached; Pool A must re-fetch even within TTL
  assert.deepEqual(await f.readPool(POOL_B), freshB);
  const refetchedA = f.readPool(POOL_A);
  await f.reply('ok', okReply(f.now(), { totalCredits: 18, totalUsage: 1 }), POOL_A);
  assert.equal((await refetchedA).remaining, 17);
  assert.equal(f.calls.length, 5);
});

test('createOpenRouterBalanceReader: supports fallback getSecret mode and no-bridge/no-getSecret mode', async () => {
  let time = BASE_TIME;
  const fetched = [];
  const secrets = new Map([
    [POOL_A, CRED_A],
    [POOL_B, ''],
  ]);
  const responses = [
    () => makeResponse({ data: { total_credits: 30, total_usage: 5.25 } }).response,
    () => makeResponse({ data: { total_credits: 12, total_usage: 2 } }).response,
    () => makeResponse({ error: 'down' }, { status: 503 }).response,
  ];

  const secretReader = createOpenRouterBalanceReader({
    now: () => time,
    random: () => 0,
    getSecret: async id => secrets.get(id) ?? null,
    fetchImpl: async (url, init) => {
      fetched.push({ url, auth: init.headers.Authorization });
      return responses.shift()();
    },
  });

  const okA = await secretReader.readAccountBalance(POOL_A, REV);
  assert.equal(okA.state, 'ok');
  assert.equal(okA.remaining, 24.75);
  assert.deepEqual(fetched, [{
    url: 'https://openrouter.ai/api/v1/credits',
    auth: `Bearer ${CRED_A}`,
  }]);

  // Pool B has empty secret -> missing without calling fetchImpl; setting secret + revision rotation succeeds
  assert.deepEqual(await secretReader.readAccountBalance(POOL_B, REV), emptyStatus('missing'));
  assert.equal(fetched.length, 1);
  secrets.set(POOL_B, CRED_B);
  const okB = await secretReader.readAccountBalance(POOL_B, NEXT_REV);
  assert.equal(okB.state, 'ok');
  assert.equal(okB.remaining, 10);
  assert.equal(fetched[1].auth, `Bearer ${CRED_B}`);

  // Pool A degrades to stale on 503 after TTL
  time += 5 * MINUTE;
  assert.deepEqual(await secretReader.readAccountBalance(POOL_A, REV), {
    ...okA,
    state: 'stale',
    reason: 'offline',
    ageMs: 5 * MINUTE,
  });
  assert.equal(fetched.length, 3);

  // No bridge and no getSecret -> missing (cached terminal)
  const bareReader = createOpenRouterBalanceReader();
  assert.deepEqual(await bareReader.readAccountBalance(POOL_A, REV), emptyStatus('missing'));
  assert.deepEqual(await bareReader.readAccountBalance(POOL_A, REV, { manual: true }), emptyStatus('missing'));
});

test('readOpenRouterBalance: trims valid secrets, rejects whitespace-only as missing and bad charset as auth without fetch', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 16, 0, 0);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, auth: init.headers.Authorization });
    return makeResponse({ data: { total_credits: 10, total_usage: 2 } }).response;
  };

  // Trims surrounding ASCII spaces and sends clean Bearer token
  const trimmed = await readOpenRouterBalance({
    getSecret: async () => `  ${CRED}  `,
    now: () => fixedNow,
    fetchImpl,
  });
  assert.equal(trimmed.state, 'ok');
  assert.equal(trimmed.remaining, 8);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].auth, `Bearer ${CRED}`);

  // Boundary 4096-char printable ASCII key is accepted
  const maxKey = 'k'.repeat(4096);
  const maxOk = await readOpenRouterBalance({
    getSecret: async () => maxKey,
    now: () => fixedNow,
    fetchImpl,
  });
  assert.equal(maxOk.state, 'ok');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].auth, `Bearer ${maxKey}`);

  // Whitespace-only secrets return missing with 0 outbound calls
  const callsBefore = requests.length;
  for (const blank of ['   ', '\t\n  ', ' \r\n ']) {
    const res = await readOpenRouterBalance({ getSecret: async () => blank, now: () => fixedNow, fetchImpl });
    assert.deepEqual(res, emptyStatus('missing'), `expected missing for ${JSON.stringify(blank)}`);
  }
  assert.equal(requests.length, callsBefore);

  // Header-injection, control chars, internal spaces, non-ASCII, and >4096 chars return auth with 0 outbound calls
  const badKeys = [
    `${CRED}\r\nX-Injected: 1`,
    `${CRED}\n`,
    `${CRED}\r`,
    `\x00${CRED}`,
    `${CRED}\x1f`,
    `${CRED}\x7f`,
    'cred with space',
    `${CRED}-é`,
    'k'.repeat(4097),
  ];
  for (const bad of badKeys) {
    const res = await readOpenRouterBalance({ getSecret: async () => bad, now: () => fixedNow, fetchImpl });
    assert.deepEqual(res, emptyStatus('auth'), `expected auth for ${JSON.stringify(bad.slice(0, 32))}`);
  }
  assert.equal(requests.length, callsBefore);
});

test('readOpenRouterBalance: clamps huge finite and sub-ms timeoutMs without throwing RangeError', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 16, 30, 0);
  for (const timeoutMs of [1e15, Number.MAX_SAFE_INTEGER, 2_147_483_648, 0.5]) {
    let seenSignal = null;
    const res = await readOpenRouterBalance({
      getSecret: async () => CRED,
      now: () => fixedNow,
      timeoutMs,
      fetchImpl: async (_url, init) => {
        seenSignal = init.signal;
        return makeResponse({ data: { total_credits: 5, total_usage: 1 } }).response;
      },
    });
    assert.equal(res.state, 'ok', `expected ok for timeoutMs=${timeoutMs}`);
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, false);
  }
});

test('readOpenRouterBalance & reader: caps Retry-After at 24h (numeric + HTTP-date) and recovers from clock rollback', async () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let time = Date.UTC(2026, 3, 15, 17, 0, 0);
  const tenYearsLater = new Date(time + 10 * 365 * DAY_MS).toUTCString();

  // Direct parsing: huge numeric, huge HTTP-date, decimals, and non-date numeric rejection
  const headerCases = [
    ['999999999999', DAY_MS],
    [tenYearsLater, DAY_MS],
    ['1.5', 1500],
    ['-10', undefined],
    ['2026-04-15', undefined],
  ];
  for (const [headerVal, expectedMs] of headerCases) {
    const { response } = makeResponse({ error: 'rate' }, { status: 429, headers: { 'Retry-After': headerVal } });
    const res = await readOpenRouterBalance({ getSecret: async () => CRED, now: () => time, fetchImpl: async () => response });
    assert.deepEqual(res, emptyStatus('limited', { retryAfterMs: expectedMs }), `Retry-After=${headerVal}`);
  }

  // Reader end-to-end: after huge numeric Retry-After, +24h allows refetch (manual: false and manual: true)
  let fetchCount = 0;
  const responses = [
    () => makeResponse({ error: 'rate' }, { status: 429, headers: { 'Retry-After': '999999999999' } }).response,
    () => makeResponse({ data: { total_credits: 20, total_usage: 5 } }).response,
    () => makeResponse({ error: 'rate' }, { status: 429, headers: { 'Retry-After': new Date(time + 10 * 365 * DAY_MS).toUTCString() } }).response,
    () => makeResponse({ data: { total_credits: 22, total_usage: 2 } }).response,
  ];
  const reader = createOpenRouterBalanceReader({
    now: () => time,
    random: () => 0,
    getSecret: async () => CRED,
    fetchImpl: async () => { fetchCount += 1; return responses.shift()(); },
  });

  assert.deepEqual(await reader.readAccountBalance(POOL_A, REV), emptyStatus('limited'));
  assert.equal(fetchCount, 1);

  time += DAY_MS - 1;
  assert.deepEqual(await reader.readAccountBalance(POOL_A, REV), emptyStatus('limited'));
  assert.deepEqual(await reader.readAccountBalance(POOL_A, REV, { manual: true }), emptyStatus('limited'));
  assert.equal(fetchCount, 1);

  time += 1;
  const recoveredNum = await reader.readAccountBalance(POOL_A, REV, { manual: true });
  assert.equal(recoveredNum.state, 'ok');
  assert.equal(recoveredNum.remaining, 15);
  assert.equal(fetchCount, 2);

  // Repeat with 10-year HTTP-date, then advance +2 days and verify manual: false refetches
  time += 5 * MINUTE;
  assert.equal((await reader.readAccountBalance(POOL_A, REV)).state, 'stale');
  assert.equal(fetchCount, 3);
  time += 2 * DAY_MS;
  const recoveredDate = await reader.readAccountBalance(POOL_A, REV);
  assert.equal(recoveredDate.state, 'ok');
  assert.equal(recoveredDate.remaining, 20);
  assert.equal(fetchCount, 4);

  // Bridge mode: huge retryAfterMs capped at 24h & clock rollback does not freeze non-terminal entries
  const f = fixture();
  const req1 = f.read();
  await f.reply('limited', { retryAfterMs: 999_999_999_999 });
  assert.deepEqual(await req1, emptyStatus('limited'));
  f.advance(DAY_MS);
  const req2 = f.read({ manual: true });
  await f.reply('ok', okReply(f.now(), { totalCredits: 50, totalUsage: 10 }));
  assert.equal((await req2).remaining, 40);

  // Clock steps backward by 1 hour -> manual and automatic refresh both recover instead of freezing
  f.advance(-60 * MINUTE);
  const rollbackManual = f.read({ manual: true });
  await f.reply('ok', okReply(f.now(), { totalCredits: 60, totalUsage: 10 }));
  assert.equal((await rollbackManual).remaining, 50);

  // Terminal auth state stays cached even if clock steps backward
  f.advance(5 * MINUTE);
  const authReq = f.read();
  await f.reply('auth');
  assert.deepEqual(await authReq, emptyStatus('auth'));
  f.advance(-60 * MINUTE);
  assert.deepEqual(await f.read({ manual: true }), emptyStatus('auth'));
  assert.equal(f.calls.length, 4);
});

test('readOpenRouterBalance & reader: early Content-Length reject, reader cancel on read error, and origin canonicalization', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 18, 0, 0);

  // Early Content-Length > 32 KiB cancels body without reading a single chunk
  const oversizedHeader = makeResponse({ data: { total_credits: 10, total_usage: 0 } }, {
    headers: { 'Content-Length': String(BALANCE_LIMIT + 1) },
  });
  const overRes = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => oversizedHeader.response,
  });
  assert.deepEqual(overRes, emptyStatus('invalid'));
  assert.equal(oversizedHeader.spy.bodyCanceled, true);
  assert.equal(oversizedHeader.spy.reads, 0);

  // Content-Length === 32 KiB still reads normally
  const exactHeader = makeResponse({ data: { total_credits: 10, total_usage: 3 } }, {
    headers: { 'Content-Length': String(BALANCE_LIMIT) },
  });
  const okHeader = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => exactHeader.response,
  });
  assert.equal(okHeader.state, 'ok');
  assert.equal(okHeader.remaining, 7);

  // Stream read error cancels reader before releasing lock
  const errStream = makeResponse('', { onReadError: new Error('socket reset') });
  assert.deepEqual(
    await readOpenRouterBalance({ getSecret: async () => CRED, now: () => fixedNow, fetchImpl: async () => errStream.response }),
    emptyStatus('offline'),
  );
  assert.equal(errStream.spy.readerCanceled, true);
  assert.equal(errStream.spy.released, true);

  // Origin canonicalization in createOpenRouterBalanceReader
  const f = fixture();
  for (const validOrigin of ['https://OPENROUTER.AI:443', 'HTTPS://OpenRouter.AI', 'https://openrouter.ai/']) {
    f.clear(POOL_A);
    const pending = f.readPool(POOL_A, { origin: validOrigin });
    await f.reply('ok', okReply(f.now(), { totalCredits: 10, totalUsage: 2 }), POOL_A);
    assert.equal((await pending).state, 'ok', `expected valid origin: ${validOrigin}`);
  }
  const callsBeforeBadOrigins = f.calls.length;
  for (const badOrigin of [
    'http://openrouter.ai',
    'https://openrouter.ai:8443',
    'https://openrouter.ai/api/v1',
    'https://user@openrouter.ai',
    'https://openrouter.ai?foo=1',
    'https://openrouter.ai#frag',
    'https://openrouter.ai\u200b',
    'https://openrouter.ai\u0085',
    'not-a-url',
  ]) {
    assert.deepEqual(
      await f.readPool(POOL_A, { origin: badOrigin }),
      emptyStatus('invalid'),
      `expected invalid origin: ${JSON.stringify(badOrigin)}`,
    );
  }
  assert.equal(f.calls.length, callsBeforeBadOrigins);

  // Verify C1 control and Unicode format chars are rejected with zero outbound fetches
  let outboundFetches = 0;
  let secretReads = 0;
  const fetchReader = createOpenRouterBalanceReader({
    now: () => fixedNow,
    getSecret: async () => { secretReads += 1; return CRED; },
    fetchImpl: async () => {
      outboundFetches += 1;
      return makeResponse({ data: { total_credits: 10, total_usage: 0 } }).response;
    },
  });
  for (const hiddenCharOrigin of ['https://openrouter.ai\u200b', 'https://openrouter.ai\u0085']) {
    assert.deepEqual(
      await fetchReader.readAccountBalance(POOL_A, REV, { origin: hiddenCharOrigin }),
      emptyStatus('invalid'),
      `expected invalid origin: ${JSON.stringify(hiddenCharOrigin)}`,
    );
  }
  assert.equal(secretReads, 0);
  assert.equal(outboundFetches, 0);
});

test('isOpenRouterOrigin & reader: rejects dot-collapsed paths and bare trailing colon', async () => {
  for (const valid of [
    'https://openrouter.ai',
    'https://openrouter.ai/',
    'https://openrouter.ai:443',
    'https://openrouter.ai:443/',
    'HTTPS://OpenRouter.AI:443',
  ]) {
    assert.equal(isOpenRouterOrigin(valid), true, `expected valid origin: ${valid}`);
  }

  const badOrigins = [
    'https://openrouter.ai/foo/..',
    'https://openrouter.ai/foo/../',
    'https://openrouter.ai/.',
    'https://openrouter.ai/..',
    'https://openrouter.ai/./',
    'https://openrouter.ai/%2e',
    'https://openrouter.ai:',
    'https://openrouter.ai:/',
    'https://openrouter.ai:0443',
    'https://openrouter.ai//',
  ];

  let outboundFetches = 0;
  let secretReads = 0;
  const reader = createOpenRouterBalanceReader({
    now: () => BASE_TIME,
    getSecret: async () => {
      secretReads += 1;
      return CRED;
    },
    fetchImpl: async () => {
      outboundFetches += 1;
      return makeResponse({ data: { total_credits: 10, total_usage: 0 } }).response;
    },
  });

  for (const bad of badOrigins) {
    assert.equal(isOpenRouterOrigin(bad), false, `isOpenRouterOrigin should reject ${bad}`);
    assert.deepEqual(
      await reader.readAccountBalance(POOL_A, REV, { origin: bad }),
      emptyStatus('invalid'),
      `reader should reject origin ${bad}`,
    );
  }
  assert.equal(secretReads, 0);
  assert.equal(outboundFetches, 0);
});

test('readOpenRouterBalance: handles case-insensitive retry-after headers and awaits non-ok stream cancel safely', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 19, 0, 0);
  const headerVariants = [
    { label: 'Headers lowercase', headers: new Headers({ 'retry-after': '15' }), expectedMs: 15_000 },
    { label: 'Headers uppercase', headers: new Headers({ 'RETRY-AFTER': '20' }), expectedMs: 20_000 },
    { label: 'Map lowercase', headers: new Map([['retry-after', '75']]), expectedMs: 75_000 },
    { label: 'Map uppercase', headers: new Map([['RETRY-AFTER', '90']]), expectedMs: 90_000 },
    { label: 'Map mixed-case', headers: new Map([['rEtRy-AfTeR', '30']]), expectedMs: 30_000 },
    { label: 'custom get lowercase-only', headers: { get: k => (k === 'retry-after' ? '45' : null) }, expectedMs: 45_000 },
    { label: 'custom get uppercase-only', headers: { get: k => (k === 'RETRY-AFTER' ? '120' : null) }, expectedMs: 120_000 },
    { label: 'plain object mixed-case', headers: { 'ReTrY-aFtEr': '60' }, expectedMs: 60_000 },
  ];

  for (const tc of headerVariants) {
    let cancelFinished = false;
    const response = {
      status: 429,
      headers: tc.headers,
      body: {
        async cancel() {
          await new Promise(resolve => setTimeout(resolve, 5));
          cancelFinished = true;
        },
      },
    };
    const res = await readOpenRouterBalance({
      getSecret: async () => CRED,
      now: () => fixedNow,
      fetchImpl: async () => response,
    });
    assert.equal(cancelFinished, true, `${tc.label}: should await body.cancel() before resolving`);
    assert.deepEqual(res, emptyStatus('limited', { retryAfterMs: tc.expectedMs }), tc.label);
  }

  // Rejecting body.cancel() does not override mapped non-ok status
  const rejectingBody = {
    status: 429,
    headers: { 'retry-after': '25' },
    body: {
      async cancel() {
        throw new Error('stream already closed');
      },
    },
  };
  assert.deepEqual(
    await readOpenRouterBalance({
      getSecret: async () => CRED,
      now: () => fixedNow,
      fetchImpl: async () => rejectingBody,
    }),
    emptyStatus('limited', { retryAfterMs: 25_000 }),
  );
});

test('readOpenRouterBalance: reads ArrayBuffer, Uint8Array (with offset), Buffer, and DataView chunks safely', async () => {
  const fixedNow = Date.UTC(2026, 3, 15, 20, 0, 0);
  const full = Buffer.from(JSON.stringify({ data: { total_credits: 42.5, total_usage: 12.25 } }), 'utf8');

  const part1 = full.subarray(0, 10);
  const abChunk = part1.buffer.slice(part1.byteOffset, part1.byteOffset + part1.byteLength);

  const padded = Buffer.concat([Buffer.from('XXXX'), full.subarray(10, 22), Buffer.from('YYYY')]);
  const offsetUint8 = new Uint8Array(padded.buffer, padded.byteOffset + 4, 12);

  const part3 = full.subarray(22, 34);
  const dataViewChunk = new DataView(part3.buffer, part3.byteOffset, part3.byteLength);

  const bufChunk = Buffer.from(full.subarray(34));

  const mixed = makeResponse('', {
    chunks: [abChunk, new ArrayBuffer(0), offsetUint8, dataViewChunk, bufChunk],
  });
  const ok = await readOpenRouterBalance({
    getSecret: async () => CRED,
    now: () => fixedNow,
    fetchImpl: async () => mixed.response,
  });
  assert.equal(ok.state, 'ok');
  assert.equal(ok.totalCredits, 42.5);
  assert.equal(ok.totalUsage, 12.25);
  assert.equal(ok.remaining, 30.25);
  assert.equal(mixed.spy.released, true);
  assert.equal(mixed.spy.readerCanceled, false);

  // Oversized ArrayBuffer chunk cancels reader and returns invalid
  const hugeAb = new ArrayBuffer(BALANCE_LIMIT + 1);
  const overAb = makeResponse('', { chunks: [hugeAb] });
  assert.deepEqual(
    await readOpenRouterBalance({ getSecret: async () => CRED, now: () => fixedNow, fetchImpl: async () => overAb.response }),
    emptyStatus('invalid'),
  );
  assert.equal(overAb.spy.readerCanceled, true);
  assert.equal(overAb.spy.released, true);

  // Non-byte chunk cancels reader and returns invalid
  const badChunk = makeResponse('', { chunks: ['not-bytes'] });
  assert.deepEqual(
    await readOpenRouterBalance({ getSecret: async () => CRED, now: () => fixedNow, fetchImpl: async () => badChunk.response }),
    emptyStatus('invalid'),
  );
  assert.equal(badChunk.spy.readerCanceled, true);
  assert.equal(badChunk.spy.released, true);
});
