import { node } from './formatters.mjs';
import { bindDialogDismiss, createButton, openDialogElement, runWithBusyLock } from './onboarding.mjs';

const containerCleanups = new WeakMap();
const PLAN_POOLS = new Set(['codex', 'claude', 'gemini-cli']);

const isPlanAccount = acc => acc?.kind === 'plan'
  || acc?.authMode === 'login'
  || PLAN_POOLS.has(String(acc?.pool || acc?.engine || '').toLowerCase());

const isClineAccount = acc => acc?.pool === 'cline'
  || acc?.engine === 'cline'
  || acc?.id === 'cline';

const canDuplicateAccount = acc => !isPlanAccount(acc) && !isClineAccount(acc);

function accountStatusText(acc, t) {
  if (acc?.enabled === false) return t('quota.paused');
  const code = String(acc?.status || '').toUpperCase();
  if (code === 'LOGIN_REQUIRED' || code === 'UNAUTHORIZED') return t('accounts.statusNeedsLogin');
  if (acc?.error || code === 'ERROR' || code === 'UNAVAILABLE') return t('accounts.statusError');
  return t('accounts.statusConnected');
}

function createPopoverController(doc) {
  let menu = null;
  let trigger = null;
  const close = (restore = false) => {
    if (!menu) return;
    const prev = trigger;
    menu.remove();
    menu = null;
    trigger = null;
    prev?.setAttribute('aria-expanded', 'false');
    if (restore) prev?.focus?.();
  };
  const onClick = e => {
    if (menu && !menu.contains?.(e.target) && e.target !== trigger) close(false);
  };
  const onKeydown = e => {
    if (!menu || e.key !== 'Escape') return;
    e.preventDefault();
    close(true);
  };
  doc.addEventListener('click', onClick);
  doc.addEventListener('keydown', onKeydown);
  return {
    isOpenFor: el => trigger === el,
    open(nextMenu, nextTrigger) {
      close(false);
      menu = nextMenu;
      trigger = nextTrigger;
      nextTrigger.setAttribute('aria-expanded', 'true');
    },
    close,
    dispose() {
      close(false);
      doc.removeEventListener('click', onClick);
      doc.removeEventListener('keydown', onKeydown);
    },
  };
}

function buildPopoverMenu({ acc, t, callbacks, popoverCtrl, flipUp, doc }) {
  const menu = node('div', '', flipUp ? 'qp-popover qp-popover-up' : 'qp-popover', doc);
  menu.setAttribute('role', 'menu');
  const items = [
    ['rename', 'accounts.rename', callbacks.onRename, ''],
    ['edit', 'accounts.edit', callbacks.onEdit, ''],
  ];
  if (canDuplicateAccount(acc)) {
    items.push(['duplicate', 'accounts.duplicate', callbacks.onDuplicate, '']);
  }
  items.push(['delete', 'accounts.delete', callbacks.onDelete, 'qp-menu-danger']);
  for (const [action, key, handler, extra] of items) {
    menu.append(createButton(doc, {
      text: t(key), action, role: 'menuitem', className: `qp-menu-item ${extra}`.trim(),
      onClick: event => {
        event.stopPropagation?.();
        popoverCtrl.close(false);
        handler?.(acc);
      },
    }));
  }
  return menu;
}

function bindDragEvents(row, handle, acc, index, dragState, onReorder) {
  handle.addEventListener('dragstart', e => {
    dragState.sourceId = acc.id;
    e.dataTransfer?.setData?.('text/plain', String(acc.id));
  });
  row.addEventListener('dragover', e => {
    if (!dragState.sourceId || dragState.sourceId === acc.id) return;
    e.preventDefault?.();
    row.classList?.add?.('qp-drop-target');
  });
  row.addEventListener('dragleave', () => row.classList?.remove?.('qp-drop-target'));
  row.addEventListener('drop', e => {
    e.preventDefault?.();
    row.classList?.remove?.('qp-drop-target');
    const sourceId = dragState.sourceId;
    dragState.sourceId = null;
    if (sourceId && sourceId !== acc.id) onReorder(sourceId, index);
  });
  handle.addEventListener('dragend', () => (dragState.sourceId = null));
}

function buildRowControls({ row, acc, index, total, t, inFlight, popoverCtrl, callbacks, runReorder, doc }) {
  const enabled = acc.enabled !== false;
  const sw = createButton(doc, {
    className: 'qp-switch qp-account-switch', action: 'toggle-enabled', role: 'switch',
    label: enabled ? t('accounts.disable') : t('accounts.enable'),
    onClick: () => runWithBusyLock(sw, () => callbacks.onToggleEnabled?.(acc, !enabled), inFlight, acc.id),
  });
  sw.setAttribute('aria-checked', String(enabled));
  const menuBtn = createButton(doc, {
    text: '⋯', className: 'qp-icon-btn qp-menu-btn', action: 'more-actions', label: t('accounts.moreActions'),
    onClick: event => {
      event.stopPropagation?.();
      if (popoverCtrl.isOpenFor(menuBtn)) return popoverCtrl.close(false);
      const menu = buildPopoverMenu({ acc, t, callbacks, popoverCtrl, flipUp: total > 1 && index === total - 1, doc });
      row.append(menu);
      popoverCtrl.open(menu, menuBtn);
    },
  });
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  const controls = node('div', '', 'qp-account-controls', doc);
  controls.append(
    createButton(doc, { text: '↑', className: 'qp-icon-btn qp-move-btn', action: 'move-up', label: t('accounts.moveUp'), disabled: index === 0, onClick: () => runReorder(acc.id, index - 1) }),
    createButton(doc, { text: '↓', className: 'qp-icon-btn qp-move-btn', action: 'move-down', label: t('accounts.moveDown'), disabled: index === total - 1, onClick: () => runReorder(acc.id, index + 1) }),
    sw, menuBtn,
  );
  return controls;
}

