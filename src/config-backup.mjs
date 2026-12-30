import { ALERT_THRESHOLD_BOUNDS, DEFAULT_ALERT_THRESHOLDS } from './alerts.mjs';
import { isValidCardId, sanitizeAlias } from './aliases.mjs';
import { redactSecrets } from './providers/errors.mjs';
import { isPrivateOrLocalHost, normalizeApiBaseUrl } from './providers/normalize.mjs';

export const BACKUP_SCHEMA_VERSION = 1;
export const MAX_BACKUP_BYTES = 512 * 1024;

const toSet = s => new Set(s.split(' '));
const SAFE_POOL_FIELDS = Object.freeze('version id name engine provider model base_url key_env max_parallel enabled'.split(' '));
const KEYS = {
  top: toSet('schemaVersion appVersion exportedAt containsSecrets data'), data: toSet('pools priority aliases thresholds locale'),
  pool: new Set(SAFE_POOL_FIELDS), priority: toSet('version order hidden'), thresholds: toSet('enabled lowQuotaPercent lowBalanceUsd'),
  engines: toSet('openai-compatible codex cline claude gemini anthropic'), locales: toSet('auto vi en'),
  forbidden: toSet('__proto__ constructor prototype'),
};
const POOL_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
const NATIVE_CARD_ID_RE = /^(?:codex(?:-acc)?|cline|claude|gemini)[0-9]+$|^cline-.*$/;
const RESERVED_NON_WRITABLE_IDS = toSet('auto codex cline');
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const CTRL_RE = /[\p{Cc}\p{Cf}]/u;
const CTRL_GLOBAL_RE = /[\p{Cc}\p{Cf}]/gu;
const SECRET_KEY_RE = /(?:api[-_]?key|apikey|secret|token|credential|password|passwd|^pwd$|cookie|headers?|authorization|private[-_]?key|session[-_]?(?:id|key)|bearer|csrf)/i;
const EXTRA_SECRET_RES = [
  new RegExp('\\b(?:' + 'AK' + 'IA[0-9A-Z]{16}\\b|' + 'ya' + '29\\.[A-Za-z0-9_-]{12,})'),
  /[?&](?:[a-z0-9_.-]*(?:secret|token|key|pass(?:word|wd)?|pwd|auth|cred(?:ential)?|session(?:[_.-]?id)?|cookie|sig(?:nature)?|bearer|jwt)(?:[_.-][a-z0-9_.-]*)?)=[^\s&#'"]+|(?:^|[\s{,"'])(?:set-)?cookie['"]?[ \t]*[:=][ \t]*['"]?[^\s"',}]+/i,
  /"(?:x[-_])?(?:api[-_]?key|apikey|secret|secrets|token|access[-_]?token|refresh[-_]?token|credential|credentials|password|passwd|cookie|cookies|set[-_]?cookie|headers|authorization|private[-_]?key)"\s*:/i,
];
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isVis = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !CTRL_RE.test(v);
const isNumIn = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const isSafePoolId = v => typeof v === 'string' && POOL_ID_RE.test(v) && !KEYS.forbidden.has(v);
const isSafeCardId = v => isValidCardId(v) && !KEYS.forbidden.has(v);
const isValidQuota = v => Number.isInteger(v) && isNumIn(v, ALERT_THRESHOLD_BOUNDS.minQuotaPercent, ALERT_THRESHOLD_BOUNDS.maxQuotaPercent);
const isValidBal = v => isNumIn(v, ALERT_THRESHOLD_BOUNDS.minBalanceUsd, ALERT_THRESHOLD_BOUNDS.maxBalanceUsd);
const isApiPool = p => p.engine === 'openai-compatible' || p.engine === 'anthropic' || p.id === 'deepseek-official' || Boolean(p.base_url);
const normField = (p, k) => (k === 'version' ? (p[k] ?? 1) : k === 'max_parallel' ? (p[k] ?? 4) : k === 'enabled' ? p[k] !== false : (p[k] ?? null));
const checkKeys = (o, set, label, errs) => Object.keys(o).forEach(k => !set.has(k) && errs.push(`Unexpected key in ${label}: ${k}`));
const defineOwn = (obj, k, value) => Object.defineProperty(obj, k, { value, enumerable: true, writable: true, configurable: true });
const isPublicHttps = raw => typeof raw === 'string' && raw.startsWith('https://') && raw === raw.trim() && normalizeApiBaseUrl(raw).ok && !isPrivateOrLocalHost(new URL(raw).hostname);
const secretError = () => Object.assign(new Error('Refused to export backup containing potential secret'), { code: 'SECRET_DETECTED' });

function parseStrictNum(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const num = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(num) ? num : null;
}

function safeAlias(v) {
  if (typeof v !== 'string') return null;
  try {
    return sanitizeAlias(v);
  } catch {
    return null;
  }
}

export function containsPotentialSecret(text) {
  return typeof text === 'string' && text.length > 0
    && (redactSecrets(text.replaceAll('[REDACTED]', '')).includes('[REDACTED]') || EXTRA_SECRET_RES.some(re => re.test(text)));
}

function cleanPool(raw) {
  const id = isObj(raw) && typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!isSafePoolId(id)) return null;
  const trimStr = (v, max) => (typeof v === 'string' ? v.replace(CTRL_GLOBAL_RE, '').trim().slice(0, max) : '');
  const eng = trimStr(raw.engine, 32).toLowerCase();
  const prov = trimStr(raw.provider, 48).toLowerCase();
  const env = typeof raw.key_env === 'string' ? raw.key_env.trim() : '';
  const rawUrl = typeof raw.base_url === 'string' ? raw.base_url.trim() : '';
  if (rawUrl && containsPotentialSecret(rawUrl)) throw secretError();
  const p = parseStrictNum(raw.max_parallel);
  return {
    version: 1, id, name: trimStr(raw.name, 80) || id, engine: KEYS.engines.has(eng) ? eng : 'openai-compatible',
    provider: isSafePoolId(prov) ? prov : 'custom', model: trimStr(raw.model, 256) || null,
    base_url: rawUrl && isPublicHttps(rawUrl) ? rawUrl : null, key_env: env && ENV_VAR_RE.test(env) ? env : null,
    max_parallel: p !== null && Number.isInteger(p) && p >= 1 && p <= 64 ? p : 4, enabled: raw.enabled !== false,
  };
}

