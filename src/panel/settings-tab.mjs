import { LOCALE_PREFERENCES } from '../i18n/index.mjs';
import { node } from './formatters.mjs';
import { buildAlertsSection, buildBackupSection, buildUpdateSection } from './phase2-settings.mjs';

const LOCALE_KEYS = Object.freeze({
  auto: 'settings.langAuto',
  vi: 'settings.langVi',
  en: 'settings.langEn',
});

const detectIsVi = (t, locale) => (typeof locale === 'string' && locale.trim()
  ? /^vi(?:$|[-_])/i.test(locale.trim())
  : t('common.cancel') === 'Hủy');

function createActionButton({ label, action, className, onClick, statusEl, doneMsg, onStatusChange, doc }) {
  const btn = node('button', label, className, doc);
  btn.type = 'button';
  btn.dataset.action = action;
  let busy = false;
  const reportDone = res => {
    if (!doneMsg || (res && res.ok === false)) return;
    if (statusEl) statusEl.textContent = doneMsg;
    onStatusChange?.(doneMsg);
  };
  btn.addEventListener('click', () => {
    if (busy || btn.disabled) return;
    const result = onClick?.();
    if (!result || typeof result.then !== 'function') {
      reportDone(result);
      return;
    }
    busy = true;
    btn.disabled = true;
    Promise.resolve(result)
      .then(reportDone)
      .finally(() => {
        busy = false;
        btn.disabled = false;
      });
  });
  return btn;
}

function buildLanguageSection(t, localePreference, onChangeLocale, doc) {
  const section = node('section', '', 'qp-card qp-settings-card', doc);
  section.dataset.section = 'language';
  const label = node('label', t('settings.languageLabel'), 'qp-label', doc);
  label.setAttribute('for', 'qp-lang-select');
  const select = node('select', '', 'qp-select', doc);
  select.id = 'qp-lang-select';
  for (const pref of LOCALE_PREFERENCES) {
    const opt = node('option', t(LOCALE_KEYS[pref]), '', doc);
    opt.value = pref;
    select.append(opt);
  }
  select.value = LOCALE_PREFERENCES.includes(localePreference) ? localePreference : 'auto';
  select.addEventListener('change', () => onChangeLocale?.(select.value));
  section.append(label, select);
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
    item.textContent = row?.ok
      ? t('settings.pingOk', { name, ms })
      : t('settings.pingFail', { name, reason });
    listEl.append(item);
  }
}

function buildPingSection(t, initialResults, onPing, doc) {
  const section = node('section', '', 'qp-card qp-settings-card', doc);
  section.dataset.section = 'ping';
  const pingBtn = node('button', `⚡ ${t('settings.pingBtn')}`, 'qp-btn qp-btn-primary qp-ping-btn', doc);
  pingBtn.type = 'button';
  pingBtn.dataset.action = 'ping';

  const listEl = node('ul', '', 'qp-ping-list', doc);
  listEl.setAttribute('aria-live', 'polite');
  if (Array.isArray(initialResults)) renderPingRows(listEl, initialResults, t, doc);

  let busy = false;
  pingBtn.addEventListener('click', async () => {
    if (busy || pingBtn.disabled) return;
    busy = true;
    pingBtn.disabled = true;
    pingBtn.textContent = t('settings.pingRunning');
    try {
      const results = await onPing?.();
      renderPingRows(listEl, Array.isArray(results) ? results : [], t, doc);
    } finally {
      busy = false;
      pingBtn.disabled = false;
      pingBtn.textContent = `⚡ ${t('settings.pingBtn')}`;
    }
  });
  section.append(node('h3', t('settings.pingTitle'), 'qp-group-title', doc), pingBtn, listEl);
  return section;
}

