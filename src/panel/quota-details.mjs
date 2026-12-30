import { balanceAmount, formatCompact, formatCurrencyCompact, formatNumber, formatResetDate, node } from './formatters.mjs';

const ERROR_CODES = new Set(['ERROR', 'UNAVAILABLE', 'DISCONNECTED', 'LOGIN_REQUIRED', 'UNAUTHORIZED']);
const isEnLocale = (t, locale) => (typeof locale === 'string' && locale.trim()
  ? /^en(?:$|[-_])/i.test(locale.trim())
  : (typeof t === 'function' && t('common.cancel') !== 'Hủy'));
const clampPct = v => Math.round(Math.max(0, Math.min(100, v)) * 100) / 100;
const pctLevel = pct => (pct > 50 ? 'high' : pct >= 20 ? 'medium' : 'low');

function parseNum(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function parseDate(raw) {
  if (raw == null) return null;
  const ts = typeof raw === 'number'
    ? (raw > 1e11 ? raw : raw * 1000)
    : (raw instanceof Date ? raw.getTime() : Date.parse(String(raw)));
  const dt = Number.isFinite(ts) ? new Date(ts) : null;
  return dt && !Number.isNaN(dt.getTime()) ? dt : null;
}

export function tr(t, key, params, fallback = '') {
  if (typeof t === 'function' && key) {
    try {
      const val = params ? t(key, params) : t(key);
      if (typeof val === 'string' && val && val !== key) return val;
    } catch { /* Fall back cleanly. */ }
  }
  return fallback;
}

export function computeRemainingPct(acc) {
  if (Number.isFinite(acc?.remainingPct)) return clampPct(acc.remainingPct);
  if (!Array.isArray(acc?.quota) || acc.quota.length === 0) return null;
  const vals = acc.quota.filter(w => Number.isFinite(w?.usedPercent)).map(w => clampPct(100 - w.usedPercent));
  return vals.length > 0 ? Math.min(...vals) : null;
}

function resolveBalanceBar(bal, lowBalanceUsd) {
  if (!bal || typeof bal !== 'object') return null;
  if (Number.isFinite(bal.totalCredits) && bal.totalCredits > 0 && Number.isFinite(bal.remaining)) {
    const pct = Math.round(Math.max(0, Math.min(100, (bal.remaining / bal.totalCredits) * 100)));
    return { percent: pct, level: pctLevel(pct) };
  }
  const entry = Array.isArray(bal.balances) ? bal.balances[0] : (bal.total != null ? bal : null);
  const total = parseNum(entry?.total);
  if (total === null) return null;
  const limit = Number.isFinite(lowBalanceUsd) && lowBalanceUsd > 0 ? lowBalanceUsd : 2;
  if (total <= 0) return { percent: 0, level: 'low' };
  if (total <= limit) return { percent: 18, level: 'low' };
  return total <= limit * 3 ? { percent: 55, level: 'medium' } : { percent: 100, level: 'high' };
}

export function resolveEnergyBar(acc, { lowBalanceUsd = 2 } = {}) {
  const code = String(acc?.status || '').toUpperCase();
  const isRateLimit = acc?.error?.code === 'RATE_LIMIT' || acc?.error?.status === 429;
  if ((Boolean(acc?.error) && !isRateLimit) || ERROR_CODES.has(code)) return { percent: 0, level: 'low' };
  if (acc?.resting || code === 'COOLDOWN' || isRateLimit) return { percent: 100, level: 'medium' };
  const pct = computeRemainingPct(acc);
  if (pct !== null) return { percent: Math.round(pct), level: pctLevel(pct) };
  const balBar = resolveBalanceBar(acc?.balance, lowBalanceUsd);
  if (balBar) return balBar;
  const load = [acc?.usedSlots, acc?.load].find(Number.isFinite) ?? 0;
  const cap = [acc?.maxSlots, acc?.max_parallel, acc?.capacity].find(Number.isFinite) ?? 0;
  if (load > 0 && cap > 0) return { percent: Math.min(100, Math.round((load / cap) * 100)), level: 'active' };
  return { percent: 100, level: 'idle' };
}

function makeProgress(pct, level, className, doc) {
  const el = node('progress', '', className, doc);
  el.max = 100;
  el.value = pct;
  el.setAttribute('max', '100');
  el.setAttribute('value', String(pct));
  el.dataset.level = level;
  return el;
}

export function buildEnergyBar(bar, doc = globalThis.document) {
  const pct = Number.isFinite(bar?.percent) ? Math.max(0, Math.min(100, bar.percent)) : 0;
  const el = makeProgress(pct, String(bar?.level || 'idle'), 'qp-progress qp-energy-bar', doc);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function addKv(parent, label, value, doc) {
  const row = node('div', '', 'qp-detail-kv', doc);
  row.append(node('span', label, 'qp-muted', doc), node('span', value, 'qp-metric', doc));
  parent.append(row);
}

function appendClineTable(box, usage, { t, isEn, loc, doc }) {
  const today = usage?.today && typeof usage.today === 'object' ? usage.today : {};
  const total = usage?.total && typeof usage.total === 'object' ? usage.total : {};
  const tok = v => formatCompact(Number.isFinite(v) && v > 0 ? v : 0);
  const usd = v => formatCurrencyCompact(v, loc);
  const table = node('table', '', 'qp-detail-table', doc);
  const head = node('thead', '', '', doc);
  const hr = node('tr', '', '', doc);
  hr.append(node('th', '', '', doc), node('th', tr(t, 'quota.tokenToday', null, isEn ? 'Today' : 'Hôm nay'), '', doc), node('th', tr(t, 'quota.tokenTotal', null, isEn ? 'Total' : 'Tổng'), '', doc));
  head.append(hr);
  const body = node('tbody', '', '', doc);
  const specs = [
    ['quota.tokenInput', isEn ? 'Input' : 'Đầu vào', tok(today.inputTokens), tok(total.inputTokens)],
    ['quota.tokenOutput', isEn ? 'Output' : 'Đầu ra', tok(today.outputTokens), tok(total.outputTokens)],
    ['quota.tokenCacheRead', isEn ? 'Cache read' : 'Đọc cache', tok(today.cacheReadTokens), tok(total.cacheReadTokens)],
    ['quota.tokenCacheWrite', isEn ? 'Cache write' : 'Ghi cache', tok(today.cacheWriteTokens), tok(total.cacheWriteTokens)],
    ['quota.tokenEstCost', isEn ? 'Estimated cost' : 'Chi phí ước tính', usd(today.estimatedUsd), usd(total.estimatedUsd)],
  ];
  for (const [key, fb, a, b] of specs) {
    const trEl = node('tr', '', '', doc);
    trEl.append(node('th', tr(t, key, null, fb), '', doc), node('td', a, '', doc), node('td', b, '', doc));
    body.append(trEl);
  }
  table.append(head, body);
  box.append(table);
}

function appendCodexWindows(box, quota, { t, isEn, loc, doc }) {
  for (const [idx, w] of quota.entries()) {
    if (!Number.isFinite(w?.usedPercent)) continue;
    const pct = clampPct(100 - w.usedPercent);
    const name = w.windowMinutes === 300 ? tr(t, 'quota.window5h', null, isEn ? '5h' : '5 giờ')
      : (Number.isFinite(w.windowMinutes) && w.windowMinutes >= 1440 ? tr(t, 'quota.windowWeekly', null, isEn ? 'Weekly' : 'Tuần')
        : (Number.isFinite(w.windowMinutes) && w.windowMinutes > 0 ? `${Math.round(w.windowMinutes / 60)}h` : `#${w.slot || idx + 1}`));
    const wrap = node('div', '', 'qp-detail-window', doc);
    addKv(wrap, name, tr(t, 'quota.remaining', { pct: formatNumber(pct, loc) }, `${formatNumber(pct, loc)}%`), doc);
    wrap.append(makeProgress(Math.round(pct), pctLevel(pct), 'qp-progress', doc));
    const dt = Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? parseDate(w.resetsAt) : null;
    if (dt) {
      const fmt = formatResetDate(dt, loc);
      wrap.append(node('p', tr(t, 'quota.resetAt', { time: fmt }, `${isEn ? 'Resets:' : 'Đặt lại:'} ${fmt}`), 'qp-muted qp-detail-reset', doc));
    }
    box.append(wrap);
  }
}

function appendBalanceDetails(box, acc, { t, isEn, loc, doc }) {
  const bal = acc.balance;
  if (bal.totalCredits != null) {
    for (const [val, key, fb] of [[bal.totalCredits, 'quota.balTotal', isEn ? 'Total credits' : 'Tổng nạp'], [bal.totalUsage, 'quota.balUsed', isEn ? 'Used' : 'Đã dùng'], [bal.remaining, 'quota.balRemaining', isEn ? 'Remaining' : 'Còn lại']]) {
      if (Number.isFinite(val)) addKv(box, tr(t, key, null, fb), formatCurrencyCompact(val, loc), doc);
    }
  } else {
    const entry = bal.balances[0];
    const cur = entry.currency || 'USD';
    let shown = false;
    for (const [field, key, fb] of [['toppedUp', 'quota.balToppedUp', isEn ? 'Topped up' : 'Tiền đã nạp'], ['granted', 'quota.balGranted', isEn ? 'Granted' : 'Tiền tặng']]) {
      if (entry[field] != null && String(entry[field]).trim() !== '') {
        addKv(box, tr(t, key, null, fb), `${balanceAmount(entry[field], loc)} ${cur}`, doc);
        shown = true;
      }
    }
    if (!shown && entry.total != null && String(entry.total).trim() !== '') {
      addKv(box, tr(t, 'quota.balRemaining', null, isEn ? 'Remaining' : 'Còn lại'), `${balanceAmount(entry.total, loc)} ${cur}`, doc);
    }
  }
  if (typeof acc.model === 'string' && acc.model.trim()) addKv(box, tr(t, 'quota.modelLabel', null, 'Model'), acc.model.trim(), doc);
  const updated = parseDate(bal.asOf);
  if (updated) addKv(box, tr(t, 'quota.updatedLabel', null, isEn ? 'Updated' : 'Cập nhật'), formatResetDate(updated, loc), doc);
}

export function hasRichDetailBar(acc) {
  if (!acc || typeof acc !== 'object') return false;
  if (acc.clineUsage && typeof acc.clineUsage === 'object') return true;
  if (Array.isArray(acc.quota) && acc.quota.some(w => Number.isFinite(w?.usedPercent))) return true;
  return Boolean(acc.balance && typeof acc.balance === 'object' && (acc.balance.totalCredits != null || acc.balance.balances?.[0]));
}

export function renderAccountDetails(acc, { t, locale, doc = globalThis.document } = {}) {
  const isEn = isEnLocale(t, locale);
  const ctx = { t, isEn, loc: isEn ? 'en' : 'vi', doc };
  const box = node('div', '', 'qp-card-details', doc);
  if (acc?.clineUsage && typeof acc.clineUsage === 'object') { appendClineTable(box, acc.clineUsage, ctx); return box; }
  if (Array.isArray(acc?.quota) && acc.quota.some(w => Number.isFinite(w?.usedPercent))) { appendCodexWindows(box, acc.quota, ctx); return box; }
  if (acc?.balance && (acc.balance.totalCredits != null || acc.balance.balances?.[0])) { appendBalanceDetails(box, acc, ctx); return box; }
  const provider = acc?.provider || acc?.engine || acc?.pool;
  if (typeof provider === 'string' && provider.trim()) addKv(box, tr(t, 'quota.providerLabel', null, isEn ? 'Provider' : 'Nhà cung cấp'), provider.trim(), doc);
  if (typeof acc?.model === 'string' && acc.model.trim()) addKv(box, tr(t, 'quota.modelLabel', null, 'Model'), acc.model.trim(), doc);
  box.append(node('p', tr(t, 'quota.noTokenStats', null, isEn ? 'This provider does not expose live token stats.' : 'Hãng này chưa cung cấp thống kê token trực tiếp.'), 'qp-muted qp-detail-note', doc));
  return box;
}

export function hasAntigravityResetTimes(validPools) {
  return Array.isArray(validPools) && validPools.some(p => Array.isArray(p?.windows) && p.windows.some(w => parseDate(w?.resetTime) !== null));
}

export function renderAntigravityResetDetails(validPools, { t, locale, doc = globalThis.document } = {}) {
  const isEn = isEnLocale(t, locale);
  const loc = isEn ? 'en' : 'vi';
  const box = node('div', '', 'qp-card-details qp-ag-details', doc);
  for (const pool of Array.isArray(validPools) ? validPools : []) {
    for (const win of Array.isArray(pool?.windows) ? pool.windows : []) {
      const dt = parseDate(win?.resetTime);
      if (!dt) continue;
      const winName = win.window === 'weekly' ? tr(t, 'quota.windowWeekly', null, isEn ? 'Weekly' : 'Tuần') : tr(t, 'quota.window5h', null, isEn ? '5h' : '5 giờ');
      const fmt = formatResetDate(dt, loc);
      addKv(box, pool.label ? `${pool.label} · ${winName}` : winName, tr(t, 'quota.resetAt', { time: fmt }, `${isEn ? 'Resets:' : 'Đặt lại:'} ${fmt}`), doc);
    }
  }
  return box;
}
