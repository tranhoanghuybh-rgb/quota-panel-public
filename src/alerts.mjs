import { resolveDisplayName } from './aliases.mjs';
import { isPhantomDefaultRow } from './first-run.mjs';
import { formatMessage, normalizeLocale } from './i18n/index.mjs';

export const ALERT_THRESHOLD_BOUNDS = Object.freeze({ minQuotaPercent: 1, maxQuotaPercent: 90, minBalanceUsd: 0.1, maxBalanceUsd: 1000 });
export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({ enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 });
const MAX_FIRED_CYCLES = 16;

const TEMPLATES = Object.freeze({
  vi: Object.freeze({
    quota: '{name} sắp hết hạn mức: còn {value}% (ngưỡng {threshold}%).',
    balance: 'Số dư {name} còn {value} (dưới ngưỡng {threshold}).',
  }),
  en: Object.freeze({
    quota: '{name} is running low on quota: {value}% left (threshold {threshold}%).',
    balance: '{name} balance is low: {value} left (below {threshold}).',
  }),
});

const isObj = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const pickLocale = locale => (typeof locale === 'string' && locale.trim() ? normalizeLocale(locale) : 'vi');
const round2 = value => Math.round(value * 100) / 100;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const formatUsd = value => `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
const isUsd = cur => typeof cur === 'string' && cur.trim().toUpperCase() === 'USD';

function parseNum(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const num = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(num) ? num : null;
}

export function normalizeAlertThresholds(raw) {
  if (!isObj(raw)) return DEFAULT_ALERT_THRESHOLDS;
  const { minQuotaPercent, maxQuotaPercent, minBalanceUsd, maxBalanceUsd } = ALERT_THRESHOLD_BOUNDS;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_ALERT_THRESHOLDS.enabled;
  const quota = parseNum(raw.lowQuotaPercent);
  const bal = parseNum(raw.lowBalanceUsd);
  const lowQuotaPercent = quota === null ? DEFAULT_ALERT_THRESHOLDS.lowQuotaPercent : clamp(Math.round(quota), minQuotaPercent, maxQuotaPercent);
  const lowBalanceUsd = bal === null ? DEFAULT_ALERT_THRESHOLDS.lowBalanceUsd : clamp(round2(clamp(bal, minBalanceUsd, maxBalanceUsd)), minBalanceUsd, maxBalanceUsd);
  return Object.freeze({ enabled, lowQuotaPercent, lowBalanceUsd });
}

function toCycleKey(resetsAt) {
  if (typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0) return String(Math.trunc(resetsAt));
  if (typeof resetsAt === 'string' && resetsAt.trim()) return resetsAt.trim();
  return 'active';
}

function windowRemaining(win) {
  if (!isObj(win)) return null;
  const pct = Number.isFinite(win.usedPercent) && win.usedPercent >= 0 && win.usedPercent <= 100
    ? 100 - win.usedPercent
    : (Number.isFinite(win.remainingPercent) ? win.remainingPercent : win.remaining);
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? round2(pct) : null;
}

function extractWindows(source) {
  if (!isObj(source)) return [];
  const out = (Array.isArray(source.quota) ? source.quota : []).flatMap(win => {
    const remaining = windowRemaining(win);
    return remaining === null ? [] : [{ remaining, cycleKey: toCycleKey(win.resetsAt ?? win.resetTime) }];
  });
  if (out.length > 0) return out;
  const pct = source.remainingPercent;
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? [{ remaining: round2(pct), cycleKey: toCycleKey(source.resetsAt ?? source.resetTime) }] : [];
}

function recordFiredCycle(firedQuota, cardId, cycleKey) {
  const set = firedQuota.get(cardId) ?? new Set();
  firedQuota.set(cardId, set);
  set.add(cycleKey);
  while (set.size > MAX_FIRED_CYCLES) set.delete(set.values().next().value);
}

function extractUsdBalance(balance) {
  if (!isObj(balance) || balance.state !== 'ok') return null;
  if (Array.isArray(balance.balances) && balance.balances.length > 0) {
    const usd = balance.balances.find(item => isObj(item) && isUsd(item.currency));
    return usd ? parseNum(usd.total) : null;
  }
  return isUsd(balance.currency) ? parseNum(balance.total ?? balance.remaining) : null;
}

function findRuntime(row, accounts) {
  const id = row.id.toLowerCase();
  const rt = typeof row.runtimeId === 'string' ? row.runtimeId.toLowerCase() : '';
  const hit = accounts.find(acc => {
    const keys = [acc.id, acc.engine].filter(v => typeof v === 'string').map(v => v.toLowerCase());
    return keys.includes(id) || (Boolean(rt) && keys.includes(rt));
  });
  if (hit || id !== 'codex') return hit ?? null;
  return accounts.find(acc => typeof acc.pool === 'string' && acc.pool.toLowerCase() === 'codex') ?? null;
}

function lookupBalance(row, balancesById) {
  if (Object.hasOwn(balancesById, row.id)) return balancesById[row.id];
  if (typeof row.runtimeId === 'string' && Object.hasOwn(balancesById, row.runtimeId)) return balancesById[row.runtimeId];
  return isObj(row.balance) ? row.balance : null;
}

function fallbackRows(accounts, balancesById) {
  const rows = accounts.flatMap(acc => {
    const id = (typeof acc.id === 'string' && acc.id.trim()) || (typeof acc.engine === 'string' && acc.engine.trim()) || '';
    return id ? [{ id, name: acc.name ?? id, enabled: acc.enabled, hidden: acc.hidden, balance: acc.balance }] : [];
  });
  for (const id of Object.keys(balancesById)) if (id.trim()) rows.push({ id, name: id, enabled: true, hidden: false });
  return rows;
}

function resolveCandidates(params) {
  const accounts = Array.isArray(params.accounts) ? params.accounts.filter(isObj) : [];
  const rawRows = Array.isArray(params.rows) ? params.rows.filter(r => isObj(r) && typeof r.id === 'string' && r.id.trim()) : [];
  const balancesById = isObj(params.balancesById) ? params.balancesById : {};
  const phantomCtx = { credentialStates: params.credentialStates ?? {}, balancesById, clineUsage: params.clineUsage ?? null, accounts };
  const seen = new Set();
  const out = [];
  for (const row of rawRows.length > 0 ? rawRows : fallbackRows(accounts, balancesById)) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.enabled === false || row.hidden === true || isPhantomDefaultRow(row, phantomCtx)) continue;
    const runtime = findRuntime(row, accounts);
    const fallbackName = row.name ?? runtime?.name ?? row.id;
    out.push({ cardId: row.id, fallbackName, row, runtime, balance: lookupBalance(row, balancesById) });
  }
  return out;
}

function buildAlert(cardId, displayName, kind, value, threshold, cycleKey, locale) {
  const fmt = num => (kind === 'balance' ? formatUsd(num) : String(num));
  const tpl = (TEMPLATES[locale] ?? TEMPLATES.vi)[kind];
  const message = formatMessage(tpl, { name: displayName, value: fmt(value), threshold: fmt(threshold) });
  return { cardId, displayName, kind, value, threshold, cycleKey, message };
}

function evaluateQuota(cardId, displayName, windows, state, alerts) {
  if (windows.length === 0) return;
  const lowest = windows.reduce((best, w) => (w.remaining < best.remaining ? w : best));
  const limit = state.thresholds.lowQuotaPercent;
  if (lowest.remaining > limit) return void state.firedQuota.delete(cardId);
  const firedSet = state.firedQuota.get(cardId);
  if (firedSet) {
    const belowKeys = new Set(windows.filter(w => w.remaining <= limit).map(w => w.cycleKey));
    for (const w of windows) if (w.remaining > limit && !belowKeys.has(w.cycleKey)) firedSet.delete(w.cycleKey);
  }
  if (!firedSet || !firedSet.has(lowest.cycleKey)) {
    recordFiredCycle(state.firedQuota, cardId, lowest.cycleKey);
    alerts.push(buildAlert(cardId, displayName, 'quota', lowest.remaining, limit, lowest.cycleKey, state.locale));
  }
}

function evaluateCandidate({ cardId, fallbackName, row, runtime, balance }, aliases, state, alerts) {
  const displayName = resolveDisplayName(cardId, fallbackName, aliases);
  const runtimeWins = extractWindows(runtime);
  evaluateQuota(cardId, displayName, runtimeWins.length > 0 ? runtimeWins : extractWindows(row), state, alerts);
  const usd = extractUsdBalance(balance);
  if (usd === null) return;
  const limit = state.thresholds.lowBalanceUsd;
  if (usd >= limit) state.firedBalance.delete(cardId);
  else if (!state.firedBalance.has(cardId)) {
    state.firedBalance.add(cardId);
    alerts.push(buildAlert(cardId, displayName, 'balance', usd, limit, 'balance', state.locale));
  }
}

export function createAlertEvaluator(options = {}) {
  const opts = isObj(options) ? options : {};
  const state = {
    thresholds: normalizeAlertThresholds(opts.thresholds),
    locale: pickLocale(opts.locale),
    firedQuota: new Map(),
    firedBalance: new Set(),
  };
  function evaluate(input = {}) {
    if (!state.thresholds.enabled) return [];
    const params = isObj(input) ? input : {};
    const aliases = isObj(params.aliases) ? params.aliases : {};
    const alerts = [];
    for (const candidate of resolveCandidates(params)) evaluateCandidate(candidate, aliases, state, alerts);
    return alerts;
  }
  return {
    evaluate,
    getThresholds: () => state.thresholds,
    setThresholds(next) {
      state.thresholds = normalizeAlertThresholds(next);
      return state.thresholds;
    },
    setLocale(next) {
      state.locale = pickLocale(next);
      return state.locale;
    },
    reset() {
      state.firedQuota.clear();
      state.firedBalance.clear();
    },
  };
}
