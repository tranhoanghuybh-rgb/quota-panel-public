import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ACCOUNT_ID = 'deepseek-official';
const ORIGIN = 'https://api.deepseek.com';
const BALANCE_URL = 'https://api.deepseek.com/user/balance';
const BALANCE_LIMIT = 32 * 1024;
const MINUTE = 60_000;
const TTL = 5 * MINUTE;
const MAX_AGE = 30 * MINUTE;
const MANUAL_INTERVAL = 30_000;
const MAX_RETRY_AFTER_MS = 86_400_000;
const VALID_SECRET = /^[\x21-\x7e]+$/;
const TERMINAL = new Set(['auth', 'forbidden', 'missing', 'disabled', 'stale']);
const RETRYABLE = new Set(['offline', 'limited', 'invalid']);
const AMOUNT = /^-?[0-9]+(?:\.[0-9]+)?$/;
const AMOUNT_FIELDS = ['total', 'granted', 'toppedUp'];

function status(state) {
  const result = { state, asOf: null, isAvailable: null, balances: [] };
  if (state === 'stale') result.reason = 'revision';
  return result;
}

async function requestBalance(id, revision) {
  let stdout;
  try {
    ({ stdout } = await exec('/usr/bin/python3', [
      '-IB', join(userInfo().homedir, '.local', 'bin', 'bridge_pools.py'),
      '--balance', id, revision,
    ], { timeout: 8_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }));
  } catch {
    return status('offline');
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return status('invalid');
  }
}

function checkedBalance(reply) {
  if (reply?.state !== 'ok' || typeof reply.asOf !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}(?:Z|\+00:00)$/.test(reply.asOf) ||
      !Number.isFinite(Date.parse(reply.asOf)) || typeof reply.isAvailable !== 'boolean' ||
      !Array.isArray(reply.balances)) return null;
  const balances = [];
  for (const item of reply.balances) {
    if (!['CNY', 'USD'].includes(item?.currency) || AMOUNT_FIELDS.some(field =>
      typeof item[field] !== 'string' || item[field].length > 64 ||
      !AMOUNT.test(item[field]) || item[field].trim() !== item[field])) return null;
    const { currency, total, granted, toppedUp } = item;
    balances.push({ currency, total, granted, toppedUp });
  }
  return { state: 'ok', asOf: reply.asOf, isAvailable: reply.isAvailable, balances };
}

function retryAfterMs(value, now) {
  if (!value || value.length > 128) return undefined;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.min(Math.max(0, time - now()), MAX_RETRY_AFTER_MS) : undefined;
}

// Direct transport for the host's balance reader, which owns caching and retry state.
export async function readDirectBalance({ getSecret, now = Date.now, fetchImpl = fetch }) {
  try {
    const secret = await getSecret();
    if (!secret) return status('missing');
    if (typeof secret !== 'string' || !VALID_SECRET.test(secret)) return status('auth');
    const response = await fetchImpl(BALANCE_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secret}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      switch (response.status) {
        case 401: return status('auth');
        case 402: return { ...status('invalid'), reason: 'payment' };
        case 403: return status('forbidden');
        case 429: return { ...status('limited'), retryAfterMs: retryAfterMs(response.headers.get('Retry-After'), now) };
        default: return status(response.status >= 500 ? 'offline' : 'invalid');
      }
    }
    if (!response.body) return status('invalid');
    const reader = response.body.getReader();
    const body = Buffer.alloc(BALANCE_LIMIT);
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.byteLength > BALANCE_LIMIT) {
          void reader.cancel().catch(() => {});
          return status('invalid');
        }
        body.set(value, size);
        size += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    try {
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, size)));
      return checkedBalance({
        state: 'ok',
        asOf: new Date(now()).toISOString(),
        isAvailable: data.is_available,
        balances: data.balance_infos.map(item => ({
          currency: item.currency,
          total: item.total_balance,
          granted: item.granted_balance,
          toppedUp: item.topped_up_balance,
        })),
      }) ?? status('invalid');
    } catch {
      return status('invalid');
    }
  } catch {
    return status('offline');
  }
}

