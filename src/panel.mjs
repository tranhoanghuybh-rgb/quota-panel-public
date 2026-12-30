const lbl = () => window.__qpStaticLabels || {};
const coffeeOpen = document.querySelector('#coffee-open');
const coffeeDialog = document.querySelector('#coffee-dialog');
const coffeeStatus = document.querySelector('#coffee-status');
window.__qpCoffeeTrigger = null;
coffeeOpen.addEventListener('click', () => {
  window.__qpCoffeeTrigger = coffeeOpen;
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
  const trigger = window.__qpCoffeeTrigger;
  window.__qpCoffeeTrigger = null;
  ((trigger && trigger.isConnected !== false ? trigger : null) || document.querySelector('#qp-coffee-btn') || coffeeOpen)?.focus?.();
});
document.querySelector('#coffee-copy').addEventListener('click', async () => {
  let copied = false;
  try {
    await navigator.clipboard.writeText('VQRQAOVKZ1464');
    copied = true;
  } catch {
    const input = document.createElement('textarea');
    input.value = 'VQRQAOVKZ1464';
    input.setAttribute('readonly', '');
    coffeeDialog.append(input);
    input.select();
    try { copied = document.execCommand('copy'); } catch { /* Report failure below. */ }
    input.remove();
    document.querySelector('#coffee-copy').focus();
  }
  coffeeStatus.textContent = copied ? (lbl().copied || 'Đã sao chép ✓') : (lbl().copyFailed || 'Không thể sao chép. Vui lòng sao chép STK thủ công.');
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
      button.textContent = lbl().installing || 'Đang cài…';
      status.textContent = lbl().installing || 'Đang cài…';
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
        status.textContent = counts && counts.installed > 0
          ? (lbl().installedCounts || 'Đã cài {installed} tệp, sao lưu {backedUp} tệp.').replace('{installed}', counts.installed).replace('{backedUp}', counts.backedUp)
          : (lbl().ready || 'Bộ điều phối worker đã sẵn sàng.');
        steps.hidden = false;
        if (button.dataset) button.dataset.state = 'install';
        button.textContent = lbl().installBtn || 'Cài đặt';
        host.postMessage({ type: 'bridgeStatus' });
        host.postMessage({ type: 'ready' });
      } else {
        status.textContent = data.reason === 'cancelled'
          ? (lbl().cancelled || 'Đã hủy cài đặt.')
          : (lbl().failed || 'Cài đặt không thành công. Vui lòng thử lại.');
        if (button.dataset) button.dataset.state = 'retry';
        button.textContent = lbl().retryBtn || 'Thử lại';
      }
    });
    host.postMessage({ type: 'bridgeStatus' });
    return host;
  };
}

const accounts = document.querySelector('#accounts');
import { createTranslator, detectIncognitoShortcut } from './i18n/index.mjs';
import { duplicatePoolTemplate, getProviderPreset } from './providers/catalog.mjs';
import { renderHeader, renderTabPanel } from './panel/tabs.mjs';
import { initCoffeeChannelControls, setCoffeeChannel, syncStaticDomLocale } from './panel/static-i18n.mjs';
import { bindDialogDismiss, openDialogElement, renderQuickGuideDialog } from './panel/onboarding.mjs';
import { renderQuotaTab } from './panel/quota-tab.mjs';
import { openSafeDeleteDialog, renderAccountsTab } from './panel/accounts-tab.mjs';
import { renderAddAccountPicker } from './panel/add-account-modal.mjs';
import { renderApiForm } from './panel/api-form.mjs';
import { renderSettingsTab } from './panel/settings-tab.mjs';
import {
  buildPanelViewModel, buildSettingsTabProps, createRawRuleController, isApiEngineAccount,
  isNativeManagedAccount, openDisclaimerDialog, openRenameDialog, openSimpleConfirmDialog,
} from './panel/view-model.mjs';