function buildAssistantSection(t, state, handlers, statusEl, doc) {
  const section = node('section', '', 'qp-card qp-settings-card', doc);
  section.dataset.section = 'assistant';
  const head = node('div', '', 'qp-card-tier1', doc);
  head.append(
    node('h3', t('settings.ruleSection'), 'qp-group-title', doc),
    node('span', state?.ruleCustomized ? t('settings.ruleCustomBadge') : t('settings.ruleDefaultBadge'), 'qp-tag', doc),
  );

  const specs = [
    ['quick-guide', 'settings.quickGuideBtn', handlers.onOpenGuide, null],
    ['customize-rule', 'settings.customizeRuleBtn', handlers.onCustomizeRule, null],
    ['reset-rule', 'settings.resetRuleBtn', handlers.onResetRule, 'settings.ruleResetDone'],
    ['install-cli', 'settings.installCliBtn', handlers.onInstallMissingTools, 'settings.installCliCopied'],
    ['copy-diagnostics', 'settings.diagnosticsBtn', handlers.onCopyDiagnostics, 'settings.diagnosticsCopied'],
  ];
  const stack = node('div', '', 'qp-btn-stack', doc);
  for (const [action, key, onClick, doneKey] of specs) {
    stack.append(createActionButton({
      label: t(key), action, className: 'qp-btn qp-btn-secondary',
      onClick, statusEl, doneMsg: doneKey ? t(doneKey) : '', onStatusChange: handlers.onStatusChange, doc,
    }));
  }
  section.append(head, stack);
  return section;
}

function buildSupportSection(t, isVi, onOpenSupport, doc) {
  const section = node('section', '', 'qp-card qp-settings-card qp-support-card', doc);
  section.dataset.section = 'support';
  const intlBox = node('p', t('settings.supportNote'), 'qp-callout qp-support-intl', doc);
  intlBox.dataset.supportMode = 'international';
  intlBox.hidden = true;

  const btn = node('button', `☕ ${t('settings.supportLink')}`, 'qp-btn qp-btn-ghost qp-support-btn', doc);
  btn.type = 'button';
  btn.dataset.action = 'support';
  btn.addEventListener('click', () => {
    const mode = isVi ? 'vietqr' : 'international';
    if (!isVi) intlBox.hidden = !intlBox.hidden;
    if (typeof onOpenSupport === 'function') onOpenSupport({ mode, locale: isVi ? 'vi' : 'en' });
    else if (isVi) doc.querySelector?.('#coffee-dialog')?.showModal?.();
  });

  section.append(node('p', t('settings.supportNote'), 'qp-muted', doc), btn, intlBox);
  return section;
}

function buildAdvancedSection(t, handlers, statusEl, doc) {
  const details = node('details', '', 'qp-card qp-advanced', doc);
  details.dataset.section = 'advanced';
  details.append(node('summary', t('settings.advancedSection'), 'qp-advanced-summary', doc));

  const stack = node('div', '', 'qp-btn-stack qp-advanced-body', doc);
  stack.append(
    createActionButton({
      label: t('settings.cleanupBtn'), action: 'cleanup-rule',
      className: 'qp-btn qp-btn-danger', onClick: handlers.onCleanupRule,
      statusEl, doneMsg: t('settings.cleanupDone'), onStatusChange: handlers.onStatusChange, doc,
    }),
    createActionButton({
      label: `${t('accounts.edit')} · ${t('settings.ruleSection')}`, action: 'edit-raw-rule',
      className: 'qp-btn qp-btn-secondary', onClick: handlers.onEditRawRule, doc,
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
  const alertThresholds = state?.alertThresholds ?? state?.thresholds ?? null;
  const onSaveThresholds = handlers.onSaveThresholds ?? handlers.onSaveAlerts;

  container.append(
    buildLanguageSection(t, state?.localePreference, handlers.onChangeLocale, doc),
    buildPingSection(t, state?.pingResults, handlers.onPing, doc),
    buildUpdateSection(t, updateState, handlers, statusEl, doc),
    buildAlertsSection(t, alertThresholds, onSaveThresholds, statusEl, doc, handlers.onStatusChange),
    buildBackupSection(t, handlers, statusEl, doc),
    statusEl,
    buildAssistantSection(t, state, handlers, statusEl, doc),
    buildSupportSection(t, isVi, handlers.onOpenSupport, doc),
    buildAdvancedSection(t, handlers, statusEl, doc),
  );
  return container;
}
