import { node } from './formatters.mjs';
import {
  bindDialogDismiss, createButton, openDialogElement, resetDialogAttrs, runWithBusyLock,
} from './onboarding.mjs';

export function openRenameDialog({ dialog, t, currentName = '', onSave, onCancel, doc = globalThis.document }) {
  dialog.replaceChildren();
  resetDialogAttrs(dialog);
  dialog.className = 'qp-dialog qp-rename-dialog';
  dialog.setAttribute('aria-labelledby', 'qp-rename-title');
  dialog.setAttribute('aria-describedby', 'qp-rename-hint');
  const dismiss = bindDialogDismiss(dialog, onCancel);
  const title = node('h2', t('accounts.rename'), 'qp-dialog-title', doc);
  title.id = 'qp-rename-title';
  const form = node('form', '', 'qp-api-form', doc);
  const label = node('label', t('accounts.renamePrompt'), 'qp-label', doc);
  label.setAttribute('for', 'qp-rename-input');
  const input = node('input', '', 'qp-input', doc);
  input.id = 'qp-rename-input';
  input.type = 'text';
  input.maxLength = 48;
  input.value = currentName;
  input.placeholder = t('accounts.renamePrompt');
  input.setAttribute('aria-label', t('accounts.renamePrompt'));
  const hint = node('p', t('accounts.renameHint'), 'qp-hint qp-muted', doc);
  hint.id = 'qp-rename-hint';
  const cancelBtn = createButton(doc, { text: t('common.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel-rename', onClick: () => dismiss(true) });
  const saveBtn = createButton(doc, { text: t('common.save'), className: 'qp-btn qp-btn-primary', action: 'save-rename', type: 'submit' });
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(cancelBtn, saveBtn);
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (saveBtn.disabled) return;
    Promise.resolve(runWithBusyLock(saveBtn, () => onSave?.(input.value.trim()))).finally(() => dismiss(false));
  });
  form.append(title, label, input, hint, actions);
  dialog.append(form);
  openDialogElement(dialog);
  input.focus?.();
  return dialog;
}

export function openSimpleConfirmDialog({
  dialog, t, titleText, bodyText, confirmText, danger = false, onConfirm, onCancel, doc = globalThis.document,
}) {
  dialog.replaceChildren();
  resetDialogAttrs(dialog);
  dialog.className = 'qp-dialog qp-confirm-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'qp-confirm-title');
  dialog.setAttribute('aria-describedby', 'qp-confirm-body');
  const dismiss = bindDialogDismiss(dialog, onCancel);
  const title = node('h2', titleText, 'qp-dialog-title', doc);
  title.id = 'qp-confirm-title';
  const body = node('p', bodyText, 'qp-dialog-body', doc);
  body.id = 'qp-confirm-body';
  const cancelBtn = createButton(doc, { text: t('common.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel-confirm', onClick: () => dismiss(true) });
  const okBtn = createButton(doc, {
    text: confirmText || t('common.confirm'), className: danger ? 'qp-btn qp-btn-danger' : 'qp-btn qp-btn-primary', action: 'accept-confirm',
    onClick: () => !okBtn.disabled && Promise.resolve(runWithBusyLock(okBtn, () => onConfirm?.())).finally(() => dismiss(false)),
  });
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(cancelBtn, okBtn);
  dialog.append(title, body, actions);
  openDialogElement(dialog);
  cancelBtn.focus?.();
  return dialog;
}

const DISCLAIMER_ITEMS = ['disclaimer.item1', 'disclaimer.item2', 'disclaimer.item3', 'disclaimer.item4', 'disclaimer.item5'];

export function openDisclaimerDialog({ dialog, t, onClose, doc = globalThis.document }) {
  dialog.replaceChildren();
  resetDialogAttrs(dialog);
  dialog.className = 'qp-dialog qp-disclaimer-dialog';
  dialog.setAttribute('aria-labelledby', 'qp-disclaimer-title');
  const dismiss = bindDialogDismiss(dialog, onClose);
  const head = node('div', '', 'qp-dialog-head', doc);
  const title = node('h2', t('disclaimer.title'), 'qp-dialog-title', doc);
  title.id = 'qp-disclaimer-title';
  const closeText = t('common.close');
  const closeBtn = createButton(doc, {
    text: '×', className: 'qp-icon-btn qp-btn-ghost qp-dialog-close',
    action: 'close-disclaimer', label: closeText, onClick: () => dismiss(true),
  });
  closeBtn.title = closeText;
  closeBtn.setAttribute('title', closeText);
  head.append(title, closeBtn);
  const list = node('ul', '', 'qp-disclaimer-list', doc);
  for (const key of DISCLAIMER_ITEMS) list.append(node('li', t(key), 'qp-disclaimer-item', doc));
  const doneBtn = createButton(doc, {
    text: t('disclaimer.close'), className: 'qp-btn qp-btn-primary',
    action: 'done-disclaimer', onClick: () => dismiss(true),
  });
  const actions = node('div', '', 'qp-dialog-actions', doc);
  actions.append(doneBtn);
  dialog.append(head, list, actions);
  openDialogElement(dialog);
  doneBtn.focus?.();
  return dialog;
}

function setRuleError(els, doc, msg = '') {
  let errEl = els.ruleError ?? els.ruleForm?.querySelector?.('#rule-error') ?? doc?.querySelector?.('#rule-error');
  if (!errEl && els.ruleForm) {
    const d = els.ruleForm.ownerDocument ?? doc ?? globalThis.document;
    if (!d?.createElement) return;
    errEl = node('p', '', 'qp-form-error', d);
    errEl.id = 'rule-error';
    errEl.setAttribute('role', 'alert');
    els.ruleForm.append(errEl);
  }
  if (!errEl) return;
  els.ruleError = errEl;
  errEl.textContent = msg;
  errEl.hidden = !msg;
}

function closeRawRule(els, doc) {
  setRuleError(els, doc, '');
  if (els.ruleForm) els.ruleForm.hidden = true;
  if (els.ruleReload) els.ruleReload.hidden = true;
  if (els.ruleDetails) { els.ruleDetails.open = false; els.ruleDetails.hidden = true; }
}

async function openRawRule(els, doc, { getRule, getTranslator, loadRuleState }) {
  if (!els.ruleForm || !els.ruleText) return;
  setRuleError(els, doc, '');
  if (els.ruleReload) els.ruleReload.hidden = true;
  await loadRuleState?.();
  const { t } = getTranslator();
  if (els.ruleSave) els.ruleSave.textContent = t('common.save');
  if (els.ruleCancel) els.ruleCancel.textContent = t('common.cancel');
  if (els.ruleDetails) { els.ruleDetails.hidden = false; els.ruleDetails.open = true; }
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
    ruleError: doc?.querySelector('#rule-error'),
  };
}

