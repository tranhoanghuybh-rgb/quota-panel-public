import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTranslator, en, vi } from './i18n/index.mjs';
import { ACTION_I18N_KEYS, formatFriendlyError } from './providers/errors.mjs';
import { filterModels, probeApiConnection } from './providers/models.mjs';

const ONE_MIB = 1024 * 1024;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const TEST_KEYS = Object.freeze({
  alpha: 'test-cred-alpha-001',
  anthropic: 'test-cred-anthropic-002',
  reseller: 'test-cred-reseller-003',
  canary: 'test-cred-leak-canary-999',
});

function makeRecordingFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init, calls.length);
  };
  return { fetchImpl, calls };
}

function makeTrackedStream(chunks, options = {}) {
  const { onCancel, strategy } = options;
  let index = 0;
  const state = { pulled: 0, cancelCalls: 0, cancelReasons: [] };
  const stream = new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      state.pulled += 1;
      controller.enqueue(chunks[index]);
      index += 1;
    },
    cancel(reason) {
      state.cancelCalls += 1;
      state.cancelReasons.push(reason);
      if (typeof onCancel === 'function') return onCancel(reason);
      return undefined;
    },
  }, strategy);
  return { stream, state };
}

function splitUtf8Chunks(text, chunkSize = 0) {
  const buf = Buffer.from(text, 'utf8');
  if (!chunkSize || chunkSize <= 0 || buf.length <= chunkSize) {
    return [new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)];
  }
  const out = [];
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
    out.push(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
  }
  return out;
}

function makeJsonResponse(payload, options = {}) {
  const { status = 200, headers = {}, chunkSize = 0, rawText, strategy } = options;
  const text = rawText !== undefined ? rawText : JSON.stringify(payload);
  const { stream, state } = makeTrackedStream(splitUtf8Chunks(text, chunkSize), { strategy });
  const hdrs = headers instanceof Headers ? headers : new Headers(headers);
  return {
    response: { status, headers: hdrs, body: stream },
    stream,
    state,
  };
}

function makeExactSizeModelsJson(totalBytes, modelId = 'gpt-4o') {
  const prefix = `{"data":[{"id":"${modelId}"}],"pad":"`;
  const suffix = '"}';
  const padBytes = totalBytes - Buffer.byteLength(prefix + suffix, 'utf8');
  assert.ok(padBytes >= 0, 'totalBytes must exceed JSON envelope size');
  const json = `${prefix}${'x'.repeat(padBytes)}${suffix}`;
  assert.equal(Buffer.byteLength(json, 'utf8'), totalBytes);
  return json;
}

function assertNoCredentialLeak(result, secret, label) {
  const serialized = JSON.stringify(result);
  assert.ok(typeof serialized === 'string' && serialized.length > 0, `${label}: serialized result must be non-empty`);
  if (typeof secret === 'string' && secret.length > 0) {
    assert.equal(serialized.includes(secret), false, `${label}: result leaked raw credential`);
    const trimmed = secret.trim();
    if (trimmed.length > 0) {
      assert.equal(serialized.includes(trimmed), false, `${label}: result leaked trimmed credential`);
    }
  }
}

describe('filterModels', () => {
  it('performs case-insensitive substring matching while preserving exact input order', () => {
    const input = ['gpt-4o', 'Claude-3-5-Sonnet', 'deepseek-chat', 'GPT-4o-mini', 'claude-3-haiku'];

    assert.deepEqual(filterModels(input, 'GPT'), ['gpt-4o', 'GPT-4o-mini']);
    assert.deepEqual(filterModels(input, '  cLaUdE  '), ['Claude-3-5-Sonnet', 'claude-3-haiku']);
    assert.deepEqual(filterModels(input, 'SONNET'), ['Claude-3-5-Sonnet']);
    assert.deepEqual(filterModels(input, 'nonexistent-model'), []);
    assert.deepEqual(input, ['gpt-4o', 'Claude-3-5-Sonnet', 'deepseek-chat', 'GPT-4o-mini', 'claude-3-haiku']);
  });

  it('returns a shallow copy for empty, whitespace, omitted, or non-string queries', () => {
    const input = ['z-model', 'a-model', 'm-model'];

    for (const query of [undefined, '', '   ', '\t\n  ', null, 42, true, {}, []]) {
      const result = filterModels(input, query);
      assert.deepEqual(result, input);
      assert.notStrictEqual(result, input, `query=${String(query)} must return a shallow copy`);
      result.push('mutated-entry');
      result[0] = 'overwritten';
      assert.deepEqual(input, ['z-model', 'a-model', 'm-model']);
    }
  });

  it('returns an empty array for non-array inputs', () => {
    for (const invalid of [null, undefined, 'gpt-4o', 123, true, { id: 'gpt-4o' }, new Set(['gpt-4o'])]) {
      assert.deepEqual(filterModels(invalid, 'gpt'), []);
      assert.deepEqual(filterModels(invalid, ''), []);
    }
  });

  it('supports string IDs and { id } objects while skipping invalid or empty entries safely', () => {
    const mixed = [
      'gpt-4o',
      { id: 'Claude-3-5-Sonnet', owned_by: 'anthropic' },
      null,
      undefined,
      42,
      {},
      { id: '' },
      { id: 99 },
      { name: 'gpt-4-without-id' },
      { id: 'gpt-4.1-mini' },
    ];

    assert.deepEqual(filterModels(mixed, 'gpt'), ['gpt-4o', { id: 'gpt-4.1-mini' }]);
    assert.deepEqual(filterModels(mixed, 'sonnet'), [{ id: 'Claude-3-5-Sonnet', owned_by: 'anthropic' }]);
  });
});