function buildAccountRow(ctx) {
  const { acc, index, t, inFlight, dragState, callbacks, doc } = ctx;
  const row = node('li', '', 'qp-card qp-account-row', doc);
  row.dataset.accountId = String(acc.id || '');
  const handle = node('span', '⋮⋮', 'qp-drag-handle', doc);
  handle.draggable = true;
  handle.setAttribute('aria-hidden', 'true');
  const order = node('span', `#${index + 1}`, 'qp-priority-num', doc);
  order.setAttribute('aria-label', t('accounts.priorityOrder', { index: index + 1 }));
  const displayName = acc.displayName || acc.alias || acc.name || acc.id || '';
  const nameEl = node('span', displayName, 'qp-account-name', doc);
  nameEl.title = displayName;
  const meta = node('div', '', 'qp-account-meta', doc);
  meta.append(
    node('span', isPlanAccount(acc) ? t('accounts.badgePlan') : t('accounts.badgeApi'), 'qp-tag', doc),
    node('span', accountStatusText(acc, t), 'qp-muted qp-account-status', doc),
  );
  const info = node('div', '', 'qp-account-info', doc);
  info.append(nameEl, meta);
  const runReorder = (sourceId, targetIdx) => {
    const key = `order:${sourceId}`;
    if (inFlight.has(key)) return;
    const res = callbacks.onReorder?.(sourceId, targetIdx);
    if (!res || typeof res.then !== 'function') return;
    inFlight.add(key);
    Promise.resolve(res).finally(() => inFlight.delete(key));
  };
  row.append(handle, order, info, buildRowControls({ ...ctx, row, runReorder }));
  bindDragEvents(row, handle, acc, index, dragState, runReorder);
  return row;
}

export function renderAccountsTab(options = {}) {
  const { container, t, state = {}, onAddAccount, onRestore, doc = globalThis.document } = options;
  containerCleanups.get(container)?.();
  container.replaceChildren();
  const popoverCtrl = createPopoverController(doc);
  containerCleanups.set(container, () => popoverCtrl.dispose());
  const bar = node('div', '', 'qp-accounts-bar', doc);
  bar.append(
    createButton(doc, { text: t('accounts.addBtn'), className: 'qp-btn qp-btn-primary qp-add-btn', action: 'add-account', onClick: () => onAddAccount?.() }),
    node('p', t('accounts.priorityHint'), 'qp-hint qp-muted', doc),
  );
  container.append(bar);
  const accounts = Array.isArray(state?.accounts) ? state.accounts : (Array.isArray(state?.rows) ? state.rows : []);
  const hidden = Array.isArray(state?.hidden) ? state.hidden : [];
  if (accounts.length === 0 && hidden.length === 0) {
    container.append(node('p', t('accounts.empty'), 'qp-muted qp-empty-inline', doc));
    return container;
  }
  const inFlight = new Set();
  const dragState = { sourceId: null };
  const list = node('ul', '', 'qp-accounts-list', doc);
  for (let i = 0; i < accounts.length; i += 1) {
    list.append(buildAccountRow({ acc: accounts[i], index: i, total: accounts.length, t, inFlight, dragState, popoverCtrl, callbacks: options, doc }));
  }
  for (const hiddenId of typeof onRestore === 'function' ? hidden : []) {
    const item = node('li', '', 'qp-card qp-hidden-row', doc);
    item.append(
      node('span', String(hiddenId), 'qp-muted', doc),
      createButton(doc, { text: t('accounts.restore'), className: 'qp-btn qp-btn-secondary', action: 'restore-account', onClick: () => onRestore(hiddenId) }),
    );
    list.append(item);
  }
  container.append(list);
  return container;
}

export function openSafeDeleteDialog({ dialog, t, accountName = '', isLastEnabled = false, onConfirm, onCancel, doc = globalThis.document }) {
  dialog.replaceChildren();
  dialog.className = 'qp-dialog qp-delete-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'qp-delete-title');
  dialog.setAttribute('aria-describedby', 'qp-delete-body');
  const dismiss = bindDialogDismiss(dialog, onCancel);
  const title = node('h2', t('deleteModal.title', { name: accountName }), 'qp-dialog-title', doc);
  title.id = 'qp-delete-title';
  const body = node('p', t('deleteModal.body'), 'qp-dialog-body', doc);
  body.id = 'qp-delete-body';
  dialog.append(title, body);
  if (isLastEnabled) {
    const warn = node('p', t('deleteModal.lastWarning'), 'qp-callout qp-callout-warn', doc);
    warn.dataset.lastWarning = 'true';
    dialog.append(warn);
  }
  const cancelBtn = createButton(doc, { text: t('deleteModal.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel-delete', onClick: () => dismiss(true) });
  const confirmBtn = createButton(doc, {
    text: t('deleteModal.confirm'), className: 'qp-btn qp-btn-danger', action: 'confirm-delete',
    onClick: () => !confirmBtn.disabled && Promise.resolve(runWithBusyLock(confirmBtn, () => onConfirm?.())).finally(() => dismiss(false)),
  });
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(cancelBtn, confirmBtn);
  dialog.append(actions);
  openDialogElement(dialog);
  cancelBtn.focus?.();
  return dialog;
}
