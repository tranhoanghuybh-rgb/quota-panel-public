import { classifyWorkspaceState } from '../first-run.mjs';
import { node } from './formatters.mjs';
import { bindDialogDismiss, createButton, openDialogElement } from './onboarding.mjs';

const PLAN_POOLS = new Set(['codex', 'claude', 'gemini-cli']);
const STRIP_CTRL_RE = /[\p{Cc}\p{Cf}]/gu;

function resolveDisplayName(cardId, fallbackName, aliases) {
  const raw = aliases && typeof aliases === 'object' && Object.hasOwn(aliases, cardId) ? aliases[cardId] : null;
  const cleaned = typeof raw === 'string' ? raw.replace(STRIP_CTRL_RE, '').replace(/\s+/gu, ' ').trim() : '';
  if (cleaned) return cleaned.slice(0, 48);
  if (typeof fallbackName === 'string' && fallbackName.trim()) return fallbackName.trim();
  return typeof cardId === 'string' ? cardId : '';
}

function findRuntime(row, accounts) {
  const target = String(row.id || '').toLowerCase();
  return (accounts || []).find(a => {
    const aId = String(a?.id || '').toLowerCase();
    const eng = String(a?.engine || '').toLowerCase();
    return aId === target || eng === target || (target === 'codex' && String(a?.pool || '').toLowerCase() === 'codex');
  }) ?? null;
}

function resolveCooldownSeconds(runtime) {
  if (!runtime || !Array.isArray(runtime.quota)) return 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const resets = runtime.quota
    .filter(w => Number.isFinite(w?.resetsAt) && w.resetsAt > nowSec && (runtime.status === 'COOLDOWN' || w.usedPercent >= 100))
    .map(w => w.resetsAt - nowSec);
  return resets.length ? Math.min(...resets) : 0;
}

function deriveError(row, runtime, balance, credStates) {
  if (runtime?.error) return runtime.error;
  const isNative = PLAN_POOLS.has(String(row.pool || row.engine || '').toLowerCase()) || row.pool === 'cline';
  if (!isNative && credStates?.[row.id] === false) return { code: 'AUTH' };
  if (balance?.state === 'auth') return { code: 'AUTH' };
  if (balance?.state === 'invalid' && balance?.reason === 'payment') return { code: 'PAYMENT' };
  return null;
}

function deriveDailyCost(quota) {
  if (quota?.dailyCost?.hasUsage) return quota.dailyCost;
  const today = quota?.cline?.usage?.today;
  if (!today) return null;
  const totalTokens = (Number(today.inputTokens) || 0)
    + (Number(today.outputTokens) || 0)
    + (Number(today.cacheReadTokens) || 0)
    + (Number(today.cacheWriteTokens) || 0);
  const totalUsd = Number.isFinite(today.estimatedUsd) ? today.estimatedUsd : 0;
  if (totalTokens <= 0 && totalUsd <= 0) return null;
  return {
    hasUsage: true,
    totalUsd,
    totalTokens,
    pricedEntries: Number.isFinite(today.estimatedUsd) ? 1 : 0,
    unpricedEntries: today.unpriced ? 1 : 0,
  };
}

function enrichRow(row, quota, aliases) {
  const runtime = findRuntime(row, quota?.accounts);
  const balance = quota?.balancesById?.[row.id] ?? null;
  const displayName = resolveDisplayName(row.id, row.name ?? runtime?.name ?? row.id, aliases);
  const cooldownSeconds = resolveCooldownSeconds(runtime);
  const status = runtime?.status ?? row.status ?? (row.enabled === false ? 'PAUSED' : 'READY');
  const error = deriveError(row, runtime, balance, quota?.credentialStates);
  return {
    ...row,
    displayName,
    alias: aliases?.[row.id] ?? null,
    status,
    load: Number(runtime?.load) || 0,
    capacity: Number(runtime?.capacity) || Number(row.max_parallel) || 1,
    quota: runtime?.quota ?? [],
    balance,
    hasSavedKey: quota?.credentialStates?.[row.id] === true,
    cooldownSeconds,
    resting: status === 'COOLDOWN' || cooldownSeconds > 0,
    error,
  };
}

export function buildPanelViewModel({ snapshot, quota, aliases = {} }) {
  const antigravity = quota?.antigravity ?? [];
  const dailyCost = deriveDailyCost(quota);
  if (!snapshot) {
    const rawAccounts = Array.isArray(quota?.accounts) ? quota.accounts : [];
    const accounts = rawAccounts.map(acc => enrichRow({
      id: acc.id || acc.engine || 'account',
      name: acc.name || acc.id || acc.engine || 'Account',
      pool: acc.pool || acc.engine,
      engine: acc.engine,
      enabled: acc.enabled !== false,
      max_parallel: acc.capacity || 1,
    }, quota, aliases));
    return {
      runMode: accounts.length === 0 ? 'first_run_clean' : 'configured',
      accounts,
      enabledCount: accounts.filter(a => a.enabled !== false).length,
      hidden: [],
      antigravity,
      dailyCost,
    };
  }
  const ws = classifyWorkspaceState({ snapshot, quota });
  const order = Array.isArray(snapshot.order) ? snapshot.order : [];
  const rank = new Map(order.map((id, idx) => [id, idx]));
  const ordered = ws.visibleRows.slice().sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  const accounts = ordered.map(row => enrichRow(row, quota, aliases));
  return {
    runMode: ws.mode,
    accounts,
    enabledCount: accounts.filter(a => a.enabled !== false).length,
    hidden: Array.isArray(snapshot.hidden) ? snapshot.hidden : [],
    antigravity,
    dailyCost,
  };
}