describe('probeApiConnection: URL normalization and pre-fetch validation', () => {
  it('rejects empty, whitespace, and non-string URLs without calling fetchImpl', async () => {
    for (const badUrl of ['', '   ', '\t\n', null, undefined, 123]) {
      const { fetchImpl, calls } = makeRecordingFetch(() => {
        throw new Error('fetchImpl must not be called');
      });
      const result = await probeApiConnection({
        baseUrl: badUrl,
        apiKey: TEST_KEYS.alpha,
        fetchImpl,
      });

      assert.equal(calls.length, 0);
      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.equal(result.baseUrl, '');
      assert.equal(result.origin, '');
      assert.equal(result.protocol, 'openai');
      assert.deepEqual(result.error, {
        code: 'EMPTY_URL',
        severity: 'error',
        i18nKey: 'err.invalidUrl',
        action: 'editUrl',
      });
    }

    const { fetchImpl, calls } = makeRecordingFetch(() => {
      throw new Error('fetchImpl must not be called');
    });
    const anthropicEmpty = await probeApiConnection({
      baseUrl: '',
      apiKey: TEST_KEYS.anthropic,
      providerId: 'anthropic',
      fetchImpl,
    });
    assert.equal(calls.length, 0);
    assert.equal(anthropicEmpty.protocol, 'anthropic');
    assert.equal(anthropicEmpty.error.code, 'EMPTY_URL');
  });

  it('rejects insecure HTTP URLs without calling fetchImpl', async () => {
    for (const insecureUrl of ['http://api.deploy.com/v1', 'HTTP://api.deploy.com/v1', 'http:api.deploy.com/v1']) {
      const { fetchImpl, calls } = makeRecordingFetch(() => {
        throw new Error('fetchImpl must not be called');
      });
      const result = await probeApiConnection({
        baseUrl: insecureUrl,
        apiKey: TEST_KEYS.reseller,
        fetchImpl,
      });

      assert.equal(calls.length, 0);
      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.error, {
        code: 'INSECURE_HTTP',
        severity: 'error',
        i18nKey: 'err.invalidUrl',
        action: 'editUrl',
      });
    }
  });

  it('blocks localhost, loopback, hex IPv4, IPv6 loopback, and private hosts without calling fetchImpl', async () => {
    const blockedUrls = [
      'https://localhost:11434/v1',
      'https://127.0.0.1/v1',
      'https://0x7f000001/v1',
      'https://[::1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://10.0.0.1/v1',
      'https://192.168.1.50/v1',
      'https://service.local/v1',
    ];

    for (const blockedUrl of blockedUrls) {
      const { fetchImpl, calls } = makeRecordingFetch(() => {
        throw new Error('fetchImpl must not be called');
      });
      const result = await probeApiConnection({
        baseUrl: blockedUrl,
        apiKey: TEST_KEYS.alpha,
        fetchImpl,
      });

      assert.equal(calls.length, 0, `${blockedUrl} must not trigger fetchImpl`);
      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.error, {
        code: 'LOCAL_HOST_BLOCKED',
        severity: 'error',
        i18nKey: 'err.invalidUrl',
        action: 'editUrl',
      });
    }
  });

  it('rejects malformed, credentialed, query/hash, and path-traversal URLs without calling fetchImpl', async () => {
    const invalidUrls = [
      'ftp://api.deploy.com/v1',
      'https://api.deploy.com/v1?key=1',
      'https://api.deploy.com/v1#frag',
      'https://user:pass@api.deploy.com/v1',
      'https://api.deploy.com/v1/../admin',
    ];

    for (const url of invalidUrls) {
      const { fetchImpl, calls } = makeRecordingFetch(() => {
        throw new Error('fetchImpl must not be called');
      });
      const result = await probeApiConnection({
        baseUrl: url,
        apiKey: TEST_KEYS.alpha,
        fetchImpl,
      });

      assert.equal(calls.length, 0, `${url} must not trigger fetchImpl`);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'INVALID_URL');
      assert.equal(result.error.action, 'editUrl');
    }
  });

  it('rejects empty, whitespace, missing, non-string, and oversized API keys without calling fetchImpl', async () => {
    const badKeys = ['', '   ', '\t', undefined, null, 12345, {}, 'k'.repeat(4097)];

    for (const apiKey of badKeys) {
      const { fetchImpl, calls } = makeRecordingFetch(() => {
        throw new Error('fetchImpl must not be called');
      });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey,
        fetchImpl,
      });

      assert.equal(calls.length, 0);
      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.equal(result.baseUrl, 'https://api.deploy.com/v1');
      assert.equal(result.origin, 'https://api.deploy.com');
      assert.equal(result.protocol, 'openai');
      assert.deepEqual(result.error, {
        code: 'AUTH',
        severity: 'error',
        i18nKey: 'err.auth',
        action: 'editKey',
      });
    }
  });

  it('rejects CRLF, newline, NUL, and control-character header-injection API keys without calling fetchImpl', async () => {
    const injectedKeys = [
      `${TEST_KEYS.alpha}\r\nX-Evil: 1`,
      `${TEST_KEYS.alpha}\n`,
      `${TEST_KEYS.alpha}\r`,
      '\x00test-cred',
      'test-cred\x1falpha',
      'test-cred\x7falpha',
      'test-cred\talpha',
    ];

    for (const apiKey of injectedKeys) {
      const { fetchImpl, calls } = makeRecordingFetch(() => {
        throw new Error('fetchImpl must not be called');
      });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey,
        fetchImpl,
      });

      assert.equal(calls.length, 0, 'injected key must not trigger fetchImpl');
      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.error, {
        code: 'AUTH',
        severity: 'error',
        i18nKey: 'err.auth',
        action: 'editKey',
      });
    }
  });
});

