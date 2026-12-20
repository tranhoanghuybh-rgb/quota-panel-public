import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readAntigravity, readAntigravityPools, readAntigravityQuota } from './antigravity.mjs';

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'antigravity-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });

  async function hub(id, modified, overrides = {}) {
    const path = join(dir, `hub_${id}.json`);
    await writeFile(path, JSON.stringify({
      pid: process.pid,
      httpPort: server.address().port,
      csrfToken: 'test-token',
      ...overrides,
    }));
    await utimes(path, modified, modified);
  }

  return { dir, hub };
}

test('selects the newest live hub and returns only normalized quota fields', async t => {
  let request;
  const { dir, hub } = await fixture(t, (req, res) => {
    request = [req.method, req.url, req.headers['x-codeium-csrf-token']];
    res.end(JSON.stringify({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [
      { label: 'Model A', quotaInfo: { remainingFraction: 0.25, resetTime: '2026-12-18T00:00:00Z' } },
      { label: 'Model B', quotaInfo: { remainingFraction: 0 } },
      { label: 'Model C' },
    ] } } }));
  });
  await hub(1, 100, { csrfToken: 'older-token' });
  await hub(2, 200);
  await hub(3, 300, { pid: 2147483647, csrfToken: 'stale-token' });
  await writeFile(join(dir, 'hub_4.json'), '{');
  assert.deepEqual(await readAntigravityQuota(dir), [
    { label: 'Model A', remainingPercent: 25, resetTime: '2026-12-18T00:00:00Z' },
    { label: 'Model B', remainingPercent: 0, resetTime: 'N/A' },
    { label: 'Model C', remainingPercent: 'N/A', resetTime: 'N/A' },
  ]);
  assert.deepEqual(request, [
    'POST', '/exa.language_server_pb.LanguageServerService/GetUserStatus', 'test-token',
  ]);
});

test('returns N/A with no hub, on HTTP error, and on timeout', async t => {
  let status = 403;
  const { dir, hub } = await fixture(t, (_req, res) => {
    if (status) res.writeHead(status).end();
    else res.writeHead(200).flushHeaders();
  });
  assert.equal(await readAntigravityQuota(dir), 'N/A');
  await hub(1, 100);
  assert.equal(await readAntigravityQuota(dir), 'N/A');
  status = null;
  assert.equal(await readAntigravityQuota(dir), 'N/A');
});

test('reads a Windows-style hub path without relying on /proc', async t => {
  const { dir, hub } = await fixture(t, (_req, res) => {
    res.end(JSON.stringify({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Windows hub' }] } } }));
  });
  await hub(1, 100);
  assert.deepEqual(await readAntigravity(dir), [{ label: 'Windows hub', remaining: null, resetTime: null }]);
});

test('prefers the extension host child over a newer hub from another window', {
  skip: process.platform !== 'linux',
}, async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => child.kill());
  const { dir, hub } = await fixture(t, (req, res) => {
    const label = req.headers['x-codeium-csrf-token'] === 'session-token' ? 'Session' : 'Other';
    res.end(JSON.stringify({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label }] } } }));
  });
  await hub(1, 100, { pid: child.pid, csrfToken: 'session-token' });
  await hub(2, 200);
  assert.deepEqual(await readAntigravity(dir), [{ label: 'Session', remaining: null, resetTime: null }]);
});

test('tries older hubs after a timeout and an empty model list', async t => {
  const { dir, hub } = await fixture(t, (req, res) => {
    const token = req.headers['x-codeium-csrf-token'];
    if (token === 'slow') return res.writeHead(200).flushHeaders();
    const clientModelConfigs = token === 'empty' ? [] : [{ label: 'Fallback' }];
    res.end(JSON.stringify({ userStatus: { cascadeModelConfigData: { clientModelConfigs } } }));
  });
  await hub(1, 100);
  await hub(2, 200, { csrfToken: 'empty' });
  await hub(3, 300, { csrfToken: 'slow' });
  assert.equal((await readAntigravity(dir))[0].label, 'Fallback');
});

test('reports safe reasons without leaking response content or forwarding CSRF on redirects', async t => {
  let calls = 0;
  const { dir, hub } = await fixture(t, (req, res) => {
    calls++;
    if (calls === 1) return res.writeHead(403).end(req.headers['x-codeium-csrf-token']);
    if (calls === 2) return res.end('invalid test-token');
    res.writeHead(302, { Location: '/other' }).end();
  });
  assert.match((await readAntigravity(dir)).error, /Chưa tìm thấy hub/);
  await hub(1, 100);
  assert.deepEqual(await readAntigravity(dir), { error: 'Hub trả về HTTP 403.' });
  assert.deepEqual(await readAntigravity(dir), { error: 'Hub trả về JSON không hợp lệ.' });
  assert.deepEqual(await readAntigravity(dir), { error: 'Không kết nối được với hub.' });
  assert.equal(calls, 3);
});

test('reads View Usage pools and orders the two windows independently of bucket order', async t => {
  let request;
  const { dir, hub } = await fixture(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    request = [req.method, req.url, req.headers['x-codeium-csrf-token'], JSON.parse(body)];
    res.end(JSON.stringify({ response: { groups: [
      { displayName: 'Gemini Models', description: 'private', buckets: [
        { window: '5h', remainingFraction: 0.8974557, resetTime: '2026-12-18T11:44:30Z' },
        { window: 'weekly', remainingFraction: 0.048993085, resetTime: '2026-12-23T11:55:07Z' },
      ] },
      { displayName: 'Claude and GPT models', buckets: [
        { window: 'weekly', remainingFraction: 0.68586046, resetTime: '2026-12-25T04:32:22Z' },
        { window: '5h', remainingFraction: 0.39, resetTime: '2026-12-18T09:32:22Z' },
      ] },
    ] } }));
  });
  await hub(1, 100);
  assert.deepEqual(await readAntigravityPools(dir), [
    { label: 'Gemini Models', windows: [
      { window: 'weekly', remaining: 5, resetTime: '2026-12-23T11:55:07Z' },
      { window: '5h', remaining: 90, resetTime: '2026-12-18T11:44:30Z' },
    ] },
    { label: 'Claude and GPT models', windows: [
      { window: 'weekly', remaining: 69, resetTime: '2026-12-25T04:32:22Z' },
      { window: '5h', remaining: 39, resetTime: '2026-12-18T09:32:22Z' },
    ] },
  ]);
  assert.deepEqual(request, [
    'POST', '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', 'test-token', { forceRefresh: true },
  ]);
});

test('skips unusable hubs, keeps zero and never guesses missing windows from per-model quota', async t => {
  const { dir, hub } = await fixture(t, (req, res) => {
    const groups = req.headers['x-codeium-csrf-token'] === 'empty'
      ? [null, { displayName: 'Other', buckets: [{ window: 'daily', remainingFraction: 1 }] }]
      : [{ displayName: 'Gemini Models', buckets: [
          { window: '5h', remainingFraction: 0, resetTime: 'invalid' },
        ] }];
    res.end(JSON.stringify({ response: { groups }, userStatus: { cascadeModelConfigData: {
      clientModelConfigs: [{ label: 'Model', quotaInfo: { remainingFraction: 1 } }],
    } } }));
  });
  await hub(2, 200, { csrfToken: 'empty' });
  assert.match((await readAntigravityPools(dir)).error, /hạn mức theo nhóm/);
  await hub(1, 100);
  assert.deepEqual(await readAntigravityPools(dir), [{ label: 'Gemini Models', windows: [
    { window: 'weekly', remaining: null, resetTime: null },
    { window: '5h', remaining: 0, resetTime: null },
  ] }]);
});
