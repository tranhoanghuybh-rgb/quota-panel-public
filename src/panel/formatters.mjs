const isEnLocale = locale => typeof locale === 'string' && /^en(?:$|[-_])/i.test(locale.trim());
const compactFmt = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const numberFmtVi = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });
const numberFmtEn = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const dollarsFmtVi = new Intl.NumberFormat('vi-VN', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 8,
});
const dollarsFmtEn = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 8,
});
const currencyCompactFmtVi = new Intl.NumberFormat('vi-VN', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const currencyCompactFmtEn = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const resetDateFmtVi = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
const resetDateFmtEn = new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'short' });

const STATUS_LABELS = {
  READY: 'Sẵn sàng',
  COOLDOWN: 'Hết quota',
  LOGIN_REQUIRED: 'Cần đăng nhập',
  UNAUTHORIZED: 'Cần đăng nhập',
  UNAVAILABLE: 'Chưa khả dụng',
  DISCONNECTED: 'Mất kết nối',
  BUSY: 'Đang bận',
};

export const balanceStates = {
  loading: 'Đang tải',
  missing: 'Chưa cấu hình',
  auth: 'Khóa không hợp lệ hoặc đã hết hạn',
  forbidden: 'Không có quyền',
  offline: 'Mất kết nối',
  limited: 'Bị giới hạn, thử lại sau',
  invalid: 'Dữ liệu không hợp lệ',
  stale: 'Dữ liệu cũ',
  disabled: 'Đang tắt',
};

export const isCline = engine => typeof engine === 'string' && /^cline(?:[-_]?[0-9]+)?$/i.test(engine);

export const formatCompact = value => compactFmt.format(value);
export const formatNumber = (value, locale = 'vi') => (isEnLocale(locale) ? numberFmtEn : numberFmtVi).format(value);
export const formatDollars = (value, locale = 'vi') => (isEnLocale(locale) ? dollarsFmtEn : dollarsFmtVi).format(value);
export const formatResetDate = (value, locale = 'vi') => (isEnLocale(locale) ? resetDateFmtEn : resetDateFmtVi).format(value);

export function formatCurrencyCompact(value, locale = 'vi') {
  if (!Number.isFinite(value)) return '—';
  const isEn = isEnLocale(locale);
  if (value > 0 && value < 0.01) return isEn ? '<$0.01' : '<0,01 USD';
  const normalized = Object.is(value, -0) ? 0 : value;
  const fmt = isEn ? currencyCompactFmtEn : currencyCompactFmtVi;
  if (isEn) return normalized < 0 ? `-$${fmt.format(Math.abs(normalized))}` : `$${fmt.format(normalized)}`;
  return `${fmt.format(normalized)} USD`;
}

const COMPACT_TOKEN_UNITS = [
  [1_000, 'k', '1M'],
  [1_000_000, 'M', '1B'],
  [1_000_000_000, 'B', null],
];

function formatCompactTokens(tokens) {
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (n < 1_000) return String(n);
  for (const [div, suffix, next] of COMPACT_TOKEN_UNITS) {
    const val = n / div;
    if (next && val >= 1_000) continue;
    const scaled = val < 100 ? Math.round(val * 10) / 10 : Math.round(val);
    return next && scaled >= 1_000 ? next : `${scaled}${suffix}`;
  }
  return `${Math.round(n / 1_000_000_000)}B`;
}

