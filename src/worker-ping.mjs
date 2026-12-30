import { createTranslator, normalizeLocale } from './i18n/index.mjs';
import { getProviderPreset } from './providers/catalog.mjs';
import { classifyApiError, formatFriendlyError, redactSecrets } from './providers/errors.mjs';
import { normalizeApiBaseUrl } from './providers/normalize.mjs';

export const PING_PROMPT = 'Reply ONLY: PONG';

const LIMITS = { timeout: 8000, maxTimeout: 2_147_483_647, bodyBytes: 64 * 1024, concurrency: 4, keyLen: 4096 };
const ANTHROPIC_VERSION = '2023-06-01';
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const TIMEOUT_RE = /^(?:TimeoutError|AbortError|ABORT_ERR|ETIMEDOUT)$/;

const clampTimeout = ms => (Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.min(Math.trunc(ms), LIMITS.maxTimeout)) : LIMITS.timeout);
const isTimeoutError = err => [err, err?.cause].some(item => item && (TIMEOUT_RE.test(item.name ?? '') || TIMEOUT_RE.test(item.code ?? '')));
const cancelStream = target => Promise.resolve(target?.cancel?.()).catch(() => {});

function validateApiKey(apiKey) {
  if (typeof apiKey !== 'string' || CONTROL_CHAR_RE.test(apiKey)) return null;
  const trimmed = apiKey.trim();
  return trimmed && trimmed.length <= LIMITS.keyLen && PRINTABLE_ASCII_RE.test(trimmed) ? trimmed : null;
}

function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') return headers.get(name) ?? headers.get(name.toLowerCase());
  const hit = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return hit?.[1] == null ? null : String(hit[1]);
}

function toChunk(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : null;
}

async function readStreamLimited(body) {
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value ? toChunk(value) : new Uint8Array(0);
      total += chunk ? chunk.byteLength : LIMITS.bodyBytes + 1;
      if (total > LIMITS.bodyBytes) {
        await cancelStream(reader);
        return { ok: false, code: 'SERVER' };
      }
      if (chunk.byteLength > 0) chunks.push(chunk);
    }
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)) };
  } catch (err) {
    await cancelStream(reader);
    return { ok: false, code: isTimeoutError(err) ? 'TIMEOUT' : 'SERVER' };
  } finally {
    reader.releaseLock?.();
  }
}

async function readBoundedBody(response) {
  const len = Number(String(readHeader(response.headers, 'Content-Length') ?? '').trim());
  if (Number.isFinite(len) && len > LIMITS.bodyBytes) {
    await cancelStream(response.body);
    return { ok: false, code: 'SERVER' };
  }
  if (response.body && typeof response.body.getReader === 'function') return readStreamLimited(response.body);
  if (typeof response.text !== 'function') return { ok: false, code: 'SERVER' };
  try {
    const text = await response.text();
    const ok = typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= LIMITS.bodyBytes;
    return ok ? { ok: true, text } : { ok: false, code: 'SERVER' };
  } catch (err) {
    return { ok: false, code: isTimeoutError(err) ? 'TIMEOUT' : 'SERVER' };
  }
}

function buildPingRequest(normalized, pool, key) {
  const isAnthropic = normalized.protocol === 'anthropic';
  const fallback = isAnthropic ? 'claude-3-5-haiku-latest' : (pool?.provider === 'deepseek' ? 'deepseek-chat' : 'gpt-4o-mini');
  const model = typeof pool?.model === 'string' && pool.model.trim() ? pool.model.trim() : fallback;
  const auth = isAnthropic ? { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION } : { Authorization: `Bearer ${key}` };
  return {
    url: normalized.chatUrl,
    headers: { 'content-type': 'application/json', accept: 'application/json', ...auth },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: PING_PROMPT }] }),
  };
}

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function makeFailure(id, latencyMs, classified, t, extraSecrets) {
  const status = classified.severity === 'resting' ? 'resting' : 'error';
  return { id, ok: false, latencyMs, status, errorCode: classified.code, message: formatFriendlyError(classified, t, { extraSecrets }) || 'Ping failed' };
}

function extractReplyText(payload) {
  const firstText = list => (Array.isArray(list) ? list.find(item => typeof item?.text === 'string')?.text : null);
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  return firstText(content) ?? (content != null && !Array.isArray(content) ? String(content) : null) ?? firstText(payload.content) ?? 'PONG';
}

async function parsePingResponse(response, { id, key, elapsed, t }) {
  if (!response || typeof response.status !== 'number') return makeFailure(id, elapsed(), classifyApiError({ code: 'SERVER' }), t, [key]);
  if (response.status < 200 || response.status >= 300) {
    await cancelStream(response.body);
    return makeFailure(id, elapsed(), classifyApiError({ status: response.status }), t, [key]);
  }
  const body = await readBoundedBody(response);
  if (!body.ok) return makeFailure(id, elapsed(), classifyApiError({ code: body.code }), t, [key]);
  const payload = parseJsonObject(body.text);
  if (!payload || payload.error) return makeFailure(id, elapsed(), classifyApiError({ code: 'SERVER' }), t, [key]);
  const rawSnippet = String(extractReplyText(payload)).trim();
  const masked = key ? rawSnippet.split(key).join('[REDACTED]') : rawSnippet;
  const message = redactSecrets(masked, [key]).slice(0, 64) || 'PONG';
  return { id, ok: true, latencyMs: elapsed(), status: 'ok', errorCode: null, message };
}

