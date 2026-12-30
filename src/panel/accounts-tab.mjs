import { node } from './formatters.mjs';
import {
  bindDialogDismiss, createButton, createToolsInstallButton,
  openDialogElement, resetDialogAttrs, runWithBusyLock,
} from './onboarding.mjs';
import { tr } from './quota-details.mjs';
import { registerPanelCleanup } from './tabs.mjs';
import { isApiEngineAccount, isNativePlanAccount } from './view-model.mjs';

const docCleanups = new WeakMap();
const isClineAccount = acc => !isApiEngineAccount(acc) && (acc?.engine === 'cline' || acc?.pool === 'cline' || acc?.id === 'cline');
const canDuplicateAccount = acc => !isNativePlanAccount(acc) && !isClineAccount(acc);
const isEnLoc = (t, locale) => (typeof locale === 'string' && locale.trim()
  ? /^en(?:$|[-_])/i.test(locale.trim()) : (typeof t === 'function' && t('common.cancel') !== 'Hủy'));
export const isPurgeableNative = id => /^(?:codex|claude|gemini)[1-9]\d*$/.test(String(id || ''));

function accountStatusText(acc, t) {
  if (acc?.enabled === false) return t('quota.paused');
  const code = String(acc?.status || '').toUpperCase();
  if (code === 'COOLDOWN' || code === 'RESTING' || acc?.resting === true) return tr(t, 'quota.restingShort', null, t('accounts.statusConnected'));
  if (code === 'LOGIN_REQUIRED' || code === 'UNAUTHORIZED') return t('accounts.statusNeedsLogin');
  if (acc?.error || code === 'ERROR' || code === 'UNAVAILABLE' || code === 'DISCONNECTED') return t('accounts.statusError');
  return t('accounts.statusConnected');
}

function handlePopoverKeydown(e, menu, doc, close) {
  if (e.key === 'Escape') { e.preventDefault?.(); close(true); return; }
  if (e.key === 'Tab') { close(false); return; }
  const items = [...(menu.querySelectorAll?.('[role="menuitem"]') || [])];
  if (items.length === 0) return;
  const idx = items.indexOf(doc.activeElement);
  const target = e.key === 'ArrowDown' ? (idx + 1 + items.length) % items.length
    : e.key === 'ArrowUp' ? (idx <= 0 ? items.length - 1 : idx - 1)
    : e.key === 'Home' ? 0 : (e.key === 'End' ? items.length - 1 : -1);
  if (target < 0) return;
  e.preventDefault?.();
  items[target]?.focus?.();
}

function createPopoverController(doc) {
  let menu = null, trigger = null;
  const close = (restore = false) => {
    if (!menu) return;
    const prev = trigger;
    menu.remove(); menu = null; trigger = null;
    prev?.setAttribute('aria-expanded', 'false');
    if (restore) prev?.focus?.();
  };
  const onClick = e => { if (menu && !menu.contains?.(e.target) && e.target !== trigger) close(false); };
  const onKeydown = e => { if (menu) handlePopoverKeydown(e, menu, doc, close); };
  doc.addEventListener('click', onClick);
  doc.addEventListener('keydown', onKeydown);
  return {
    isOpenFor: el => trigger === el,
    open(nextMenu, nextTrigger) {
      close(false); menu = nextMenu; trigger = nextTrigger;
      nextTrigger.setAttribute('aria-expanded', 'true');
      nextMenu.querySelectorAll?.('[role="menuitem"]')?.[0]?.focus?.();
    },
    close,
    dispose() { close(false); doc.removeEventListener('click', onClick); doc.removeEventListener('keydown', onKeydown); },
  };
}

