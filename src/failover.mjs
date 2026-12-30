import { resolveDisplayName } from './aliases.mjs';
import { createTranslator, normalizeLocale } from './i18n/index.mjs';

const EXIT_CODE_CONTEXT_BREAKER = 78;
const UNAVAILABLE_STATUSES = new Set([
  'COOLDOWN', 'UNAVAILABLE', 'EXHAUSTED', 'RESTING', 'RATE_LIMITED',
  'ERROR', 'UNAUTHORIZED', 'LOGIN_REQUIRED', 'DISCONNECTED',
]);

const pickLocale = locale => (typeof locale === 'string' && locale.trim() ? normalizeLocale(locale) : 'vi');
const isExternalRow = row => Boolean(
  row && typeof row === 'object' && typeof row.id === 'string' && row.id
  && row.id !== 'antigravity' && row.pool !== 'antigravity',
);
const isPrimaryUnavailable = entry => UNAVAILABLE_STATUSES.has(entry.status) || entry.exhausted;
const isBackupReady = entry => entry.status === 'READY' && !entry.exhausted;

function orderEnabledRows(snapshot) {
  const rows = Array.isArray(snapshot?.rows)
    ? snapshot.rows.filter(row => isExternalRow(row) && row.enabled !== false)
    : [];
  if (!Array.isArray(snapshot?.order) || snapshot.order.length === 0) return rows;
  const byId = new Map(rows.map(row => [row.id, row]));
  const seen = new Set();
  const ordered = [];
  for (const id of snapshot.order) {
    const hit = byId.get(id);
    if (hit && !seen.has(id)) {
      ordered.push(hit);
      seen.add(id);
    }
  }
  for (const row of rows) {
    if (!seen.has(row.id)) ordered.push(row);
  }
  return ordered;
}

function findRuntimeAccount(row, accountList) {
  const target = row.id.toLowerCase();
  const direct = accountList.find(acc => {
    const accId = typeof acc?.id === 'string' ? acc.id.toLowerCase() : '';
    const engine = typeof acc?.engine === 'string' ? acc.engine.toLowerCase() : '';
    return accId === target || engine === target;
  });
  if (direct) return direct;
  if (target !== 'codex') return null;
  return accountList.find(acc => typeof acc?.pool === 'string' && acc.pool.toLowerCase() === 'codex') ?? null;
}

function isQuotaExhausted(account) {
  if (!Array.isArray(account?.quota) || account.quota.length === 0) return false;
  return account.quota.some(win => Number.isFinite(win?.usedPercent) && win.usedPercent >= 100);
}

function hasValidQuota(account) {
  return Array.isArray(account?.quota)
    && account.quota.some(w => Number.isFinite(w?.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100);
}

function resolveAccountStatus(runtime, row) {
  if (runtime && runtime.status === null && hasValidQuota(runtime)) {
    const eng = String(runtime.engine ?? row?.engine ?? '').toLowerCase();
    const pool = String(runtime.pool ?? row?.pool ?? '').toLowerCase();
    if (eng === 'codex' || pool === 'codex' || /^codex[1-9]\d*$/.test(eng)) return 'READY';
  }
  return String(runtime?.status ?? row?.status ?? 'UNKNOWN').toUpperCase();
}

function resolveOrderedAccounts(accounts, snapshot, aliases) {
  const accountList = Array.isArray(accounts) ? accounts.filter(acc => acc && typeof acc === 'object') : [];
  const enabledRows = orderEnabledRows(snapshot);
  if (enabledRows.length > 0) {
    return enabledRows.map(row => {
      const runtime = findRuntimeAccount(row, accountList);
      return {
        id: row.id,
        name: resolveDisplayName(row.id, row.name ?? runtime?.name ?? row.id, aliases),
        status: resolveAccountStatus(runtime, row),
        exhausted: isQuotaExhausted(runtime ?? row),
      };
    });
  }
  return accountList
    .filter(acc => {
      const id = typeof acc.id === 'string' && acc.id ? acc.id : acc.engine;
      return typeof id === 'string' && id && id !== 'antigravity' && acc.enabled !== false;
    })
    .map(acc => {
      const id = typeof acc.id === 'string' && acc.id ? acc.id : acc.engine;
      return {
        id,
        name: resolveDisplayName(id, acc.name ?? id, aliases),
        status: resolveAccountStatus(acc, null),
        exhausted: isQuotaExhausted(acc),
      };
    });
}

function evaluateFailover(ordered, lastFailover, t) {
  if (ordered.length === 0) return { nextState: null, result: { notified: false, message: null } };
  const primary = ordered[0];
  if (!isPrimaryUnavailable(primary)) return { nextState: null, result: { notified: false, message: null } };
  const active = ordered.slice(1).find(isBackupReady) ?? null;
  if (!active || active.id === primary.id) {
    return { nextState: lastFailover, result: { notified: false, message: null } };
  }
  if (lastFailover && lastFailover.fromId === primary.id && lastFailover.toId === active.id) {
    return { nextState: lastFailover, result: { notified: false, message: null } };
  }
  return {
    nextState: { fromId: primary.id, toId: active.id },
    result: {
      notified: true,
      fromId: primary.id,
      toId: active.id,
      message: t('toast.failover', { from: primary.name, to: active.name }),
    },
  };
}

export function createFailoverTracker({ locale = 'vi' } = {}) {
  const { t } = createTranslator({ preference: pickLocale(locale) });
  let lastFailover = null;

  function observe({ accounts = [], snapshot = null, aliases = {}, lastExitCode = null } = {}) {
    if (lastExitCode === EXIT_CODE_CONTEXT_BREAKER) return null;
    const ordered = resolveOrderedAccounts(accounts, snapshot, aliases);
    const evaluated = evaluateFailover(ordered, lastFailover, t);
    lastFailover = evaluated.nextState;
    return evaluated.result;
  }

  function reset() {
    lastFailover = null;
  }

  return { observe, reset };
}