describe('probeApiConnection: OpenAI and custom/reseller success paths', () => {
  it('normalizes bare reseller domain, sends strict GET options, and dedupes/sorts { data } models', async () => {
    const { response } = makeJsonResponse({
      data: [
        { id: 'gpt-4o' },
        { id: 'claude-3-5-sonnet' },
        { id: 'gpt-4o' },
        { id: '  deepseek-chat  ' },
        { id: '' },
        { id: '   ' },
        null,
        {},
      ],
    });
    const { fetchImpl, calls } = makeRecordingFetch(() => response);

    const result = await probeApiConnection({
      baseUrl: 'api.deploy.com',
      apiKey: `  ${TEST_KEYS.reseller}  `,
      providerId: 'custom',
      fetchImpl,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.deploy.com/v1/models');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.redirect, 'error');
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.deepEqual(calls[0].init.headers, {
      Authorization: `Bearer ${TEST_KEYS.reseller}`,
      accept: 'application/json',
    });

    assert.deepEqual(result, {
      ok: true,
      models: ['claude-3-5-sonnet', 'deepseek-chat', 'gpt-4o'],
      baseUrl: 'https://api.deploy.com/v1',
      origin: 'https://api.deploy.com',
      protocol: 'openai',
    });
  });

  it('parses { models } payload format and strips trailing endpoint suffixes from baseUrl', async () => {
    const { response } = makeJsonResponse({
      models: [
        { id: 'gemini-2.5-pro' },
        { id: 'gemini-2.5-flash' },
        { id: 'gemini-2.5-pro' },
      ],
    });
    const { fetchImpl, calls } = makeRecordingFetch(() => response);

    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1/chat/completions',
      apiKey: TEST_KEYS.alpha,
      fetchImpl,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.deploy.com/v1/models');
    assert.deepEqual(result, {
      ok: true,
      models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
      baseUrl: 'https://api.deploy.com/v1',
      origin: 'https://api.deploy.com',
      protocol: 'openai',
    });
  });

  it('tolerates empty model lists on HTTP 200 ({ data: [] }, { models: [] }, and {})', async () => {
    for (const payload of [{ data: [] }, { models: [] }, {}]) {
      const { response } = makeJsonResponse(payload);
      const { fetchImpl } = makeRecordingFetch(() => response);

      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.reseller,
        fetchImpl,
      });

      assert.deepEqual(result, {
        ok: true,
        models: [],
        baseUrl: 'https://api.deploy.com/v1',
        origin: 'https://api.deploy.com',
        protocol: 'openai',
      });
    }
  });
});