export async function pingCloudApiPool({ pool, apiKey, fetchImpl = fetch, timeoutMs = LIMITS.timeout, now = Date.now, locale = 'vi' } = {}) {
  const id = typeof pool?.id === 'string' ? pool.id : '';
  const startedAt = now();
  const elapsed = () => Math.max(0, Math.round(now() - startedAt));
  const { t } = createTranslator({ preference: normalizeLocale(locale) });
  const extra = typeof apiKey === 'string' && apiKey ? [apiKey] : [];
  const rawUrl = pool?.base_url ?? pool?.baseUrl ?? getProviderPreset(pool?.provider)?.baseUrl ?? '';
  const normalized = normalizeApiBaseUrl(rawUrl, { providerId: pool?.provider });
  if (!normalized.ok) return makeFailure(id, elapsed(), classifyApiError({ code: normalized.errorCode }), t, extra);
  const key = validateApiKey(apiKey);
  if (!key) return makeFailure(id, elapsed(), classifyApiError({ code: 'AUTH' }), t, extra);
  const req = buildPingRequest(normalized, pool, key);
  try {
    const response = await fetchImpl(req.url, {
      method: 'POST', headers: req.headers, body: req.body, redirect: 'error', signal: AbortSignal.timeout(clampTimeout(timeoutMs)),
    });
    return await parsePingResponse(response, { id, key, elapsed, t });
  } catch (err) {
    return makeFailure(id, elapsed(), classifyApiError({ code: isTimeoutError(err) ? 'TIMEOUT' : 'NETWORK' }), t, [key]);
  }
}

const CLOUD_API_ENGINES = new Set(['openai-compatible', 'anthropic']);
const NATIVE_ENGINE_RE = /^(?:codex|cline|claude|gemini)(?:[-_]?\d+|-cli)?$/;
function isCloudApiRow(row) {
  const engine = String(row?.engine ?? '').trim().toLowerCase();
  if (CLOUD_API_ENGINES.has(engine)) return true;
  if (NATIVE_ENGINE_RE.test(engine)) return false;
  const pool = String(row?.pool ?? '').trim().toLowerCase();
  const id = String(row?.id ?? '').trim().toLowerCase();
  if (NATIVE_ENGINE_RE.test(pool) || NATIVE_ENGINE_RE.test(id)) return false;
  return Boolean(String(row?.base_url ?? row?.baseUrl ?? '').trim()) || id === 'deepseek-official' || pool === 'deepseek-official';
}

async function pingSingleRow(row, deps) {
  const id = typeof row.id === 'string' ? row.id : '';
  const startedAt = deps.now();
  const elapsed = () => Math.max(0, Math.round(deps.now() - startedAt));
  const extra = [row.apiKey, row.api_key].filter(v => typeof v === 'string' && v);
  let resolvedKey = null;
  try {
    if (isCloudApiRow(row)) {
      resolvedKey = typeof deps.getApiKey === 'function' ? await deps.getApiKey(row) : (row.apiKey ?? row.api_key);
      return await pingCloudApiPool({ pool: row, apiKey: resolvedKey, fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs, now: deps.now, locale: deps.locale });
    }
    if (typeof deps.pingNativeWorker !== 'function') return { id, ok: false, latencyMs: elapsed(), status: 'error', errorCode: 'UNAVAILABLE', message: 'Worker ping unavailable' };
    const res = await deps.pingNativeWorker(row, { prompt: PING_PROMPT, timeoutMs: deps.timeoutMs });
    const ok = Boolean(res?.ok);
    const status = ok ? 'ok' : (res?.status === 'resting' ? 'resting' : 'error');
    const latencyMs = Number.isFinite(res?.latencyMs) ? Math.max(0, Math.round(res.latencyMs)) : elapsed();
    return { id, ok, latencyMs, status, errorCode: ok ? null : (res?.errorCode ?? 'ERROR'), message: redactSecrets(res?.message ?? (ok ? 'PONG' : 'Worker unavailable'), extra) };
  } catch (err) {
    const secrets = typeof resolvedKey === 'string' && resolvedKey ? [...extra, resolvedKey] : extra;
    return { id, ok: false, latencyMs: elapsed(), status: 'error', errorCode: isTimeoutError(err) ? 'TIMEOUT' : 'ERROR', message: redactSecrets(err?.message ?? 'Ping failed', secrets) || 'Ping failed' };
  }
}

export async function pingEnabledWorkers({ rows = [], getApiKey, pingNativeWorker, fetchImpl = fetch, timeoutMs = LIMITS.timeout, now = Date.now, locale = 'vi' } = {}) {
  const enabled = Array.isArray(rows) ? rows.filter(row => row && typeof row === 'object' && row.enabled === true) : [];
  if (enabled.length === 0) return [];
  const results = new Array(enabled.length);
  const deps = { getApiKey, pingNativeWorker, fetchImpl, timeoutMs, now, locale };
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < enabled.length) {
      const idx = cursor++;
      results[idx] = await pingSingleRow(enabled[idx], deps);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIMITS.concurrency, enabled.length) }, runWorker));
  return results;
}