function buildPopoverMenu({ acc, t, callbacks, popoverCtrl, flipUp, doc }) {
  const menu = node('div', '', flipUp ? 'qp-popover qp-popover-up' : 'qp-popover', doc);
  menu.setAttribute('role', 'menu');
  const items = [['rename', 'accounts.rename', callbacks.onRename, ''], ['edit', 'accounts.edit', callbacks.onEdit, '']];
  if (canDuplicateAccount(acc)) items.push(['duplicate', 'accounts.duplicate', callbacks.onDuplicate, '']);
  items.push(['delete', 'accounts.delete', callbacks.onDelete, 'qp-menu-danger']);
  for (const [action, key, handler, extra] of items) {
    menu.append(createButton(doc, {
      text: t(key), action, role: 'menuitem', className: `qp-menu-item ${extra}`.trim(),
      onClick: e => { e.stopPropagation?.(); popoverCtrl.close(false); handler?.(acc); },
    }));
  }
  return menu;
}

function clearDropTargets(row) {
  for (const sibling of row.parentNode?.children || []) sibling.classList?.remove?.('qp-drop-target');
  row.classList?.remove?.('qp-drop-target');
}

function bindDragEvents(row, handle, acc, index, dragState, onReorder) {
  handle.addEventListener('dragstart', e => { dragState.sourceId = acc.id; e.dataTransfer?.setData?.('text/plain', String(acc.id)); });
  row.addEventListener('dragover', e => { if (dragState.sourceId && dragState.sourceId !== acc.id) { e.preventDefault?.(); row.classList?.add?.('qp-drop-target'); } });
  row.addEventListener('dragleave', e => { if (!(e?.relatedTarget && row.contains?.(e.relatedTarget))) row.classList?.remove?.('qp-drop-target'); });
  row.addEventListener('drop', e => {
    e.preventDefault?.(); clearDropTargets(row);
    const sourceId = dragState.sourceId; dragState.sourceId = null;
    if (sourceId && sourceId !== acc.id) onReorder(sourceId, index);
  });
  handle.addEventListener('dragend', () => { dragState.sourceId = null; clearDropTargets(row); });
}

function buildRowTop({ row, acc, index, total, readOnly, t, inFlight, popoverCtrl, callbacks, doc }) {
  const top = node('div', '', 'qp-account-top', doc);
  const handle = node('span', '⋮⋮', 'qp-drag-handle', doc);
  handle.draggable = !readOnly;
  handle.setAttribute('aria-hidden', 'true');
  const order = node('span', `#${index + 1}`, 'qp-priority-num', doc);
  order.setAttribute('aria-label', t('accounts.priorityOrder', { index: index + 1 }));
  const displayName = acc.displayName || acc.alias || acc.name || acc.id || '';
  const nameEl = node('span', displayName, 'qp-account-name', doc);
  nameEl.title = displayName;
  const enabled = acc.enabled !== false;
  const sw = createButton(doc, {
    className: 'qp-switch qp-account-switch', action: 'toggle-enabled', role: 'switch',
    label: enabled ? t('accounts.disable') : t('accounts.enable'), disabled: readOnly,
    onClick: () => !readOnly && runWithBusyLock(sw, () => callbacks.onToggleEnabled?.(acc, !enabled), inFlight, acc.id),
  });
  sw.setAttribute('aria-checked', String(enabled));
  const menuBtn = createButton(doc, {
    text: '⋯', className: 'qp-icon-btn qp-btn-ghost qp-menu-btn', action: 'more-actions', label: t('accounts.moreActions'), title: t('accounts.moreActions'), disabled: readOnly,
    onClick: e => {
      if (readOnly) return;
      e.stopPropagation?.();
      if (popoverCtrl.isOpenFor(menuBtn)) return popoverCtrl.close(false);
      const menu = buildPopoverMenu({ acc, t, callbacks, popoverCtrl, flipUp: total > 1 && index === total - 1, doc });
      row.append(menu); popoverCtrl.open(menu, menuBtn);
    },
  });
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  top.append(handle, order, nameEl, sw, menuBtn);
  return { top, handle };
}