describe('probeApiConnection: Anthropic protocol detection and headers', () => {
  it('uses Anthropic headers without Authorization when providerId is anthropic (including custom proxy URL)', async () => {
    const { response } = makeJsonResponse({
      data: [
        { id: 'claude-3-7-sonnet-20250219' },
        { id: 'claude-3-5-haiku-20241022' },
        { id: 'claude-3-7-sonnet-20250219' },
      ],
    });
    const { fetchImpl, calls } = makeRecordingFetch(() => response);

    const result = await probeApiConnection({
      baseUrl: 'https://proxy.deploy.com/claude',
      apiKey: TEST_KEYS.anthropic,
      providerId: 'anthropic',
      fetchImpl,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://proxy.deploy.com/claude/models');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.redirect, 'error');
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.deepEqual(calls[0].init.headers, {
      'x-api-key': TEST_KEYS.anthropic,
      'anthropic-version': '2023-06-01',
      accept: 'application/json',
    });
    assert.equal(Object.keys(calls[0].init.headers).some(k => k.toLowerCase() === 'authorization'), false);

    assert.deepEqual(result, {
      ok: true,
      models: ['claude-3-5-haiku-20241022', 'claude-3-7-sonnet-20250219'],
      baseUrl: 'https://proxy.deploy.com/claude',
      origin: 'https://proxy.deploy.com',
      protocol: 'anthropic',
    });
  });

  it('auto-detects Anthropic protocol from https://api.anthropic.com even without providerId', async () => {
    const { response } = makeJsonResponse({
      data: [{ id: 'claude-sonnet-4-20250514' }, { id: 'claude-3-5-sonnet-20241022' }],
    });
    const { fetchImpl, calls } = makeRecordingFetch(() => response);

    const result = await probeApiConnection({
      baseUrl: 'https://api.anthropic.com',
      apiKey: TEST_KEYS.anthropic,
      fetchImpl,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/models');
    assert.deepEqual(calls[0].init.headers, {
      'x-api-key': TEST_KEYS.anthropic,
      'anthropic-version': '2023-06-01',
      accept: 'application/json',
    });
    assert.equal(Object.keys(calls[0].init.headers).some(k => k.toLowerCase() === 'authorization'), false);

    assert.deepEqual(result, {
      ok: true,
      models: ['claude-3-5-sonnet-20241022', 'claude-sonnet-4-20250514'],
      baseUrl: 'https://api.anthropic.com/v1',
      origin: 'https://api.anthropic.com',
      protocol: 'anthropic',
    });
  });
});

describe('probeApiConnection: HTTP error classification, Retry-After, cancellation, and i18n integration', () => {
  it('classifies 401, 402, 403, 500, 503, and 404, cancels response stream, and formats VI/EN messages', async () => {
    const trEn = createTranslator({ preference: 'en' });
    const trVi = createTranslator({ preference: 'vi' });

    const cases = [
      {
        status: 401,
        code: 'AUTH',
        severity: 'error',
        i18nKey: 'err.auth',
        action: 'editKey',
        expectedEn: en['error.401'],
        expectedVi: vi['error.401'],
      },
      {
        status: 402,
        code: 'PAYMENT',
        severity: 'error',
        i18nKey: 'err.payment',
        action: 'checkBilling',
        expectedEn: en['error.402'],
        expectedVi: vi['error.402'],
      },
      {
        status: 403,
        code: 'FORBIDDEN',
        severity: 'error',
        i18nKey: 'err.forbidden',
        action: 'editKey',
        expectedEn: 'This API key does not have permission to access this endpoint.',
        expectedVi: 'API Key không có quyền truy cập dịch vụ này. Hãy kiểm tra lại key.',
      },
      {
        status: 500,
        code: 'SERVER',
        severity: 'error',
        i18nKey: 'err.server',
        action: 'retry',
        expectedEn: en['error.5xx'],
        expectedVi: vi['error.5xx'],
      },
      {
        status: 503,
        code: 'SERVER',
        severity: 'error',
        i18nKey: 'err.server',
        action: 'retry',
        expectedEn: en['error.5xx'],
        expectedVi: vi['error.5xx'],
      },
      {
        status: 404,
        code: 'NETWORK',
        severity: 'error',
        i18nKey: 'err.network',
        action: 'retry',
        expectedEn: en['error.offline'],
        expectedVi: vi['error.offline'],
      },
    ];

    for (const tc of cases) {
      const { response, state } = makeJsonResponse({ error: { message: 'upstream failed' } }, { status: tc.status });
      const { fetchImpl } = makeRecordingFetch(() => response);

      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.reseller,
        fetchImpl,
      });

      assert.equal(result.ok, false, `HTTP ${tc.status} must fail`);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.error, {
        code: tc.code,
        severity: tc.severity,
        i18nKey: tc.i18nKey,
        action: tc.action,
      });
      assert.equal(state.cancelCalls, 1, `HTTP ${tc.status} must cancel response stream`);

      assert.equal(formatFriendlyError(result.error, trEn.t), tc.expectedEn);
      assert.equal(formatFriendlyError(result.error, trVi.t), tc.expectedVi);

      const actionKey = ACTION_I18N_KEYS[result.error.action];
      assert.ok(actionKey, `HTTP ${tc.status} action should map to ACTION_I18N_KEYS`);
      assert.notEqual(trEn.t(actionKey), actionKey);
      assert.notEqual(trVi.t(actionKey), actionKey);
    }
  });

  it('classifies HTTP 429 with numeric, HTTP-date, capped huge, and missing/invalid Retry-After headers', async () => {
    const trEn = createTranslator({ preference: 'en' });
    const trVi = createTranslator({ preference: 'vi' });

    // Numeric Retry-After (seconds)
    {
      const { response, state } = makeJsonResponse({}, { status: 429, headers: { 'Retry-After': '15' } });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => response,
      });

      assert.equal(result.ok, false);
      assert.deepEqual(result.error, {
        code: 'RATE_LIMIT',
        severity: 'resting',
        i18nKey: 'err.rateLimit',
        action: null,
        retryAfterMs: 15000,
      });
      assert.equal(state.cancelCalls, 1);
      assert.equal(formatFriendlyError(result.error, trEn.t), en['error.429']);
      assert.equal(formatFriendlyError(result.error, trVi.t), vi['error.429']);
    }

    // HTTP-date Retry-After (~60 seconds in the future)
    {
      const futureDate = new Date(Date.now() + 60_000).toUTCString();
      const { response, state } = makeJsonResponse({}, { status: 429, headers: { 'Retry-After': futureDate } });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => response,
      });

      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'RATE_LIMIT');
      assert.equal(result.error.severity, 'resting');
      assert.equal(result.error.action, null);
      assert.ok(Number.isFinite(result.error.retryAfterMs), 'HTTP-date Retry-After must parse to finite ms');
      assert.ok(
        result.error.retryAfterMs >= 45_000 && result.error.retryAfterMs <= 65_000,
        `expected retryAfterMs near 60000ms, got ${result.error.retryAfterMs}`,
      );
      assert.equal(state.cancelCalls, 1);
    }

    // Past HTTP-date clamps to 0
    {
      const pastDate = new Date(Date.now() - 60_000).toUTCString();
      const { response } = makeJsonResponse({}, { status: 429, headers: { 'Retry-After': pastDate } });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => response,
      });
      assert.equal(result.error.retryAfterMs, 0);
    }

    // Huge numeric & far-future HTTP-date values cap at 24h (MAX_RETRY_AFTER_MS)
    {
      const { response: respNum } = makeJsonResponse({}, { status: 429, headers: { 'Retry-After': '999999999' } });
      const resNum = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => respNum,
      });
      assert.equal(resNum.error.retryAfterMs, MAX_RETRY_AFTER_MS);

      const farFuture = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toUTCString();
      const { response: respDate } = makeJsonResponse({}, { status: 429, headers: { 'Retry-After': farFuture } });
      const resDate = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => respDate,
      });
      assert.equal(resDate.error.retryAfterMs, MAX_RETRY_AFTER_MS);
    }

    // Plain object headers (lowercase key) and invalid/missing Retry-After
    {
      const { stream, state } = makeTrackedStream(splitUtf8Chunks('{}'));
      const resPlain = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({ status: 429, headers: { 'retry-after': '2.5' }, body: stream }),
      });
      assert.equal(resPlain.error.retryAfterMs, 2500);
      assert.equal(state.cancelCalls, 1);

      const { response: respBad } = makeJsonResponse({}, { status: 429, headers: { 'Retry-After': 'not-a-valid-date' } });
      const resBad = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => respBad,
      });
      assert.equal(resBad.error.retryAfterMs, undefined);
    }
  });
});

