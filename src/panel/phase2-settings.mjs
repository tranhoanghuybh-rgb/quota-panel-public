import { node } from './formatters.mjs';
import { createButton } from './onboarding.mjs';

const DEFAULTS = Object.freeze({ enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 });
const cleanVer = raw => (typeof raw === 'string' ? raw.trim().replace(/^v/i, '') : '');

function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
    if (k in el) el[k] = v;
  }
  return el;
}

function box(tag, className, children, doc, attrs = null) {
  const el = attrs ? setAttrs(node(tag, '', className, doc), attrs) : node(tag, '', className, doc);
  el.append(...children);
  return el;
}

function clampNum(raw, fallback, min, max, decimals = 0) {
  const text = raw == null ? '' : String(raw).trim();
  const num = text ? Number(text) : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  const scale = 10 ** decimals;
  return Math.min(max, Math.max(min, Math.round(num * scale) / scale));
}

function clampThresholds(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULTS.enabled,
    lowQuotaPercent: clampNum(src.lowQuotaPercent, DEFAULTS.lowQuotaPercent, 1, 90, 0),
    lowBalanceUsd: clampNum(src.lowBalanceUsd, DEFAULTS.lowBalanceUsd, 0.1, 1000, 2),
  };
}

function afterAsync(val, onOk, onErr) {
  if (val && typeof val.then === 'function') return val.then(onOk, onErr);
  return onOk(val);
}

function writeStatus(statusEl, onStatusChange, text) {
  if (statusEl) statusEl.textContent = text;
  onStatusChange?.(text);
}

function setStatus(statusEl, res, okText, errText = '', onStatusChange = null) {
  if (res && res.ok === false) {
    if (res.message || errText) writeStatus(statusEl, onStatusChange, res.message || errText);
  } else {
    writeStatus(statusEl, onStatusChange, okText);
  }
}

function guardedBtn(doc, opts, fn, keepDisabled = null) {
  const btn = createButton(doc, opts);
  let busy = false;
  btn.addEventListener('click', () => {
    if (busy || btn.disabled) return;
    busy = true;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    const done = () => {
      busy = false;
      btn.disabled = Boolean(keepDisabled?.());
      btn.removeAttribute('aria-busy');
    };
    let res;
    try {
      res = fn(btn);
    } catch {
      return done();
    }
    if (res && typeof res.then === 'function') res.then(done, done);
    else done();
  });
  return btn;
}

function buildNumberField(id, labelText, value, attrs, doc) {
  const input = setAttrs(node('input', '', 'qp-input', doc), { type: 'number', id, value: String(value), ...attrs });
  return { input, wrap: box('div', 'qp-field', [setAttrs(node('label', labelText, 'qp-label', doc), { for: id }), input], doc) };
}

export function buildAlertsSection(t, thresholds, onSaveThresholds, statusEl, doc = globalThis.document, onStatusChange = null) {
  const init = clampThresholds(thresholds);
  const enableInput = setAttrs(node('input', '', 'qp-checkbox', doc), { type: 'checkbox', id: 'qp-alerts-enabled' });
  enableInput.checked = init.enabled;
  const toggleRow = box('label', 'qp-checkbox-row', [enableInput, node('span', t('settings.alertsEnable'), 'qp-checkbox-label', doc)], doc, { for: 'qp-alerts-enabled' });
  const quota = buildNumberField('qp-alerts-quota', t('settings.alertsQuotaLabel'), init.lowQuotaPercent, { min: '1', max: '90', step: '1', inputmode: 'numeric' }, doc);
  const balance = buildNumberField('qp-alerts-balance', t('settings.alertsBalanceLabel'), init.lowBalanceUsd, { min: '0.1', max: '1000', step: '0.1', inputmode: 'decimal' }, doc);
  const saveBtn = guardedBtn(doc, { text: t('settings.alertsSaveBtn'), className: 'qp-btn qp-btn-primary qp-alerts-save', action: 'save-alerts' }, () => {
    const next = clampThresholds({ enabled: Boolean(enableInput.checked), lowQuotaPercent: quota.input.value, lowBalanceUsd: balance.input.value });
    quota.input.value = String(next.lowQuotaPercent);
    balance.input.value = String(next.lowBalanceUsd);
    return afterAsync(
      onSaveThresholds?.(next),
      res => setStatus(statusEl, res, t('settings.alertsSaved'), '', onStatusChange),
      () => setStatus(statusEl, { ok: false }, '', t('error.unknown'), onStatusChange),
    );
  });
  return box('section', 'qp-card qp-settings-card qp-alerts-card', [node('h3', t('settings.alertsTitle'), 'qp-group-title', doc), toggleRow, quota.wrap, balance.wrap, saveBtn], doc, { 'data-section': 'alerts' });
}

