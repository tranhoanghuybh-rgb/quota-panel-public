import { resolveDisplayName } from './aliases.mjs';
import { isPhantomDefaultRow } from './first-run.mjs';
import { createTranslator, normalizeLocale } from './i18n/index.mjs';

const FOCUS_COMMAND = 'quota-panel.accounts.focus';
const MAX_ALIAS_CHARS = 16;
const MAX_TOOLTIP_ACCOUNTS = 5;
const CTRL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const HEALTHY_STATUSES = new Set(['READY', 'BUSY']);
const RESTING_STATUSES = new Set(['COOLDOWN', 'RESTING', 'RATE_LIMITED', 'EXHAUSTED']);
const PLAN_POOLS = new Set(['codex', 'claude', 'gemini', 'gemini-cli']);
const API_ENGINES = new Set(['openai-compatible', 'anthropic']);
const NATIVE_PLAN_ENGINE_RE = /^(?:codex|claude|gemini)(?:[1-9]\d*|-cli)?$/;
const NATIVE_CLI_ID_RE = /^(?:claude|gemini)[1-9]\d*$/;

const pickLocale = locale => (typeof locale === 'string' && locale.trim() ? normalizeLocale(locale) : 'vi');
const isExternalRow = row => Boolean(
  row && typeof row === 'object' && typeof row.id === 'string' && row.id
  && row.id !== 'antigravity' && row.pool !== 'antigravity',
);

function isNativeRow(row) {
  const eng = String(row?.engine ?? '').toLowerCase();
  if (API_ENGINES.has(eng)) return false;
  if (eng) return PLAN_POOLS.has(eng) || NATIVE_PLAN_ENGINE_RE.test(eng) || eng === 'cline';
  const pool = String(row?.pool ?? '').toLowerCase();
  return PLAN_POOLS.has(pool) || pool === 'cline' || row?.id === 'cline'
    || NATIVE_PLAN_ENGINE_RE.test(String(row?.id ?? '').toLowerCase());
}

function resolveRowStatus(row, runtime, quota) {
  const bal = quota?.balancesById?.[row.id];
  if ((!isNativeRow(row) && quota?.credentialStates?.[row.id] === false)
    || bal?.state === 'auth'
    || bal?.reason === 'payment') {
    return 'UNAUTHORIZED';
  }
  return String(runtime?.status ?? row.status ?? 'READY').toUpperCase();
}

function truncateAlias(name) {
  const clean = String(name ?? '').replace(CTRL_RE, '').trim();
  const chars = Array.from(clean);
  if (chars.length <= MAX_ALIAS_CHARS) return clean;
  return `${chars.slice(0, MAX_ALIAS_CHARS - 1).join('').trimEnd()}…`;
}

function extractRemainingPct(account) {
  if (!account || typeof account !== 'object') return null;
  if (Array.isArray(account.quota) && account.quota.length > 0) {
    const values = account.quota
      .filter(win => Number.isFinite(win?.usedPercent) && win.usedPercent >= 0 && win.usedPercent <= 100)
      .map(win => Math.max(0, Math.min(100, 100 - win.usedPercent)));
    if (values.length > 0) return Math.round(Math.min(...values));
  }
  if (Number.isFinite(account.remainingPercent)) {
    return Math.round(Math.max(0, Math.min(100, account.remainingPercent)));
  }
  return null;
}

function findRuntimeAccount(row, accountList) {
  const idLower = row.id.toLowerCase();
  const exact = accountList.find(acc => String(acc?.id ?? '').toLowerCase() === idLower);
  if (exact) return exact;
  if (API_ENGINES.has(String(row?.engine ?? '').toLowerCase())) return null;
  return accountList.find(acc => (
    String(acc?.engine ?? '').toLowerCase() === idLower
    || (idLower === 'codex' && String(acc?.pool ?? '').toLowerCase() === 'codex')
  )) ?? null;
}