const els = {
  header: document.querySelector('#qp-header'), tabContent: document.querySelector('#qp-tab-content'),
  modalDialog: document.querySelector('#qp-modal-dialog'), guideDialog: document.querySelector('#qp-guide-dialog'),
  confirmDialog: document.querySelector('#qp-confirm-dialog'), loginMessage: document.querySelector('#login-message'),
  staleMessage: document.querySelector('#stale-message'), state: document.querySelector('#state'),
  add: document.querySelector('#add'),
};

const ui = {
  activeTab: 'quota', localePreference: 'auto',
  hostLocale: (typeof navigator !== 'undefined' && navigator.language) || 'en',
  shortcut: detectIncognitoShortcut(), loading: true, snapshot: null, quota: null, aliases: {},
  expandedCards: new Set(), missingTools: [], toolsBannerDismissed: false, rule: null, ruleCustomized: false, pingResults: null,
  phase2: { thresholds: null, release: null }, settingsStatus: '', showReadyBanner: false,
  lastReceived: null, latestSequence: 0, ackSequence: 0, ruleRequested: false,
  triggerAddAccount: null, request: null, extra: {},
};

const getTranslator = () => createTranslator({ preference: ui.localePreference, hostLocale: ui.hostLocale });
initCoffeeChannelControls(document);
const openCoffeeDialog = (trigger, channel) => { window.__qpCoffeeTrigger = trigger || null; setCoffeeChannel(document, channel || (getTranslator().locale === 'en' ? 'intl' : 'vn')); coffeeDialog?.showModal?.(); };
const askInstallMissingTools = (tools = ui.missingTools) => ui.extra.copyAgentPrompt?.('install_cli', Array.isArray(tools) ? tools : ui.missingTools);
const sameThresholds = (a, b) => a === b || (Boolean(a && b) && a.enabled === b.enabled && a.lowQuotaPercent === b.lowQuotaPercent && a.lowBalanceUsd === b.lowBalanceUsd);

function updateStale() {
  if (!els.staleMessage) return;
  const stale = ui.lastReceived != null && Date.now() - ui.lastReceived > 150_000;
  const msg = stale ? getTranslator().t('panel.stale') : '';
  if (els.staleMessage.textContent !== msg) els.staleMessage.textContent = msg;
}

const openQuickGuide = () => { if (els.guideDialog) renderQuickGuideDialog({ dialog: els.guideDialog, t: getTranslator().t, shortcut: ui.shortcut }); };
const openDisclaimer = () => { if (els.guideDialog) openDisclaimerDialog({ dialog: els.guideDialog, t: getTranslator().t }); };

function openApiModal(preset, initialPool = null, create = !initialPool) {
  if (!els.modalDialog) return;
  const { t } = getTranslator();
  let wipeForm = null;
  const dismiss = bindDialogDismiss(els.modalDialog, () => { wipeForm?.(); els.modalDialog.replaceChildren(); });
  const form = renderApiForm({
    container: els.modalDialog, t, create,
    preset: preset || getProviderPreset(initialPool?.provider) || getProviderPreset('custom'),
    initialPool, hasSavedKey: Boolean(initialPool?.hasSavedKey),
    onBack: create ? () => openAddModal() : undefined,
    onTestConnection: payload => ui.extra.probeApiModels?.(payload) ?? { ok: false },
    onSave: async data => {
      const res = await ui.extra.saveApiWithSecret?.({ revision: ui.snapshot?.revision ?? null, pool: data, apiKey: data.apiKey, create });
      if (res?.ok !== false) dismiss(true);
      return res;
    },
    onCancel: () => dismiss(true),
  });
  wipeForm = form.wipeKey;
  openDialogElement(els.modalDialog);
}

function openAddModal() {
  if (!els.modalDialog) return;
  const { t } = getTranslator();
  const dismiss = bindDialogDismiss(els.modalDialog, () => els.modalDialog.replaceChildren());
  renderAddAccountPicker({
    container: els.modalDialog, t, shortcut: ui.shortcut,
    missingTools: ui.missingTools, onInstallTools: askInstallMissingTools,
    onChoosePlan: async item => {
      dismiss(true);
      if (item?.id === 'claude' || item?.id === 'gemini') {
        const res = await ui.extra.addNativeCliAccount?.(item.id);
        if (els.loginMessage && res?.message) els.loginMessage.textContent = res.message;
        return;
      }
      void ui.triggerAddAccount?.();
    },
    onChooseApi: preset => openApiModal(preset, null, true),
    onCancel: () => dismiss(true),
  });
  openDialogElement(els.modalDialog);
}

