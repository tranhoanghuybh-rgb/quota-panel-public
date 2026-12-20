const coffeeOpen = document.querySelector('#coffee-open');
const coffeeDialog = document.querySelector('#coffee-dialog');
const coffeeStatus = document.querySelector('#coffee-status');
coffeeOpen.addEventListener('click', () => {
  coffeeStatus.textContent = '';
  coffeeDialog.showModal();
  coffeeOpen.setAttribute('aria-expanded', 'true');
  document.querySelector('#coffee-close').focus();
});
document.querySelector('#coffee-close').addEventListener('click', () => coffeeDialog.close());
coffeeDialog.addEventListener('click', event => {
  if (event.target !== coffeeDialog) return;
  const rect = coffeeDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) coffeeDialog.close();
});
coffeeDialog.addEventListener('close', () => {
  coffeeOpen.setAttribute('aria-expanded', 'false');
  coffeeOpen.focus();
});
document.querySelector('#coffee-copy').addEventListener('click', async () => {
  let copied = false;
  try {
    await navigator.clipboard.writeText('236934399');
    copied = true;
  } catch {
    const input = document.createElement('textarea');
    input.value = '236934399';
    input.setAttribute('readonly', '');
    coffeeDialog.append(input);
    input.select();
    try { copied = document.execCommand('copy'); } catch { /* Report failure below. */ }
    input.remove();
    document.querySelector('#coffee-copy').focus();
  }
  coffeeStatus.textContent = copied ? 'Đã sao chép ✓' : 'Không thể sao chép. Vui lòng sao chép STK thủ công.';
});

// Capture the single VS Code API instance when the adapter acquires it.
if (typeof window.acquireVsCodeApi === 'function') {
  const acquire = window.acquireVsCodeApi;
  window.acquireVsCodeApi = (...args) => {
    const host = acquire(...args);
    const box = document.querySelector('#bridge-install');
    const button = document.querySelector('#bridge-install-button');
    const status = document.querySelector('#bridge-install-status');
    const steps = document.querySelector('#bridge-install-steps');
    let canInstall = false, installed = null, installing = false, statusSequence = -1;
    button.addEventListener('click', () => {
      if (!canInstall || installing) return;
      installing = true;
      button.disabled = true;
      button.textContent = 'Đang cài…';
      status.textContent = 'Đang cài…';
      steps.hidden = true;
      host.postMessage({ type: 'installBridge' });
    });
    window.addEventListener('message', ({ data }) => {
      if (data?.type === 'quota' && data.snapshot?.canInstall !== undefined) canInstall = data.snapshot.canInstall === true;
      if (data?.type === 'bridgeStatus') {
        if (Number.isFinite(data.sequence) && data.sequence < statusSequence) return;
        if (Number.isFinite(data.sequence)) statusSequence = data.sequence;
        if (data.canInstall !== undefined) canInstall = data.canInstall === true;
        const wasInstalled = installed;
        installed = data.installed;
        if (installed === true && wasInstalled !== true) window.dispatchEvent(new Event('bridge-installed'));
      }
      box.hidden = !(canInstall && installed === false);
      if (data?.type !== 'installBridge') return;
      installing = false;
      button.disabled = false;
      if (data.exitCode === 0 && !data.reason) {
        const counts = data.summary;
        status.textContent = counts ? `Đã cài ${counts.installed} file, sao lưu ${counts.backedUp} file` : 'Đã cài bộ điều phối worker.';
        steps.hidden = false;
        button.textContent = 'Cài đặt';
        host.postMessage({ type: 'bridgeStatus' });
        host.postMessage({ type: 'ready' });
      } else {
        status.textContent = data.reason === 'cancelled' ? 'Đã hủy cài đặt.' : 'Cài đặt không thành công. Vui lòng thử lại.';
        button.textContent = 'Thử lại';
      }
    });
    host.postMessage({ type: 'bridgeStatus' });
    return host;
  };
}

const accounts = document.querySelector('#accounts');
const state = document.querySelector('#state');
const add = document.querySelector('#add');
const loginMessage = document.querySelector('#login-message');
const staleMessage = document.querySelector('#stale-message');
let lastReceived = null;

function updateStale() {
  const message = lastReceived != null && Date.now() - lastReceived > 150_000
    ? 'Chưa nhận cập nhật trong 2 phút.' : '';
  if (staleMessage.textContent !== message) staleMessage.textContent = message;
}
const countdowns = new Map();
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const number = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });
function remainingForWindow(rows, minutes) {
  const values = rows.filter(row => row.status === 'READY').flatMap(row => row.quota || []).filter(q => q.windowMinutes === minutes && Number.isFinite(q.usedPercent)).map(q => Math.max(0, Math.min(100, 100 - q.usedPercent)));
  return values.length ? Math.min(...values) : null;
}

const dollars = new Intl.NumberFormat('vi-VN', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 8,
});
const resetDate = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
const isCline = engine => /^cline(?:[-_]?[0-9]+)?$/i.test(engine);

function resetCountdown(seconds) {
  if (!seconds) return 'Đến giờ đặt lại';
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const mins = minutes % 60;
  if (days) return `Đặt lại sau ${days} ngày${hours ? ` ${hours} giờ` : ''}`;
  if (hours) return `Đặt lại sau ${hours} giờ${mins ? ` ${mins} phút` : ''}`;
  return minutes ? `Đặt lại sau ${minutes} phút` : 'Đặt lại sau <1 phút';
}

function updateCountdowns() {
  for (const [element, { deadline, type }] of countdowns) {
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    element.textContent = type === 'reset'
      ? resetCountdown(seconds)
      : `Hết quota · ${Math.floor(seconds / 60)} phút ${seconds % 60} giây`;
  }
}

