export const KOFI_SUPPORT_URL = 'https://ko-fi.com/tonycraft';

function tr(t, key, fallback) {
  const value = typeof t === 'function' ? t(key) : '';
  return value && value !== key ? value : fallback;
}

const isViTranslator = t => tr(t, 'common.cancel', 'Hủy') === 'Hủy';

const TEXT_ENTRIES = Object.freeze([
  ['#bridge-install-title', 'bridge.title', 'Chưa có bộ điều phối worker', 'Worker orchestrator not installed'],
  ['#bridge-install-desc', 'bridge.desc', 'Tiện ích đã kèm sẵn bộ cài. Bấm Cài đặt để cài lên máy này.', 'The installer is bundled with this extension. Click Install to set it up on this device.'],
  ['#bridge-install-steps', 'bridge.steps', 'Sau khi cài xong, bấm "+ Thêm tài khoản / API" để kết nối tài khoản đầu tiên.', 'Once installed, click "+ Add account / API" to connect your first account.'],
  ['#coffee-title', 'coffee.title', 'Mời cà phê', 'Buy a coffee'],
  ['#coffee-thanks', 'coffee.thanks', 'Cảm ơn bạn đã dùng Quota Panel! Nếu thấy hữu ích, mời tác giả ly cà phê nhé ☕', 'Thanks for using Quota Panel! If it saves you time, buy the author a coffee ☕'],
  ['#coffee-tab-vn', 'coffee.tabVn', 'Việt Nam (VietQR)', 'Vietnam (VietQR)'],
  ['#coffee-tab-intl', 'coffee.tabIntl', 'Quốc tế (Ko-fi)', 'International (Ko-fi)'],
  ['#coffee-kofi-desc', 'coffee.kofiDesc', 'Ủng hộ quốc tế qua PayPal hoặc thẻ Visa/Mastercard trên Ko-fi (0% phí nền tảng).', 'Support internationally via PayPal or card on Ko-fi (0% platform fee).'],
  ['#coffee-kofi-open', 'coffee.kofiOpenBtn', '☕ Mở trang Ko-fi', '☕ Open Ko-fi'],
  ['#coffee-kofi-copy', 'coffee.kofiCopyBtn', 'Sao chép liên kết', 'Copy link'],
  ['#coffee-copy', 'coffee.copyBtn', 'Sao chép STK', 'Copy account no.'],
  ['#login-url-label', 'panel.loginLinkLabel', 'Liên kết đăng nhập', 'Sign-in link'],
  ['#open-login', 'panel.openSelectedBrowser', 'Mở bằng trình duyệt đã chọn', 'Open in selected browser'],
  ['#copy-login', 'panel.copyLink', 'Sao chép liên kết', 'Copy link'],
  ['#configure-deepseek', 'panel.configureDeepSeek', 'Cấu hình DeepSeek', 'Configure DeepSeek'],
  ['#rule-summary', 'rule.summary', 'Quy tắc chia việc toàn máy', 'Global orchestration rule'],
  ['#rule-edit', 'rule.editBtn', 'Sửa quy tắc', 'Edit rule'],
  ['#rule-save', 'common.save', 'Lưu', 'Save'],
  ['#rule-cancel', 'common.cancel', 'Hủy', 'Cancel'],
  ['#rule-reload', 'rule.reloadBtn', 'Tải phiên bản mới', 'Reload latest version'],
  ['#add', 'empty.addAccount', '+ Thêm tài khoản / API', '+ Add account / API'],
]);

export function buildStaticLabels(t) {
  const vi = isViTranslator(t);
  return {
    copied: tr(t, 'coffee.copied', vi ? 'Đã sao chép ✓' : 'Copied ✓'),
    copyFailed: tr(t, 'coffee.copyFailed', vi ? 'Không thể sao chép. Vui lòng sao chép STK thủ công.' : 'Could not copy. Please copy the account number manually.'),
    kofiOpened: tr(t, 'coffee.kofiOpened', vi ? 'Đã mở trang Ko-fi trong trình duyệt.' : 'Opened Ko-fi in your browser.'),
    installing: tr(t, 'bridge.installing', vi ? 'Đang cài…' : 'Installing...'),
    ready: tr(t, 'bridge.ready', vi ? 'Bộ điều phối worker đã sẵn sàng.' : 'Worker orchestrator is ready.'),
    installedCounts: tr(t, 'bridge.installedCounts', vi ? 'Đã cài {installed} tệp, sao lưu {backedUp} tệp.' : 'Installed {installed} file(s), backed up {backedUp}.'),
    cancelled: tr(t, 'bridge.cancelled', vi ? 'Đã hủy cài đặt.' : 'Installation cancelled.'),
    failed: tr(t, 'bridge.failed', vi ? 'Cài đặt không thành công. Vui lòng thử lại.' : 'Installation failed. Please try again.'),
    installBtn: tr(t, 'bridge.installBtn', vi ? 'Cài đặt' : 'Install'),
    retryBtn: tr(t, 'bridge.retryBtn', vi ? 'Thử lại' : 'Try again'),
  };
}