export function openRenameDialog({ dialog, t, currentName = '', onSave, onCancel, doc = globalThis.document }) {
  dialog.replaceChildren();
  dialog.className = 'qp-dialog qp-rename-dialog';
  dialog.setAttribute('aria-labelledby', 'qp-rename-title');
  const dismiss = bindDialogDismiss(dialog, onCancel);
  const title = node('h2', t('accounts.rename'), 'qp-dialog-title', doc);
  title.id = 'qp-rename-title';
  const form = node('form', '', 'qp-api-form', doc);
  const input = node('input', '', 'qp-input', doc);
  input.type = 'text';
  input.maxLength = 48;
  input.value = currentName;
  input.placeholder = t('accounts.renamePrompt');
  input.setAttribute('aria-label', t('accounts.renamePrompt'));
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(
    createButton(doc, { text: t('common.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel-rename', onClick: () => dismiss(true) }),
    createButton(doc, { text: t('common.save'), className: 'qp-btn qp-btn-primary', action: 'save-rename', type: 'submit' }),
  );
  form.addEventListener('submit', async e => {
    e.preventDefault();
    await onSave?.(input.value.trim());
    dismiss(false);
  });
  form.append(title, input, actions);
  dialog.append(form);
  openDialogElement(dialog);
  input.focus?.();
  return dialog;
}

export function openSimpleConfirmDialog({ dialog, t, titleText, bodyText, confirmText, danger = false, onConfirm, onCancel, doc = globalThis.document }) {
  dialog.replaceChildren();
  dialog.className = 'qp-dialog qp-confirm-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'qp-confirm-title');
  const dismiss = bindDialogDismiss(dialog, onCancel);
  const title = node('h2', titleText, 'qp-dialog-title', doc);
  title.id = 'qp-confirm-title';
  const cancelBtn = createButton(doc, {
    text: t('common.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel-confirm', onClick: () => dismiss(true),
  });
  const okBtn = createButton(doc, {
    text: confirmText || t('common.confirm'),
    className: danger ? 'qp-btn qp-btn-danger' : 'qp-btn qp-btn-primary',
    action: 'accept-confirm',
    onClick: async () => {
      await onConfirm?.();
      dismiss(false);
    },
  });
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(cancelBtn, okBtn);
  dialog.append(title, node('p', bodyText, 'qp-dialog-body', doc), actions);
  openDialogElement(dialog);
  cancelBtn.focus?.();
  return dialog;
}

function closeRawRule(els) {
  if (els.ruleForm) els.ruleForm.hidden = true;
  if (els.ruleReload) els.ruleReload.hidden = true;
  if (els.ruleDetails) {
    els.ruleDetails.open = false;
    els.ruleDetails.hidden = true;
  }
}

async function openRawRule(els, { getRule, getTranslator, loadRuleState }) {
  if (!els.ruleForm || !els.ruleText) return;
  if (!getRule()) await loadRuleState();
  const { t } = getTranslator();
  if (els.ruleSave) els.ruleSave.textContent = t('common.save');
  if (els.ruleCancel) els.ruleCancel.textContent = t('common.cancel');
  if (els.ruleDetails) {
    els.ruleDetails.hidden = false;
    els.ruleDetails.open = true;
  }
  els.ruleText.value = getRule()?.text ?? '';
  els.ruleForm.hidden = false;
  els.ruleText.focus();
}

function queryRuleEls(doc) {
  return {
    ruleDetails: doc?.querySelector('.rule-details'),
    ruleForm: doc?.querySelector('#rule-form'),
    ruleText: doc?.querySelector('#rule-text'),
    ruleSave: doc?.querySelector('#rule-save'),
    ruleCancel: doc?.querySelector('#rule-cancel'),
    ruleReload: doc?.querySelector('#rule-reload'),
  };
}

export function createRawRuleController(opts) {
  const els = opts.els ?? queryRuleEls(opts.doc ?? globalThis.document);
  const { getRule, setRule, loadRuleState, requestRuleSave, onFailure, onSaved } = opts;
  const close = () => closeRawRule(els);
  const open = () => openRawRule(els, opts);
  const bind = () => {
    els.ruleCancel?.addEventListener('click', close);
    els.ruleForm?.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });
    els.ruleReload?.addEventListener('click', async () => {
      await loadRuleState();
      if (els.ruleText) els.ruleText.value = getRule()?.text ?? '';
      if (els.ruleReload) els.ruleReload.hidden = true;
    });
    els.ruleForm?.addEventListener('submit', async e => {
      e.preventDefault();
      const rule = getRule();
      if (!rule) return;
      const res = await requestRuleSave(rule.revision, els.ruleText.value);
      if (res?.status === 'conflict' && els.ruleReload) {
        els.ruleReload.hidden = false;
        onFailure(res);
        return;
      }
      if (res?.status === 'ok') {
        setRule(res.result);
        close();
        onSaved();
        return;
      }
      onFailure(res);
    });
  };
  return { open, close, bind };
}