function node(tag, text, className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function appendCline(item, cline) {
  if (cline.usage) {
    const { today, total } = cline.usage;
    const periods = [today, total];
    const table = document.createElement('table');
    const caption = node('caption', 'Mức dùng Cline trên máy này');
    table.append(caption);
    const head = table.createTHead().insertRow();
    for (const label of ['Chỉ số', 'Hôm nay', 'Tổng']) {
      const th = node('th', label);
      th.scope = 'col';
      head.append(th);
    }
    const body = table.createTBody();
    function metric(label, format) {
      const row = body.insertRow();
      const th = node('th', label);
      th.scope = 'row';
      row.append(th);
      for (const [index, period] of periods.entries()) {
        const [short, full] = format(period);
        const cell = row.insertCell();
        cell.dataset.period = index ? 'Tổng' : 'Hôm nay';
        if (full && full !== short) {
          const detail = document.createElement('details');
          detail.className = 'value-detail';
          detail.append(node('summary', short), node('span', full));
          cell.append(detail);
        } else {
          cell.textContent = short;
        }
      }
      return row;
    }
    for (const [label, key] of [
      ['Đầu vào chưa cache', 'inputTokens'], ['Đầu ra', 'outputTokens'],
      ['Đọc cache', 'cacheReadTokens'], ['Ghi cache', 'cacheWriteTokens'],
    ]) {
      metric(label, period => [compact.format(period[key]), number.format(period[key])]);
    }
    metric('Chi phí ước tính (USD)', ({ estimatedUsd, unpriced }) => {
      if (estimatedUsd == null) return ['Chưa có giá', 'Chưa có giá'];
      const suffix = unpriced ? '*' : '';
      const amount = estimatedUsd > 0 && estimatedUsd < .01 ? '<0.01' : estimatedUsd.toFixed(2);
      return [amount + suffix, dollars.format(estimatedUsd) + suffix];
    }).className = 'cost';
    item.append(table);
    if (periods.some(period => period.unpriced && period.estimatedUsd != null)) {
      item.append(node('p', '* Chỉ tính được một phần chi phí.', 'muted cline-note'));
    }
    item.append(node('p', 'Phạm vi: toàn máy. Số liệu cục bộ, có thể thấp hơn Deploy.', 'muted cline-note'));
  } else {
    item.append(node('p', 'Không đọc được số liệu Cline.', 'error'));
  }
}

const balanceStates = { loading: 'Đang tải', missing: 'Chưa cấu hình', auth: 'Khóa không hợp lệ hoặc đã hết hạn', forbidden: 'Không có quyền', offline: 'Mất kết nối', limited: 'Bị giới hạn, thử lại sau', invalid: 'Dữ liệu không hợp lệ', stale: 'Dữ liệu cũ', disabled: 'Đang tắt' };
function balanceAmount(value) {
  const [whole, fraction] = String(value).split('.');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + (fraction ? ',' + fraction : '');
}
function renderMini(kind, rows, quota, id) {
  const mini = node('span', '', 'pool-quota');
  if (kind === 'codex') {
    for (const minutes of [300, 10080]) {
      const value = remainingForWindow(rows, minutes);
      const part = node('span', `${minutes === 300 ? '5g' : 'T'} ${value == null ? '—' : number.format(value) + '%'}`, 'pool-quota-part');
      if (value != null) { part.style.setProperty('--quota', `${value}%`); part.dataset.level = value > 50 ? 'high' : value >= 20 ? 'medium' : 'low'; }
      mini.append(part);
    }
  } else if (kind === 'cline') {
    const today = quota?.cline?.usage?.today;
    let value = 'Chưa có giá';
    if (today?.estimatedUsd != null) value = `${today.estimatedUsd > 0 && today.estimatedUsd < .01 ? '<0,01' : '≈' + number.format(today.estimatedUsd)} USD${today.unpriced ? '*' : ''}`;
    else if (today?.unpriced && Number.isFinite(today.outputTokens)) mini.title = `Hôm nay · ${number.format(today.outputTokens)} token đầu ra · Chưa có giá`;
    mini.title ||= `Hôm nay · ${value}`;
    mini.textContent = today?.estimatedUsd != null ? `${today.estimatedUsd > 0 && today.estimatedUsd < .01 ? '<0,01' : number.format(today.estimatedUsd)}$${today.unpriced ? '*' : ''}` : 'Chưa giá';
  } else if (kind === 'deepseekBalance') {
    const balances = quota?.balancesById?.[id]?.balances || [];
    mini.textContent = balances.length === 1 ? `${balanceAmount(balances[0].total)} ${balances[0].currency}` : balances.length > 1 ? `${balances.length} loại tiền` : '—';
  } else mini.textContent = '—';
  if (kind === 'codex') mini.title = Array.from(mini.children, part => part.textContent.replace(/^T /, 'Tuần ')).join(' · ');
  if (mini.title) mini.setAttribute('aria-label', mini.title);
  return mini;
}
function renderDetails(details, kind, rows, quota, id, name) {
  if (kind === 'codex') {
    const windows = rows.flatMap(row => row.quota || []);
    for (const minutes of [300, 10080]) {
      const q = windows.find(entry => entry.windowMinutes === minutes && Number.isFinite(entry.usedPercent));
      if (q) appendQuota(details, [q], name);
      else appendQuotaRow(details, { engine: name, duration: minutes === 300 ? 'Phiên 5 giờ' : 'Tuần', remaining: null });
    }
  } else if (kind === 'cline') appendCline(details, quota?.cline || {});
  else if (kind === 'deepseekBalance') {
    const balance = quota?.balancesById?.[id] || { state: 'loading' };
    if (balance.state !== 'ok') {
      let message = balance.state === 'invalid' && balance.reason === 'payment'
        ? 'Vấn đề thanh toán, kiểm tra số dư tài khoản DeepSeek'
        : balanceStates[balance.state] || 'Dữ liệu không hợp lệ';
      if (balance.state === 'stale' && balance.reason && balanceStates[balance.reason]) message += ` · ${balanceStates[balance.reason]}`;
      if (Number.isFinite(balance.ageMs)) message += ` · ${Math.floor(balance.ageMs / 60000)} phút`;
      details.append(node('p', message));
    }
    if (typeof balance.isAvailable === 'boolean') details.append(node('p', balance.isAvailable ? 'Đủ số dư' : 'Không đủ số dư'));
    for (const entry of balance.balances || []) details.append(node('p', `${entry.currency} · Tổng: ${balanceAmount(entry.total)} · Tặng: ${balanceAmount(entry.granted)} · Nạp: ${balanceAmount(entry.toppedUp)}`));
    if (balance.state === 'ok' && !balance.balances?.length) details.append(node('p', 'Chưa có số dư trả về'));
    if (balance.asOf && Number.isFinite(Date.parse(balance.asOf))) details.append(node('p', `Cập nhật: ${resetDate.format(new Date(balance.asOf))}`));
  } else details.append(node('p', 'Không hỗ trợ đo quota'));
}

function appendQuotaRow(item, { engine, group, duration, remaining, deadline, dateTime, displayRemaining }) {
  const summary = node('div', '', 'summary');
  const reset = node('time', 'Chưa rõ giờ đặt lại');
  if (deadline) {
    reset.dateTime = dateTime;
    reset.title = resetDate.format(deadline);
    countdowns.set(reset, { deadline, type: 'reset' });
  }
  let resetDisplay = reset;
  if (deadline) {
    resetDisplay = document.createElement('details');
    resetDisplay.className = 'reset-detail';
    const toggle = document.createElement('summary');
    toggle.append(reset);
    resetDisplay.append(toggle, node('span', resetDate.format(deadline)));
  }
  summary.append(node('b', duration), node('strong', remaining == null ? 'Còn —' : `Còn ${displayRemaining}%`), resetDisplay);
  item.append(summary);
  if (remaining == null) return;
  const bar = document.createElement('progress');
  bar.max = 100;
  bar.value = remaining;
  bar.className = remaining > 50 ? 'high' : remaining >= 20 ? 'medium' : 'low';
  bar.setAttribute('aria-label', ['Quota còn lại', engine, group, duration].filter(Boolean).join(' · '));
  item.append(bar);
}

function appendQuota(item, quota, engine) {
  for (const { windowMinutes, slot, usedPercent, resetsAt } of quota) {
    const duration = ({ 300: 'Phiên 5 giờ', 10080: 'Tuần' })[windowMinutes]
      ?? (windowMinutes ? `${windowMinutes} phút` : `Kỳ ${slot}`);
    const remaining = Math.min(100, Math.max(0, 100 - usedPercent));
    const deadline = resetsAt ? resetsAt * 1000 : null;
    appendQuotaRow(item, { engine, duration, remaining, deadline,
      dateTime: deadline ? new Date(deadline).toISOString() : null,
      displayRemaining: number.format(remaining) });
  }
}

function appendAntigravity(item, pools) {
  if (!Array.isArray(pools) || !pools.length || !Array.isArray(pools[0]?.windows)) {
    const message = pools === undefined || Array.isArray(pools)
      ? 'Thiếu dữ liệu Antigravity. Chạy Developer: Reload Window sau khi cập nhật.'
      : pools?.error ?? 'Không đọc được quota Antigravity.';
    item.append(node('p', message, 'muted'));
    return;
  }
  for (const { label, windows } of pools) {
    const section = node('section', '', 'pool');
    section.append(node('h3', label));
    for (const { window, remaining, resetTime } of windows) {
      const duration = window === 'weekly' ? 'Tuần' : 'Phiên 5 giờ';
      appendQuotaRow(section, { engine: 'Antigravity', group: label, duration, remaining,
        deadline: resetTime ? Date.parse(resetTime) : null, dateTime: resetTime,
        displayRemaining: remaining });
    }
    item.append(section);
  }
}

function card(engine) {
  const item = document.createElement('li');
  const details = document.createElement('details');
  const header = node('summary', '', 'row');
  const name = node('h2', engine);
  header.append(name);
  details.append(header);
  item.append(details);
  return details;
}

function syncNode(current, next) {
  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    current.replaceWith(next);
    return;
  }
  if (current.nodeType === Node.TEXT_NODE) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return;
  }
  const detailOpen = current.nodeName === 'DETAILS' ? current.open : null;
  for (const attribute of [...current.attributes]) {
    if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
  }
  for (const attribute of next.attributes) {
    if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value);
  }
  if (detailOpen !== null) current.open = detailOpen;
  if (countdowns.has(next)) {
    countdowns.set(current, countdowns.get(next));
    countdowns.delete(next);
  }
  while (current.childNodes.length > next.childNodes.length) current.lastChild.remove();
  for (let i = 0; i < next.childNodes.length; i++) {
    if (current.childNodes[i]) syncNode(current.childNodes[i], next.childNodes[i]);
    else {
      const child = next.childNodes[i].cloneNode(false);
      current.append(child);
      syncNode(child, next.childNodes[i]);
    }
  }
}