function reportActionFailure(res, isRule = false, { autoReloadRule = true } = {}) {
  if (!res || ['ok', 'cancelled', 'superseded'].includes(res.status)) return;
  const { t } = getTranslator();
  const isConflict = res.status === 'conflict';
  if (els.loginMessage) els.loginMessage.textContent = isConflict ? t('error.conflict') : (res.message || t('error.unknown'));
  if (isConflict) { if (isRule) { if (autoReloadRule) void loadRuleState(); } else ui.extra.requestRefresh?.(); }
  renderAll();
}

function applyRegistryResult(res) {
  if (res?.status === 'ok' && res.result) {
    ui.ackSequence = res.sequence ?? ui.ackSequence;
    ui.snapshot = res.result;
    if (els.loginMessage) els.loginMessage.textContent = '';
    renderAll();
    return;
  }
  reportActionFailure(res, false);
}

async function reorderAccount(sourceId, targetIndex) {
  if (!ui.snapshot?.canWrite || !ui.request) return;
  const rowIds = new Set((ui.snapshot.rows || []).map(r => r.id));
  if (!rowIds.has(sourceId)) return;
  const vm = buildPanelViewModel(ui);
  const visibleIds = vm.accounts.map(a => a.id);
  const from = visibleIds.indexOf(sourceId);
  if (from < 0 || targetIndex < 0 || targetIndex >= visibleIds.length || from === targetIndex) return;
  visibleIds.splice(from, 1);
  visibleIds.splice(targetIndex, 0, sourceId);
  const kept = visibleIds.filter(id => rowIds.has(id));
  const rest = [...(ui.snapshot.order || []), ...rowIds].filter((id, i, arr) => rowIds.has(id) && !kept.includes(id) && arr.indexOf(id) === i);
  const res = await ui.request('savePriority', ui.snapshot.revision, { order: [...kept, ...rest] });
  applyRegistryResult(res);
}

async function toggleAccountEnabled(acc, nextEnabled) {
  if (!ui.snapshot?.canWrite || !ui.request) return;
  const native = isNativeManagedAccount(acc);
  const res = native
    ? await ui.request(nextEnabled ? 'restoreCard' : 'deletePool', ui.snapshot.revision, { id: acc.id })
    : await ui.request('savePool', ui.snapshot.revision, { pool: { id: acc.id, enabled: nextEnabled }, create: false });
  applyRegistryResult(res);
}

function handleAccountFixOrEdit(acc) {
  if (isApiEngineAccount(acc)) { openApiModal(getProviderPreset(acc.provider), acc, false); return; }
  if (acc.pool === 'cline' || acc.id === 'cline') {
    const req = ui.request?.('configureCline', ui.snapshot?.revision, { id: acc.id });
    return req ? Promise.resolve(req).then(res => { applyRegistryResult(res); return res; }) : undefined;
  }
  if (acc.pool === 'codex' || acc.engine === 'codex') return ui.triggerAddAccount?.();
  if (acc.engine === 'claude' || acc.engine === 'gemini') {
    const req = ui.extra.addNativeCliAccount?.(acc.engine, acc.id);
    return req ? Promise.resolve(req).then(res => { if (els.loginMessage && res?.message) els.loginMessage.textContent = res.message; return res; }) : undefined;
  }
  openApiModal(getProviderPreset(acc.provider), acc, false);
}

async function runPurgeNative(id) {
  const res = await ui.extra.purgeNativeProfile?.(id);
  if (res?.message && els.loginMessage) els.loginMessage.textContent = res.message;
  return res;
}