describe('probeApiConnection: network, timeout, and redirect errors', () => {
  it('classifies TimeoutError, AbortError, ETIMEDOUT, ABORT_ERR, and wrapped cause TimeoutError as TIMEOUT', async () => {
    const timeoutErrors = [
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('operation aborted'), { code: 'ABORT_ERR' }),
      new TypeError('fetch failed', { cause: Object.assign(new Error('upstream timeout'), { name: 'TimeoutError' }) }),
    ];

    const trEn = createTranslator({ preference: 'en' });
    const trVi = createTranslator({ preference: 'vi' });

    for (const err of timeoutErrors) {
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => { throw err; },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.error, {
        code: 'TIMEOUT',
        severity: 'error',
        i18nKey: 'err.timeout',
        action: 'retry',
      });
      assert.equal(formatFriendlyError(result.error, trEn.t), en['error.timeout']);
      assert.equal(formatFriendlyError(result.error, trVi.t), vi['error.timeout']);
    }
  });

  it('aborts a stalled request using real AbortSignal.timeout(30) and returns TIMEOUT cleanly', async () => {
    let observedSignal = null;
    let aborted = false;

    const stalledFetch = (_url, init) => new Promise((_resolve, reject) => {
      observedSignal = init.signal;
      if (init.signal.aborted) {
        aborted = true;
        reject(init.signal.reason);
        return;
      }
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(init.signal.reason);
      }, { once: true });
    });

    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      timeoutMs: 30,
      fetchImpl: stalledFetch,
    });

    assert.ok(observedSignal instanceof AbortSignal);
    assert.equal(aborted, true);
    assert.equal(observedSignal.aborted, true);
    assert.equal(result.ok, false);
    assert.deepEqual(result.models, []);
    assert.deepEqual(result.error, {
      code: 'TIMEOUT',
      severity: 'error',
      i18nKey: 'err.timeout',
      action: 'retry',
    });
  });

  it('classifies generic network failures and redirect errors as NETWORK', async () => {
    const errors = [
      new TypeError('fetch failed'),
      new TypeError('unexpected redirect'),
      new Error('ECONNRESET'),
    ];

    for (const err of errors) {
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => { throw err; },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(result.models, []);
      assert.deepEqual(result.error, {
        code: 'NETWORK',
        severity: 'error',
        i18nKey: 'err.network',
        action: 'retry',
      });
    }
  });
});

