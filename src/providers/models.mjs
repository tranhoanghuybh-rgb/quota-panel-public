import { normalizeApiBaseUrl } from './normalize.mjs';
import { classifyApiError } from './errors.mjs';

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MODELS = 5000;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_API_KEY_LENGTH = 4096;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const ANTHROPIC_VERSION = '2023-06-01';
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;
const MODEL_ID_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const PRINTABLE_ASCII_KEY_RE = /^[\x21-\x7e]+$/;
const TIMEOUT_NAMES = new Set(['TimeoutError', 'AbortError']);
const TIMEOUT_CODES = new Set(['ABORT_ERR', 'ETIMEDOUT']);

const compareIds = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const failResult = (error, meta) => ({ ok: false, models: [], error, ...meta });
const inferProtocol = id => (typeof id === 'string' && id.trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'openai');
const buildHeaders = (protocol, key) => (protocol === 'anthropic'
  ? { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION, accept: 'application/json' }
  : { Authorization: `Bearer ${key}`, accept: 'application/json' });

function validateApiKey(apiKey) {
  if (typeof apiKey !== 'string' || CONTROL_CHAR_RE.test(apiKey)) return null;
  const trimmed = apiKey.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_API_KEY_LENGTH && PRINTABLE_ASCII_KEY_RE.test(trimmed) ? trimmed : null;
}

function isTimeoutError(err) {
  for (const e of [err, err?.cause]) {
    if (e && (TIMEOUT_NAMES.has(e.name) || TIMEOUT_CODES.has(e.code))) return true;
  }
  return false;
}

function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') {
    const val = headers.get(name) ?? headers.get(name.toLowerCase());
    return val == null ? null : String(val);
  }
  const target = name.toLowerCase();
  const hit = Object.entries(headers).find(([k]) => k.toLowerCase() === target);
  return hit?.[1] == null ? null : String(hit[1]);
}

function parseRetryAfterMs(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 128) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.min(Math.round(Number(raw) * 1000), MAX_RETRY_AFTER_MS);
  if (!/[a-zA-Z]/.test(raw)) return undefined;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? Math.min(Math.max(0, ts - Date.now()), MAX_RETRY_AFTER_MS) : undefined;
}

async function cancelStream(target) {
  if (typeof target?.cancel !== 'function') return;
  try { await target.cancel(); } catch { /* ignore cleanup errors */ }
}

function toUint8Chunk(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return typeof value === 'string' ? Buffer.from(value, 'utf8') : null;
}

async function readStreamBody(body) {
  let reader = null;
  const chunks = [];
  let total = 0;
  try {
    reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = toUint8Chunk(value);
      total += chunk ? chunk.byteLength : MAX_BODY_BYTES + 1;
      if (total > MAX_BODY_BYTES) {
        await cancelStream(reader);
        return { ok: false, code: 'SERVER' };
      }
      chunks.push(chunk);
    }
  } catch (err) {
    await cancelStream(reader);
    return { ok: false, code: isTimeoutError(err) ? 'TIMEOUT' : 'SERVER' };
  } finally {
    try { reader?.releaseLock(); } catch { /* already released */ }
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)) };
  } catch {
    return { ok: false, code: 'SERVER' };
  }
}

function exceedsContentLength(headers) {
  const raw = readHeader(headers, 'Content-Length')?.trim();
  if (!raw) return false;
  const len = Number(raw);
  return Number.isFinite(len) && len > MAX_BODY_BYTES;
}

async function readResponseBody(response) {
  if (exceedsContentLength(response.headers)) {
    await cancelStream(response.body);
    return { ok: false, code: 'SERVER' };
  }
  if (response.body && typeof response.body.getReader === 'function') {
    return readStreamBody(response.body);
  }
  if (typeof response.text !== 'function') return { ok: false, code: 'SERVER' };
  try {
    const text = await response.text();
    const ok = typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= MAX_BODY_BYTES;
    return ok ? { ok: true, text } : { ok: false, code: 'SERVER' };
  } catch (err) {
    return { ok: false, code: isTimeoutError(err) ? 'TIMEOUT' : 'SERVER' };
  }
}

function extractModelId(item) {
  const raw = typeof item === 'string' ? item : item?.id;
  if (typeof raw !== 'string' || MODEL_ID_CONTROL_RE.test(raw)) return '';
  const id = raw.trim();
  return id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH ? id : '';
}

function parseModelsPayload(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { return null; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.error) return null;
  const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
  const unique = new Set();
  for (const item of list) {
    const id = extractModelId(item);
    if (!id) continue;
    unique.add(id);
    if (unique.size >= MAX_MODELS) break;
  }
  return [...unique].sort(compareIds);
}

async function handleProbeResponse(response, meta) {
  if (!response || typeof response.status !== 'number') return failResult(classifyApiError({ code: 'SERVER' }), meta);
  if (response.status !== 200) {
    await cancelStream(response.body);
    const retryAfterMs = response.status === 429 ? parseRetryAfterMs(readHeader(response.headers, 'Retry-After')) : undefined;
    const info = retryAfterMs !== undefined ? { status: response.status, retryAfterMs } : { status: response.status };
    return failResult(classifyApiError(info), meta);
  }
  const body = await readResponseBody(response);
  if (!body.ok) return failResult(classifyApiError({ code: body.code }), meta);
  const models = parseModelsPayload(body.text);
  return models === null ? failResult(classifyApiError({ code: 'SERVER' }), meta) : { ok: true, models, ...meta };
}

export function filterModels(models, query = '') {
  if (!Array.isArray(models)) return [];
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return models.slice();
  return models.filter(item => {
    const id = typeof item === 'string' ? item : item?.id;
    return typeof id === 'string' && id.toLowerCase().includes(needle);
  });
}

export async function probeApiConnection(opts = {}) {
  const { baseUrl, apiKey, providerId, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = opts || {};
  const normalized = normalizeApiBaseUrl(baseUrl, { providerId });
  if (!normalized.ok) {
    return failResult(classifyApiError({ code: normalized.errorCode }), { baseUrl: '', origin: '', protocol: inferProtocol(providerId) });
  }
  const meta = { baseUrl: normalized.baseUrl, origin: normalized.origin, protocol: normalized.protocol };
  const key = validateApiKey(apiKey);
  if (!key) return failResult(classifyApiError({ code: 'AUTH' }), meta);
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.max(1, Math.min(Math.trunc(timeoutMs), MAX_TIMEOUT_MS))
    : DEFAULT_TIMEOUT_MS;
  let response;
  try {
    response = await fetchImpl(normalized.modelsUrl, {
      method: 'GET',
      headers: buildHeaders(normalized.protocol, key),
      redirect: 'error',
      signal: AbortSignal.timeout(safeTimeout),
    });
  } catch (err) {
    return failResult(classifyApiError({ code: isTimeoutError(err) ? 'TIMEOUT' : 'NETWORK' }), meta);
  }
  return handleProbeResponse(response, meta);
}
