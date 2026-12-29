export const RELEASE_API_URL = 'https://api.github.com/repos/tranhoanghuybh-rgb/quota-panel-public/releases/latest';
export const RELEASE_HTML_PREFIX = 'https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/';
export const MAX_RELEASE_BYTES = 128 * 1024;
export const DEFAULT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RELEASE_STATE_KEY = 'quota-panel.releaseCheckState';

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CTRL_OR_SPACE_RE = /[\s\x00-\x1f\x7f-\x9f]/;
const MAX_TIMEOUT_MS = 2_147_483_647;
const RELEASE_HEADERS = Object.freeze({ Accept: 'application/vnd.github+json', 'User-Agent': 'quota-panel-update-check' });
const formatSemver = p => `${p.major}.${p.minor}.${p.patch}`;
const cancelStream = target => Promise.resolve(target?.cancel?.()).catch(() => {});
const clampTimeout = ms => (Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.min(Math.trunc(ms), MAX_TIMEOUT_MS)) : 5000);
const failResult = (currentVersion, checkedAt) => ({ ok: false, hasUpdate: false, currentVersion, latestVersion: null, releaseUrl: null, checkedAt });
const toBytes = v => (ArrayBuffer.isView(v)
  ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
  : v instanceof ArrayBuffer ? new Uint8Array(v) : (typeof v === 'string' ? Buffer.from(v, 'utf8') : null));

function safeNow(now) {
  try {
    const val = typeof now === 'function' ? now() : Date.now();
    return Number.isFinite(val) ? val : Date.now();
  } catch { return Date.now(); }
}

export function parseSemver(raw) {
  const m = typeof raw === 'string' ? SEMVER_RE.exec(raw) : null;
  if (!m) return null;
  const [major, minor, patch] = m.slice(1).map(Number);
  return [major, minor, patch].every(Number.isSafeInteger) ? { major, minor, patch } : null;
}

export function compareSemver(a, b) {
  const toParts = v => (typeof v === 'string' ? parseSemver(v)
    : (v && typeof v === 'object' && [v.major, v.minor, v.patch].every(n => Number.isSafeInteger(n) && n >= 0) ? v : null));
  const pa = toParts(a);
  const pb = toParts(b);
  if (!pa || !pb) throw new TypeError('Invalid semver value');
  return Math.sign(pa.major - pb.major) || Math.sign(pa.minor - pb.minor) || Math.sign(pa.patch - pb.patch);
}

async function readBoundedText(res) {
  const h = res.headers;
  const rawLen = typeof h?.get === 'function'
    ? h.get('content-length')
    : (h && typeof h === 'object' ? Object.entries(h).find(([k]) => k.toLowerCase() === 'content-length')?.[1] : null);
  if (Number(String(rawLen ?? '').trim() || NaN) > MAX_RELEASE_BYTES) {
    await cancelStream(res.body);
    return null;
  }
  if (typeof res.body?.getReader !== 'function') {
    if (typeof res.text !== 'function') return null;
    try {
      const text = await res.text();
      return typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= MAX_RELEASE_BYTES ? text : null;
    } catch { return null; }
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value == null ? new Uint8Array(0) : toBytes(value);
      if (!chunk || total + chunk.byteLength > MAX_RELEASE_BYTES) {
        await cancelStream(reader);
        return null;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
  } catch {
    await cancelStream(reader);
    return null;
  } finally { reader.releaseLock?.(); }
}

function validateReleaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith(RELEASE_HTML_PREFIX) || rawUrl.length > 2048 || CTRL_OR_SPACE_RE.test(rawUrl)) return null;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && !u.username && !u.password && u.href.startsWith(RELEASE_HTML_PREFIX) ? u.href : null;
  } catch { return null; }
}