function buildAccountRow(ctx) {
  const { acc, index, total, readOnly, t, dragState, runReorder, doc } = ctx;
  const row = node('li', '', 'qp-card qp-account-row', doc);
  row.dataset.accountId = String(acc.id || '');
  const { top, handle } = buildRowTop({ ...ctx, row });
  const bottom = node('div', '', 'qp-account-bottom', doc);
  const meta = node('div', '', 'qp-account-meta', doc);
  meta.append(node('span', isNativePlanAccount(acc) ? t('accounts.badgePlan') : t('accounts.badgeApi'), 'qp-tag', doc), node('span', accountStatusText(acc, t), 'qp-muted qp-account-status', doc));
  const moves = node('div', '', 'qp-account-controls', doc);
  moves.append(
    createButton(doc, { text: '↑', className: 'qp-icon-btn qp-btn-ghost qp-move-btn', action: 'move-up', label: t('accounts.moveUp'), title: t('accounts.moveUp'), disabled: readOnly || index === 0, onClick: () => runReorder(acc.id, index - 1) }),
    createButton(doc, { text: '↓', className: 'qp-icon-btn qp-btn-ghost qp-move-btn', action: 'move-down', label: t('accounts.moveDown'), title: t('accounts.moveDown'), disabled: readOnly || index === total - 1, onClick: () => runReorder(acc.id, index + 1) }),
  );
  bottom.append(moves, meta);
  row.append(top, bottom);
  if (!readOnly) bindDragEvents(row, handle, acc, index, dragState, runReorder);
  return row;
}

function buildAccountsBar({ state, readOnly, t, isEn, shortcut, onAddAccount, onInstallTools, onDismissToolsBanner, doc }) {
  const bar = node('div', '', 'qp-accounts-bar', doc);
  let cancelTools = null;
  bar.append(createButton(doc, { text: t('accounts.addBtn'), className: 'qp-btn qp-btn-primary qp-add-btn', action: 'add-account', onClick: () => onAddAccount?.() }));
  const missing = Array.isArray(state?.missingTools) ? state.missingTools : [];
  if (missing.length > 0 && !state?.toolsBannerDismissed && typeof onInstallTools === 'function') {
    const banner = node('div', '', 'qp-tools-banner', doc);
    const head = node('div', '', 'qp-tools-head', doc);
    const { button, cancel } = createToolsInstallButton(doc, {
      t, shortcut: shortcut ?? state?.shortcut,
      text: tr(t, 'tools.setupBtnFull', null, isEn ? '✨ Guided A–Z setup with Antigravity' : '✨ Nhờ Antigravity thiết lập A–Z'),
      onInstall: () => onInstallTools(missing),
    });
    cancelTools = cancel;
    const dismissLabel = tr(t, 'tools.dismissBanner', null, isEn ? 'Dismiss tool setup hint' : 'Ẩn gợi ý cài công cụ');
    head.append(
      node('p', t('tools.missingBanner', { tools: missing.join(', ') }), 'qp-muted', doc),
      createButton(doc, {
        text: '×', className: 'qp-icon-btn qp-btn-ghost qp-tools-dismiss', action: 'dismiss-tools-banner',
        label: dismissLabel, title: dismissLabel,
        onClick: () => { cancelTools?.(); banner.remove(); onDismissToolsBanner?.(); },
      }),
    );
    banner.append(head, button);
    bar.append(banner);
  }
  const hint = node('p', t(readOnly ? 'accounts.readOnlyHint' : 'accounts.priorityHint'), 'qp-hint qp-muted', doc);
  if (readOnly) hint.dataset.readOnlyHint = 'true';
  bar.append(hint);
  return { bar, cancelTools };
}