function handleRuleSaveResult(res, { els, doc, getTranslator, setRule, close, onFailure, onSaved }) {
  if (res?.status === 'ok') { setRule(res.result); close(); onSaved(); return; }
  const { t } = getTranslator();
  if (res?.status === 'conflict') {
    if (els.ruleReload) els.ruleReload.hidden = false;
    setRuleError(els, doc, res.message || t('error.conflict'));
    onFailure(res);
    return;
  }
  if (res && !['cancelled', 'superseded'].includes(res.status)) setRuleError(els, doc, res.message || t('error.unknown'));
  onFailure(res);
}

export function createRawRuleController(opts) {
  const doc = opts.doc ?? globalThis.document;
  const els = opts.els ?? queryRuleEls(doc);
  const { getRule, setRule, getTranslator, loadRuleState, requestRuleSave, onFailure, onSaved } = opts;
  const close = () => closeRawRule(els, doc);
  const open = () => openRawRule(els, doc, opts);
  let saving = false;
  const onSubmit = async e => {
    e.preventDefault();
    if (saving) return;
    const rule = getRule();
    if (!rule) return;
    setRuleError(els, doc, '');
    saving = true;
    if (els.ruleSave) { els.ruleSave.disabled = true; els.ruleSave.setAttribute('aria-busy', 'true'); }
    try {
      const res = await requestRuleSave(rule.revision, els.ruleText.value);
      handleRuleSaveResult(res, { els, doc, getTranslator, setRule, close, onFailure, onSaved });
    } catch (err) {
      setRuleError(els, doc, err?.message || getTranslator().t('error.unknown'));
    } finally {
      saving = false;
      if (els.ruleSave) { els.ruleSave.disabled = false; els.ruleSave.removeAttribute('aria-busy'); }
    }
  };
  const bind = () => {
    els.ruleCancel?.addEventListener('click', close);
    els.ruleForm?.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    els.ruleReload?.addEventListener('click', async () => {
      setRuleError(els, doc, '');
      await loadRuleState();
      if (els.ruleText) els.ruleText.value = getRule()?.text ?? '';
      if (els.ruleReload) els.ruleReload.hidden = true;
    });
    els.ruleForm?.addEventListener('submit', onSubmit);
  };
  return { open, close, bind };
}