function parseReleasePayload(text, curParsed, curStr, checkedAt) {
  let payload;
  try { payload = JSON.parse(text); } catch { return failResult(curStr, checkedAt); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failResult(curStr, checkedAt);
  const latest = payload.draft === true || payload.prerelease === true ? null : parseSemver(payload.tag_name);
  if (!latest) return { ok: true, hasUpdate: false, currentVersion: curStr, latestVersion: null, releaseUrl: null, checkedAt };
  const releaseUrl = validateReleaseUrl(payload.html_url);
  if (!releaseUrl) return failResult(curStr, checkedAt);
  return {
    ok: true, hasUpdate: compareSemver(latest, curParsed) > 0,
    currentVersion: curStr, latestVersion: formatSemver(latest), releaseUrl, checkedAt,
  };
}

export async function checkLatestRelease({ currentVersion, fetchImpl = fetch, timeoutMs = 5000, now = Date.now } = {}) {
  const checkedAt = new Date(safeNow(now)).toISOString();
  const curParsed = parseSemver(currentVersion);
  const curStr = curParsed ? formatSemver(curParsed) : (typeof currentVersion === 'string' ? currentVersion : '');
  if (!curParsed || typeof fetchImpl !== 'function') return failResult(curStr, checkedAt);
  try {
    const res = await fetchImpl(RELEASE_API_URL, {
      method: 'GET', headers: { ...RELEASE_HEADERS }, redirect: 'error', signal: AbortSignal.timeout(clampTimeout(timeoutMs)),
    });
    if (!res || res.status !== 200) {
      await cancelStream(res?.body);
      return failResult(curStr, checkedAt);
    }
    const text = await readBoundedText(res);
    return text === null ? failResult(curStr, checkedAt) : parseReleasePayload(text, curParsed, curStr, checkedAt);
  } catch { return failResult(curStr, checkedAt); }
}

function normalizeLastResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.ok !== 'boolean' || typeof raw.hasUpdate !== 'boolean' || typeof raw.checkedAt !== 'string') return null;
  const currentVersion = typeof raw.currentVersion === 'string' ? raw.currentVersion : '';
  if (raw.latestVersion === null) {
    return raw.releaseUrl === null && !raw.hasUpdate
      ? { ok: raw.ok, hasUpdate: false, currentVersion, latestVersion: null, releaseUrl: null, checkedAt: raw.checkedAt }
      : null;
  }
  const latest = parseSemver(raw.latestVersion);
  const releaseUrl = latest ? validateReleaseUrl(raw.releaseUrl) : null;
  if (!raw.ok || !latest || !releaseUrl) return null;
  return {
    ok: true, hasUpdate: raw.hasUpdate, currentVersion,
    latestVersion: formatSemver(latest), releaseUrl, checkedAt: raw.checkedAt,
  };
}

function normalizeState(raw) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const dismissed = parseSemver(obj.dismissedVersion);
  return {
    lastCheckedAt: Number.isFinite(obj.lastCheckedAt) ? obj.lastCheckedAt : null,
    lastResult: normalizeLastResult(obj.lastResult),
    dismissedVersion: dismissed ? formatSemver(dismissed) : null,
  };
}

function applyDismissal(result, dismissedVersion, throttled) {
  const latestParsed = parseSemver(result?.latestVersion);
  const dismissedParsed = parseSemver(dismissedVersion);
  const dismissed = Boolean(
    result?.hasUpdate && latestParsed && dismissedParsed && compareSemver(latestParsed, dismissedParsed) <= 0,
  );
  return { ...result, hasUpdate: dismissed ? false : Boolean(result?.hasUpdate), dismissed, throttled };
}

function resolveCachedResult(lastResult, curParsed, curStr) {
  if (!curParsed) return failResult(curStr, lastResult.checkedAt);
  const latestParsed = lastResult.ok ? parseSemver(lastResult.latestVersion) : null;
  const hasUpdate = Boolean(latestParsed && compareSemver(latestParsed, curParsed) > 0);
  return { ...lastResult, currentVersion: curStr, hasUpdate };
}

export function createReleaseChecker({
  currentVersion, stateStore, fetchImpl = fetch, now = Date.now, intervalMs = DEFAULT_CHECK_INTERVAL_MS, timeoutMs = 5000,
} = {}) {
  const mem = new Map();
  const store = typeof stateStore?.get === 'function' && typeof stateStore?.update === 'function'
    ? stateStore : { get: k => mem.get(k), update: (k, v) => mem.set(k, v) };
  const safeInterval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_CHECK_INTERVAL_MS;
  const curParsed = parseSemver(currentVersion);
  const curStr = curParsed ? formatSemver(curParsed) : (typeof currentVersion === 'string' ? currentVersion : '');
  const loadState = async () => normalizeState(await Promise.resolve().then(() => store.get(RELEASE_STATE_KEY)).catch(() => null));
  const saveState = async next => Promise.resolve().then(() => store.update(RELEASE_STATE_KEY, next)).catch(() => {});

  async function check({ force = false } = {}) {
    const state = await loadState();
    const nowMs = safeNow(now);
    const elapsed = state.lastCheckedAt === null ? Infinity : nowMs - state.lastCheckedAt;
    if (!force && elapsed >= 0 && elapsed < safeInterval && state.lastResult) {
      return applyDismissal(resolveCachedResult(state.lastResult, curParsed, curStr), state.dismissedVersion, true);
    }
    const result = await checkLatestRelease({ currentVersion, fetchImpl, timeoutMs, now: () => nowMs });
    await saveState({ ...state, lastCheckedAt: nowMs, lastResult: result });
    return applyDismissal(result, state.dismissedVersion, false);
  }

  async function dismissVersion(version) {
    const parsed = parseSemver(version);
    if (!parsed) return false;
    const normalized = formatSemver(parsed);
    const state = await loadState();
    const keep = state.dismissedVersion && compareSemver(state.dismissedVersion, normalized) > 0 ? state.dismissedVersion : normalized;
    await saveState({ ...state, dismissedVersion: keep });
    return true;
  }

  return { check, dismissVersion, getState: loadState };
}
