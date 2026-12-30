import { LOCALE_PREFERENCES } from '../i18n/index.mjs';
import { node } from './formatters.mjs';
import { buildAlertsSection, buildBackupSection, buildUpdateSection } from './phase2-settings.mjs';

const LOCALE_KEYS = Object.freeze({ auto: 'settings.langAuto', vi: 'settings.langVi', en: 'settings.langEn' });
const detectIsVi = (t, locale) => (typeof locale === 'string' && locale.trim()
  ? /^vi(?:$|[-_])/i.test(locale.trim())
  : t('common.cancel') === 'Hủy');
const pickErrorText = (res, fallback) => (typeof res?.message === 'string' && res.message.trim())
  || (typeof res?.error === 'string' && res.error.trim()) || fallback || '';

function writeStatusLine(statusEl, msg, isError, onStatusChange) {
  if (!msg) return;
  if (statusEl) {
    statusEl.textContent = msg;
    if (isError) statusEl.dataset.tone = 'error';
    else statusEl.removeAttribute('data-tone');
  }
  onStatusChange?.(msg);
}

function createActionButton({
  label, action, className, onClick, statusEl, doneMsg = '', errMsg = '',
  flashMs = 0, disabled = false, onStatusChange, doc,
}) {
  const btn = Object.assign(node('button', label, className, doc), { type: 'button', disabled: Boolean(disabled) });
  btn.dataset.action = action;
  let busy = false;
  let flashTimer = null;
  const flashDone = () => {
    if (!(flashMs > 0 && doneMsg)) return;
    clearTimeout(flashTimer);
    btn.textContent = doneMsg;
    flashTimer = setTimeout(() => { btn.textContent = label; }, flashMs);
    flashTimer?.unref?.();
  };
  const report = res => {
    if (res && res.ok === false) return writeStatusLine(statusEl, pickErrorText(res, errMsg), true, onStatusChange);
    writeStatusLine(statusEl, doneMsg, false, onStatusChange);
    flashDone();
  };
  const reportErr = err => writeStatusLine(statusEl, pickErrorText(err, errMsg), true, onStatusChange);
  btn.addEventListener('click', () => {
    if (busy || btn.disabled) return;
    let result;
    try { result = onClick?.(); } catch (err) { return reportErr(err); }
    if (!result || typeof result.then !== 'function') return report(result);
    busy = true;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    Promise.resolve(result).then(report, reportErr).finally(() => {
      busy = false;
      btn.disabled = Boolean(disabled);
      btn.removeAttribute('aria-busy');
    });
  });
  return btn;
}

function buildLanguageSection(t, localePreference, onChangeLocale, doc) {
  const section = node('section', '', 'qp-card qp-settings-card', doc);
  section.dataset.section = 'language';
  const row = node('div', '', 'qp-lang-inline', doc);
  const label = node('label', t('settings.languageLabel'), 'qp-label', doc);
  label.setAttribute('for', 'qp-lang-select');
  const select = Object.assign(node('select', '', 'qp-select', doc), { id: 'qp-lang-select' });
  for (const pref of LOCALE_PREFERENCES) select.append(Object.assign(node('option', t(LOCALE_KEYS[pref]), '', doc), { value: pref }));
  select.value = LOCALE_PREFERENCES.includes(localePreference) ? localePreference : 'auto';
  select.addEventListener('change', () => onChangeLocale?.(select.value));
  row.append(label, select);
  section.append(row);
  return section;
}

function renderPingRows(listEl, results, t, doc) {
  listEl.replaceChildren();
  if (!Array.isArray(results) || results.length === 0) {
    listEl.append(node('li', t('settings.pingNone'), 'qp-muted qp-ping-empty', doc));
    return;
  }
  for (const row of results) {
    const name = row?.name || row?.id || '';
    const item = node('li', '', 'qp-ping-row', doc);
    item.dataset.tone = row?.ok ? 'ok' : 'fail';
    const ms = Number.isFinite(row?.latencyMs) ? row.latencyMs : (Number.isFinite(row?.ms) ? row.ms : 0);
    const reason = row?.reason || row?.message || t('error.unknown');
    item.textContent = row?.ok ? t('settings.pingOk', { name, ms }) : t('settings.pingFail', { name, reason });
    listEl.append(item);
  }
}