function confirmPurgeNative(id, displayName, t) {
  const base = t('accounts.purgeBody', { name: displayName });
  const bodyText = (id === 'codex1' || id === 'claude1') ? `${base} ${t('accounts.purgePrimaryNote')}` : base;
  return new Promise(resolve => openSimpleConfirmDialog({
    dialog: els.confirmDialog, t, titleText: t('accounts.purgeTitle', { name: displayName }),
    bodyText, confirmText: t('accounts.purgeBtn'), danger: true,
    onConfirm: async () => resolve(await runPurgeNative(id)), onCancel: () => resolve({ ok: false }),
  }));
}

function confirmDialogAction(t, titleKey, bodyKey, action, danger = false) {
  return new Promise(resolve => openSimpleConfirmDialog({
    dialog: els.confirmDialog, t, titleText: t(titleKey), bodyText: t(bodyKey),
    confirmText: t('common.confirm'), danger,
    onConfirm: async () => resolve(await action?.()),
    onCancel: () => resolve({ ok: false }),
  }));
}

function renderActiveTab(panel, vm, t, locale) {
  const enabledCount = vm.enabledCount;
  if (ui.activeTab === 'quota') {
    renderQuotaTab({
      container: panel, t, shortcut: ui.shortcut, expandedIds: ui.expandedCards,
      state: {
        loading: ui.loading, locale, runMode: vm.runMode, antigravity: vm.antigravity,
        accounts: vm.accounts, dailyCost: vm.dailyCost, showReadyBanner: ui.showReadyBanner,
        lowBalanceUsd: ui.phase2.thresholds?.lowBalanceUsd,
      },
      onToggleExpand: id => { if (ui.expandedCards.has(id)) ui.expandedCards.delete(id); else ui.expandedCards.add(id); renderAll(); },
      onAddAccount: openAddModal, onOpenGuide: openQuickGuide,
      onInstallTools: askInstallMissingTools, onFixAccount: handleAccountFixOrEdit,
      onDismissReady: () => { ui.showReadyBanner = false; ui.extra.dismissReadyBanner?.(); },
    });
    return;
  }
  if (ui.activeTab === 'accounts') {
    return renderAccountsTab({
      container: panel, t, shortcut: ui.shortcut, onInstallTools: askInstallMissingTools,
      onDismissToolsBanner: () => { ui.toolsBannerDismissed = true; ui.extra.dismissToolsBanner?.(); renderAll(); },
      state: {
        accounts: vm.accounts, hidden: vm.hidden, missingTools: ui.missingTools,
        toolsBannerDismissed: ui.toolsBannerDismissed, readOnly: ui.snapshot?.canWrite === false || !ui.request, aliases: ui.aliases,
      },
      onAddAccount: openAddModal, onReorder: reorderAccount, onToggleEnabled: toggleAccountEnabled,
      onRename: acc => openRenameDialog({ dialog: els.modalDialog, t, currentName: acc.displayName, onSave: alias => ui.extra.setAlias?.(acc.id, alias) }),
      onEdit: handleAccountFixOrEdit,
      onDuplicate: acc => {
        if (isNativeManagedAccount(acc)) return;
        const ids = (ui.snapshot?.rows || []).map(r => r.id);
        const tpl = duplicatePoolTemplate(acc, ids, { copySuffix: t('accounts.copySuffix') });
        openApiModal(getProviderPreset(tpl.provider), tpl, true);
      },
      onDelete: acc => {
        const canPurge = /^(?:codex|claude|gemini)[1-9]\d*$/.test(String(acc.id || ''));
        return openSafeDeleteDialog({
          dialog: els.confirmDialog, t, accountId: acc.id, accountName: acc.displayName,
          isLastEnabled: acc.enabled !== false && enabledCount <= 1,
          canPurge, isPrimaryNative: acc.id === 'codex1' || acc.id === 'claude1',
          onConfirm: async () => applyRegistryResult(await ui.request?.('deletePool', ui.snapshot?.revision, { id: acc.id })),
          onPurge: canPurge ? () => runPurgeNative(acc.id) : null,
        });
      },
      onRestore: async id => applyRegistryResult(await ui.request?.('restoreCard', ui.snapshot?.revision, { id })),
      onPurge: (id, name) => confirmPurgeNative(id, name, t),
    });
  }
  const settingsProps = buildSettingsTabProps({ ui, locale, t, renderAll, openQuickGuide, openDisclaimer, confirmDialogAction, rawRule, coffeeDialog });
  settingsProps.handlers.onOpenSupport = ({ mode } = {}) => openCoffeeDialog(document.querySelector('[data-action="support"]'), mode === 'international' ? 'intl' : 'vn');
  renderSettingsTab({ container: panel, t, ...settingsProps });
}

