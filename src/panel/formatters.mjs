const compactFmt = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const numberFmt = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });
const dollarsFmt = new Intl.NumberFormat('vi-VN', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 8,
});
const resetDateFmt = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' });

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
export const formatNumber = value => numberFmt.format(value);
export const formatDollars = value => dollarsFmt.format(value);
export const formatResetDate = value => resetDateFmt.format(value);

export function balanceAmount(value) {
  const [whole, fraction] = String(value).split('.');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (fraction ? ',' + fraction : '');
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