function buildPingSection(t, initialResults, onPing, doc) {
  const section = node('section', '', 'qp-card qp-settings-card', doc);
  section.dataset.section = 'ping';
  const pingBtn = Object.assign(node('button', `⚡ ${t('settings.pingBtn')}`, 'qp-btn qp-btn-primary qp-ping-btn', doc), { type: 'button' });
  pingBtn.dataset.action = 'ping';
  const listEl = node('ul', '', 'qp-ping-list', doc);
  listEl.setAttribute('aria-live', 'polite');
  if (Array.isArray(initialResults)) renderPingRows(listEl, initialResults, t, doc);
  let busy = false;
  pingBtn.addEventListener('click', async () => {
    if (busy || pingBtn.disabled) return;
    busy = true;
    pingBtn.disabled = true;
    pingBtn.setAttribute('aria-busy', 'true');
    pingBtn.textContent = t('settings.pingRunning');
    try {
      const results = await onPing?.();
      renderPingRows(listEl, Array.isArray(results) ? results : [], t, doc);
    } finally {
      busy = false;
      pingBtn.disabled = false;
      pingBtn.removeAttribute('aria-busy');
      pingBtn.textContent = `⚡ ${t('settings.pingBtn')}`;
    }
  });
  section.append(node('h3', t('settings.pingTitle'), 'qp-group-title', doc), pingBtn, listEl);
  return section;
}

function buildAssistantSection(t, state, handlers, doc) {
  const section = node('section', '', 'qp-card qp-settings-card', doc);
  section.dataset.section = 'assistant';
  const head = node('div', '', 'qp-card-tier1', doc);
  head.append(
    node('h3', t('settings.assistantTitle'), 'qp-group-title', doc),
    node('span', state?.ruleCustomized ? t('settings.ruleCustomBadge') : t('settings.ruleDefaultBadge'), 'qp-tag', doc),
  );
  const cardStatus = node('p', '', 'qp-card-status', doc);
  cardStatus.setAttribute('role', 'status');
  cardStatus.setAttribute('aria-live', 'polite');
  const errMsg = t('error.unknown');
  const stack = node('div', '', 'qp-btn-stack', doc);
  stack.append(
    createActionButton({
      label: `✨ ${t('settings.installCliBtn')}`, action: 'install-cli', className: 'qp-btn qp-tools-btn',
      onClick: handlers.onInstallMissingTools, statusEl: cardStatus, doneMsg: t('settings.installCliCopied'),
      errMsg, flashMs: 3000, doc,
    }),
    createActionButton({
      label: t('settings.customizeRuleBtn'), action: 'customize-rule', className: 'qp-btn qp-btn-secondary',
      onClick: handlers.onCustomizeRule, statusEl: cardStatus, doneMsg: t('settings.customizeRuleCopied'), errMsg, doc,
    }),
    createActionButton({
      label: t('settings.diagnosticsBtn'), action: 'copy-diagnostics', className: 'qp-btn qp-btn-secondary',
      onClick: handlers.onCopyDiagnostics, statusEl: cardStatus, doneMsg: t('settings.diagnosticsCopied'), errMsg, doc,
    }),
  );
  section.append(head, stack, cardStatus);
  return section;
}