describe('probeApiConnection: 1 MiB body cap and malformed body defense', () => {
  it('cancels stream reader and releases lock when ReadableStream exceeds 1 MiB across multiple chunks', async () => {
    // 24 chunks of 64 KiB = 1.5 MiB; reader must stop and cancel once total > 1 MiB (chunk 17)
    const chunks = Array.from({ length: 24 }, () => new Uint8Array(64 * 1024).fill(0x61));
    const { stream, state } = makeTrackedStream(chunks);

    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => ({ status: 200, headers: new Headers(), body: stream }),
    });

    assert.equal(result.ok, false);
    assert.deepEqual(result.models, []);
    assert.equal(result.error.code, 'SERVER');
    assert.equal(state.cancelCalls, 1, 'oversized ReadableStream must call cancel()');
    assert.equal(stream.locked, false, 'reader lock must be released');
    assert.ok(state.pulled < chunks.length, 'must stop pulling remaining chunks after exceeding cap');
  });

  it('invokes reader.cancel() and reader.releaseLock() directly on custom oversized stream body', async () => {
    let reads = 0;
    let cancelCalls = 0;
    let releaseLockCalls = 0;

    const customBody = {
      getReader() {
        return {
          async read() {
            reads += 1;
            return { done: false, value: new Uint8Array(400 * 1024).fill(0x61) };
          },
          async cancel() {
            cancelCalls += 1;
          },
          releaseLock() {
            releaseLockCalls += 1;
          },
        };
      },
    };

    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => ({ status: 200, headers: new Headers(), body: customBody }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'SERVER');
    assert.equal(reads, 3);
    assert.equal(cancelCalls, 1);
    assert.equal(releaseLockCalls, 1);
  });

  it('cancels body immediately without reading when Content-Length exceeds 1 MiB', async () => {
    let cancelCalls = 0;
    let getReaderCalls = 0;

    const lazyBody = {
      async cancel() {
        cancelCalls += 1;
      },
      getReader() {
        getReaderCalls += 1;
        throw new Error('getReader must not be called when Content-Length > 1 MiB');
      },
    };

    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'Content-Length': String(ONE_MIB + 1) }),
        body: lazyBody,
      }),
    });

    assert.equal(result.ok, false);
    assert.deepEqual(result.models, []);
    assert.equal(result.error.code, 'SERVER');
    assert.equal(cancelCalls, 1);
    assert.equal(getReaderCalls, 0);
  });

  it('accepts an exact 1 MiB valid JSON payload and rejects 1 MiB + 1 byte', async () => {
    const exactJson = makeExactSizeModelsJson(ONE_MIB, 'gpt-4o');
    const { response: okResp } = makeJsonResponse(null, {
      rawText: exactJson,
      chunkSize: 64 * 1024,
      headers: { 'Content-Length': String(ONE_MIB) },
    });

    const okResult = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => okResp,
    });

    assert.equal(okResult.ok, true);
    assert.deepEqual(okResult.models, ['gpt-4o']);

    const overJson = makeExactSizeModelsJson(ONE_MIB + 1, 'gpt-4o');
    const { response: overResp, stream: overStream, state: overState } = makeJsonResponse(null, {
      rawText: overJson,
      chunkSize: 64 * 1024,
      strategy: { highWaterMark: 0 },
    });

    const overResult = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => overResp,
    });

    assert.equal(overResult.ok, false);
    assert.equal(overResult.error.code, 'SERVER');
    assert.equal(overState.cancelCalls, 1);
    assert.equal(overStream.locked, false);
  });

  it('rejects HTML/invalid JSON, non-object JSON roots, and invalid UTF-8 bytes as SERVER', async () => {
    // HTML error page on HTTP 200
    {
      const { response } = makeJsonResponse(null, {
        rawText: '<!doctype html><html><body>502 Bad Gateway</body></html>',
      });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => response,
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SERVER');
    }

    // Non-object JSON roots (array, null, primitive)
    for (const rawText of ['["gpt-4o"]', 'null', '123', '"hello"']) {
      const { response } = makeJsonResponse(null, { rawText });
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => response,
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SERVER');
    }

    // Invalid UTF-8 byte sequence (rejected by TextDecoder fatal: true)
    {
      const { stream } = makeTrackedStream([new Uint8Array([0xff, 0xfe, 0xfd, 0x80])]);
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({ status: 200, headers: new Headers(), body: stream }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SERVER');
    }
  });

  it('supports response.text() fallback when body is absent and enforces the 1 MiB UTF-8 byte cap', async () => {
    // Valid JSON within cap
    {
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers(),
          body: null,
          text: async () => JSON.stringify({ data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }] }),
        }),
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.models, ['deepseek-chat', 'deepseek-reasoner']);
    }

    // Exact 1 MiB valid JSON via text() fallback
    {
      const exactJson = makeExactSizeModelsJson(ONE_MIB, 'gpt-4o');
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers(),
          text: async () => exactJson,
        }),
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.models, ['gpt-4o']);
    }

    // Exceeding 1 MiB via text() fallback (ASCII 1 MiB + 1 byte)
    {
      const overJson = makeExactSizeModelsJson(ONE_MIB + 1, 'gpt-4o');
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers(),
          text: async () => overJson,
        }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SERVER');
    }

    // Multi-byte UTF-8 text whose .length < 1 MiB but byteLength > 1 MiB
    {
      const multiByte = `{"data":[{"id":"gpt-4o"}],"pad":"${'é'.repeat(600_000)}"}`;
      assert.ok(multiByte.length < ONE_MIB);
      assert.ok(Buffer.byteLength(multiByte, 'utf8') > ONE_MIB);
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers(),
          text: async () => multiByte,
        }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SERVER');
    }

    // Timeout while reading via text() fallback
    {
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: TEST_KEYS.alpha,
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers(),
          text: async () => { throw Object.assign(new Error('read aborted'), { name: 'AbortError' }); },
        }),
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'TIMEOUT');
    }
  });
});