export function formatDailyCostUi(summary, locale = 'vi') {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary) || !summary.hasUsage) return '';
  const isEn = isEnLocale(locale);
  const prefix = isEn ? 'Today:' : 'Hôm nay:';
  const totalTokens = Number.isFinite(summary.totalTokens) && summary.totalTokens > 0 ? summary.totalTokens : 0;
  const tokenWord = isEn ? (Math.round(totalTokens) === 1 ? 'token' : 'tokens') : 'token';
  const tokensPart = `${formatCompactTokens(totalTokens)} ${tokenWord}`;
  let usdPart = null;
  if (
    Number.isFinite(summary.totalUsd) && summary.totalUsd >= 0
    && (summary.pricedEntries === undefined || (Number.isFinite(summary.pricedEntries) && summary.pricedEntries > 0))
  ) {
    usdPart = summary.totalUsd > 0 && summary.totalUsd < 0.01
      ? (isEn ? '<$0.01' : '<0,01 USD')
      : `~${formatCurrencyCompact(summary.totalUsd, locale)}`;
  }
  return usdPart ? `${prefix} ${usdPart} · ${tokensPart}` : `${prefix} ${tokensPart}`;
}

export function balanceAmount(value, locale = 'vi') {
  const [whole, fraction] = String(value).split('.');
  const isEn = isEnLocale(locale);
  const thousands = isEn ? ',' : '.';
  const decimal = isEn ? '.' : ',';
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, thousands) + (fraction ? decimal + fraction : '');
}

export function remainingForWindow(rows, minutes) {
  const values = (rows || [])
    .filter(row => row.status === 'READY')
    .flatMap(row => row.quota || [])
    .filter(q => q.windowMinutes === minutes && Number.isFinite(q.usedPercent))
    .map(q => Math.max(0, Math.min(100, 100 - q.usedPercent)));
  return values.length ? Math.min(...values) : null;
}

export function resetCountdown(seconds) {
  if (!seconds) return 'Đến giờ đặt lại';
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const mins = minutes % 60;
  if (days) return `Đặt lại sau ${days} ngày${hours ? ` ${hours} giờ` : ''}`;
  if (hours) return `Đặt lại sau ${hours} giờ${mins ? ` ${mins} phút` : ''}`;
  return minutes ? `Đặt lại sau ${minutes} phút` : 'Đặt lại sau <1 phút';
}

export function node(tag, text, className = '', doc = globalThis.document) {
  const element = doc.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

export function syncNode(current, next, countdowns) {
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    current.replaceWith(next);
    return;
  }
  if (current.nodeType === 3) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return;
  }
  const detailOpen = current.nodeName === 'DETAILS' ? current.open : null;
  for (const attribute of [...current.attributes]) {
    if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
  }
  for (const attribute of next.attributes) {
    if (current.getAttribute(attribute.name) !== attribute.value) {
      current.setAttribute(attribute.name, attribute.value);
    }
  }
  if (detailOpen !== null) current.open = detailOpen;
  if (countdowns?.has(next)) {
    countdowns.set(current, countdowns.get(next));
    countdowns.delete(next);
  }
  while (current.childNodes.length > next.childNodes.length) current.lastChild.remove();
  for (let i = 0; i < next.childNodes.length; i++) {
    if (current.childNodes[i]) syncNode(current.childNodes[i], next.childNodes[i], countdowns);
    else {
      const child = next.childNodes[i].cloneNode(false);
      current.append(child);
      syncNode(child, next.childNodes[i], countdowns);
    }
  }
}

export function statusSummary(pool, statusCode, missingDeepseekKey = false) {
  let text;
  if (missingDeepseekKey) {
    text = 'Thiếu khóa';
  } else if (!pool?.enabled) {
    text = 'Đang tắt';
  } else if (STATUS_LABELS[statusCode]) {
    text = STATUS_LABELS[statusCode];
  } else if (pool?.reason) {
    text = /key/i.test(pool.reason) ? 'Thiếu key' : 'Chưa khả dụng';
  } else {
    text = statusCode ? 'Chưa khả dụng' : '—';
  }
  const tone = !pool?.enabled ? 'off'
    : text === 'Sẵn sàng' ? 'ready'
    : ['Hết quota', 'Thiếu key', 'Thiếu khóa'].includes(text) ? 'bad'
    : text === 'Cần đăng nhập' ? 'warn'
    : 'off';
  return { text, tone };
}