function extractPreviewCounts(res) {
  const src = res?.plan || res?.summary || res;
  const count = (n, arr) => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : (Array.isArray(arr) ? arr.length : 0));
  return {
    add: count(src?.add, src?.poolsToAdd),
    update: count(src?.update, src?.poolsToUpdate),
    keys: count(src?.keysNeeded ?? src?.keys, src?.apiPoolsNeedingKey),
    skipped: count(src?.skipped ?? src?.poolsSkipped, src?.poolsSkipped),
  };
}

function formatApplyError(res, t) {
  if (typeof res?.message === 'string' && res.message.trim()) return res.message.trim();
  if (res?.reason === 'validation_failed') return t('settings.backupInvalid');
  if (Array.isArray(res?.errors)) {
    const joined = res.errors.filter(e => typeof e === 'string' && e.trim()).join('; ');
    if (joined) return joined;
  }
  return t('error.unknown');
}

function formatAppliedStatus(res, t) {
  const parts = [t('settings.backupApplied')];
  const keys = Array.isArray(res?.apiPoolsNeedingKey) ? res.apiPoolsNeedingKey : [];
  if (keys.length > 0) {
    const names = keys.map(p => (typeof p === 'string' ? p : (p?.name || p?.id || ''))).filter(Boolean).join(', ');
    parts.push(t('settings.backupAppliedKeysNote', { count: keys.length, names: names || String(keys.length) }));
  }
  const skipped = Number.isFinite(res?.applied?.poolsSkipped)
    ? res.applied.poolsSkipped
    : (Array.isArray(res?.skippedPools) ? res.skippedPools.length : 0);
  if (skipped > 0) parts.push(t('settings.backupSkippedNote', { count: skipped }));
  return parts.join(' ');
}

function createRestoreBox(previewEl, t) {
  const state = { raw: null, applyBtn: null };
  const paint = (tone, text, raw) => {
    state.raw = raw;
    if (state.applyBtn) state.applyBtn.disabled = !raw;
    previewEl.hidden = !text;
    previewEl.textContent = text;
    if (tone) previewEl.dataset.tone = tone;
    else previewEl.removeAttribute('data-tone');
  };
  return {
    state,
    reset: () => paint('', '', null),
    fail: msg => paint('error', msg || t('settings.backupInvalid'), null),
    ready: (raw, res) => {
      const counts = extractPreviewCounts(res);
      const summary = t('settings.backupPreviewSummary', { add: counts.add, update: counts.update, keys: counts.keys });
      const text = counts.skipped > 0 ? `${summary} ${t('settings.backupSkippedNote', { count: counts.skipped })}` : summary;
      paint('ok', text, raw);
    },
  };
}

function buildRestoreDetails(t, handlers, statusEl, doc) {
  const ph = t('settings.backupRestorePlaceholder');
  const input = setAttrs(node('textarea', '', 'qp-input qp-backup-input', doc), { id: 'qp-backup-input', rows: 4, placeholder: ph, 'aria-label': ph, autocomplete: 'off' });
  input.spellcheck = false;
  const previewEl = setAttrs(node('p', '', 'qp-callout qp-backup-preview', doc), { 'data-backup-preview': 'true', role: 'status', 'aria-live': 'polite' });
  previewEl.hidden = true;
  const ctrl = createRestoreBox(previewEl, t);
  input.addEventListener('input', ctrl.reset);
  const previewBtn = guardedBtn(doc, { text: t('settings.backupPreviewBtn'), className: 'qp-btn qp-btn-secondary', action: 'preview-backup' }, () => {
    const raw = input.value.trim();
    const onDone = res => (res && res.ok !== false ? ctrl.ready(raw, res) : ctrl.fail(res?.message));
    return raw ? afterAsync((handlers?.onPreviewRestore ?? handlers?.onPreviewBackup)?.(raw), onDone, () => ctrl.fail()) : ctrl.fail();
  });
  ctrl.state.applyBtn = guardedBtn(doc, { text: t('settings.backupApplyBtn'), className: 'qp-btn qp-btn-primary', action: 'apply-backup', disabled: true }, () => {
    if (!ctrl.state.raw) return null;
    return afterAsync((handlers?.onApplyRestore ?? handlers?.onApplyBackup)?.(ctrl.state.raw), res => {
      if (res && res.ok === false) return ctrl.fail(formatApplyError(res, t));
      input.value = '';
      ctrl.reset();
      writeStatus(statusEl, handlers?.onStatusChange, formatAppliedStatus(res, t));
    }, () => ctrl.fail(t('error.unknown')));
  }, () => !ctrl.state.raw);
  const body = box('div', 'qp-btn-stack qp-advanced-body', [input, box('div', 'qp-form-actions', [previewBtn, ctrl.state.applyBtn], doc), previewEl], doc);
  return box('details', 'qp-backup-restore', [node('summary', t('settings.backupRestoreBtn'), 'qp-advanced-summary', doc), body], doc, { 'data-section': 'backup-restore' });
}