describe('probeApiConnection: zero credential leakage invariant', () => {
  it('never leaks apiKey in any returned result across success and every failure mode', async () => {
    const canary = TEST_KEYS.canary;
    const trEn = createTranslator({ preference: 'en' });
    const trVi = createTranslator({ preference: 'vi' });

    const scenarios = [
      {
        label: 'openai-success',
        run: () => probeApiConnection({
          baseUrl: 'api.deploy.com',
          apiKey: canary,
          fetchImpl: async () => makeJsonResponse({ data: [{ id: 'gpt-4o' }] }).response,
        }),
      },
      {
        label: 'anthropic-success',
        run: () => probeApiConnection({
          baseUrl: 'https://api.anthropic.com',
          apiKey: canary,
          providerId: 'anthropic',
          fetchImpl: async () => makeJsonResponse({ data: [{ id: 'claude-3-5-sonnet' }] }).response,
        }),
      },
      {
        label: 'url-empty',
        run: () => probeApiConnection({ baseUrl: '', apiKey: canary, fetchImpl: async () => { throw new Error('unused'); } }),
      },
      {
        label: 'url-insecure-http',
        run: () => probeApiConnection({ baseUrl: 'http://api.deploy.com/v1', apiKey: canary, fetchImpl: async () => { throw new Error('unused'); } }),
      },
      {
        label: 'url-localhost-blocked',
        run: () => probeApiConnection({ baseUrl: 'https://127.0.0.1/v1', apiKey: canary, fetchImpl: async () => { throw new Error('unused'); } }),
      },
      {
        label: 'auth-crlf-injection',
        run: () => probeApiConnection({ baseUrl: 'https://api.deploy.com/v1', apiKey: `${canary}\r\nX-Inject: 1`, fetchImpl: async () => { throw new Error('unused'); } }),
      },
      {
        label: 'http-401-echoing-secret',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => makeJsonResponse({ error: `Invalid key ${canary}` }, { status: 401 }).response,
        }),
      },
      {
        label: 'http-429-rate-limit',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => makeJsonResponse({ error: canary }, { status: 429, headers: { 'Retry-After': '10' } }).response,
        }),
      },
      {
        label: 'http-500-echoing-secret',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => makeJsonResponse({ error: `Crash for ${canary}` }, { status: 500 }).response,
        }),
      },
      {
        label: 'timeout-error-echoing-secret',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => { throw Object.assign(new Error(`timeout for ${canary}`), { name: 'TimeoutError' }); },
        }),
      },
      {
        label: 'network-error-echoing-secret',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => { throw new TypeError(`network failed with Authorization: Bearer ${canary}`); },
        }),
      },
      {
        label: 'body-too-large-stream',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => ({
            status: 200,
            headers: new Headers(),
            body: makeTrackedStream([new Uint8Array(ONE_MIB + 16).fill(0x61)]).stream,
          }),
        }),
      },
      {
        label: 'body-too-large-content-length',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => ({
            status: 200,
            headers: new Headers({ 'Content-Length': String(ONE_MIB + 100) }),
            body: makeTrackedStream([Buffer.from(canary, 'utf8')]).stream,
          }),
        }),
      },
      {
        label: 'invalid-json-echoing-secret',
        run: () => probeApiConnection({
          baseUrl: 'https://api.deploy.com/v1',
          apiKey: canary,
          fetchImpl: async () => makeJsonResponse(null, { rawText: `<html>${canary}</html>` }).response,
        }),
      },
    ];

    for (const scenario of scenarios) {
      const result = await scenario.run();
      assertNoCredentialLeak(result, canary, scenario.label);
      if (result.error) {
        assert.equal(formatFriendlyError(result.error, trEn.t, { extraSecrets: [canary] }).includes(canary), false);
        assert.equal(formatFriendlyError(result.error, trVi.t, { extraSecrets: [canary] }).includes(canary), false);
      }
    }
  });
});

