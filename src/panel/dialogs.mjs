import { node } from './formatters.mjs';
import { bindDialogDismiss, createButton, openDialogElement } from './onboarding.mjs';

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