export function buildBackupSection(t, handlers = {}, statusEl, doc = globalThis.document) {
  const note = setAttrs(node('p', t('settings.backupNote'), 'qp-muted qp-backup-note', doc), { 'data-backup-note': 'zero-key' });
  const exportBtn = guardedBtn(doc, { text: t('settings.backupExportBtn'), className: 'qp-btn qp-btn-secondary qp-backup-export', action: 'export-backup' }, () => (
    afterAsync(
      (handlers?.onExportBackup ?? handlers?.onExport)?.(),
      res => setStatus(statusEl, res, t('settings.backupExportDone'), '', handlers?.onStatusChange),
      () => setStatus(statusEl, { ok: false }, '', t('error.unknown'), handlers?.onStatusChange),
    )
  ));
  return box('section', 'qp-card qp-settings-card qp-backup-card', [node('h3', t('settings.backupTitle'), 'qp-group-title', doc), note, exportBtn, buildRestoreDetails(t, handlers, statusEl, doc)], doc, { 'data-section': 'backup' });
}

function renderUpdateBanner(host, state, t, handlers, doc) {
  host.replaceChildren();
  const ver = cleanVer(state?.latestVersion);
  host.hidden = !(state?.hasUpdate && !state?.dismissed && ver);
  if (host.hidden) return;
  const openBtn = guardedBtn(doc, { text: t('settings.updateOpenBtn'), className: 'qp-btn qp-btn-primary', action: 'open-release' }, () => (handlers?.onOpenRelease ?? handlers?.onOpenUpdate)?.(state));
  const dismissBtn = guardedBtn(doc, { text: t('settings.updateDismissBtn'), className: 'qp-btn qp-btn-ghost', action: 'dismiss-update' }, () => (
    afterAsync((handlers?.onDismissUpdate ?? handlers?.onDismissRelease)?.(ver, state), res => {
      if (res && res.ok === false) return;
      host.replaceChildren();
      host.hidden = true;
    })
  ));
  host.append(box('div', 'qp-banner qp-update-banner', [node('p', t('settings.updateAvailable', { version: ver }), 'qp-banner-text', doc), box('div', 'qp-form-actions', [openBtn, dismissBtn], doc)], doc, { 'data-update-banner': 'true', role: 'status', 'aria-live': 'polite' }));
}

export function buildUpdateSection(t, updateState, handlers = {}, statusEl, doc = globalThis.document) {
  const versionTag = node('span', '', 'qp-tag qp-update-version', doc);
  const paintVer = raw => {
    const v = cleanVer(raw);
    versionTag.textContent = v ? `v${v}` : '';
    versionTag.hidden = !v;
  };
  paintVer(updateState?.currentVersion);
  const bannerHost = node('div', '', 'qp-update-banner-host', doc);
  renderUpdateBanner(bannerHost, updateState, t, handlers, doc);
  const checkBtn = guardedBtn(doc, { text: t('settings.updateCheckBtn'), className: 'qp-btn qp-btn-secondary qp-update-check-btn', action: 'check-update' }, btn => {
    btn.textContent = t('settings.updateChecking');
    const finish = (ok, res) => {
      btn.textContent = t('settings.updateCheckBtn');
      if (res?.currentVersion) paintVer(res.currentVersion);
      if (!ok || (res && res.ok === false)) return setStatus(statusEl, ok ? res : { ok: false }, '', t('error.unknown'), handlers?.onStatusChange);
      renderUpdateBanner(bannerHost, res, t, handlers, doc);
      const next = cleanVer(res?.latestVersion);
      setStatus(statusEl, null, res?.hasUpdate && !res?.dismissed && next ? t('settings.updateAvailable', { version: next }) : t('settings.updateUpToDate'), '', handlers?.onStatusChange);
    };
    try {
      return afterAsync((handlers?.onCheckUpdate ?? handlers?.onCheckUpdates)?.(), res => finish(true, res), () => finish(false));
    } catch {
      return finish(false);
    }
  });
  return box('section', 'qp-card qp-settings-card qp-update-card', [box('div', 'qp-card-tier1', [node('h3', t('settings.updateTitle'), 'qp-group-title', doc), versionTag], doc), checkBtn, bannerHost], doc, { 'data-section': 'update' });
}