function cleanThresholds(raw) {
  if (!isObj(raw)) return null;
  const q = parseStrictNum(raw.lowQuotaPercent);
  const b = parseStrictNum(raw.lowBalanceUsd);
  const roundedBal = b !== null ? Math.round(b * 100) / 100 : null;
  return {
    enabled: Boolean(raw.enabled),
    lowQuotaPercent: q !== null && isValidQuota(q) ? q : DEFAULT_ALERT_THRESHOLDS.lowQuotaPercent,
    lowBalanceUsd: b !== null && isValidBal(b) && isValidBal(roundedBal) ? roundedBal : DEFAULT_ALERT_THRESHOLDS.lowBalanceUsd,
  };
}

export function exportSafeConfig({ pools = [], priority = null, aliases = {}, thresholds = null, locale = 'auto', appVersion = '1.2.0', now = new Date() } = {}) {
  const seen = new Set();
  const cleanIds = list => [...new Set((Array.isArray(list) ? list : []).filter(isSafeCardId))];
  const safeAliases = {};
  for (const k of (isObj(aliases) ? Object.keys(aliases).sort() : [])) {
    if (!isSafeCardId(k) || SECRET_KEY_RE.test(k)) continue;
    const val = safeAlias(aliases[k]);
    if (val !== null) defineOwn(safeAliases, k, val);
  }
  const dt = now instanceof Date ? now : new Date(typeof now === 'function' ? now() : now);
  const loc = typeof locale === 'string' ? locale.trim().toLowerCase() : 'auto';
  const envelope = {
    schemaVersion: BACKUP_SCHEMA_VERSION, appVersion: isVis(appVersion, 64) ? appVersion.trim() : '1.2.0',
    exportedAt: Number.isFinite(dt.getTime()) ? dt.toISOString() : new Date().toISOString(), containsSecrets: false,
    data: {
      pools: (Array.isArray(pools) ? pools : []).map(cleanPool).filter(p => p && !seen.has(p.id) && seen.add(p.id)),
      priority: isObj(priority) ? { version: 2, order: cleanIds(priority.order), hidden: cleanIds(priority.hidden) } : null,
      aliases: safeAliases,
      thresholds: cleanThresholds(thresholds),
      locale: KEYS.locales.has(loc) ? loc : 'auto',
    },
  };
  const json = JSON.stringify(envelope, null, 2);
  if (containsPotentialSecret(json)) throw secretError();
  return { ...envelope, json };
}

function scanSecrets(node, path, depth, errs) {
  if (typeof node === 'string') return void (containsPotentialSecret(node) && errs.push(`Potential secret at ${path}`));
  if (Array.isArray(node)) return void node.forEach((v, i) => scanSecrets(v, `${path}[${i}]`, depth + 1, errs));
  if (!isObj(node)) return;
  for (const k of Object.keys(node)) {
    const next = path ? `${path}.${k}` : k;
    if (!(depth === 0 && k === 'containsSecrets') && SECRET_KEY_RE.test(k)) errs.push(`Forbidden secret key: ${next}`);
    scanSecrets(node[k], next, depth + 1, errs);
  }
}