const rawRule = createRawRuleController({
  getRule: () => ui.rule,
  setRule: next => { ui.rule = next; ui.ruleCustomized = true; },
  getTranslator, loadRuleState,
  requestRuleSave: (rev, text) => ui.request?.('saveRule', rev, { text }),
  onFailure: res => reportActionFailure(res, true, { autoReloadRule: false }),
  onSaved: () => renderAll(),
});

function shouldPreserveTab(preserveTab) {
  if (!preserveTab || !els.tabContent?.children?.length) return false;
  if (ui.activeTab === 'settings') return true;
  return ui.activeTab === 'accounts' && Boolean(document.querySelector('.qp-popover, .qp-drop-target, .qp-hidden-group[open]'));
}

function renderAll({ preserveTab = false } = {}) {
  if (!els.header || !els.tabContent) return;
  const { t, locale } = getTranslator();
  document.documentElement.lang = locale;
  syncStaticDomLocale(document, t, window);
  updateStale();
  const vm = buildPanelViewModel(ui);
  const canToggle = Boolean(ui.rule && ['enabled', 'disabled'].includes(ui.rule.state));
  renderHeader({
    container: els.header, t, locale, activeTab: ui.activeTab,
    orchestratorOn: ui.rule?.state === 'enabled',
    enabledCount: vm.enabledCount,
    busy: !canToggle,
    hasUpdate: Boolean(ui.phase2.release?.hasUpdate),
    onToggleOrch: async nextOn => {
      if (!ui.rule || !ui.request) return;
      const res = await ui.request('setRuleEnabled', ui.rule.revision, { enabled: nextOn });
      if (res?.status === 'ok' && res.result) {
        ui.rule = res.result;
        if (els.loginMessage) els.loginMessage.textContent = '';
        renderAll({ preserveTab: true });
        return;
      }
      reportActionFailure(res, true);
    },
    onOpenCoffee: () => openCoffeeDialog(document.querySelector('#qp-coffee-btn')),
    onOpenGuide: openQuickGuide,
    onToggleLocale: next => {
      if (els.loginMessage) els.loginMessage.textContent = '';
      ui.settingsStatus = '';
      ui.localePreference = next; ui.extra.setLocale?.(next); renderAll();
    },
    onSelectTab: tab => {
      if (els.loginMessage) els.loginMessage.textContent = '';
      if (tab !== 'settings') ui.settingsStatus = '';
      ui.activeTab = tab; renderAll();
    },
  });
  if (shouldPreserveTab(preserveTab)) return;
  renderTabPanel({
    container: els.tabContent, activeTab: ui.activeTab,
    renderers: { [ui.activeTab]: panel => renderActiveTab(panel, vm, t, locale) },
  });
}

async function loadRuleState() {
  if (!ui.request) return;
  const res = await ui.request('readRule', null, {});
  if (res?.status === 'ok') { ui.rule = res.result; renderAll({ preserveTab: true }); }
}

export function showQuota(data, { deferRender = false } = {}) {
  ui.lastReceived = Date.now();
  ui.loading = false;
  ui.quota = data ?? { accounts: null };
  updateStale();
  accounts?.setAttribute('aria-busy', 'false');
  if (els.state) {
    const hasRows = Array.isArray(data?.accounts);
    els.state.classList.remove('loading');
    els.state.hidden = true;
    if (!hasRows && !ui.snapshot) {
      els.state.textContent = getTranslator().t('error.unknown');
      els.state.hidden = false;
    }
  }
  if (!deferRender) renderAll({ preserveTab: true });
}

