import { classifyApiError, formatFriendlyError, redactSecrets } from '../providers/errors.mjs';
import { filterModels } from '../providers/models.mjs';
import { normalizeApiBaseUrl } from '../providers/normalize.mjs';
import { node } from './formatters.mjs';
import { createButton } from './onboarding.mjs';

const MAX_VISIBLE_MODELS = 30;
const CONTROL_TAG_RE = /^(?:input|select|textarea)$/i;
const formCleanups = new WeakMap();
const clampParallel = raw => (Number.isInteger(Number(raw)) && Number(raw) >= 1 && Number(raw) <= 64 ? Number(raw) : 4);
const formatUrlError = (norm, t) => (norm?.errorCode
  ? formatFriendlyError(classifyApiError({ code: norm.errorCode }), t)
  : t('apiForm.invalidUrl')) || t('apiForm.invalidUrl');

function buildField(id, labelText, inputEl, doc, extra = []) {
  const wrap = node('div', '', 'qp-field', doc);
  const label = node('label', labelText, 'qp-label', doc);
  label.setAttribute('for', id);
  if (!inputEl.id && CONTROL_TAG_RE.test(inputEl.tagName || '')) inputEl.id = id;
  wrap.append(label, inputEl, ...extra);
  return wrap;
}

const makeInput = (doc, props) => Object.assign(node('input', '', 'qp-input', doc), { type: 'text', placeholder: '', value: '' }, props);

function buildKeyField(t, hasSavedKey, doc) {
  const keyInput = makeInput(doc, {
    id: 'qp-api-key', name: 'apiKey', type: 'password', autocomplete: 'off', spellcheck: false,
    placeholder: hasSavedKey ? t('apiForm.keySavedPlaceholder') : t('apiForm.keyPlaceholder'),
  });
  const toggleBtn = createButton(doc, {
    text: t('apiForm.showKey'), className: 'qp-btn qp-key-toggle', action: 'toggle-key',
    onClick: () => {
      const show = keyInput.type === 'password';
      keyInput.type = show ? 'text' : 'password';
      toggleBtn.textContent = show ? t('apiForm.hideKey') : t('apiForm.showKey');
      toggleBtn.setAttribute('aria-pressed', String(show));
    },
  });
  toggleBtn.setAttribute('aria-pressed', 'false');
  const row = node('div', '', 'qp-key-row', doc);
  row.append(keyInput, toggleBtn);
  const extra = hasSavedKey ? [node('p', t('apiForm.keySavedHint'), 'qp-field-hint qp-muted', doc)] : [];
  return { wrap: buildField('qp-api-key', t('apiForm.keyLabel'), row, doc, extra), keyInput, toggleBtn };
}

function renderModelOptions(listEl, models, query, modelInput, doc, t) {
  listEl.replaceChildren();
  listEl.hidden = models.length === 0;
  if (models.length === 0) return;
  const filtered = filterModels(models, query);
  if (filtered.length === 0) {
    listEl.append(node('p', t('apiForm.modelsNoMatch'), 'qp-field-hint qp-muted qp-models-hint', doc));
    return;
  }
  const current = modelInput.value.trim();
  for (const item of filtered.slice(0, MAX_VISIBLE_MODELS)) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id) continue;
    const option = createButton(doc, {
      text: id, className: 'qp-model-option', action: 'select-model',
      onClick: () => {
        modelInput.value = id;
        for (const chip of listEl.querySelectorAll('.qp-model-option')) {
          chip.setAttribute('aria-pressed', String(chip.dataset.model === id));
        }
      },
    });
    option.dataset.model = id;
    option.setAttribute('aria-pressed', String(current === id));
    listEl.append(option);
  }
  if (filtered.length > MAX_VISIBLE_MODELS) {
    listEl.append(node('p', t('apiForm.modelsFilterHint', { shown: MAX_VISIBLE_MODELS, total: filtered.length }), 'qp-field-hint qp-muted qp-models-hint', doc));
  }
}