function validatePool(raw, idx, seen, errs) {
  const tag = `pools[${idx}]`;
  if (!isObj(raw)) {
    errs.push(`${tag} must be an object`);
    return null;
  }
  checkKeys(raw, KEYS.pool, tag, errs);
  if (!isSafePoolId(raw.id) || seen.has(raw.id)) errs.push(`${tag}.id is invalid or duplicate`);
  else seen.add(raw.id);
  if (raw.base_url !== null && !isPublicHttps(raw.base_url)) errs.push(`${tag}.base_url must be public HTTPS`);
  const scalarOk = raw.version === 1 && typeof raw.enabled === 'boolean' && Number.isInteger(raw.max_parallel) && raw.max_parallel >= 1 && raw.max_parallel <= 64;
  const metaOk = isVis(raw.name, 80) && KEYS.engines.has(raw.engine) && isSafePoolId(raw.provider);
  const optOk = (raw.model === null || isVis(raw.model, 256)) && (raw.key_env === null || (typeof raw.key_env === 'string' && ENV_VAR_RE.test(raw.key_env)));
  if (!scalarOk || !metaOk || !optOk) errs.push(`${tag} has invalid pool fields`);
  return Object.fromEntries(SAFE_POOL_FIELDS.map(k => [k, raw[k]]));
}

function validateCardIds(arr, label, errs) {
  const seen = new Set();
  if (!Array.isArray(arr)) errs.push(`${label} must be an array`);
  else for (const id of arr) {
    if (!isSafeCardId(id) || seen.has(id)) errs.push(`${label} has invalid or duplicate card id`);
    else seen.add(id);
  }
  return [...seen];
}

function validateSections(d, errs) {
  let priority = null;
  if (isObj(d.priority)) {
    checkKeys(d.priority, KEYS.priority, 'data.priority', errs);
    if (d.priority.version !== 2) errs.push('data.priority.version must be 2');
    priority = { version: 2, order: validateCardIds(d.priority.order, 'priority.order', errs), hidden: validateCardIds(d.priority.hidden, 'priority.hidden', errs) };
  } else if (d.priority != null) errs.push('data.priority must be an object or null');
  const aliases = {};
  if (isObj(d.aliases)) {
    for (const k of Object.keys(d.aliases).sort()) {
      const val = isSafeCardId(k) ? safeAlias(d.aliases[k]) : null;
      if (val === null) errs.push(`Invalid alias entry: ${k}`);
      else defineOwn(aliases, k, val);
    }
  } else if (d.aliases != null) errs.push('data.aliases must be an object');
  let thresholds = null;
  if (isObj(d.thresholds)) {
    checkKeys(d.thresholds, KEYS.thresholds, 'data.thresholds', errs);
    if (typeof d.thresholds.enabled !== 'boolean' || !isValidQuota(d.thresholds.lowQuotaPercent) || !isValidBal(d.thresholds.lowBalanceUsd)) {
      errs.push('data.thresholds has invalid values');
    }
    thresholds = { enabled: d.thresholds.enabled, lowQuotaPercent: d.thresholds.lowQuotaPercent, lowBalanceUsd: d.thresholds.lowBalanceUsd };
  } else if (d.thresholds != null) errs.push('data.thresholds must be an object or null');
  return { priority, aliases, thresholds };
}