function orderSnapshotRows(snapshot) {
  const rows = Array.isArray(snapshot?.rows) ? snapshot.rows.filter(isExternalRow) : [];
  const order = Array.isArray(snapshot?.order) ? snapshot.order : [];
  if (order.length === 0) return rows;
  const rank = new Map(order.map((id, idx) => [id, idx]));
  return rows.slice().sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
}

function toEntry(id, fallbackName, statusSource, quotaSource, aliases) {
  return {
    id,
    name: resolveDisplayName(id, fallbackName, aliases),
    status: String(statusSource ?? 'READY').toUpperCase(),
    remainingPct: extractRemainingPct(quotaSource),
  };
}

function extraNativeCliRows(accountList, presentIds, hidden) {
  return accountList
    .filter(acc => NATIVE_CLI_ID_RE.test(String(acc?.id ?? '')) && !presentIds.has(acc.id) && !hidden.has(acc.id))
    .map(acc => {
      const kind = acc.id.startsWith('claude') ? 'claude' : 'gemini';
      return {
        id: acc.id, name: acc.name ?? acc.id, pool: kind, engine: kind,
        enabled: acc.enabled !== false, status: acc.status,
      };
    });
}

function buildEntries(accounts, snapshot, aliases, quota) {
  const accountList = Array.isArray(accounts) ? accounts.filter(acc => acc && typeof acc === 'object') : [];
  const hidden = new Set(Array.isArray(snapshot?.hidden) ? snapshot.hidden : []);
  const phantomCtx = {
    credentialStates: quota?.credentialStates ?? {},
    balancesById: quota?.balancesById ?? {},
    clineUsage: quota?.cline?.usage ?? quota?.clineUsage ?? null,
    accounts: accountList,
  };
  const snapshotRows = orderSnapshotRows(snapshot).filter(row => !isPhantomDefaultRow(row, phantomCtx));
  const extraCli = snapshot ? extraNativeCliRows(accountList, new Set(snapshotRows.map(r => r.id)), hidden) : [];
  const mergedRows = orderSnapshotRows({ rows: [...snapshotRows, ...extraCli], order: snapshot?.order });
  if (mergedRows.length > 0) {
    const entries = mergedRows.filter(row => row.enabled !== false).map(row => {
      const runtime = findRuntimeAccount(row, accountList);
      return toEntry(row.id, row.name ?? runtime?.name ?? row.id, resolveRowStatus(row, runtime, quota), runtime ?? row, aliases);
    });
    return { configuredCount: mergedRows.length, entries };
  }
  const entries = accountList
    .filter(acc => {
      const id = typeof acc.id === 'string' && acc.id ? acc.id : acc.engine;
      return typeof id === 'string' && id && id !== 'antigravity' && !hidden.has(id)
        && acc.enabled !== false && !isPhantomDefaultRow({ ...acc, id }, phantomCtx);
    })
    .map(acc => {
      const id = typeof acc.id === 'string' && acc.id ? acc.id : acc.engine;
      return toEntry(id, acc.name ?? id, resolveRowStatus({ ...acc, id }, acc, quota), acc, aliases);
    });
  return { configuredCount: entries.length, entries };
}

function formatStatusLabel(status, t, isVi) {
  const code = String(status ?? '').toUpperCase();
  if (code === 'READY') return t('quota.idle');
  if (code === 'BUSY') return isVi ? 'Đang chạy' : 'Active';
  if (code === 'PAUSED') return t('quota.paused');
  if (RESTING_STATUSES.has(code)) {
    const short = t('quota.restingShort');
    return short && short !== 'quota.restingShort' ? short : (isVi ? 'Tạm nghỉ' : 'Resting');
  }
  if (code === 'LOGIN_REQUIRED' || code === 'UNAUTHORIZED') return t('accounts.statusNeedsLogin');
  return t('accounts.statusError');
}