function formatErrorMessage(err, t, secret) {
  const extraSecrets = secret ? [secret] : [];
  const classified = err && typeof err === 'object' && typeof err.i18nKey === 'string'
    ? err
    : classifyApiError(err && typeof err === 'object' ? err : { code: 'NETWORK' });
  return formatFriendlyError(classified, t, { extraSecrets }) || redactSecrets(t('error.unknown'), extraSecrets);
}

function updateUrlPreview(urlInput, previewEl, presetId, t) {
  const raw = urlInput.value.trim();
  if (!raw) {
    previewEl.textContent = '';
    previewEl.hidden = true;
    previewEl.dataset.state = '';
    urlInput.removeAttribute('aria-invalid');
    return null;
  }
  const norm = normalizeApiBaseUrl(raw, { providerId: presetId });
  if (norm.ok) {
    urlInput.removeAttribute('aria-invalid');
    const redundant = norm.baseUrl === raw;
    previewEl.hidden = redundant;
    previewEl.textContent = redundant ? '' : t('apiForm.urlNormalized', { url: norm.baseUrl });
    previewEl.dataset.state = redundant ? '' : 'ok';
    return norm;
  }
  previewEl.hidden = false;
  previewEl.textContent = formatUrlError(norm, t);
  previewEl.dataset.state = 'error';
  urlInput.setAttribute('aria-invalid', 'true');
  return norm;
}

function validateRequest(ctx, wipeNow) {
  ctx.showError('');
  const apiKey = ctx.keyInput.value.trim();
  const norm = updateUrlPreview(ctx.urlInput, ctx.urlPreview, ctx.preset?.id, ctx.t);
  if (!norm?.ok) return ctx.showError(formatUrlError(norm, ctx.t));
  if (!apiKey && !ctx.hasSavedKey) return ctx.showError(ctx.t('apiForm.missingKey'));
  if (wipeNow) ctx.wipeKey();
  return { apiKey, norm };
}

async function runConnectionTest(ctx) {
  if (ctx.state.busy) return;
  ctx.clearTestState();
  const req = validateRequest(ctx, false);
  if (!req) return;
  ctx.setBusy(true, 'test');
  try {
    const res = await ctx.onTestConnection?.({
      baseUrl: req.norm.baseUrl, apiKey: req.apiKey, providerId: ctx.preset?.id || 'custom',
      protocol: req.norm.protocol, poolId: ctx.initialPool?.id ?? null,
    });
    if (!res?.ok) return ctx.showError(ctx.t('apiForm.testFailed', { reason: formatErrorMessage(res?.error, ctx.t, req.apiKey) }));
    const models = Array.isArray(res.models) ? res.models : [];
    ctx.state.models = models;
    ctx.testStatus.textContent = models.length > 0 ? ctx.t('apiForm.testOk', { count: models.length }) : ctx.t('apiForm.testOkEmpty');
    if (!ctx.modelInput.value.trim() && models.length > 0) {
      ctx.modelInput.value = typeof models[0] === 'string' ? models[0] : (models[0]?.id || '');
    }
    renderModelOptions(ctx.modelList, models, '', ctx.modelInput, ctx.doc, ctx.t);
  } catch (err) {
    ctx.showError(ctx.t('apiForm.testFailed', { reason: formatErrorMessage(err, ctx.t, req.apiKey) }));
  } finally {
    ctx.setBusy(false, 'test');
  }
}

async function handleFormSubmit(event, ctx) {
  event.preventDefault();
  if (ctx.state.busy) return;
  const req = validateRequest(ctx, true);
  if (!req) return;
  ctx.setBusy(true, 'save');
  try {
    const res = await ctx.onSave?.({
      id: ctx.initialPool?.id ?? null,
      name: ctx.nameInput.value.trim() || ctx.providerLabel || 'API',
      provider: ctx.preset?.id || ctx.initialPool?.provider || 'custom',
      baseUrl: req.norm.baseUrl, protocol: req.norm.protocol,
      model: ctx.modelInput.value.trim() || null,
      maxParallel: clampParallel(ctx.parallelInput.value),
      ...(ctx.initialPool ? {
        enabled: ctx.initialPool.enabled !== false,
        ...(Object.hasOwn(ctx.initialPool, 'key_env') ? { key_env: ctx.initialPool.key_env ?? null } : {}),
      } : {}),
      apiKey: req.apiKey || null,
    });
    if (res && res.ok === false) ctx.showError(formatErrorMessage(res.error, ctx.t, req.apiKey));
  } catch (err) {
    ctx.showError(formatErrorMessage(err, ctx.t, req.apiKey));
  } finally {
    ctx.setBusy(false, 'save');
  }
}