function render(rows, cline, antigravity) {
  countdowns.clear();
  const cards = [];
  const occurrences = new Map();
  const active = document.activeElement;
  const focusedCard = active?.closest('li');
  const scrollTop = document.scrollingElement?.scrollTop;
  function addCard(item, source, engine, id) {
    const identity = JSON.stringify([source, engine, id ?? null]);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    item.parentElement.dataset.key = JSON.stringify([identity, occurrence]);
    cards.push(item.parentElement);
  }
  let clineShown = false;
  const groupOrder = engine => /^codex/i.test(engine) ? 0 : isCline(engine) ? 1 : /^antigravity/i.test(engine) ? 2 : 3;
  for (const row of []) {
    const item = card(row.engine);
    if (row.status) {
      const status = node('span', ({ READY: 'Sẵn sàng', COOLDOWN: 'Hết quota', LOGIN_REQUIRED: 'Cần đăng nhập', UNAUTHORIZED: 'Cần đăng nhập' })[row.status] || row.status, 'status');
      status.dataset.state = row.status;
      if (row.status === 'COOLDOWN' && row.cooldownUntil) {
        countdowns.set(status, { deadline: row.cooldownUntil, type: 'cooldown' });
      }
      item.firstElementChild.append(status);
    }

    if (row.quota.length && !(cline && isCline(row.engine))) {
      for (const minutes of [300, 10080]) {
        const quota = row.quota.find(q => q.windowMinutes === minutes);
        const value = quota && Number.isFinite(quota.usedPercent) ? `${number.format(Math.min(100, Math.max(0, 100 - quota.usedPercent)))}%` : '—';
        item.firstElementChild.append(node('span', `${minutes === 300 ? '5 giờ' : 'Tuần'} ${value}`, 'quota-preview'));
      }
    }

    if (cline && isCline(row.engine)) {
      if (!clineShown) appendCline(item, cline);
      else item.append(node('p', 'Thống kê Cline tổng trên máy này nằm ở thẻ Cline đầu tiên.', 'muted'));
      clineShown = true;
    } else if (row.quota.length) {
      appendQuota(item, row.quota, row.engine);
    } else {
      item.append(node('p', 'Chưa có dữ liệu quota.', 'muted'));
    }
    addCard(item, 'account', row.engine, row.id);
  }
  if (false && cline && !clineShown) {
    const item = card('Cline');
    appendCline(item, cline);
    addCard(item, 'cline', 'Cline');
  }
  const ag = card('Antigravity');
  const remaining = Array.isArray(antigravity)
    ? antigravity.flatMap(pool => Array.isArray(pool?.windows) ? pool.windows : [])
      .map(window => window.remaining).filter(Number.isFinite)
    : [];
  ag.firstElementChild.append(node('span', remaining.length ? `Còn ${number.format(Math.min(...remaining))}%` : 'Chưa có dữ liệu', 'quota-preview'));
  document.querySelector('.accounts-details > summary').textContent = `Quota Antigravity · ${remaining.length ? `thấp nhất còn ${number.format(Math.min(...remaining))}%` : 'Chưa có dữ liệu'}`;
  const agQuota = node('div', '', 'ag-quota');
  ag.append(agQuota);
  appendAntigravity(agQuota, antigravity);
  addCard(ag, 'antigravity', 'Antigravity');
  const existing = new Map([...accounts.children].map(item => [item.dataset.key, item]));
  for (let i = 0; i < cards.length; i++) {
    const fresh = cards[i];
    const previous = existing.get(fresh.dataset.key);
    let item = fresh;
    if (previous) {
      existing.delete(fresh.dataset.key);
      const details = previous.firstElementChild;
      const wasOpen = details.open;
      syncNode(previous, fresh);
      details.open = wasOpen;
      item = previous;
    }
    if (accounts.children[i] !== item) accounts.insertBefore(item, accounts.children[i] ?? null);
  }
  for (const item of existing.values()) item.remove();
  if (active && document.activeElement !== active) {
    if (active.isConnected) active.focus({ preventScroll: true });
    else if (focusedCard && !focusedCard.isConnected) accounts.querySelector('summary')?.focus({ preventScroll: true });
  }
  if (scrollTop != null && document.scrollingElement) document.scrollingElement.scrollTop = scrollTop;
  updateCountdowns();
}

