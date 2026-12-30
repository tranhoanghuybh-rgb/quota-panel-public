import { node } from './formatters.mjs';

const dialogCleanups = new WeakMap();

function isBackdropClick(event, dialog) {
  if (event.target !== dialog) return false;
  if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return true;
  if (typeof dialog.getBoundingClientRect !== 'function') return true;
  const rect = dialog.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return true;
  return event.clientX < rect.left || event.clientX > rect.right
    || event.clientY < rect.top || event.clientY > rect.bottom;
}

export function resolvePasteShortcut(shortcut) {
  if (typeof shortcut === 'string' && shortcut.trim()) {
    const s = shortcut.trim();
    if (/cmd/i.test(s) && /shift\+n/i.test(s)) return 'Cmd+V';
    if (/ctrl/i.test(s) && /shift\+n/i.test(s)) return 'Ctrl+V';
    return s;
  }
  const plat = typeof process !== 'undefined' && typeof process?.platform === 'string'
    ? process.platform
    : (typeof navigator !== 'undefined' ? `${navigator.platform || ''} ${navigator.userAgent || ''}` : '');
  return /darwin|mac/i.test(plat) ? 'Cmd+V' : 'Ctrl+V';
}

export function createButton(doc, { text = '', className = '', action, label, title, role, type = 'button', disabled = false, onClick }) {
  const btn = node('button', text, className, doc);
  btn.type = type;
  if (action) btn.dataset.action = action;
  if (label) btn.setAttribute('aria-label', label);
  if (title) { btn.title = title; btn.setAttribute('title', title); }
  if (role) btn.setAttribute('role', role);
  btn.disabled = Boolean(disabled);
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

export function runWithBusyLock(button, fn, inFlightSet = null, key = null) {
  if (button.disabled || (inFlightSet && inFlightSet.has(key))) return null;
  const result = fn?.();
  if (!result || typeof result.then !== 'function') return result;
  if (inFlightSet) inFlightSet.add(key);
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  return Promise.resolve(result).finally(() => {
    if (inFlightSet) inFlightSet.delete(key);
    button.disabled = false;
    button.removeAttribute('aria-busy');
  });
}

export function createToolsInstallButton(doc, { t, text, shortcut, onInstall }) {
  let timer = null;
  const pasteKey = resolvePasteShortcut(shortcut);
  const button = createButton(doc, {
    text, className: 'qp-btn qp-tools-btn', action: 'install-tools',
    onClick: () => {
      if (button.disabled) return;
      const showCopied = res => {
        if (res && res.ok === false) return;
        button.textContent = t('tools.copiedInline', { shortcut: pasteKey });
        clearTimeout(timer);
        timer = setTimeout(() => { button.textContent = text; }, 3000);
        timer?.unref?.();
      };
      const res = runWithBusyLock(button, () => onInstall?.());
      if (res && typeof res.then === 'function') Promise.resolve(res).then(showCopied, () => {});
      else showCopied(res);
    },
  });
  return { button, cancel: () => clearTimeout(timer) };
}

export function resetDialogAttrs(dialog) {
  if (!dialog?.removeAttribute) return;
  dialog.removeAttribute('aria-labelledby');
  dialog.removeAttribute('aria-describedby');
  dialog.removeAttribute('role');
}

export function openDialogElement(dialog) {
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.open = true;
}

export function closeDialogElement(dialog) {
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.open = false;
}

export function bindDialogDismiss(dialog, onClose) {
  dialogCleanups.get(dialog)?.();
  const previousFocus = dialog?.ownerDocument?.activeElement ?? null;
  let closed = false;
  const cleanup = () => {
    dialog.removeEventListener('click', onClick);
    dialog.removeEventListener('keydown', onKeydown);
    dialog.removeEventListener('cancel', onCancel);
    dialog.removeEventListener('close', onDialogClose);
    dialogCleanups.delete(dialog);
  };
  const dismiss = (notify = true) => {
    if (closed) return;
    closed = true;
    cleanup();
    closeDialogElement(dialog);
    try { previousFocus?.focus?.(); } catch { /* Ignore detached/mock focus error. */ }
    if (notify) onClose?.();
  };
  const onClick = event => { if (isBackdropClick(event, dialog)) dismiss(true); };
  const onKeydown = event => { if (event.key === 'Escape') { event.preventDefault(); dismiss(true); } };
  const onCancel = event => { event.preventDefault?.(); dismiss(true); };
  const onDialogClose = () => dismiss(true);
  dialog.addEventListener('click', onClick);
  dialog.addEventListener('keydown', onKeydown);
  dialog.addEventListener('cancel', onCancel);
  dialog.addEventListener('close', onDialogClose);
  dialogCleanups.set(dialog, cleanup);
  return dismiss;
}

export function renderFirstRunCard({
  container, t, onAddAccount, onOpenGuide, onInstallTools, shortcut, doc = globalThis.document,
}) {
  container.replaceChildren();
  const card = node('section', '', 'qp-card qp-empty-card', doc);
  card.dataset.firstRun = 'true';
  card.setAttribute('aria-labelledby', 'qp-empty-title');
  const title = node('h2', t('empty.title'), 'qp-empty-title', doc);
  title.id = 'qp-empty-title';
  const secondaryBtn = typeof onInstallTools === 'function'
    ? createToolsInstallButton(doc, { t, text: t('empty.installToolsBtn'), shortcut, onInstall: () => onInstallTools() }).button
    : createButton(doc, { text: t('empty.quickGuide'), className: 'qp-btn qp-btn-secondary', action: 'quick-guide', onClick: () => onOpenGuide?.() });
  const actions = node('div', '', 'qp-empty-actions', doc);
  actions.append(
    createButton(doc, { text: t('empty.addAccount'), className: 'qp-btn qp-btn-primary', action: 'add-account', onClick: () => onAddAccount?.() }),
    secondaryBtn,
  );
  card.append(
    title,
    node('p', t('empty.subtitle'), 'qp-empty-sub qp-muted', doc),
    node('p', t('empty.antigravityHint'), 'qp-empty-hint qp-muted', doc),
    actions,
  );
  container.append(card);
  return card;
}

export function renderReadyBanner({ container, t, onDismiss, doc = globalThis.document }) {
  container.replaceChildren();
  const banner = node('div', '', 'qp-banner qp-banner-ready', doc);
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  const dismissBtn = createButton(doc, {
    text: t('banner.dismiss'), className: 'qp-btn qp-btn-secondary qp-banner-dismiss',
    action: 'dismiss-ready', label: t('banner.dismiss'),
    onClick: () => { banner.remove(); onDismiss?.(); },
  });
  banner.append(node('p', t('banner.ready'), 'qp-banner-text', doc), dismissBtn);
  container.append(banner);
  return banner;
}

function buildGuideHead(t, dismiss, doc) {
  const head = node('div', '', 'qp-dialog-head', doc);
  const title = node('h2', t('guide.title'), 'qp-dialog-title', doc);
  title.id = 'qp-guide-title';
  const closeBtn = createButton(doc, {
    text: '×', className: 'qp-icon-btn qp-btn-ghost qp-dialog-close',
    action: 'close-guide', label: t('common.close'), title: t('common.close'), onClick: () => dismiss(true),
  });
  head.append(title, closeBtn);
  return head;
}

export function renderQuickGuideDialog({
  dialog, t, shortcut = 'Ctrl+Shift+N', onClose, autoOpen = true, doc = globalThis.document,
}) {
  dialog.replaceChildren();
  resetDialogAttrs(dialog);
  dialog.className = 'qp-dialog qp-guide-dialog';
  dialog.setAttribute('aria-labelledby', 'qp-guide-title');
  const dismiss = bindDialogDismiss(dialog, onClose);
  const steps = node('ol', '', 'qp-guide-steps', doc);
  for (const key of ['guide.step1', 'guide.step2', 'guide.step3']) {
    steps.append(node('li', t(key), 'qp-guide-step', doc));
  }
  const safeShortcut = typeof shortcut === 'string' && shortcut.trim() ? shortcut.trim() : 'Ctrl+Shift+N';
  const tip = node('p', t('login.incognitoTip', { shortcut: safeShortcut }), 'qp-callout qp-guide-tip', doc);
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(createButton(doc, { text: t('guide.close'), className: 'qp-btn qp-btn-primary', action: 'done-guide', onClick: () => dismiss(true) }));
  dialog.append(buildGuideHead(t, dismiss, doc), steps, tip, actions);
  if (autoOpen) openDialogElement(dialog);
  return dialog;
}