describe('probeApiConnection: review regression cases', () => {
  it('rejects non-ASCII, emoji, Unicode-linebreak, C1-control, and embedded-space API keys as AUTH without calling fetchImpl', async () => {
    const badKeys = [
      'tài-khoản-001',
      'test-cred-🔑-001',
      'test-cred\u2028alpha',
      'test-cred\u2029alpha',
      'test-cred\u0085alpha',
      'test cred alpha 001',
    ];
    for (const badKey of badKeys) {
      let called = false;
      const result = await probeApiConnection({
        baseUrl: 'https://api.deploy.com/v1',
        apiKey: badKey,
        fetchImpl: async () => { called = true; throw new Error('must not call fetchImpl'); },
      });
      assert.equal(called, false, `fetchImpl called for badKey ${JSON.stringify(badKey)}`);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'AUTH');
      assert.equal(result.error.action, 'editKey');
      assertNoCredentialLeak(result, badKey, 'bad-key');
    }
  });

  it('parses string-entry { models: [...] } payloads deduped and sorted', async () => {
    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => makeJsonResponse({ models: ['model-b', 'model-a', 'model-b', '  model-c  '] }).response,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.models, ['model-a', 'model-b', 'model-c']);
  });

  it('classifies ReadableStream reader.read() timeout error as TIMEOUT and releases lock', async () => {
    let cancelled = false;
    let released = false;
    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers(),
        body: {
          getReader() {
            return {
              async read() { throw Object.assign(new Error('stream timed out'), { name: 'TimeoutError' }); },
              async cancel() { cancelled = true; },
              releaseLock() { released = true; },
            };
          },
        },
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TIMEOUT');
    assert.equal(cancelled, true);
    assert.equal(released, true);
  });

  it('caps parsed model entries at 5000, caps ID length at 256, and skips ASCII/C1 control-char model IDs', async () => {
    // 5050 unique short IDs (< 1 MiB JSON) -> capped at 5000
    const many = Array.from({ length: 5050 }, (_, i) => `m${i}`);
    const cappedRes = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => makeJsonResponse({ models: many }).response,
    });
    assert.equal(cappedRes.ok, true);
    assert.equal(cappedRes.models.length, 5000);

    // ID length boundary (256 kept, 257 skipped) + ASCII/C1 control characters skipped
    const maxLenId = 'm'.repeat(256);
    const overLenId = 'x'.repeat(257);
    const mixedRes = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      fetchImpl: async () => makeJsonResponse({
        data: [
          { id: 'valid-model' },
          { id: maxLenId },
          { id: overLenId },
          { id: 'bad\x00model' },
          { id: 'bad\nmodel' },
          { id: 'bad\rmodel' },
          { id: 'bad\tmodel' },
          { id: 'bad\x1fmodel' },
          { id: 'bad\x7fmodel' },
          { id: 'bad\x80model' },
          { id: 'bad\x85model' },
          { id: 'bad\x9fmodel' },
          { id: 'trailing-newline\n' },
          { id: '  spaced-valid  ' },
        ],
      }).response,
    });
    assert.equal(mixedRes.ok, true);
    assert.deepEqual(mixedRes.models, [maxLenId, 'spaced-valid', 'valid-model']);
  });

  it('clamps fractional < 1ms timeoutMs to at least 1ms instead of 0ms', async () => {
    let seenSignal = null;
    const result = await probeApiConnection({
      baseUrl: 'https://api.deploy.com/v1',
      apiKey: TEST_KEYS.alpha,
      timeoutMs: 0.5,
      fetchImpl: async (_url, init) => {
        seenSignal = init.signal;
        return makeJsonResponse({ data: [{ id: 'gpt-4o' }] }).response;
      },
    });
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(result.ok, true);
    assert.deepEqual(result.models, ['gpt-4o']);
  });
});