export function setupPanel(addAccount, pendingMessage, errorMessage) {
  let disposed = false;
  let loginBusy = false;
  const resolveMsg = (msg, key) => (typeof msg === 'function' ? msg(getTranslator().t) : (msg || getTranslator().t(key)));
  const onAdd = async () => {
    if (loginBusy) return;
    loginBusy = true;
    if (els.add) els.add.disabled = true;
    if (els.loginMessage) els.loginMessage.textContent = resolveMsg(pendingMessage, 'panel.openingTerminal');
    try {
      const msg = await addAccount();
      if (!disposed && els.loginMessage) els.loginMessage.textContent = msg || '';
    } catch {
      if (!disposed && els.loginMessage) els.loginMessage.textContent = resolveMsg(errorMessage, 'panel.terminalOpenFailed');
    } finally {
      loginBusy = false;
      if (!disposed && els.add) els.add.disabled = els.add.hidden;
    }
  };
  ui.triggerAddAccount = onAdd;
  els.add?.addEventListener('click', onAdd);
  renderAll();
  const staleTimer = setInterval(updateStale, 15_000);
  const cleanup = () => {
    disposed = true;
    clearInterval(staleTimer);
    els.add?.removeEventListener('click', onAdd);
    window.removeEventListener('pagehide', cleanup);
    ui.lastReceived = null;
  };
  window.addEventListener('pagehide', cleanup);
  return cleanup;
}

export function setupManagement(request, extra = {}) {
  ui.request = request;
  ui.extra = extra;
  if (typeof extra?.openSupportUrl === 'function') initCoffeeChannelControls(document, { onOpenKofi: () => extra.openSupportUrl() });
  rawRule.bind();
  window.addEventListener('bridge-installed', () => void loadRuleState());
  renderAll();
  return {
    update(nextSnapshot, nextQuota, sequence = 0) {
      if (sequence < Math.max(ui.ackSequence, ui.latestSequence)) return;
      ui.latestSequence = sequence;
      ui.loading = false;
      ui.snapshot = nextSnapshot;
      ui.quota = nextQuota;
      const canOrch = nextSnapshot?.canToggleRule === true || nextSnapshot?.canOrchestrate !== false;
      if (canOrch && !ui.ruleRequested) { ui.ruleRequested = true; void loadRuleState(); }
      renderAll({ preserveTab: true });
    },
    setLocaleState({ preference, locale, shortcut } = {}) {
      if (preference) ui.localePreference = preference;
      if (locale) ui.hostLocale = locale;
      if (shortcut) ui.shortcut = shortcut;
      renderAll();
    },
    setAliases(next) {
      ui.aliases = next && typeof next === 'object' ? next : {};
      renderAll({ preserveTab: true });
    },
    setMissingTools(tools, dismissed = false) {
      ui.missingTools = Array.isArray(tools) ? tools : [];
      ui.toolsBannerDismissed = Boolean(dismissed);
      if (ui.activeTab === 'accounts') renderAll({ preserveTab: true });
    },
    setPingResults(results, { silent = false } = {}) {
      ui.pingResults = Array.isArray(results) ? results : [];
      if (!silent && ui.activeTab === 'settings') renderAll();
    },
    setPhase2State({ thresholds, release } = {}, { silent = false } = {}) {
      const prev = ui.phase2.thresholds;
      const next = thresholds ?? prev;
      const thresholdsChanged = !sameThresholds(prev, next);
      ui.phase2 = { thresholds: next, release: release ?? ui.phase2.release };
      renderAll({ preserveTab: silent || !(ui.activeTab === 'settings' && thresholdsChanged) });
    },
    setReadyBanner(show) {
      ui.showReadyBanner = Boolean(show);
      if (ui.activeTab === 'quota') renderAll();
    },
    setRuleUpdated({ rule, ruleCustomized } = {}) {
      if (rule) ui.rule = rule;
      if (typeof ruleCustomized === 'boolean') ui.ruleCustomized = ruleCustomized;
      renderAll();
    },
    showNotice({ message } = {}) {
      if (message && els.loginMessage) els.loginMessage.textContent = message;
    },
  };
}