function display(entry, time, disabled = false) {
  const ageMs = entry.good ? Math.max(0, time - Date.parse(entry.good.asOf)) : Infinity;
  if (disabled) {
    return ageMs < MAX_AGE ? { ...entry.good, state: 'disabled', ageMs } : status('disabled');
  }
  if (entry.failure && ageMs < MAX_AGE) {
    return { ...entry.good, state: 'stale', reason: entry.failure, ageMs };
  }
  return entry.result;
}

export function createBalanceReader({ bridge = requestBalance, now = Date.now, random = Math.random } = {}) {
  // Only one built-in ID and origin are supported. An entry belongs to one credential generation.
  let current;
  let active = Promise.resolve();

  function clearBalanceCache() {
    current = undefined;
  }

  async function refresh(entry, id) {
    if (current !== entry) return status('stale');
    if (!entry.visible) return display(entry, now());
    entry.lastAttempt = now();
    let reply;
    try {
      reply = await bridge(id, entry.revision);
    } catch {
      reply = status('offline');
    }
    if (current !== entry) return status('stale');

    const time = now();
    const good = checkedBalance(reply);
    if (good) {
      entry.good = good;
      entry.result = good;
      entry.failure = null;
      entry.failures = 0;
      entry.retryAt = time + TTL;
    } else {
      const state = TERMINAL.has(reply?.state) || RETRYABLE.has(reply?.state)
        ? reply.state : 'invalid';
      entry.result = status(state);
      entry.failure = null;
      if (state === 'invalid' && reply?.reason === 'payment') {
        entry.result.reason = 'payment';
        entry.good = null;
        entry.failures = 0;
        entry.retryAt = time + TTL;
      } else if (TERMINAL.has(state)) {
        entry.good = null;
        entry.retryAt = Infinity;
      } else {
        entry.failure = state;
        entry.failures = Math.min(entry.failures + 1, 6);
        const delay = Math.min(MAX_AGE, MINUTE * 2 ** (entry.failures - 1) * (1 + 0.2 * random()));
        const retryAfter = state === 'limited' && Number.isSafeInteger(reply.retryAfterMs)
          ? Math.min(Math.max(0, reply.retryAfterMs), MAX_RETRY_AFTER_MS) : 0;
        entry.retryAt = time + Math.max(delay, retryAfter);
      }
    }
    return display(entry, time);
  }

  // Supply a trusted generation if available and clear on credential or permission changes and disposal.
  // Without a generation, a revision change conservatively invalidates the cache.
  function readAccountBalance(id, revision, {
    origin = ORIGIN, credentialGeneration = revision, manual = false, enabled = true, visible = true,
  } = {}) {
    if (id !== ACCOUNT_ID || origin !== ORIGIN || typeof revision !== 'string' ||
        !/^[0-9a-f]{64}$/.test(revision) || revision.length !== 64) {
      if (id === ACCOUNT_ID) clearBalanceCache();
      return Promise.resolve(status('invalid'));
    }
    const time = now();
    const sameGeneration = current && Object.is(current.credentialGeneration, credentialGeneration);
    if (!sameGeneration || current.revision !== revision || current.enabled !== enabled) {
      const previous = sameGeneration && !['stale', 'disabled'].includes(current.result.state)
        ? current : undefined;
      current = {
        credentialGeneration, revision, enabled, pending: null,
        good: previous?.good ?? null, result: previous?.result ?? status('loading'),
        failure: previous?.failure ?? null, failures: previous?.failures ?? 0,
        lastAttempt: previous?.lastAttempt ?? -Infinity, retryAt: previous?.retryAt ?? -Infinity,
      };
    }
    const entry = current;
    entry.visible = visible;
    if (!enabled || !visible) return Promise.resolve(display(entry, time, !enabled));
    if (entry.pending) return entry.pending;
    const canRefreshManually = manual && (entry.result.state === 'ok' || entry.result.reason === 'payment');
    if ((manual && time - entry.lastAttempt < MANUAL_INTERVAL) ||
        (!canRefreshManually && time < entry.retryAt)) {
      return Promise.resolve(display(entry, time));
    }

    // Keep the previous request in the queue even when its cache entry is invalidated.
    entry.pending = active.then(() => refresh(entry, id)).finally(() => { entry.pending = null; });
    active = entry.pending.then(() => undefined, () => undefined);
    return entry.pending;
  }

  return { readAccountBalance, clearBalanceCache };
}

export const { readAccountBalance, clearBalanceCache } = createBalanceReader();