function buildHiddenRow({ hiddenId, aliases, readOnly, t, isEn, inFlight, onRestore, onPurge, doc }) {
  const item = node('li', '', 'qp-hidden-row', doc);
  const label = (aliases && typeof aliases === 'object' && Object.hasOwn(aliases, hiddenId) ? String(aliases[hiddenId] || '').trim() : '') || String(hiddenId);
  const nameEl = node('span', label, 'qp-muted qp-account-name', doc);
  nameEl.title = label;
  const actions = node('div', '', 'qp-hidden-actions', doc);
  if (typeof onRestore === 'function') {
    const btn = createButton(doc, { text: t('accounts.restore'), className: 'qp-btn qp-btn-secondary', action: 'restore-account', disabled: readOnly, onClick: () => runWithBusyLock(btn, () => onRestore(hiddenId), inFlight, `restore:${hiddenId}`) });
    actions.append(btn);
  }
  if (isPurgeableNative(hiddenId) && typeof onPurge === 'function') {
    const btn = createButton(doc, { text: tr(t, 'accounts.purgeBtn', null, isEn ? 'Delete permanently' : 'Xóa hẳn'), className: 'qp-btn qp-btn-danger qp-purge-btn', action: 'purge-account', disabled: readOnly, onClick: () => runWithBusyLock(btn, () => onPurge(hiddenId, label), inFlight, `purge:${hiddenId}`) });
    actions.append(btn);
  }
  item.append(nameEl, actions);
  return item;
}

function appendHiddenSection(container, { hidden, aliases, readOnly, t, isEn, inFlight, onRestore, onPurge, doc }) {
  if (hidden.length === 0 || (typeof onRestore !== 'function' && typeof onPurge !== 'function')) return;
  const details = node('details', '', 'qp-card qp-hidden-group', doc);
  details.dataset.section = 'hidden-accounts';
  details.append(node('summary', tr(t, 'accounts.hiddenGroup', { count: hidden.length }, isEn ? `Hidden accounts (${hidden.length})` : `Tài khoản đã ẩn (${hidden.length})`), 'qp-advanced-summary', doc));
  const list = node('ul', '', 'qp-hidden-list', doc);
  for (const hiddenId of hidden) list.append(buildHiddenRow({ hiddenId, aliases, readOnly, t, isEn, inFlight, onRestore, onPurge, doc }));
  details.append(list);
  container.append(details);
}

function makeReorderRunner(readOnly, inFlight, onReorder) {
  return (sourceId, targetIdx) => {
    if (readOnly || inFlight.has('order')) return;
    const res = onReorder?.(sourceId, targetIdx);
    if (!res || typeof res.then !== 'function') return;
    inFlight.add('order');
    Promise.resolve(res).finally(() => inFlight.delete('order'));
  };
}

export function renderAccountsTab(options = {}) {
  const { container, t, state = {}, onAddAccount, onRestore, onPurge, onInstallTools, onDismissToolsBanner, shortcut, doc = globalThis.document } = options;
  docCleanups.get(doc)?.();
  container.replaceChildren();
  const popoverCtrl = createPopoverController(doc);
  const readOnly = state?.readOnly === true, isEn = isEnLoc(t, state?.locale);
  const { bar, cancelTools } = buildAccountsBar({ state, readOnly, t, isEn, shortcut, onAddAccount, onInstallTools, onDismissToolsBanner, doc });
  let disposed = false;
  const dispose = () => { if (!disposed) { disposed = true; cancelTools?.(); popoverCtrl.dispose(); if (docCleanups.get(doc) === dispose) docCleanups.delete(doc); } };
  docCleanups.set(doc, dispose);
  registerPanelCleanup(container, dispose);
  container.append(bar);
  const accounts = Array.isArray(state?.accounts) ? state.accounts : (Array.isArray(state?.rows) ? state.rows : []);
  const hidden = Array.isArray(state?.hidden) ? state.hidden : [];
  if (accounts.length === 0 && hidden.length === 0) { container.append(node('p', t('accounts.empty'), 'qp-muted qp-empty-inline', doc)); return dispose; }
  const inFlight = new Set(), dragState = { sourceId: null };
  const runReorder = makeReorderRunner(readOnly, inFlight, options.onReorder);
  if (accounts.length > 0) {
    const list = node('ul', '', 'qp-accounts-list', doc);
    for (let i = 0; i < accounts.length; i += 1) list.append(buildAccountRow({ acc: accounts[i], index: i, total: accounts.length, readOnly, t, inFlight, dragState, popoverCtrl, callbacks: options, runReorder, doc }));
    container.append(list);
  }
  appendHiddenSection(container, { hidden, aliases: state?.aliases, readOnly, t, isEn, inFlight, onRestore, onPurge, doc });
  return dispose;
}

