import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PING_PROMPT, pingCloudApiPool, pingEnabledWorkers } from './worker-ping.mjs';

function makeClock(steps) {
  let idx = 0;
  return () => steps[Math.min(idx++, steps.length - 1)];
}

function makeStreamResponse(chunks, { status = 200, headers = {} } = {}) {
  let cancelled = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    status,
    headers,
    body,
    wasCancelled: () => cancelled,
  };
}

describe('pingCloudApiPool (ORCH-04-AC01)', () => {
  it('exports read-only minimal PING_PROMPT', () => {
    assert.equal(PING_PROMPT, 'Reply ONLY: PONG');
  });

  it('pings OpenAI-compatible pool with Bearer auth, strict redirect:error, and max_tokens: 16', async () => {
    let seenUrl = '';
    let seenInit = null;
    const fetchImpl = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return makeStreamResponse([
        JSON.stringify({ choices: [{ message: { content: 'PONG' } }] }),
      ]);
    };

    const res = await pingCloudApiPool({
      pool: { id: 'deepseek-1', provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat' },
      apiKey: 'test-cred-001',
      fetchImpl,
      timeoutMs: 5000,
      now: makeClock([1000, 1142]),
      locale: 'en',
    });

    assert.equal(seenUrl, 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(seenInit.method, 'POST');
    assert.equal(seenInit.redirect, 'error');
    assert.equal(seenInit.headers.Authorization, 'Bearer test-cred-001');
    assert.equal(seenInit.headers['x-api-key'], undefined);
    const parsedBody = JSON.parse(seenInit.body);
    assert.equal(parsedBody.model, 'deepseek-chat');
    assert.equal(parsedBody.max_tokens, 16);
    assert.deepEqual(parsedBody.messages, [{ role: 'user', content: PING_PROMPT }]);

    assert.deepEqual(res, {
      id: 'deepseek-1',
      ok: true,
      latencyMs: 142,
      status: 'ok',
      errorCode: null,
      message: 'PONG',
    });
  });

  it('pings Anthropic pool with x-api-key and anthropic-version headers', async () => {
    let seenUrl = '';
    let seenInit = null;
    const fetchImpl = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return makeStreamResponse([
        JSON.stringify({ content: [{ type: 'text', text: 'PONG' }] }),
      ]);
    };

    const res = await pingCloudApiPool({
      pool: { id: 'claude-api', provider: 'anthropic', base_url: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' },
      apiKey: 'test-cred-002',
      fetchImpl,
      now: makeClock([500, 588]),
      locale: 'vi',
    });

    assert.equal(seenUrl, 'https://api.anthropic.com/v1/messages');
    assert.equal(seenInit.headers['x-api-key'], 'test-cred-002');
    assert.equal(seenInit.headers['anthropic-version'], '2023-06-01');
    assert.equal(seenInit.headers.Authorization, undefined);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'ok');
    assert.equal(res.latencyMs, 88);
    assert.equal(res.message, 'PONG');
  });

  it('blocks insecure HTTP and local/private SSRF hosts without making any network call', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return makeStreamResponse(['{}']);
    };

    const httpRes = await pingCloudApiPool({
      pool: { id: 'bad-http', base_url: 'http://api.example.com/v1' },
      apiKey: 'test-cred-003',
      fetchImpl,
      locale: 'en',
    });
    assert.equal(httpRes.ok, false);
    assert.equal(httpRes.status, 'error');
    assert.equal(httpRes.errorCode, 'INSECURE_HTTP');

    const ssrfRes = await pingCloudApiPool({
      pool: { id: 'bad-local', base_url: 'https://127.0.0.1/v1' },
      apiKey: 'test-cred-003',
      fetchImpl,
      locale: 'en',
    });
    assert.equal(ssrfRes.ok, false);
    assert.equal(ssrfRes.errorCode, 'LOCAL_HOST_BLOCKED');
    assert.equal(calls, 0);
  });

  it('maps 401, 429, 503, timeout, and network errors cleanly with zero secret leakage', async () => {
    const secret = 'test-cred-secret-xyz-999';

    const r401 = await pingCloudApiPool({
      pool: { id: 'p1', base_url: 'https://api.example.com/v1' },
      apiKey: secret,
      fetchImpl: async () => makeStreamResponse(['unauthorized'], { status: 401 }),
      locale: 'en',
    });
    assert.equal(r401.ok, false);
    assert.equal(r401.status, 'error');
    assert.equal(r401.errorCode, 'AUTH');
    assert.equal(r401.message.includes(secret), false);

    const r429 = await pingCloudApiPool({
      pool: { id: 'p2', base_url: 'https://api.example.com/v1' },
      apiKey: secret,
      fetchImpl: async () => makeStreamResponse(['limited'], { status: 429 }),
      locale: 'vi',
    });
    assert.equal(r429.ok, false);
    assert.equal(r429.status, 'resting');
    assert.equal(r429.errorCode, 'RATE_LIMIT');

    const rTimeout = await pingCloudApiPool({
      pool: { id: 'p3', base_url: 'https://api.example.com/v1' },
      apiKey: secret,
      fetchImpl: async () => {
        const err = new Error(`Timed out with ${secret}`);
        err.name = 'TimeoutError';
        throw err;
      },
      locale: 'en',
    });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.errorCode, 'TIMEOUT');
    assert.equal(rTimeout.message.includes(secret), false);

    const rEcho = await pingCloudApiPool({
      pool: { id: 'p4', base_url: 'https://api.example.com/v1' },
      apiKey: secret,
      fetchImpl: async () => makeStreamResponse([
        JSON.stringify({ choices: [{ message: { content: `PONG ${secret}` } }] }),
      ]),
      locale: 'en',
    });
    assert.equal(rEcho.ok, true);
    assert.equal(rEcho.message.includes(secret), false);
    assert.match(rEcho.message, /\[REDACTED\]/);
  });

  it('enforces bounded 64 KiB body reads via Content-Length and streaming cap', async () => {
    const tooLargeHeader = makeStreamResponse(['{"choices":[]}'], {
      status: 200,
      headers: { 'Content-Length': String(64 * 1024 + 1) },
    });
    const resHeader = await pingCloudApiPool({
      pool: { id: 'big-hdr', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-004',
      fetchImpl: async () => tooLargeHeader,
      locale: 'en',
    });
    assert.equal(resHeader.ok, false);
    assert.equal(resHeader.errorCode, 'SERVER');
    assert.equal(tooLargeHeader.wasCancelled(), true);

    const oversizedChunks = Array.from({ length: 10 }, () => 'A'.repeat(8 * 1024));
    const tooLargeStream = makeStreamResponse(oversizedChunks, { status: 200 });
    const resStream = await pingCloudApiPool({
      pool: { id: 'big-stream', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-004',
      fetchImpl: async () => tooLargeStream,
      locale: 'en',
    });
    assert.equal(resStream.ok, false);
    assert.equal(resStream.errorCode, 'SERVER');
    assert.equal(tooLargeStream.wasCancelled(), true);
  });

  it('handles 402, 503, invalid API key, non-JSON 200, error JSON 200, and response.text() fallback', async () => {
    const invalidKey = await pingCloudApiPool({
      pool: { id: 'bad-key', base_url: 'https://api.example.com/v1' },
      apiKey: 'bad\nkey',
      fetchImpl: async () => {
        throw new Error('must not call fetch');
      },
      locale: 'en',
    });
    assert.equal(invalidKey.ok, false);
    assert.equal(invalidKey.errorCode, 'AUTH');

    const r402 = await pingCloudApiPool({
      pool: { id: 'pay', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-006',
      fetchImpl: async () => makeStreamResponse(['payment'], { status: 402 }),
      locale: 'en',
    });
    assert.equal(r402.errorCode, 'PAYMENT');

    const r503 = await pingCloudApiPool({
      pool: { id: 'srv', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-006',
      fetchImpl: async () => makeStreamResponse(['busy'], { status: 503 }),
      locale: 'en',
    });
    assert.equal(r503.errorCode, 'SERVER');

    const rHtml = await pingCloudApiPool({
      pool: { id: 'html', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-006',
      fetchImpl: async () => ({ status: 200, headers: {}, text: async () => '<html>login</html>' }),
      locale: 'en',
    });
    assert.equal(rHtml.ok, false);
    assert.equal(rHtml.errorCode, 'SERVER');

    const rErrBody = await pingCloudApiPool({
      pool: { id: 'err-json', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-006',
      fetchImpl: async () => ({ status: 200, headers: {}, text: async () => '{"error":{"message":"bad"}}' }),
      locale: 'en',
    });
    assert.equal(rErrBody.ok, false);
    assert.equal(rErrBody.errorCode, 'SERVER');

    const rTextOk = await pingCloudApiPool({
      pool: { id: 'text-ok', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-006',
      fetchImpl: async () => ({
        status: 200,
        headers: {},
        text: async () => JSON.stringify({ choices: [{ message: { content: 'PONG' } }] }),
      }),
      locale: 'en',
    });
    assert.equal(rTextOk.ok, true);
    assert.equal(rTextOk.message, 'PONG');
  });

  it('redacts full 75-char non-sk tokens and offset-truncated sk-proj tokens BEFORE slicing to 64 chars (P0-SEC-2)', async () => {
    const longToken = `tok_enterprise_${'a1b2c3d4e5'.repeat(6)}`;
    assert.equal(longToken.length, 75);

    const rLong = await pingCloudApiPool({
      pool: { id: 'p-long', base_url: 'https://api.example.com/v1' },
      apiKey: longToken,
      fetchImpl: async () => makeStreamResponse([
        JSON.stringify({ choices: [{ message: { content: longToken } }] }),
      ]),
      locale: 'en',
    });
    assert.equal(rLong.ok, true);
    assert.equal(rLong.message, '[REDACTED]');
    assert.equal(rLong.message.includes('tok_enterprise_'), false);
    assert.equal(rLong.message.includes(longToken.slice(0, 16)), false);

    const rLongAnthropic = await pingCloudApiPool({
      pool: { id: 'p-long-ant', provider: 'anthropic', base_url: 'https://api.anthropic.com/v1' },
      apiKey: longToken,
      fetchImpl: async () => makeStreamResponse([
        JSON.stringify({ content: [{ type: 'text', text: `PONG ${longToken}` }] }),
      ]),
      locale: 'en',
    });
    assert.equal(rLongAnthropic.ok, true);
    assert.equal(rLongAnthropic.message, 'PONG [REDACTED]');
    assert.equal(rLongAnthropic.message.includes('tok_enterprise_'), false);

    const skProj = ['sk', 'proj', 'OffsetSecret9876543210abcdef'].join('-');
    const gluedOffsetPayload = `${'A'.repeat(55)}${skProj}`;
    const spacedOffsetPayload = `${'A'.repeat(54)} ${skProj}`;
    const rOffsetOwn = await pingCloudApiPool({
      pool: { id: 'p-offset-own', base_url: 'https://api.example.com/v1' },
      apiKey: skProj,
      fetchImpl: async () => makeStreamResponse([
        JSON.stringify({ choices: [{ message: { content: gluedOffsetPayload } }] }),
      ]),
      locale: 'en',
    });
    assert.equal(rOffsetOwn.ok, true);
    assert.ok(rOffsetOwn.message.length <= 64);
    assert.equal(rOffsetOwn.message.includes('sk-proj'), false);
    assert.equal(rOffsetOwn.message.includes('Offset'), false);

    const rOffsetOther = await pingCloudApiPool({
      pool: { id: 'p-offset-other', base_url: 'https://api.example.com/v1' },
      apiKey: 'test-cred-other-009',
      fetchImpl: async () => makeStreamResponse([
        JSON.stringify({ choices: [{ message: { content: spacedOffsetPayload } }] }),
      ]),
      locale: 'en',
    });
    assert.equal(rOffsetOther.ok, true);
    assert.ok(rOffsetOther.message.length <= 64);
    assert.equal(rOffsetOther.message.includes('sk-proj'), false);
    assert.equal(rOffsetOther.message.includes('Offset'), false);
  });
});

describe('pingEnabledWorkers (ORCH-04-AC01)', () => {
  it('filters strictly to enabled === true and never pings disabled accounts', async () => {
    const pinged = [];
    const rows = [
      { id: 'codex1', pool: 'codex', enabled: true },
      { id: 'codex2', pool: 'codex', enabled: false },
      { id: 'api-off', engine: 'openai-compatible', base_url: 'https://api.example.com/v1', enabled: false },
      { id: 'api-missing-flag', engine: 'openai-compatible', base_url: 'https://api.example.com/v1' },
      { id: 'api-on', engine: 'openai-compatible', base_url: 'https://api.example.com/v1', enabled: true },
    ];

    const results = await pingEnabledWorkers({
      rows,
      getApiKey: async row => {
        pinged.push(`key:${row.id}`);
        return 'test-cred-005';
      },
      pingNativeWorker: async (row, opts) => {
        pinged.push(`native:${row.id}`);
        assert.equal(opts.prompt, PING_PROMPT);
        return { ok: true, latencyMs: 31, message: 'PONG' };
      },
      fetchImpl: async () => makeStreamResponse([
        JSON.stringify({ choices: [{ message: { content: 'PONG' } }] }),
      ]),
    });

    assert.deepEqual(results.map(item => item.id), ['codex1', 'api-on']);
    assert.deepEqual(pinged.sort(), ['key:api-on', 'native:codex1']);
    assert.equal(results.every(item => item.ok), true);
  });

  it('bounds concurrency to max 4, preserves result order, and never throws uncaught errors', async () => {
    let active = 0;
    let peak = 0;
    const rows = Array.from({ length: 9 }, (_, i) => ({
      id: `worker-${i}`,
      pool: 'codex',
      enabled: true,
    }));

    const results = await pingEnabledWorkers({
      rows,
      pingNativeWorker: async row => {
        active += 1;
        peak = Math.max(peak, active);
        const idx = Number(row.id.split('-')[1]);
        await new Promise(resolve => setTimeout(resolve, (9 - idx) * 5));
        active -= 1;
        if (idx === 4) {
          throw new Error('Synthetic failure with Bearer test-cred-leak-999');
        }
        return { ok: true, latencyMs: 10 + idx, message: 'PONG' };
      },
    });

    assert.ok(peak > 1, `expected parallel execution, got peak=${peak}`);
    assert.ok(peak <= 4, `expected concurrency <= 4, got peak=${peak}`);
    assert.deepEqual(results.map(r => r.id), rows.map(r => r.id));
    assert.equal(results[4].ok, false);
    assert.equal(results[4].status, 'error');
    assert.equal(results[4].message.includes('test-cred-leak-999'), false);
    assert.equal(results[0].ok, true);
    assert.equal(results[8].ok, true);
  });

  it('routes configured cline and native engines with base_url to pingNativeWorker instead of Cloud API fetch', async () => {
    const nativeIds = [];
    let fetchCalls = 0;
    let apiKeyCalls = 0;
    const rows = [
      { id: 'cline', engine: 'cline', pool: 'cline', provider: 'deepseek', model: 'deepseek-chat', base_url: 'https://api.deepseek.com/v1', enabled: true },
      { id: 'cline-pool-only', pool: 'cline', base_url: 'https://api.deepseek.com/v1', enabled: true },
      { id: 'codex1', engine: 'codex', base_url: 'https://proxy.example.com/v1', enabled: true },
      { id: 'claude1', engine: 'claude', base_url: 'https://proxy.example.com/v1', enabled: true },
      { id: 'gemini1', engine: 'gemini-cli', base_url: 'https://proxy.example.com/v1', enabled: true },
    ];

    const results = await pingEnabledWorkers({
      rows,
      getApiKey: async () => {
        apiKeyCalls += 1;
        return 'should-not-be-requested';
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return makeStreamResponse(['{"choices":[{"message":{"content":"PONG"}}]}']);
      },
      pingNativeWorker: async (row, opts) => {
        nativeIds.push(row.id);
        assert.equal(opts.prompt, PING_PROMPT);
        return { ok: true, latencyMs: 25, message: 'PONG' };
      },
    });

    assert.equal(fetchCalls, 0);
    assert.equal(apiKeyCalls, 0);
    assert.deepEqual(nativeIds.sort(), rows.map(r => r.id).sort());
    assert.equal(results.every(r => r.ok && r.message === 'PONG'), true);
  });
});
