import {
  MAX_RETRY_AFTER_MS,
  OPENROUTER_ORIGIN,
  checkedOpenRouterBalance,
  isOpenRouterOrigin,
  readOpenRouterBalance,
  status,
} from './openrouter-http.mjs';

export { OPENROUTER_ORIGIN, readOpenRouterBalance };

const MINUTE = 60_000;
const TTL = 5 * MINUTE;
const MAX_AGE = 30 * MINUTE;
const MANUAL_INTERVAL = 30_000;
const TERMINAL = new Set(['auth', 'forbidden', 'missing', 'disabled', 'stale']);
const RETRYABLE = new Set(['offline', 'limited', 'invalid']);
const POOL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const noop = () => {};
const isValidRev = rev => typeof rev === 'string' && rev.length > 0 && rev.length <= 128 && !/\s/.test(rev);

function display(entry, time, disabled = false) {
  const ageMs = entry.good ? Math.max(0, time - Date.parse(entry.good.asOf)) : Infinity;
  if (disabled) return ageMs < MAX_AGE ? { ...entry.good, state: 'disabled', ageMs } : status('disabled');
  if (entry.failure && ageMs < MAX_AGE) return { ...entry.good, state: 'stale', reason: entry.failure, ageMs };
  return entry.result;
}

function applyReply(entry, reply, time, random) {
  const good = checkedOpenRouterBalance(reply);
  if (good) {
    Object.assign(entry, { good, result: good, failure: null, failures: 0, retryAt: time + TTL });
    return;
  }
  const state = TERMINAL.has(reply?.state) || RETRYABLE.has(reply?.state) ? reply.state : 'invalid';
  const payment = state === 'invalid' && reply?.reason === 'payment';
  entry.result = status(state, payment ? { reason: 'payment' } : undefined);
  entry.failure = null;
  if (payment) {
    Object.assign(entry, { good: null, failures: 0, retryAt: time + TTL });
    return;
  }
  if (TERMINAL.has(state)) {
    Object.assign(entry, { good: null, retryAt: Infinity });
    return;
  }
  entry.failure = state;
  entry.failures = Math.min(entry.failures + 1, 6);
  const delay = Math.min(MAX_AGE, MINUTE * 2 ** (entry.failures - 1) * (1 + 0.2 * random()));
  const retryAfter = state === 'limited' && Number.isSafeInteger(reply?.retryAfterMs)
    ? Math.min(Math.max(0, reply.retryAfterMs), MAX_RETRY_AFTER_MS)
    : 0;
  entry.retryAt = time + Math.max(delay, retryAfter);
}

function getOrCreateEntry(cache, id, revision, credentialGeneration, enabled) {
  const cur = cache.get(id);
  const sameGen = Boolean(cur && Object.is(cur.credentialGeneration, credentialGeneration));
  if (sameGen && cur.revision === revision && cur.enabled === enabled) return cur;
  const prev = sameGen && !['stale', 'disabled'].includes(cur.result.state) ? cur : {};
  const entry = {
    credentialGeneration,
    revision,
    enabled,
    pending: null,
    visible: true,
    good: prev.good ?? null,
    result: prev.result ?? status('loading'),
    failure: prev.failure ?? null,
    failures: prev.failures ?? 0,
    lastAttempt: prev.lastAttempt ?? -Infinity,
    retryAt: prev.retryAt ?? -Infinity,
  };
  cache.set(id, entry);
  return entry;
}

async function runRefresh(ctx, entry, id) {
  if (ctx.cache.get(id) !== entry) return status('stale');
  if (!entry.visible) return display(entry, ctx.now());
  entry.lastAttempt = ctx.now();
  let reply;
  try {
    reply = await ctx.fetchBalance(id, entry.revision);
  } catch {
    reply = status('offline');
  }
  if (ctx.cache.get(id) !== entry) return status('stale');
  const time = ctx.now();
  applyReply(entry, reply, time, ctx.random);
  return display(entry, time);
}

function enqueueRefresh(ctx, queues, entry, id) {
  const pending = (queues.get(id) ?? Promise.resolve())
    .then(() => runRefresh(ctx, entry, id))
    .finally(() => {
      entry.pending = null;
    });
  entry.pending = pending;
  const next = pending.then(noop, noop);
  queues.set(id, next);
  void next.finally(() => {
    if (queues.get(id) === next) queues.delete(id);
  });
  return pending;
}

function shouldReturnCached(entry, time, manual) {
  if (entry.retryAt === Infinity) return true;
  if (time < entry.lastAttempt) return false;
  if (manual && time - entry.lastAttempt < MANUAL_INTERVAL) return true;
  return !(manual && (entry.result.state === 'ok' || entry.result.reason === 'payment')) && time < entry.retryAt;
}

function readPoolBalance(ctx, queues, id, revision, opts = {}) {
  const {
    origin = OPENROUTER_ORIGIN,
    credentialGeneration = revision,
    manual = false,
    enabled = true,
    visible = true,
  } = opts;
  const validId = typeof id === 'string' && POOL_ID_RE.test(id);
  if (!validId || !isOpenRouterOrigin(origin) || !isValidRev(revision)) {
    if (validId) ctx.cache.delete(id);
    return Promise.resolve(status('invalid'));
  }
  const time = ctx.now();
  const entry = getOrCreateEntry(ctx.cache, id, revision, credentialGeneration, enabled);
  entry.visible = visible;
  if (!enabled || !visible) return Promise.resolve(display(entry, time, !enabled));
  if (entry.pending) return entry.pending;
  if (shouldReturnCached(entry, time, manual)) return Promise.resolve(display(entry, time));
  return enqueueRefresh(ctx, queues, entry, id);
}

export function createOpenRouterBalanceReader({
  bridge,
  getSecret,
  fetchImpl,
  timeoutMs,
  now = Date.now,
  random = Math.random,
} = {}) {
  const cache = new Map();
  const queues = new Map();
  let fetchBalance = async () => status('missing');
  if (typeof bridge === 'function') {
    fetchBalance = bridge;
  } else if (typeof getSecret === 'function') {
    fetchBalance = id => readOpenRouterBalance({
      getSecret: () => getSecret(id),
      now,
      fetchImpl,
      timeoutMs,
    });
  }
  const ctx = { cache, now, random, fetchBalance };
  return {
    readAccountBalance: (id, revision, opts) => readPoolBalance(ctx, queues, id, revision, opts),
    clearBalanceCache: id => (id === undefined ? cache.clear() : cache.delete(id)),
  };
}