export function showQuota(data) {
  lastReceived = Date.now();
  updateStale();
  const rows = data?.accounts;
  render(rows ?? [], data?.cline, data?.antigravity);
  const overview = document.querySelector('#overview');
  if (overview) {
    const entries = rows ?? [];
    const codex = entries.filter(row => /^codex/i.test(row.engine)).length;
    const clineCount = entries.filter(row => isCline(row.engine)).length;
    const remaining = [300, 10080].map(minutes => remainingForWindow(entries, minutes)).filter(value => value !== null);
    overview.title = 'Thấp nhất giữa mọi kỳ 5 giờ và Tuần của tài khoản sẵn sàng';
    const load = entries.reduce((sum, row) => sum + (Number(row.load) || 0), 0);
    const capacity = entries.reduce((sum, row) => sum + (Number(row.capacity) || 0), 0);
    overview.textContent = `Codex ${codex} tài khoản · Cline ${clineCount} · thấp nhất còn ${remaining.length ? number.format(Math.min(...remaining)) + '%' : '—'} · đang chạy ${load}/${capacity}`;
  }
  accounts.setAttribute('aria-busy', 'false');
  const hasRows = Array.isArray(rows);
  state.className = hasRows ? '' : 'error';
  const message = hasRows
    ? (rows.length ? '' : data?.cline || data?.antigravity
      ? 'Chưa có tài khoản Bridge. Chọn Thêm tài khoản để đăng nhập.'
      : 'Chưa có tài khoản. Chọn Thêm tài khoản để đăng nhập.')
    : 'Không đọc được danh sách tài khoản Worker Bridge. Panel sẽ tự thử lại.';
  if (state.textContent !== message) state.textContent = message;
  state.hidden = hasRows && rows.length > 0;
}

export function setupPanel(addAccount, pendingMessage = 'Đang mở terminal…', errorMessage = 'Không mở được terminal đăng nhập.') {
  let disposed = false, loginBusy = false;
  const syncLogin = () => { add.disabled = loginBusy || add.hidden; };
  add.disabled = false;
  window.addEventListener('quota-capabilities', syncLogin);
  const onAdd = async () => {
    loginBusy = true; syncLogin();
    loginMessage.textContent = pendingMessage;
    try {
      const message = await addAccount();
      if (!disposed) loginMessage.textContent = message;
    } catch {
      if (!disposed) loginMessage.textContent = errorMessage;
    } finally {
      loginBusy = false; if (!disposed) syncLogin();
    }
  };
  add.addEventListener('click', onAdd);
  const countdownTimer = setInterval(() => { updateCountdowns(); updateStale(); }, 1000);
  const cleanup = () => {
    disposed = true;
    clearInterval(countdownTimer);
    add.removeEventListener('click', onAdd);
    window.removeEventListener('quota-capabilities', syncLogin);
    window.removeEventListener('pagehide', cleanup);
    countdowns.clear();
    lastReceived = null;
  };
  window.addEventListener('pagehide', cleanup);
  return cleanup;
}