export function validateBackupPayload(rawText) {
  const fail = errors => ({ ok: false, errors, data: null, preview: null });
  if (typeof rawText !== 'string' || !rawText.trim()) return fail(['Backup payload is empty']);
  if (Buffer.byteLength(rawText, 'utf8') > MAX_BACKUP_BYTES) return fail([`Backup exceeds ${MAX_BACKUP_BYTES} bytes`]);
  let protoKey = null;
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''), (k, v) => {
      if (KEYS.forbidden.has(k)) protoKey = k;
      return v;
    });
  } catch { return fail(['Malformed JSON in backup payload']); }
  if (protoKey || !isObj(parsed)) return fail([protoKey ? `Forbidden prototype-pollution key: ${protoKey}` : 'Backup root must be a JSON object']);
  const errs = [];
  checkKeys(parsed, KEYS.top, 'root', errs);
  if (parsed.schemaVersion !== BACKUP_SCHEMA_VERSION) errs.push(`Unsupported schemaVersion: ${String(parsed.schemaVersion)}`);
  if (parsed.containsSecrets !== undefined && parsed.containsSecrets !== false) errs.push('Backup indicates it contains secrets');
  scanSecrets(parsed, '', 0, errs);
  if (!isObj(parsed.data)) return fail([...errs, 'Backup data must be an object']);
  checkKeys(parsed.data, KEYS.data, 'data', errs);
  const seen = new Set();
  const pools = Array.isArray(parsed.data.pools) ? parsed.data.pools.map((p, i) => validatePool(p, i, seen, errs)).filter(Boolean) : [];
  if (!Array.isArray(parsed.data.pools)) errs.push('data.pools must be an array');
  const { priority, aliases, thresholds } = validateSections(parsed.data, errs);
  const locale = parsed.data.locale === undefined ? 'auto' : parsed.data.locale;
  if (!KEYS.locales.has(locale)) errs.push('data.locale must be auto, vi, or en');
  const data = { pools, priority, aliases, thresholds, locale };
  if (errs.length === 0 && containsPotentialSecret(JSON.stringify(data))) errs.push('Potential secret detected in backup data');
  if (errs.length > 0) return fail(errs);
  const poolsSummary = pools.map(({ id, name, engine, provider, enabled }) => ({ id, name, engine, provider, enabled }));
  const preview = { poolCount: pools.length, aliasCount: Object.keys(aliases).length, hiddenCount: priority ? priority.hidden.length : 0, hasPriority: priority !== null, hasThresholds: thresholds !== null, locale, poolsSummary };
  return { ok: true, errors: [], data, preview };
}

export function isWritablePoolEntry(pool) {
  if (!isObj(pool) || typeof pool.id !== 'string') return false;
  if (pool.engine !== 'openai-compatible') return false;
  if (RESERVED_NON_WRITABLE_IDS.has(pool.id) || NATIVE_CARD_ID_RE.test(pool.id)) return false;
  if (pool.id === 'deepseek-official' && pool.provider !== 'deepseek') return false;
  if (pool.model !== null && (typeof pool.model !== 'string' || /\s/.test(pool.model))) return false;
  if (pool.key_env !== null) {
    if (pool.provider !== 'deepseek' || pool.key_env !== 'DEEPSEEK_API_KEY' || !pool.base_url) return false;
    try {
      if (new URL(pool.base_url).origin !== 'https://api.deepseek.com') return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function planConfigRestore(validatedData, { existingPools = [], existingAliases = {}, existingHidden = [] } = {}) {
  const src = isObj(validatedData?.data) && !Array.isArray(validatedData?.pools) ? validatedData.data : validatedData;
  const incomingPools = Array.isArray(src?.pools) ? src.pools : [];
  const incomingAliases = isObj(src?.aliases) ? src.aliases : {};
  const existingMap = new Map((Array.isArray(existingPools) ? existingPools : []).filter(p => isObj(p) && typeof p.id === 'string').map(p => [p.id, p]));
  const hiddenSet = new Set(Array.isArray(existingHidden) ? existingHidden.filter(id => typeof id === 'string') : []);
  const safeAliases = isObj(existingAliases) ? existingAliases : {};
  const poolsToAdd = [];
  const poolsToUpdate = [];
  const poolsUnchanged = [];
  const poolsSkipped = [];
  for (const pool of incomingPools) {
    if (!isWritablePoolEntry(pool)) {
      poolsSkipped.push({ ...pool, reason: 'native_or_unsupported' });
      continue;
    }
    const prev = existingMap.get(pool.id);
    if (!prev && !hiddenSet.has(pool.id)) poolsToAdd.push({ ...pool });
    else if (prev && SAFE_POOL_FIELDS.every(k => normField(pool, k) === normField(prev, k))) poolsUnchanged.push({ ...pool });
    else poolsToUpdate.push({ ...pool });
  }
  const writableIncoming = [...poolsToAdd, ...poolsToUpdate, ...poolsUnchanged];
  const apiPoolsNeedingKey = writableIncoming.filter(isApiPool).map(({ id, name, provider, base_url }) => ({ id, name, provider, base_url }));
  const aliasesToUpdate = Object.keys(incomingAliases).sort().flatMap(cardId => {
    const previous = Object.hasOwn(safeAliases, cardId) ? (safeAliases[cardId] ?? null) : null;
    return previous === incomingAliases[cardId] ? [] : [{ cardId, previous, next: incomingAliases[cardId] }];
  });
  return { poolsToAdd, poolsToUpdate, poolsUnchanged, poolsSkipped, aliasesToUpdate, apiPoolsNeedingKey };
}
