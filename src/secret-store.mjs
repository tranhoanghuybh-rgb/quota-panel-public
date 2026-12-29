import { isPrivateOrLocalHost } from './providers/normalize.mjs';

const POOL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ORIGIN_SCHEME_RE = /^https:\/\//i;
const ORIGIN_BAD_CHARS_RE = /[\s\x00-\x1f\x7f-\x9f?#\\@]|\p{Cf}/u;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const API_KEY_RE = /^[\x21-\x7e]+$/;
const MAX_ORIGIN_LEN = 2048;
const MAX_API_KEY_LEN = 4096;

function extractRawHost(authority) {
  if (!authority) return null;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    return closeIdx === -1 ? null : authority.slice(0, closeIdx + 1);
  }
  if (authority.includes('[') || authority.includes(']')) return null;
  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) return authority;
  return authority.indexOf(':', colonIdx + 1) === -1 ? authority.slice(0, colonIdx) : null;
}

function isAllowedHost(hostname) {
  if (!hostname || hostname.length > 253 || isPrivateOrLocalHost(hostname)) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
  if (hostname.startsWith('.') || hostname.endsWith('.')) return false;
  const labels = hostname.split('.');
  return labels.length >= 2 && labels.every(label => HOST_LABEL_RE.test(label));
}

function isValidOriginSyntax(origin) {
  if (typeof origin !== 'string' || !origin || origin.length > MAX_ORIGIN_LEN) return false;
  if (origin.trim() !== origin || ORIGIN_BAD_CHARS_RE.test(origin)) return false;
  return ORIGIN_SCHEME_RE.test(origin) && origin.indexOf('/', 8) === -1 && !origin.endsWith(':');
}

const hasCleanUrlParts = url =>
  url.protocol === 'https:' && !url.username && !url.password &&
  !url.search && !url.hash && url.pathname === '/' && url.port !== '0';

function parseStrictHttpsOrigin(origin) {
  if (!isValidOriginSyntax(origin)) throw new Error('Invalid HTTPS origin');
  const rawHost = extractRawHost(origin.slice(8));
  if (!rawHost || rawHost.startsWith('.') || rawHost.endsWith('.') || isPrivateOrLocalHost(rawHost)) {
    throw new Error('Invalid HTTPS origin');
  }
  let url;
  try { url = new URL(origin); } catch { throw new Error('Invalid HTTPS origin'); }
  if (!hasCleanUrlParts(url) || !isAllowedHost(url.hostname)) {
    throw new Error('Invalid HTTPS origin');
  }
  return url.origin;
}

export function secretKeyFor(poolId, origin) {
  if (typeof poolId !== 'string' || !POOL_ID_RE.test(poolId)) {
    throw new Error('Invalid pool ID');
  }
  return `${poolId}@${parseStrictHttpsOrigin(origin)}`;
}

export function validateApiKey(raw) {
  if (typeof raw !== 'string') throw new TypeError('API key must be a string');
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_API_KEY_LEN) {
    throw new Error('API key length is out of range');
  }
  if (!API_KEY_RE.test(trimmed)) {
    throw new Error('API key contains invalid characters');
  }
  return trimmed;
}

function assertSecretBackend(vsCodeSecrets) {
  if (
    !vsCodeSecrets || typeof vsCodeSecrets !== 'object' ||
    typeof vsCodeSecrets.store !== 'function' ||
    typeof vsCodeSecrets.get !== 'function' ||
    typeof vsCodeSecrets.delete !== 'function'
  ) {
    throw new TypeError('Secret storage backend must implement store, get, and delete');
  }
}

async function storeSecret(backend, poolId, origin, rawKey) {
  const key = secretKeyFor(poolId, origin);
  const clean = validateApiKey(rawKey);
  try {
    await backend.store(key, clean);
  } catch {
    throw new Error('Failed to store API credential');
  }
}

async function getSecret(backend, poolId, origin) {
  const key = secretKeyFor(poolId, origin);
  let raw;
  try {
    raw = await backend.get(key);
  } catch {
    throw new Error('Failed to read API credential');
  }
  if (raw == null || raw === '') return null;
  try {
    return validateApiKey(raw);
  } catch {
    return null;
  }
}

async function removeSecret(backend, poolId, origin) {
  const key = secretKeyFor(poolId, origin);
  try {
    await backend.delete(key);
  } catch {
    throw new Error('Failed to remove API credential');
  }
}

export function createSecretStore(vsCodeSecrets) {
  assertSecretBackend(vsCodeSecrets);
  const get = (poolId, origin) => getSecret(vsCodeSecrets, poolId, origin);
  return {
    store: (poolId, origin, rawKey) => storeSecret(vsCodeSecrets, poolId, origin, rawKey),
    get,
    has: async (poolId, origin) => (await get(poolId, origin)) !== null,
    remove: (poolId, origin) => removeSecret(vsCodeSecrets, poolId, origin),
  };
}