export function setupManagement(request) {
  const root = document.querySelector('#management');
  const list = root.querySelector('#pool-list');
  const empty = root.querySelector('#pool-empty');
  const msg = root.querySelector('#management-message');
  const form = root.querySelector('#pool-form');
  const fields = root.querySelector('#pool-fields');
  const ruleRoot = document.querySelector('#orchestrator');
  const poolAdd = document.querySelector('#pool-add');
  const ruleForm = document.querySelector('#rule-form');
  const ruleText = document.querySelector('#rule-text');
  const ruleState = document.querySelector('#rule-state');
  const toggle = document.querySelector('#rule-toggle');
  const edit = document.querySelector('#rule-edit');
  let snapshot, quota, deferred, dragging, busy = false, editing = false, rule = null, create = false;
  let acknowledgedSequence = 0, latestSequence = 0, ruleRequested = false, bridgeInstalled = false, ruleRefreshPending = false, ruleGeneration = 0;
  const expanded = new Set();
  const popover = document.createElement('div');
  popover.className = 'pool-popover'; popover.hidden = true; document.body.append(popover);
  let menuAnchor = null;
  function closeMenu(focus = false) {
    if (!menuAnchor) return;
    const anchor = menuAnchor; menuAnchor = null; popover.hidden = true;
    anchor.setAttribute('aria-expanded', 'false');
    if (focus && anchor.isConnected) anchor.focus();
    refreshDeferred();
  }
  document.addEventListener('click', e => { if (menuAnchor && !popover.contains(e.target) && e.target !== menuAnchor) closeMenu(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menuAnchor) { e.preventDefault(); closeMenu(true); }
    else if (menuAnchor && popover.contains(document.activeElement) && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault(); const options = [...popover.querySelectorAll('button:not(:disabled)')];
      options[(options.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length]?.focus();
    }
  });
  window.addEventListener('scroll', () => closeMenu(), true);
  window.addEventListener('resize', () => closeMenu());
  const ruleCurrent = document.createElement('pre');
  ruleCurrent.hidden = true;
  ruleForm.append(ruleCurrent);
  root.hidden = false;
  poolAdd.hidden = false;
  const button = (label, action) => { const b = node('button', label); b.type = 'button'; b.addEventListener('click', action); return b; };
  const reloadPool = button('Tải phiên bản mới', () => {
    if (busy) return;
    if (!deferred?.[0]) { msg.textContent = 'Đang chờ dữ liệu mới. Vui lòng thử lại.'; return; }
    [snapshot, quota] = deferred; deferred = null;
    msg.textContent = snapshot.canWrite ? 'Đã tải phiên bản mới. Nháp được giữ nguyên; hãy lưu lại.' : 'Không thể lưu: ' + (snapshot.diagnostics || []).join(' ');
    draw();
  });
  reloadPool.hidden = true; form.append(reloadPool);
  function blocked() { return busy || editing || dragging != null; }
  function refreshDeferred() { if (!blocked() && deferred) { const next = deferred; deferred = null; update(...next); } refreshRuleAfterInstall(); }
  function update(next, data, sequence = 0) {
    if (sequence < Math.max(acknowledgedSequence, latestSequence)) return;
    latestSequence = sequence;
    if (blocked() || list.contains(document.activeElement) || menuAnchor) { deferred = [next, data, sequence]; return; }
    snapshot = next; quota = data;
    const orchestration = snapshot?.canToggleRule === true || (snapshot?.canInstall === true && bridgeInstalled) || (snapshot?.canToggleRule === undefined && snapshot?.canInstall !== false && snapshot?.canOrchestrate !== false);
    ruleRoot.hidden = !orchestration;
    document.querySelector('.rule-details').hidden = !orchestration;
    if (orchestration && !ruleRequested) { ruleRequested = true; void loadRule(); }
    showRule();
    draw();
  }
  list.addEventListener('focusout', () => setTimeout(() => { if (!list.contains(document.activeElement) && !menuAnchor) refreshDeferred(); }, 0));
  list.addEventListener('toggle', () => { if (!list.contains(document.activeElement) && !menuAnchor) refreshDeferred(); }, true);
  async function perform(type, revision, payload) {
    if (busy) return null;
    busy = true; root.setAttribute('aria-busy', 'true');
    try {
      const result = await request(type, revision, payload);
      if (result.status !== 'ok') msg.textContent = result.message || 'Không thể lưu. Hãy tải lại.';
      return result;
    } finally { busy = false; root.removeAttribute('aria-busy'); refreshDeferred(); }
  }
  async function reorder(id, index) {
    if (!snapshot?.canWrite || blocked()) return;
    const order = [...snapshot.order], from = order.indexOf(id);
    if (from < 0 || index < 0 || index >= order.length || from === index) return;
    order.splice(from, 1); order.splice(index, 0, id);
    const result = await perform('savePriority', snapshot.revision, { order });
    if (result?.status === 'ok') { acknowledgedSequence = result.sequence ?? acknowledgedSequence; snapshot = result.result; draw(); msg.textContent = `Đã chuyển ${id} lên vị trí ${index + 1}`; } else if (result) { const reason = result.message || 'Không thể lưu thứ tự.'; msg.textContent = reason + ' '; msg.append(button('Thử lại', () => reorder(id, index))); }
  }
  function draw() {
    const focusedId = document.activeElement?.closest('#pool-list li')?.dataset.id;
    closeMenu();
    list.replaceChildren();
    msg.replaceChildren();
    poolAdd.hidden = snapshot?.canWrite === false;
    poolAdd.disabled = !snapshot?.canWrite;
    if (empty) empty.hidden = !snapshot || snapshot.rows.length !== 0 || (snapshot.hidden || []).length !== 0;
    if (!snapshot) { msg.textContent = 'Không đọc được danh sách tài khoản.'; return; }
    if (!snapshot.canWrite) msg.textContent = (snapshot.diagnostics || []).join(' ');
    for (const [index, id] of snapshot.order.entries()) {
      const pool = snapshot.rows.find(row => row.id === id); if (!pool) continue;
      const item = document.createElement('li'); item.dataset.id = id;
      const rows = (snapshot.canReadQuota === false ? [] : quota?.accounts || []).filter(row => row.id === id || row.engine?.toLowerCase() === id.toLowerCase());
      const native = pool.pool === 'codex' || pool.pool === 'cline';
      const load = rows.reduce((sum, row) => sum + (Number(row.load) || 0), 0);
      const capacity = rows.reduce((sum, row) => sum + (Number(row.capacity) || 0), 0);
      const handle = node('span', '⋮⋮', 'drag-handle'); handle.setAttribute('aria-hidden', 'true'); handle.draggable = !!snapshot.canWrite; handle.style.visibility = snapshot.canWrite ? '' : 'hidden';
      const name = node('span', pool.name, 'pool-name');
      name.title = pool.name;
      const statusCode = rows[0]?.status;
      const missingDeepseekKey = id === 'deepseek-official' && quota?.credentialStates?.[id] === false;
      const status = node('span', !pool.enabled ? 'Đang tắt' : ({READY:'Sẵn sàng', COOLDOWN:'Hết quota', LOGIN_REQUIRED:'Cần đăng nhập', UNAUTHORIZED:'Cần đăng nhập', UNAVAILABLE:'Chưa khả dụng', DISCONNECTED:'Mất kết nối', BUSY:'Đang bận'})[statusCode] || (pool.reason ? (/key/i.test(pool.reason) ? 'Thiếu key' : 'Chưa khả dụng') : statusCode ? 'Chưa khả dụng' : '—'), 'pool-status');
      if (missingDeepseekKey) status.textContent = 'Thiếu khóa';
      if (pool.reason) status.title = pool.reason;
      const maxCapacity = pool.pool === 'cline' ? (pool.max_parallel ?? capacity) : (capacity || pool.max_parallel);
      const count = node('span', `${load}/${maxCapacity ?? '—'}`, 'pool-count');
      count.title = 'Đang chạy / tối đa';
      count.setAttribute('aria-label', `Đang chạy ${load} trên tối đa ${maxCapacity ?? '—'}`);
      const metricData = pool.metricKind === 'deepseekBalance' && snapshot.canReadBalance === false ? { ...quota, balancesById: {} } : quota;
      const poolQuota = renderMini(pool.metricKind, rows, metricData, id);
      const details = node('div', '', 'pool-quota-details');
      renderDetails(details, pool.metricKind, rows, metricData, id, pool.name);
      details.hidden = !expanded.has(id);
      name.tabIndex = 0; name.setAttribute('role', 'button'); name.setAttribute('aria-expanded', String(!details.hidden));
      const expand = () => { details.hidden = !details.hidden; if (details.hidden) expanded.delete(id); else expanded.add(id); name.setAttribute('aria-expanded', String(!details.hidden)); };
      name.addEventListener('click', expand);
      name.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); expand(); } });
      status.title = status.textContent; status.setAttribute('aria-label', status.textContent); status.dataset.tone = !pool.enabled ? 'off' : status.textContent === 'Sẵn sàng' ? 'ready' : ['Hết quota', 'Thiếu key', 'Thiếu khóa'].includes(status.textContent) ? 'bad' : status.textContent === 'Cần đăng nhập' ? 'warn' : 'off';
      if (missingDeepseekKey && snapshot.canWrite) {
        status.setAttribute('role', 'button'); status.setAttribute('aria-label', 'Cấu hình DeepSeek');
        status.tabIndex = snapshot.canWrite ? 0 : -1;
        const configure = () => { if (snapshot.canWrite) openPool(pool); };
        status.addEventListener('click', configure);
        status.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); configure(); } });
        const expandedConfigure = button('Cấu hình', configure); expandedConfigure.className = 'pool-configure'; expandedConfigure.disabled = !snapshot.canWrite; details.prepend(expandedConfigure);
      }
      const change = button(missingDeepseekKey ? 'Cấu hình' : 'Sửa cấu hình', () => { closeMenu(); openPool(pool); }); change.disabled = !snapshot.canWrite;
      const enable = button('', async () => {
        if (blocked()) return;
        const result = await perform('savePool', snapshot.revision, { pool: { id: pool.id, enabled: !pool.enabled }, create: false });
        if (result?.status === 'ok') { acknowledgedSequence = result.sequence ?? acknowledgedSequence; snapshot = result.result; msg.textContent = 'Đã cập nhật tài khoản.'; draw(); }
      });
      enable.className = 'pool-toggle'; enable.setAttribute('role', 'switch'); enable.setAttribute('aria-checked', String(!!pool.enabled));
      enable.setAttribute('aria-label', `${pool.enabled ? 'Tắt' : 'Bật'} ${pool.name}`); enable.disabled = !snapshot.canWrite;
      const menuButton = button('⋯', () => {
        if (menuAnchor === menuButton) { closeMenu(); return; }
        closeMenu(); popover.replaceChildren();
        if (pool.pool === 'cline' || id === 'cline') { const settings = button('Cài đặt', async () => { closeMenu(); const result = await perform('configureCline', snapshot.revision, { id }); if (result?.status === 'ok' && result.result) { acknowledgedSequence = result.sequence ?? acknowledgedSequence; snapshot = result.result; draw(); } }); settings.disabled = !snapshot.canWrite; popover.append(settings); }
        if (!native) popover.append(change);
        if (popover.childElementCount) { const separator = document.createElement('hr'); separator.setAttribute('role', 'separator'); popover.append(separator); }
        const remove = button(native ? 'Xóa khỏi danh sách (ẩn)' : 'Xóa cấu hình', () => { closeMenu(); confirmDelete(pool); }); remove.disabled = !snapshot.canWrite; popover.append(remove);
        menuAnchor = menuButton; menuButton.setAttribute('aria-expanded', 'true'); popover.hidden = false;
        const rect = menuButton.getBoundingClientRect(), box = popover.getBoundingClientRect();
        popover.style.left = `${Math.max(4, Math.min(innerWidth - box.width - 4, rect.right - box.width))}px`;
        popover.style.top = `${rect.top - box.height - 4 >= 4 ? rect.top - box.height - 4 : Math.min(innerHeight - box.height - 4, rect.bottom + 4)}px`;
        popover.querySelector('button:not(:disabled)')?.focus();
      });
      menuButton.className = 'pool-menu'; menuButton.setAttribute('aria-label', `Tùy chọn ${pool.name}`); menuButton.setAttribute('aria-expanded', 'false'); menuButton.setAttribute('aria-haspopup', 'true');
      item.tabIndex = snapshot.canWrite ? 0 : -1; item.setAttribute('aria-label', snapshot.canWrite ? `${pool.name}. Alt và mũi tên lên hoặc xuống để đổi thứ tự` : pool.name);
      item.addEventListener('keydown', e => { if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); void reorder(id, index + (e.key === 'ArrowUp' ? -1 : 1)); } });
      item.append(node('span', String(index + 1), 'pool-index'), handle, name, status, poolQuota, count);
      if (snapshot.canWrite && !missingDeepseekKey && !native) item.append(enable);
      if (snapshot.canWrite) item.append(menuButton);
      item.addEventListener('dragstart', e => { if (e.target !== handle || !snapshot.canWrite || blocked()) { e.preventDefault(); return; } dragging = id; e.dataTransfer.setData('text/plain', id); e.dataTransfer.effectAllowed = 'move'; });
      item.addEventListener('dragover', e => { if (dragging != null) { e.preventDefault(); list.querySelectorAll('.drop-before, .drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after')); item.classList.add(e.clientY < item.getBoundingClientRect().top + item.offsetHeight / 2 ? 'drop-before' : 'drop-after'); } });
      item.addEventListener('dragleave', () => item.classList.remove('drop-before', 'drop-after'));
      item.addEventListener('drop', e => { e.preventDefault(); const after = item.classList.contains('drop-after'); item.classList.remove('drop-before', 'drop-after'); const source = dragging, from = snapshot.order.indexOf(source); dragging = null; const target = Math.max(0, Math.min(snapshot.order.length - 1, index + (after ? 1 : 0) - (from < index + (after ? 1 : 0) ? 1 : 0))); void reorder(source, target).then(refreshDeferred); });
      item.addEventListener('dragend', () => { dragging = null; list.querySelectorAll('.drop-before, .drop-after').forEach(x => x.classList.remove('drop-before', 'drop-after')); refreshDeferred(); });
      item.append(details);
      list.append(item);
    }
    for (const id of snapshot.hidden || []) { const item = document.createElement('li'); item.className = 'hidden-card'; item.append(node('span', id, 'pool-name')); const restore = button('Hiện lại', async () => { const result = await perform('restoreCard', snapshot.revision, { id }); if (result?.status === 'ok') { acknowledgedSequence = result.sequence ?? acknowledgedSequence; snapshot = result.result; draw(); msg.textContent = `Đã hiện lại ${id}.`; } }); restore.disabled = !snapshot.canWrite; restore.className = 'pool-restore'; item.append(restore); list.append(item); }
    updateCountdowns();
    if (focusedId) [...list.children].find(item => item.dataset.id === focusedId)?.focus({ preventScroll: true });
  }
  function confirmDelete(pool) {
    if (!snapshot?.canWrite || blocked()) return;
    const { revision } = snapshot;
    const dialog = document.createElement('dialog');
    const native = pool.pool === 'codex' || pool.pool === 'cline';
    const prompt = node('p', native ? `Ẩn ${pool.name} khỏi danh sách? Có thể hiện lại sau.` : `Xóa cấu hình ${pool.name}? Tệp cấu hình cũ sẽ được sao lưu (.bak).`);
    prompt.id = 'pool-delete-confirmation';
    dialog.setAttribute('aria-labelledby', prompt.id);
    const cancel = button('Hủy', () => dialog.close());
    cancel.autofocus = true;
    dialog.append(prompt, cancel, button('Xóa', () => dialog.close('delete')));
    dialog.addEventListener('close', async () => {
      dialog.remove();
      if (dialog.returnValue !== 'delete' || blocked()) return;
      const result = await perform('deletePool', revision, { id: pool.id });
      if (result?.status === 'ok') {
        acknowledgedSequence = result.sequence ?? acknowledgedSequence;
        snapshot = result.result;
        msg.textContent = native ? 'Đã ẩn tài khoản.' : 'Đã xóa cấu hình API.';
        draw();
      }
    }, { once: true });
    root.append(dialog);
    dialog.showModal();
  }
  function openPool(pool = null) {
    if (blocked()) return;
    editing = true; create = !pool; form.hidden = false; reloadPool.hidden = true; fields.replaceChildren(); msg.textContent = '';
    const values = pool || { id: '', name: '', engine: 'openai-compatible', provider: 'openai', model: 'gpt-4o', base_url: 'https://api.openai.com/v1', key_env: 'OPENAI_API_KEY', max_parallel: 1, enabled: false };
    const presets = {
      deepseek: ['DeepSeek Official', 'https://api.deepseek.com', 'deepseek-flash', 'DEEPSEEK_API_KEY', 'openai-compatible'],
      openai: ['OpenAI', 'https://api.openai.com/v1', 'gpt-4o', 'OPENAI_API_KEY', 'openai-compatible'],
      anthropic: ['Anthropic', 'https://api.anthropic.com', 'claude-sonnet-4-5', 'ANTHROPIC_API_KEY', 'anthropic'],
      gemini: ['Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro', 'GEMINI_API_KEY', 'openai-compatible'],
      custom: ['', '', 'gpt-4o', '', 'openai-compatible'],
    };
    const advanced = document.createElement('details'); advanced.append(node('summary', 'Nâng cao'));
    function field(name, label, parent = fields, kind = 'text') {
      const wrapper = document.createElement('label'); wrapper.append(document.createTextNode(label));
      const input = document.createElement('input'); input.name = name; input.type = kind;
      input.value = values[name] ?? ''; wrapper.append(input);
      const error = node('span', '', 'field-error'); error.id = `pool-error-${name}`; error.setAttribute('aria-live', 'polite'); input.setAttribute('aria-describedby', error.id); wrapper.append(error); parent.append(wrapper);
      input.addEventListener('input', () => { error.textContent = ''; input.removeAttribute('aria-invalid'); });
      return input;
    }
    const name = field('name', 'Tên');
    const typeLabel = document.createElement('label'); typeLabel.append(document.createTextNode('Loại'));
    const type = document.createElement('select');
    for (const [value, label] of [['deepseek', 'DeepSeek (chính chủ)'], ['openai', 'OpenAI-compatible'], ['anthropic', 'Anthropic'], ['gemini', 'Gemini'], ['custom', 'Tùy chỉnh']]) { const option = node('option', label); option.value = value; type.append(option); }
    type.value = pool?.id === 'deepseek-official' ? 'deepseek' : (['openai', 'anthropic', 'gemini'].includes(values.provider) ? values.provider : 'custom'); typeLabel.append(type); fields.append(typeLabel);
    let model = field('model', 'Model');
    const url = field('base_url', 'URL');
    const urlHint = node('span', '', 'url-hint'); url.parentElement.append(urlHint);
    const key = document.createElement('div'); key.className = 'pool-key'; key.append(node('span', 'Khóa API', 'pool-key-label'));
    const keyState = pool ? quota?.credentialStates?.[pool.id] : false;
    key.append(node('span', keyState === true ? 'Đã lưu khóa' : keyState === false ? 'Chưa có khóa' : 'Chưa rõ trạng thái khóa'));
    key.append(node('p', 'Khi bấm Lưu, IDE sẽ mở hộp nhập khóa (ẩn ký tự). Khóa lưu an toàn, không hiện trong giao diện hay log.'));
    const changeKey = button('Đổi khóa', () => form.requestSubmit()); key.append(changeKey); fields.append(key);
    const id = field('id', 'ID', advanced); id.readOnly = !create;
    const parallel = field('max_parallel', 'Số song song', advanced, 'number'); parallel.min = '1'; parallel.max = '64'; parallel.required = true;
    const keyEnv = field('key_env', 'Tên biến môi trường', advanced);
    for (const fieldName of ['engine', 'provider', 'enabled']) { const input = document.createElement('input'); input.type = 'hidden'; input.name = fieldName; input.value = fieldName === 'enabled' ? String(!!values.enabled) : values[fieldName] ?? ''; fields.append(input); }
    fields.append(advanced);
    const edits = new Map();
    for (const input of [name, url, keyEnv, id]) {
      input.addEventListener('input', () => edits.set(input.name, input.value));
    }
    function applyType(reset) {
      const preset = presets[type.value], official = type.value === 'deepseek';
      const modelKind = official ? 'select' : 'input';
      const oldModel = model;
      const modelValue = reset ? (edits.get(modelKind) ?? preset[2]) : (oldModel.value || preset[2]);
      model = document.createElement(modelKind);
      model.name = 'model';
      model.setAttribute('aria-describedby', 'pool-error-model');
      if (official) for (const value of new Set([modelValue, 'deepseek-flash', 'deepseek-v4-pro'])) { const option = node('option', value); option.value = value; model.append(option); }
      oldModel.replaceWith(model);
      model.value = modelValue;
      model.addEventListener('input', () => {
        edits.set(modelKind, model.value);
        fields.querySelector('#pool-error-model').textContent = '';
        model.removeAttribute('aria-invalid');
      });
      if (reset) {
        name.value = edits.get(name.name) ?? preset[0];
        url.value = official ? preset[1] : (edits.get(url.name) ?? preset[1]);
        keyEnv.value = official ? preset[3] : (edits.get(keyEnv.name) ?? preset[3]);
        fields.querySelector('[name="engine"]').value = preset[4]; fields.querySelector('[name="provider"]').value = type.value;
        if (create) id.value = official ? 'deepseek-official' : (edits.get(id.name) ?? preset[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/g, ''));
      }
      url.readOnly = official; urlHint.textContent = official ? 'Chỉ đọc' : ''; keyEnv.parentElement.hidden = official;
    }
    applyType(false); type.addEventListener('change', () => applyType(true));
    if (create) name.addEventListener('input', e => { if (!edits.has(id.name) && type.value !== 'deepseek') id.value = e.target.value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); });
    fields.querySelector('input')?.focus();
  }
  function closePool() { editing = false; form.hidden = true; reloadPool.hidden = true; refreshDeferred(); }
  poolAdd.addEventListener('click', () => openPool());
  root.querySelector('#pool-cancel').addEventListener('click', closePool);
  form.addEventListener('submit', async e => {
    e.preventDefault(); if (busy || !snapshot?.canWrite) return;
    const get = name => fields.querySelector(`[name="${name}"]`);
    const pool = { version: 1, id: get('id').value, name: get('name').value, engine: get('engine').value,
      provider: get('provider').value, model: get('model').value || null, base_url: get('base_url').value || null,
      key_env: get('key_env').value || null, max_parallel: Number(get('max_parallel').value), enabled: get('enabled').value === 'true' };
    let invalid = false;
    const error = (fieldName, message) => { const input = get(fieldName); fields.querySelector(`#pool-error-${fieldName}`).textContent = message; input.setAttribute('aria-invalid', 'true'); invalid = true; };
    if (!pool.name.trim()) error('name', 'Nhập tên.');
    else if (snapshot.rows.some(row => row.id !== (create ? '' : pool.id) && row.name.trim().toLocaleLowerCase() === pool.name.trim().toLocaleLowerCase())) error('name', 'Tên đã tồn tại.');
    if (!pool.model?.trim()) error('model', 'Nhập model.');
    if (!Number.isInteger(pool.max_parallel) || pool.max_parallel < 1 || pool.max_parallel > 64) { advanced.open = true; error('max_parallel', 'Nhập số từ 1 đến 64.'); }
    try { if (new URL(pool.base_url).protocol !== 'https:') throw new Error(); } catch { error('base_url', 'URL phải dùng HTTPS hợp lệ.'); }
    if (invalid) { fields.querySelector('[aria-invalid="true"]')?.focus(); return; }
    const result = await perform('savePool', snapshot.revision, { pool, create });
    if (result?.status === 'conflict') reloadPool.hidden = false;
    if (result?.status === 'ok') { acknowledgedSequence = result.sequence ?? acknowledgedSequence; snapshot = result.result; closePool(); msg.textContent = 'Đã lưu tài khoản.'; draw(); }
  });
  function showRule() {
    const missing = rule?.state === 'missing';
    ruleState.textContent = rule ? ({ enabled: 'Đang bật', disabled: 'Đang tắt', missing: 'Chưa cài rule', conflict: 'Xung đột' }[rule.state] || 'Không đọc được rule') : 'Đang tải…';
    toggle.disabled = !rule || !['enabled','disabled'].includes(rule.state);
    toggle.setAttribute('aria-checked', String(rule?.state === 'enabled'));
    edit.hidden = editing; edit.textContent = missing ? 'Tạo rule' : 'Sửa rule';
    edit.disabled = !rule || rule.state === 'conflict';
    document.querySelector('#rule-save').textContent = missing ? 'Cài rule' : 'Lưu';
    document.querySelector('#rule-cancel').hidden = false;
  }
  async function loadRule() { if (busy || dragging != null || (editing && ruleForm.hidden)) return; const generation = ruleGeneration; const result = await perform('readRule', null, {}); if (result?.status === 'ok' && generation === ruleGeneration && !ruleRefreshPending) { rule = result.result; if (editing) { ruleCurrent.textContent = 'Bản hiện tại:\n' + (rule.text ?? ''); ruleCurrent.hidden = false; } document.querySelector('#rule-reload').hidden = true; showRule(); } }
  window.addEventListener('bridge-installed', () => {
    bridgeInstalled = true; ruleRefreshPending = true; ruleGeneration++;
    if (snapshot && !blocked()) { update(snapshot, quota, latestSequence); }
    refreshRuleAfterInstall();
  });
  function refreshRuleAfterInstall() {
    if (!ruleRefreshPending || busy || dragging != null || editing) return;
    ruleRefreshPending = false; ruleRequested = true; void loadRule();
  }
  document.querySelector('#rule-reload').addEventListener('click', loadRule);
  toggle.addEventListener('click', async () => { if (!rule || blocked()) return; const result = await perform('setRuleEnabled', rule.revision, { enabled: rule.state !== 'enabled' }); if (result?.status === 'ok') { rule = result.result; showRule(); } });
  edit.addEventListener('click', () => { if (blocked() || !rule || rule.state === 'conflict') return; editing = true; ruleCurrent.hidden = true; ruleText.value = rule.text ?? ''; ruleForm.hidden = false; ruleText.focus(); });
  ruleText.addEventListener('input', () => { if (rule?.state === 'missing') { editing = true; showRule(); } });
  document.querySelector('#rule-cancel').addEventListener('click', () => { editing = false; ruleText.value = ''; ruleForm.hidden = true; ruleCurrent.hidden = true; document.querySelector('#rule-reload').hidden = true; showRule(); refreshDeferred(); });
  ruleForm.addEventListener('submit', async e => { e.preventDefault(); if (busy || !rule || (blocked() && !editing)) return; editing = true; const result = await perform('saveRule', rule.revision, { text: ruleText.value }); if (result?.status === 'conflict') document.querySelector('#rule-reload').hidden = false; if (result?.status === 'ok') { rule = result.result; editing = false; ruleForm.hidden = true; document.querySelector('#rule-reload').hidden = true; showRule(); refreshDeferred(); } });
  showRule();
  return { update };
}