function syncSpecialNodes(doc, t, labels, vi) {
  const btn = doc.querySelector?.('#bridge-install-button');
  if (btn && !btn.disabled) {
    btn.textContent = btn.dataset?.state === 'retry' ? labels.retryBtn : labels.installBtn;
  }
  const closeBtn = doc.querySelector?.('#coffee-close');
  closeBtn?.setAttribute?.('aria-label', tr(t, 'common.close', vi ? 'Đóng' : 'Close'));
  const qrImg = doc.querySelector?.('#coffee-qr-img');
  if (qrImg) {
    const alt = tr(t, 'coffee.qrAlt', vi ? 'Mã VietQR tài khoản MBBank' : 'MBBank VietQR code');
    qrImg.alt = alt;
    qrImg.setAttribute?.('alt', alt);
  }
  const ruleText = doc.querySelector?.('#rule-text');
  if (ruleText) {
    const label = tr(t, 'rule.summary', vi ? 'Quy tắc chia việc toàn máy' : 'Global orchestration rule');
    const ph = tr(t, 'rule.placeholder', vi ? 'Dán nội dung quy tắc vào đây' : 'Paste rule content here');
    ruleText.setAttribute?.('aria-label', label);
    ruleText.placeholder = ph;
    ruleText.setAttribute?.('placeholder', ph);
  }
  const state = doc.querySelector?.('#state');
  if (state?.classList?.contains('loading')) {
    state.textContent = tr(t, 'panel.loadingAccounts', vi ? 'Đang tải tài khoản…' : 'Loading accounts...');
  }
}

export function syncStaticDomLocale(doc, t, win = globalThis.window) {
  const labels = buildStaticLabels(t);
  if (win && typeof win === 'object') win.__qpStaticLabels = labels;
  if (!doc || typeof doc !== 'object') return labels;
  const vi = isViTranslator(t);
  doc.title = tr(t, 'app.title', 'Quota Panel');
  for (const [sel, key, viFallback, enFallback] of TEXT_ENTRIES) {
    const el = doc.querySelector?.(sel);
    if (el) el.textContent = tr(t, key, vi ? viFallback : enFallback);
  }
  syncSpecialNodes(doc, t, labels, vi);
  return labels;
}

const boundCoffeeTargets = new WeakSet();
const coffeeOpenHandlers = new WeakMap();

export function setCoffeeChannel(doc, channel) {
  if (!doc || typeof doc !== 'object') return;
  const isIntl = channel === 'intl';
  const tabVn = doc.querySelector?.('#coffee-tab-vn');
  const tabIntl = doc.querySelector?.('#coffee-tab-intl');
  const paneVn = doc.querySelector?.('#coffee-pane-vn');
  const paneIntl = doc.querySelector?.('#coffee-pane-intl');
  const status = doc.querySelector?.('#coffee-status');
  tabVn?.setAttribute?.('aria-selected', String(!isIntl));
  tabIntl?.setAttribute?.('aria-selected', String(isIntl));
  if (paneVn) paneVn.hidden = isIntl;
  if (paneIntl) paneIntl.hidden = !isIntl;
  if (status) status.textContent = '';
}

async function copyCoffeeText(doc, text, focusBtn) {
  const nav = doc.defaultView?.navigator ?? globalThis.navigator;
  try {
    await nav.clipboard.writeText(text);
    return true;
  } catch {
    const dialog = doc.querySelector?.('#coffee-dialog');
    const input = doc.createElement?.('textarea');
    if (!input || !dialog?.append) return false;
    input.value = text;
    input.setAttribute?.('readonly', '');
    dialog.append(input);
    input.select?.();
    let ok = false;
    try { ok = Boolean(doc.execCommand?.('copy')); } catch { /* Report failure below. */ }
    input.remove?.();
    focusBtn?.focus?.();
    return ok;
  }
}

export function initCoffeeChannelControls(doc, { onOpenKofi } = {}) {
  if (!doc || typeof doc !== 'object') return;
  const anchor = doc.querySelector?.('#coffee-dialog') || doc.querySelector?.('#coffee-tabs') || doc;
  if (typeof onOpenKofi === 'function') coffeeOpenHandlers.set(anchor, onOpenKofi);
  if (boundCoffeeTargets.has(anchor)) return;
  boundCoffeeTargets.add(anchor);
  const getLabels = () => (doc.defaultView || globalThis.window)?.__qpStaticLabels || {};
  doc.querySelector?.('#coffee-tab-vn')?.addEventListener?.('click', () => setCoffeeChannel(doc, 'vn'));
  doc.querySelector?.('#coffee-tab-intl')?.addEventListener?.('click', () => setCoffeeChannel(doc, 'intl'));
  doc.querySelector?.('#coffee-kofi-open')?.addEventListener?.('click', async () => {
    const handler = coffeeOpenHandlers.get(anchor);
    const status = doc.querySelector?.('#coffee-status');
    if (typeof handler === 'function') {
      const res = await Promise.resolve().then(() => handler()).catch(() => ({ ok: false }));
      if (status) status.textContent = res?.ok !== false ? (getLabels().kofiOpened || 'Đã mở trang Ko-fi trong trình duyệt.') : '';
      return;
    }
    (doc.defaultView || globalThis.window)?.open?.(KOFI_SUPPORT_URL, '_blank', 'noopener,noreferrer');
    if (status) status.textContent = getLabels().kofiOpened || 'Đã mở trang Ko-fi trong trình duyệt.';
  });
  const copyBtn = doc.querySelector?.('#coffee-kofi-copy');
  copyBtn?.addEventListener?.('click', async () => {
    const copied = await copyCoffeeText(doc, KOFI_SUPPORT_URL, copyBtn);
    const status = doc.querySelector?.('#coffee-status');
    if (status) status.textContent = copied ? (getLabels().copied || 'Đã sao chép ✓') : (getLabels().copyFailed || 'Không thể sao chép. Vui lòng sao chép STK thủ công.');
  });
}
