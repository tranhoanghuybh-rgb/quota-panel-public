function tr(t, key, fallback) {
  const value = typeof t === 'function' ? t(key) : '';
  return value && value !== key ? value : fallback;
}

const isViTranslator = t => tr(t, 'common.cancel', 'Hủy') === 'Hủy';

const TEXT_ENTRIES = Object.freeze([
  ['#bridge-install-title', 'bridge.title', 'Chưa có bộ điều phối worker', 'Worker orchestrator not installed'],
  ['#bridge-install-desc', 'bridge.desc', 'Extension đã kèm sẵn bộ cài. Bấm Cài đặt để cài lên máy này.', 'This extension includes the installer. Click Install to set it up on this machine.'],
  ['#bridge-install-steps', 'bridge.steps', 'Đăng nhập Codex qua Thêm tài khoản. Nhập khóa DeepSeek khi cấu hình API.', 'Sign in to Codex via Add account. Enter your DeepSeek key when configuring the API.'],
  ['#coffee-title', 'coffee.title', 'Mời cà phê', 'Buy a coffee'],
  ['#coffee-thanks', 'coffee.thanks', 'Cảm ơn bạn đã dùng Quota Panel! Nếu thấy hữu ích, mời mình ly cà phê nhé ☕', 'Thank you for using Quota Panel! If you find it useful, buy me a coffee ☕'],
  ['#coffee-copy', 'coffee.copyBtn', 'Sao chép STK', 'Copy account number'],
  ['#login-url-label', 'panel.loginLinkLabel', 'Liên kết đăng nhập', 'Sign-in link'],
  ['#open-login', 'panel.openSelectedBrowser', 'Mở bằng trình duyệt đã chọn', 'Open in selected browser'],
  ['#copy-login', 'panel.copyLink', 'Sao chép liên kết', 'Copy link'],
  ['#configure-deepseek', 'panel.configureDeepSeek', 'Cấu hình DeepSeek', 'Configure DeepSeek'],
  ['#rule-summary', 'rule.summary', 'Rule toàn máy', 'Global rule'],
  ['#rule-edit', 'rule.editBtn', 'Sửa rule', 'Edit rule'],
  ['#rule-save', 'common.save', 'Lưu', 'Save'],
  ['#rule-cancel', 'common.cancel', 'Hủy', 'Cancel'],
  ['#rule-reload', 'rule.reloadBtn', 'Tải phiên bản mới', 'Load newer version'],
  ['#add', 'empty.addAccount', '+ Thêm tài khoản / API', '+ Add account / API'],
]);

export function buildStaticLabels(t) {
  const vi = isViTranslator(t);
  return {
    copied: tr(t, 'coffee.copied', vi ? 'Đã sao chép ✓' : 'Copied ✓'),
    copyFailed: tr(t, 'coffee.copyFailed', vi ? 'Không thể sao chép. Vui lòng sao chép STK thủ công.' : 'Could not copy. Please copy the account number manually.'),
    installing: tr(t, 'bridge.installing', vi ? 'Đang cài…' : 'Installing…'),
    ready: tr(t, 'bridge.ready', vi ? 'Đã cài bộ điều phối worker.' : 'Worker orchestrator installed.'),
    installedCounts: tr(t, 'bridge.installedCounts', vi ? 'Đã cài {installed} file, sao lưu {backedUp} file' : 'Installed {installed} file(s), backed up {backedUp} file(s)'),
    cancelled: tr(t, 'bridge.cancelled', vi ? 'Đã hủy cài đặt.' : 'Installation cancelled.'),
    failed: tr(t, 'bridge.failed', vi ? 'Cài đặt không thành công. Vui lòng thử lại.' : 'Installation failed. Please try again.'),
    installBtn: tr(t, 'bridge.installBtn', vi ? 'Cài đặt' : 'Install'),
    retryBtn: tr(t, 'bridge.retryBtn', vi ? 'Thử lại' : 'Retry'),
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
    const alt = tr(t, 'coffee.qrAlt', vi ? 'Mã VietQR tài khoản ACB' : 'ACB VietQR code');
    qrImg.alt = alt;
    qrImg.setAttribute?.('alt', alt);
  }
  const ruleText = doc.querySelector?.('#rule-text');
  if (ruleText) {
    const label = tr(t, 'rule.summary', vi ? 'Rule toàn máy' : 'Global rule');
    const ph = tr(t, 'rule.placeholder', vi ? 'Dán rule vào đây' : 'Paste rule here');
    ruleText.setAttribute?.('aria-label', label);
    ruleText.placeholder = ph;
    ruleText.setAttribute?.('placeholder', ph);
  }
  const state = doc.querySelector?.('#state');
  if (state?.classList?.contains('loading')) {
    state.textContent = tr(t, 'panel.loadingAccounts', vi ? 'Đang tải tài khoản…' : 'Loading accounts…');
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
