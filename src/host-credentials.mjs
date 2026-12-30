import { lstatSync, unwatchFile, watchFile } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeApiBaseUrl } from './providers/normalize.mjs';
import { readRegularTextSafe } from './rule-upgrade.mjs';
import { secretKeyFor, validateApiKey } from './secret-store.mjs';

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEEPSEEK_ORIGIN_URL = 'https://api.deepseek.com';

export function resolveRowOrigin(row) {
  if (!row || typeof row !== 'object') return null;
  const rawUrl = row.base_url ?? row.baseUrl ?? (row.id === 'deepseek-official' ? DEEPSEEK_ORIGIN_URL : '');
  if (!rawUrl) return null;
  const norm = normalizeApiBaseUrl(String(rawUrl), { providerId: row.provider });
  return norm.ok ? norm.origin : null;
}

export async function readSecretFromStore(ctx, poolId, origin) {
  if (!origin || !SAFE_ID_RE.test(poolId || '')) return null;
  if (ctx.secretStore) {
    return ctx.secretStore.get(poolId, origin).catch(() => null);
  }
  if (typeof ctx.context?.secrets?.get !== 'function') return null;
  try {
    const raw = await ctx.context.secrets.get(secretKeyFor(poolId, origin));
    return raw ? validateApiKey(raw) : null;
  } catch {
    return null;
  }
}

export async function readFallbackKeyFile(cfgDir, poolId, expectedOrigin) {
  if (!cfgDir || !expectedOrigin || !SAFE_ID_RE.test(poolId || '')) return null;
  const keyPath = join(cfgDir, 'secrets', `${poolId}.key`);
  const st = await lstat(keyPath).catch(() => null);
  if (!st || !st.isFile() || (st.mode & 0o777) !== 0o600) return null;
  const raw = await readRegularTextSafe(keyPath).catch(() => null);
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [boundOrigin, credential] = parsed;
    if (boundOrigin !== expectedOrigin) return null;
    return validateApiKey(credential);
  } catch {
    return null;
  }
}

export async function readSecretForRow(row, ctx) {
  const origin = resolveRowOrigin(row);
  if (!origin) return null;
  const stored = await readSecretFromStore(ctx, row.id, origin);
  if (stored) return stored;
  if (!ctx.isWindows) {
    return readFallbackKeyFile(ctx.paths?.cfgDir, row.id, origin);
  }
  return null;
}

export async function removeSecretForRow(row, ctx) {
  if (!row || !ctx.secretStore) return false;
  const origin = resolveRowOrigin(row);
  if (!origin) return false;
  await ctx.secretStore.remove(row.id, origin).catch(() => {});
  return true;
}

export async function resolveRowCredentialState(row, balancesById, ctx) {
  if (!row || !SAFE_ID_RE.test(row.id || '')) return undefined;
  const origin = resolveRowOrigin(row);
  const isApi = row.engine === 'openai-compatible'
    || row.engine === 'anthropic'
    || row.id === 'deepseek-official';
  if (origin && await readSecretFromStore(ctx, row.id, origin)) return true;
  const balState = balancesById?.[row.id]?.state;
  if (balState === 'ok') return true;
  if (balState === 'missing') return false;
  if (!ctx.isWindows) {
    if (origin && await readFallbackKeyFile(ctx.paths?.cfgDir, row.id, origin)) return true;
    if (isApi && row.enabled !== false && row.reason === null) return true;
    if (isApi && row.enabled !== false && row.reason === 'api-config-unavailable' && row.model && row.base_url) return false;
    if (row.id === 'deepseek-official') return false;
    if (isApi && row.reason === undefined) return false;
    return null;
  }
  if (isApi && row.enabled !== false && row.reason === null) return true;
  if (row.id === 'deepseek-official') return false;
  if (isApi && row.reason === 'api-config-unavailable' && row.model && row.base_url) return false;
  return null;
}

export async function resolveCredentialStates(snapshot, balancesById, ctx) {
  const rows = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
  const entries = await Promise.all(rows.map(async row => {
    const state = await resolveRowCredentialState(row, balancesById, ctx);
    return state === undefined ? null : [row.id, state];
  }));
  const map = Object.fromEntries(entries.filter(Boolean));
  if (ctx.isWindows && !Object.hasOwn(map, 'deepseek-official')) {
    map['deepseek-official'] = balancesById?.['deepseek-official']?.state === 'missing' ? false : null;
  }
  return map;
}

export function createPosixCredentialWatcher(credentialPath, onChanged) {
  const readGen = () => {
    try {
      const { dev, ino, ctimeNs, mtimeNs, mode } = lstatSync(credentialPath, { bigint: true });
      return [dev, ino, ctimeNs, mtimeNs, mode].join(':');
    } catch {
      return null;
    }
  };
  let generation = readGen();
  const check = () => {
    const next = readGen();
    if (next === generation) return false;
    generation = next;
    return true;
  };
  const listener = () => {
    if (check()) onChanged();
  };
  watchFile(credentialPath, { bigint: true, persistent: false, interval: 1_000 }, listener);
  return {
    get: () => generation,
    hasChanged: () => readGen() !== generation,
    check,
    dispose: () => unwatchFile(credentialPath, listener),
  };
}

export function classifySaveError(error, isWindows) {
  const msg = String(error?.message ?? '');
  if (error?.code === 'CONFLICT' || /conflict|revision|already exists/i.test(msg)) {
    return { code: 'CONFLICT', severity: 'error', i18nKey: 'error.conflict', action: 'retry' };
  }
  if (/API key/i.test(msg)) {
    return { code: 'AUTH', severity: 'error', i18nKey: 'error.401', action: 'editKey' };
  }
  if (isWindows && /chế độ (?:xem quota|chỉ xem)|read-only|unsupported|unavailable/i.test(msg)) {
    return { code: 'READ_ONLY', severity: 'error', i18nKey: 'error.unknown', action: null };
  }
  return { code: 'SAVE_FAILED', severity: 'error', i18nKey: 'error.unknown', action: null };
}