function buildSupportSection(t, isVi, onOpenSupport, onOpenDisclaimer, doc) {
  const section = node('section', '', 'qp-card qp-settings-card qp-support-card', doc);
  section.dataset.section = 'support';
  const intlBox = Object.assign(node('p', t('settings.supportIntlNote'), 'qp-callout qp-support-intl', doc), { hidden: true });
  intlBox.dataset.supportMode = 'international';
  const btn = Object.assign(node('button', `☕ ${t('settings.supportLink')}`, 'qp-btn qp-btn-ghost qp-support-btn', doc), { type: 'button' });
  btn.dataset.action = 'support';
  btn.addEventListener('click', () => {
    const mode = isVi ? 'vietqr' : 'international';
    if (!isVi) intlBox.hidden = !intlBox.hidden;
    if (typeof onOpenSupport === 'function') onOpenSupport({ mode, locale: isVi ? 'vi' : 'en' });
    else if (isVi) doc.querySelector?.('#coffee-dialog')?.showModal?.();
  });
  const disclaimerBtn = Object.assign(node('button', t('settings.disclaimerBtn'), 'qp-btn qp-btn-ghost qp-disclaimer-btn', doc), { type: 'button' });
  disclaimerBtn.dataset.action = 'disclaimer';
  disclaimerBtn.addEventListener('click', () => onOpenDisclaimer?.());
  const actions = node('div', '', 'qp-support-actions', doc);
  actions.append(btn, disclaimerBtn);
  section.append(node('p', t('settings.supportNote'), 'qp-muted', doc), actions, intlBox);
  return section;
}

function buildAdvancedSection(t, state, handlers, statusEl, doc) {
  const details = node('details', '', 'qp-card qp-advanced', doc);
  details.dataset.section = 'advanced';
  details.append(node('summary', t('settings.advancedSection'), 'qp-advanced-summary', doc));
  const stack = node('div', '', 'qp-btn-stack qp-advanced-body', doc);
  stack.append(
    createActionButton({
      label: t('settings.resetRuleBtn'), action: 'reset-rule', className: 'qp-btn qp-btn-secondary',
      onClick: handlers.onResetRule,
      statusEl, doneMsg: t('settings.ruleResetDone'), onStatusChange: handlers.onStatusChange, doc,
    }),
    createActionButton({
      label: t('settings.editRawRuleBtn'), action: 'edit-raw-rule',
      className: 'qp-btn qp-btn-secondary', onClick: handlers.onEditRawRule, doc,
    }),
    createActionButton({
      label: t('settings.cleanupBtn'), action: 'cleanup-rule', className: 'qp-btn qp-btn-danger',
      onClick: handlers.onCleanupRule, statusEl, doneMsg: t('settings.cleanupDone'), onStatusChange: handlers.onStatusChange, doc,
    }),
  );
  details.append(stack);
  return details;
}

export function renderSettingsTab({ container, t, state = {}, handlers = {}, doc = globalThis.document }) {
  container.replaceChildren();
  const isVi = detectIsVi(t, state?.locale);
  const statusEl = node('p', typeof state?.statusMessage === 'string' ? state.statusMessage : '', 'qp-settings-status qp-muted', doc);
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');
  const baseUpdate = state?.updateState ?? state?.releaseState ?? null;
  const updateState = baseUpdate && !baseUpdate.currentVersion && state?.currentVersion
    ? { ...baseUpdate, currentVersion: state.currentVersion }
    : (baseUpdate ?? (state?.currentVersion ? { currentVersion: state.currentVersion } : null));
  const onSaveThresholds = handlers.onSaveThresholds ?? handlers.onSaveAlerts;
  container.append(
    buildAssistantSection(t, state, handlers, doc),
    buildPingSection(t, state?.pingResults, handlers.onPing, doc),
    buildAlertsSection(t, state?.alertThresholds ?? state?.thresholds ?? null, onSaveThresholds, statusEl, doc, handlers.onStatusChange),
    buildBackupSection(t, handlers, statusEl, doc),
    statusEl,
    buildUpdateSection(t, updateState, handlers, statusEl, doc),
    buildLanguageSection(t, state?.localePreference, handlers.onChangeLocale, doc),
    buildSupportSection(t, isVi, handlers.onOpenSupport, handlers.onOpenDisclaimer, doc),
    buildAdvancedSection(t, state, handlers, statusEl, doc),
  );
  return container;
}