function buildDialogHead(t, titleText, hasBack, doc) {
  const head = node('div', '', 'qp-dialog-head', doc);
  const backBtn = hasBack
    ? createButton(doc, { text: `← ${t('addModal.back')}`, className: 'qp-btn qp-btn-ghost qp-dialog-back', action: 'back' })
    : null;
  const title = Object.assign(node('h2', titleText, 'qp-dialog-title', doc), { id: 'qp-api-title' });
  const closeBtn = createButton(doc, {
    text: '×', className: 'qp-icon-btn qp-btn-ghost qp-dialog-close', action: 'close',
    label: t('common.close'), title: t('common.close'),
  });
  if (backBtn) head.append(backBtn);
  head.append(title, closeBtn);
  return { head, backBtn, closeBtn };
}

function buildFormDom({ t, preset, initialPool, hasSavedKey, create, hasBack, doc }) {
  const providerLabel = preset?.i18nKey ? t(preset.i18nKey) : (preset?.name || '');
  const titleText = create === true || !initialPool
    ? t('apiForm.titleAdd', { provider: providerLabel || initialPool?.name || 'API' })
    : t('apiForm.titleEdit', { name: initialPool.name || providerLabel });
  const { head, backBtn, closeBtn } = buildDialogHead(t, titleText, hasBack, doc);
  const form = Object.assign(node('form', '', 'qp-api-form', doc), { noValidate: true });
  const nameInput = makeInput(doc, { name: 'name', placeholder: t('apiForm.namePlaceholder'), value: initialPool?.name || (preset?.isCustom ? '' : preset?.name || '') });
  const urlInput = makeInput(doc, { name: 'baseUrl', spellcheck: false, placeholder: preset?.placeholderUrl || t('apiForm.urlPlaceholder'), value: initialPool?.base_url ?? initialPool?.baseUrl ?? preset?.baseUrl ?? '' });
  urlInput.setAttribute('inputmode', 'url');
  const modelInput = makeInput(doc, { name: 'model', placeholder: t('apiForm.modelPlaceholder'), value: initialPool?.model || '' });
  const parallelInput = makeInput(doc, { name: 'maxParallel', type: 'number', min: '1', max: '64', value: String(clampParallel(initialPool?.max_parallel ?? 4)) });
  parallelInput.inputMode = 'numeric';
  parallelInput.setAttribute('inputmode', 'numeric');
  const { wrap: keyWrap, keyInput, toggleBtn } = buildKeyField(t, hasSavedKey, doc);
  const urlPreview = Object.assign(node('p', '', 'qp-field-hint qp-url-preview', doc), { id: 'qp-api-url-preview', hidden: true });
  urlPreview.setAttribute('aria-live', 'polite');
  const testBtn = createButton(doc, { text: t('apiForm.testBtn'), className: 'qp-btn qp-btn-secondary qp-test-btn', action: 'test-connection' });
  const testStatus = node('p', '', 'qp-field-hint qp-test-status', doc);
  testStatus.setAttribute('role', 'status');
  const modelList = Object.assign(node('div', '', 'qp-model-picker', doc), { hidden: true });
  const errorBanner = Object.assign(node('p', '', 'qp-form-error', doc), { id: 'qp-api-error', hidden: true });
  errorBanner.setAttribute('role', 'alert');
  const cancelBtn = createButton(doc, { text: t('common.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel' });
  const saveBtn = createButton(doc, { text: t('apiForm.saveBtn'), className: 'qp-btn qp-btn-primary', action: 'save', type: 'submit' });
  const actions = node('div', '', 'qp-form-actions', doc);
  actions.append(cancelBtn, saveBtn);
  form.append(
    head, buildField('qp-api-name', t('apiForm.nameLabel'), nameInput, doc), keyWrap,
    buildField('qp-api-url', t('apiForm.urlLabel'), urlInput, doc, [urlPreview]), testBtn, testStatus,
    buildField('qp-api-model', t('apiForm.modelLabel'), modelInput, doc, [node('p', t('apiForm.modelRefreshHint'), 'qp-field-hint qp-muted', doc), modelList]),
    buildField('qp-api-parallel', t('apiForm.parallelLabel'), parallelInput, doc, [node('p', t('apiForm.parallelHint'), 'qp-field-hint qp-muted', doc)]),
    errorBanner, actions,
  );
  return { form, providerLabel, backBtn, closeBtn, nameInput, keyInput, toggleBtn, urlInput, urlPreview, testBtn, testStatus, modelInput, modelList, parallelInput, errorBanner, saveBtn, cancelBtn };
}

function makeCtx(els, options) {
  const { t, doc } = options;
  const state = { busy: false, models: [] };
  return {
    ...els, ...options, state,
    showError: msg => { els.errorBanner.textContent = msg; els.errorBanner.hidden = !msg; return null; },
    clearTestState: () => { els.testStatus.textContent = ''; state.models = []; renderModelOptions(els.modelList, [], '', els.modelInput, doc, t); },
    wipeKey: () => {
      els.keyInput.value = '';
      els.keyInput.type = 'password';
      els.toggleBtn.textContent = t('apiForm.showKey');
      els.toggleBtn.setAttribute('aria-pressed', 'false');
    },
    setBusy: (next, mode) => {
      state.busy = next;
      els.testBtn.disabled = els.saveBtn.disabled = next;
      els.testBtn.textContent = next && mode === 'test' ? t('apiForm.testing') : t('apiForm.testBtn');
      els.saveBtn.textContent = next && mode === 'save' ? t('apiForm.saving') : t('apiForm.saveBtn');
    },
  };
}

export function renderApiForm(options = {}) {
  const { container, t, preset = {}, initialPool = null, hasSavedKey = false, create, onBack, onCancel, doc = globalThis.document } = options;
  formCleanups.get(container)?.();
  container.replaceChildren();
  container.removeAttribute?.('aria-describedby');
  container.removeAttribute?.('role');
  container.setAttribute?.('aria-labelledby', 'qp-api-title');
  const els = buildFormDom({ t, preset, initialPool, hasSavedKey, create, hasBack: typeof onBack === 'function', doc });
  container.append(els.form);
  const ctx = makeCtx(els, { ...options, preset, initialPool, hasSavedKey, doc });
  els.form.wipeKey = ctx.wipeKey;
  if (typeof container.addEventListener === 'function') {
    const onDismiss = () => ctx.wipeKey();
    container.addEventListener('close', onDismiss);
    container.addEventListener('cancel', onDismiss);
    formCleanups.set(container, () => {
      container.removeEventListener('close', onDismiss);
      container.removeEventListener('cancel', onDismiss);
      formCleanups.delete(container);
    });
  }
  updateUrlPreview(els.urlInput, els.urlPreview, preset?.id, t);
  els.urlInput.addEventListener('input', () => { ctx.showError(''); ctx.clearTestState(); updateUrlPreview(els.urlInput, els.urlPreview, preset?.id, t); });
  els.keyInput.addEventListener('input', () => { ctx.showError(''); ctx.clearTestState(); });
  els.modelInput.addEventListener('input', () => ctx.state.models.length > 0 && renderModelOptions(els.modelList, ctx.state.models, els.modelInput.value, els.modelInput, doc, t));
  els.testBtn.addEventListener('click', () => runConnectionTest(ctx));
  const dismissForm = cb => { ctx.wipeKey(); cb?.(); };
  els.cancelBtn.addEventListener('click', () => dismissForm(onCancel));
  els.closeBtn.addEventListener('click', () => dismissForm(onCancel));
  els.backBtn?.addEventListener('click', () => dismissForm(onBack));
  els.form.addEventListener('submit', event => handleFormSubmit(event, ctx));
  return els.form;
}