function buildDeleteActions({ t, isEn, purgeable, dismiss, onConfirm, onPurge, doc }) {
  const inFlight = new Set();
  const run = (btn, fn) => { if (!btn.disabled && !inFlight.has('del')) Promise.resolve(runWithBusyLock(btn, () => fn?.(), inFlight, 'del')).finally(() => dismiss(false)); };
  const cancelBtn = createButton(doc, { text: t('deleteModal.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel-delete', onClick: () => dismiss(true) });
  const confirmBtn = createButton(doc, {
    text: purgeable ? tr(t, 'deleteModal.hideBtn', null, isEn ? 'Hide from panel' : 'Chỉ ẩn khỏi bảng') : t('deleteModal.confirm'),
    className: purgeable ? 'qp-btn qp-btn-secondary' : 'qp-btn qp-btn-danger', action: 'confirm-delete', onClick: () => run(confirmBtn, onConfirm),
  });
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(cancelBtn, confirmBtn);
  if (purgeable) {
    const purgeBtn = createButton(doc, { text: tr(t, 'deleteModal.purgeBtn', null, isEn ? 'Delete from device' : 'Xóa hẳn khỏi máy'), className: 'qp-btn qp-btn-danger', action: 'purge-delete', onClick: () => run(purgeBtn, onPurge) });
    actions.append(purgeBtn);
  }
  return { actions, cancelBtn };
}

export function openSafeDeleteDialog({
  dialog, t, accountId = '', accountName = '', isLastEnabled = false,
  canPurge = false, isPrimaryNative = false, onConfirm, onPurge = null, onCancel, doc = globalThis.document,
}) {
  dialog.replaceChildren();
  resetDialogAttrs(dialog);
  dialog.className = 'qp-dialog qp-delete-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'qp-delete-title');
  dialog.setAttribute('aria-describedby', 'qp-delete-body');
  const dismiss = bindDialogDismiss(dialog, onCancel);
  const isEn = isEnLoc(t), purgeable = Boolean(canPurge) && typeof onPurge === 'function';
  const primary = Boolean(isPrimaryNative) || /^(?:codex1|claude1)$/.test(String(accountId || ''));
  const title = node('h2', t('deleteModal.title', { name: accountName }), 'qp-dialog-title', doc);
  title.id = 'qp-delete-title';
  const body = node('p', t('deleteModal.body'), 'qp-dialog-body', doc);
  body.id = 'qp-delete-body';
  dialog.append(title, body);
  if (isLastEnabled) { const warn = node('p', t('deleteModal.lastWarning'), 'qp-callout qp-callout-warn', doc); warn.dataset.lastWarning = 'true'; dialog.append(warn); }
  if (purgeable && primary) { const note = node('p', tr(t, 'accounts.purgePrimaryNote', null, isEn ? 'Only the local sign-in file is removed.' : 'Chỉ xóa tệp đăng nhập cục bộ.'), 'qp-muted qp-purge-note', doc); note.dataset.purgePrimaryNote = 'true'; dialog.append(note); }
  const { actions, cancelBtn } = buildDeleteActions({ t, isEn, purgeable, dismiss, onConfirm, onPurge, doc });
  dialog.append(actions);
  openDialogElement(dialog);
  cancelBtn.focus?.();
  return dialog;
}