function formatTooltipLines(entries, { t, isVi, isWindows, workerReady, orchestratorOn, summaryLine }) {
  const lines = [summaryLine];
  if (orchestratorOn && entries.length > 0) {
    lines.push(entries.length === 1 ? t('header.orchStatusOnOne') : t('header.orchStatusOn', { count: entries.length }));
  }
  if (isWindows && !workerReady) {
    lines.push(isVi ? 'Chế độ Windows · Cần kiểm tra bộ điều phối AI' : 'Windows mode · Check AI orchestrator');
  }
  for (const entry of entries.slice(0, MAX_TOOLTIP_ACCOUNTS)) {
    const pctText = entry.remainingPct !== null ? ` (${entry.remainingPct}%)` : '';
    lines.push(`• ${entry.name}: ${formatStatusLabel(entry.status, t, isVi)}${pctText}`);
  }
  if (entries.length > MAX_TOOLTIP_ACCOUNTS) lines.push(`+${entries.length - MAX_TOOLTIP_ACCOUNTS}`);
  lines.push(t('statusBar.tooltip'));
  return lines.join('\n');
}

function resolvePresentation({ entries, configuredCount, accounts, workerReady, isFirstRun, isVi, t }) {
  if (workerReady === false || accounts === null) {
    return {
      text: isVi ? '$(warning) AI · Cần kiểm tra' : '$(warning) AI · Check',
      severity: 'error',
      summaryLine: isVi ? 'Không thể kết nối bộ điều phối AI' : 'Cannot reach AI orchestrator',
    };
  }
  if (isFirstRun || configuredCount === 0) {
    return {
      text: '$(dashboard) Quota',
      severity: 'normal',
      summaryLine: `Quota Panel · ${t('empty.title')}`,
    };
  }
  if (entries.length === 0) {
    return { text: `$(dashboard) ${t('statusBar.off')}`, severity: 'normal', summaryLine: t('quota.noneEnabled') };
  }
  const active = entries.find(item => item.status === 'READY') ?? entries.find(item => HEALTHY_STATUSES.has(item.status));
  if (active) {
    const shortName = truncateAlias(active.name);
    const label = active.remainingPct !== null ? t('statusBar.ready', { pct: active.remainingPct, name: shortName }) : `AI · ${shortName}`;
    const summaryLine = active.remainingPct !== null
      ? `${active.name}: ${t('quota.remaining', { pct: active.remainingPct })}`
      : `${active.name}: ${t('quota.idle')}`;
    return { text: `$(dashboard) ${label}`, severity: 'normal', summaryLine };
  }
  if (entries.some(item => RESTING_STATUSES.has(item.status))) {
    return {
      text: isVi ? '$(clock) AI · Tạm nghỉ' : '$(clock) AI · Resting',
      severity: 'warning',
      summaryLine: isVi ? 'Tất cả tài khoản đang tạm nghỉ' : 'All accounts are resting',
    };
  }
  return {
    text: isVi ? '$(warning) AI · Cần kiểm tra' : '$(warning) AI · Check',
    severity: 'error',
    summaryLine: isVi ? 'Tài khoản cần được kiểm tra' : 'Accounts need attention',
  };
}

export function formatStatusBar({
  accounts = [], snapshot = null, quota = null, aliases = {}, locale = 'vi',
  isWindows = false, workerReady = true, orchestratorOn = false, isFirstRun = false,
} = {}) {
  const lang = pickLocale(locale);
  const isVi = lang === 'vi';
  const { t } = createTranslator({ preference: lang });
  const { configuredCount, entries } = buildEntries(accounts, snapshot, aliases, quota);
  const state = resolvePresentation({ entries, configuredCount, accounts, workerReady, isFirstRun, isVi, t });
  return {
    text: state.text,
    tooltip: formatTooltipLines(entries, { t, isVi, isWindows, workerReady, orchestratorOn, summaryLine: state.summaryLine }),
    command: FOCUS_COMMAND,
    severity: state.severity,
  };
}
