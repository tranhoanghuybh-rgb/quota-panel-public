export const OPENROUTER_ORIGIN = 'https://openrouter.ai';
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const CREDITS_URL = 'https://openrouter.ai/api/v1/credits';
const BALANCE_LIMIT = 32 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const AMOUNT_RE = /^[0-9]+(?:\.[0-9]+)?$/;
const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}(?:Z|\+00:00)$/;
const API_KEY_RE = /^[\x21-\x7e]{1,4096}$/;
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;
const OPENROUTER_ORIGIN_RE = /^https:\/\/openrouter\.ai(?::443)?\/?$/i;

const isNonNegFinite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isValidAsOf = value => typeof value === 'string' && ISO_UTC_RE.test(value) && Number.isFinite(Date.parse(value));

export function status(state, extra = {}) {
  const base = { state, asOf: null, currency: 'USD', totalCredits: null, totalUsage: null, remaining: null, balances: [] };
  return state === 'stale' ? { ...base, reason: 'revision', ...extra } : { ...base, ...extra };
}

export const isOpenRouterOrigin = origin => typeof origin === 'string' && OPENROUTER_ORIGIN_RE.test(origin);

async function cancelStream(target) {
  try {
    await target?.cancel?.();
  } catch {
    // Ignore stream cleanup errors.
  }
}

function resolveSecret(secret) {
  const key = typeof secret === 'string' ? secret.trim() : '';
  if (!key) return { state: 'missing' };
  if (CONTROL_CHAR_RE.test(secret) || !API_KEY_RE.test(key)) return { state: 'auth' };
  return { key };
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const lower = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const direct = headers.get(lower) ?? headers.get(name) ?? headers.get(name.toUpperCase());
    if (direct != null) return direct;
  }
  const pairs = typeof headers.entries === 'function' ? headers.entries() : Object.entries(headers);
  for (const [key, value] of pairs) {
    if (typeof key === 'string' && key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function exceedsContentLength(headers, limit) {
  const raw = getHeaderCaseInsensitive(headers, 'Content-Length');
  const len = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(len) && len > limit;
}

function retryAfterMs(value, now) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > 128) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.min(Math.round(Number(trimmed) * 1000), MAX_RETRY_AFTER_MS);
  if (!/[a-zA-Z]/.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.min(Math.max(0, parsed - now()), MAX_RETRY_AFTER_MS) : undefined;
}

function validBalanceItem(item) {
  if (item?.currency !== 'USD') return null;
  if ([item.total, item.granted, item.used].some(v => typeof v !== 'string' || v.length > 64 || !AMOUNT_RE.test(v))) return null;
  return { currency: 'USD', total: item.total, granted: item.granted, used: item.used };
}

export function checkedOpenRouterBalance(reply) {
  const okShape = reply?.state === 'ok' && isValidAsOf(reply.asOf) && reply.currency === 'USD' && Array.isArray(reply.balances);
  if (!okShape || ![reply.totalCredits, reply.totalUsage, reply.remaining].every(isNonNegFinite)) return null;
  const balances = reply.balances.map(validBalanceItem);
  if (balances.some(item => !item)) return null;
  return {
    state: 'ok', asOf: reply.asOf, currency: 'USD',
    totalCredits: reply.totalCredits + 0, totalUsage: reply.totalUsage + 0, remaining: reply.remaining + 0,
    balances,
  };
}

async function mapNonOkResponse(response, now) {
  await cancelStream(response.body);
  if (response.status === 401) return status('auth');
  if (response.status === 402) return status('invalid', { reason: 'payment' });
  if (response.status === 403) return status('forbidden');
  if (response.status === 429) {
    const header = getHeaderCaseInsensitive(response.headers, 'Retry-After');
    return status('limited', { retryAfterMs: retryAfterMs(header, now) });
  }
  return status(response.status >= 500 ? 'offline' : 'invalid');
}

function toChunkBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  const isAb = value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]';
  return isAb ? new Uint8Array(value) : null;
}

async function readBoundedBytes(body, limit) {
  if (!body || typeof body.getReader !== 'function') return null;
  const reader = body.getReader();
  const buf = Buffer.alloc(limit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value == null) continue;
      const chunk = toChunkBytes(value);
      if (!chunk || size + chunk.byteLength > limit) {
        await cancelStream(reader);
        return null;
      }
      if (chunk.byteLength === 0) continue;
      buf.set(chunk, size);
      size += chunk.byteLength;
    }
  } catch (err) {
    await cancelStream(reader);
    throw err;
  } finally {
    reader.releaseLock?.();
  }
  return buf.subarray(0, size);
}

function parseCreditsResponse(bytes, now) {
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return status('invalid');
    if (!isNonNegFinite(data.total_credits) || !isNonNegFinite(data.total_usage)) return status('invalid');
    const totalCredits = data.total_credits + 0;
    const totalUsage = data.total_usage + 0;
    const remaining = Math.max(0, totalCredits - totalUsage) + 0;
    const balances = [{ currency: 'USD', total: remaining.toFixed(4), granted: totalCredits.toFixed(4), used: totalUsage.toFixed(4) }];
    const reply = { state: 'ok', asOf: new Date(now()).toISOString(), currency: 'USD', totalCredits, totalUsage, remaining, balances };
    return checkedOpenRouterBalance(reply) ?? status('invalid');
  } catch {
    return status('invalid');
  }
}

export async function readOpenRouterBalance({ getSecret, now = Date.now, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  if (typeof getSecret !== 'function') return status('missing');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return status('invalid');
  const safeTimeout = Math.max(1, Math.min(Math.trunc(timeoutMs), MAX_TIMEOUT_MS));
  try {
    const resolved = resolveSecret(await getSecret());
    if (!resolved.key) return status(resolved.state);
    const res = await fetchImpl(CREDITS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${resolved.key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(safeTimeout),
    });
    if (res.status !== 200) return await mapNonOkResponse(res, now);
    if (exceedsContentLength(res.headers, BALANCE_LIMIT)) {
      await cancelStream(res.body);
      return status('invalid');
    }
    const bytes = await readBoundedBytes(res.body, BALANCE_LIMIT);
    return bytes ? parseCreditsResponse(bytes, now) : status('invalid');
  } catch {
    return status('offline');
  }
}
