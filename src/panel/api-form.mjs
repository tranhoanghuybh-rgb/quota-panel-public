import { classifyApiError, formatFriendlyError, redactSecrets } from '../providers/errors.mjs';
import { filterModels } from '../providers/models.mjs';
import { normalizeApiBaseUrl } from '../providers/normalize.mjs';
import { node } from './formatters.mjs';
import { createButton } from './onboarding.mjs';

const MAX_VISIBLE_MODELS = 30;
const formCleanups = new WeakMap();
const clampParallel = raw => (Number.isInteger(Number(raw)) && Number(raw) >= 1 && Number(raw) <= 64 ? Number(raw) : 4);

function buildField(id, labelText, inputEl, doc, extra = []) {
  const wrap = node('div', '', 'qp-field', doc);
  const label = node('label', labelText, 'qp-label', doc);
  label.setAttribute('for', id);
  if (!inputEl.id) inputEl.id = id;
  wrap.append(label, inputEl, ...extra);
  return wrap;
}

function makeInput(doc, props) {
  const input = node('input', '', 'qp-input', doc);
  Object.assign(input, { type: 'text', placeholder: '', value: '' }, props);
  return input;
}

function buildKeyField(t, hasSavedKey, doc) {
  const keyInput = makeInput(doc, { id: 'qp-api-key', name: 'apiKey', type: 'password', placeholder: t('apiForm.keyPlaceholder'), autocomplete: 'off', spellcheck: false });
  const toggleBtn = createButton(doc, {
    text: t('apiForm.showKey'), className: 'qp-btn qp-btn-ghost qp-key-toggle', action: 'toggle-key',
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
  const wrap = buildField('qp-api-key', t('apiForm.keyLabel'), row, doc, extra);
  row.id = '';
  return { wrap, keyInput, toggleBtn };
}

function renderModelOptions(listEl, models, query, modelInput, doc) {
  listEl.replaceChildren();
  listEl.hidden = models.length === 0;
  for (const item of filterModels(models, query).slice(0, MAX_VISIBLE_MODELS)) {
    const id = typeof item === 'string' ? item : item?.id;
    if (!id) continue;
    const option = createButton(doc, { text: id, className: 'qp-model-option', action: 'select-model', onClick: () => (modelInput.value = id) });
    option.dataset.model = id;
    listEl.append(option);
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
    previewEl.dataset.state = '';
    urlInput.removeAttribute('aria-invalid');
    return null;
  }
  const norm = normalizeApiBaseUrl(raw, { providerId: presetId });
  previewEl.textContent = norm.ok
    ? t('apiForm.urlNormalized', { url: norm.baseUrl })
    : formatFriendlyError(classifyApiError({ code: norm.errorCode }), t);
  previewEl.dataset.state = norm.ok ? 'ok' : 'error';
  if (norm.ok) urlInput.removeAttribute('aria-invalid');
  else urlInput.setAttribute('aria-invalid', 'true');
  return norm;
}

function validateRequest(ctx, wipeNow) {
  ctx.showError('');
  const apiKey = ctx.keyInput.value.trim();
  const norm = updateUrlPreview(ctx.urlInput, ctx.urlPreview, ctx.preset?.id, ctx.t);
  if (wipeNow) ctx.wipeKey();
  if (!norm?.ok) return ctx.showError(ctx.t('apiForm.invalidUrl'));
  if (!apiKey && !ctx.hasSavedKey) return ctx.showError(ctx.t('apiForm.missingKey'));
  return { apiKey, norm };
}

async function runConnectionTest(ctx) {
  if (ctx.state.busy) return;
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
    renderModelOptions(ctx.modelList, models, '', ctx.modelInput, ctx.doc);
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
      baseUrl: req.norm.baseUrl,
      protocol: req.norm.protocol,
      model: ctx.modelInput.value.trim() || null,
      maxParallel: clampParallel(ctx.parallelInput.value),
      apiKey: req.apiKey || null,
    });
    if (res && res.ok === false) ctx.showError(formatErrorMessage(res.error, ctx.t, req.apiKey));
  } catch (err) {
    ctx.showError(formatErrorMessage(err, ctx.t, req.apiKey));
  } finally {
    ctx.setBusy(false, 'save');
  }
}

function buildFormDom(t, preset, initialPool, hasSavedKey, doc) {
  const providerLabel = preset?.i18nKey ? t(preset.i18nKey) : (preset?.name || '');
  const form = node('form', '', 'qp-api-form', doc);
  form.noValidate = true;
  const nameInput = makeInput(doc, { name: 'name', placeholder: t('apiForm.namePlaceholder'), value: initialPool?.name || (preset?.isCustom ? '' : preset?.name || '') });
  const urlInput = makeInput(doc, { name: 'baseUrl', spellcheck: false, placeholder: preset?.placeholderUrl || t('apiForm.urlPlaceholder'), value: initialPool?.base_url ?? initialPool?.baseUrl ?? preset?.baseUrl ?? '' });
  urlInput.setAttribute('inputmode', 'url');
  const modelInput = makeInput(doc, { name: 'model', placeholder: t('apiForm.modelPlaceholder'), value: initialPool?.model || '' });
  const parallelInput = makeInput(doc, { name: 'maxParallel', type: 'number', min: '1', max: '64', value: String(clampParallel(initialPool?.max_parallel ?? 4)) });
  const { wrap: keyWrap, keyInput, toggleBtn } = buildKeyField(t, hasSavedKey, doc);
  const urlPreview = Object.assign(node('p', '', 'qp-field-hint qp-url-preview', doc), { id: 'qp-api-url-preview' });
  urlPreview.setAttribute('aria-live', 'polite');
  const testBtn = createButton(doc, { text: t('apiForm.testBtn'), className: 'qp-btn qp-btn-secondary qp-test-btn', action: 'test-connection' });
  const testStatus = node('p', '', 'qp-field-hint qp-test-status', doc);
  testStatus.setAttribute('role', 'status');
  const modelList = Object.assign(node('div', '', 'qp-model-picker', doc), { hidden: true });
  const errorBanner = Object.assign(node('p', '', 'qp-form-error', doc), { id: 'qp-api-error', hidden: true });
  errorBanner.setAttribute('role', 'alert');
  const saveBtn = createButton(doc, { text: t('apiForm.saveBtn'), className: 'qp-btn qp-btn-primary', action: 'save', type: 'submit' });
  const cancelBtn = createButton(doc, { text: t('common.cancel'), className: 'qp-btn qp-btn-secondary', action: 'cancel' });
  const actions = node('div', '', 'qp-form-actions', doc);
  actions.append(saveBtn, cancelBtn);
  const title = initialPool ? t('apiForm.titleEdit', { name: initialPool.name || providerLabel }) : t('apiForm.titleAdd', { provider: providerLabel });
  form.append(
    node('h2', title, 'qp-dialog-title', doc),
    buildField('qp-api-name', t('apiForm.nameLabel'), nameInput, doc),
    keyWrap,
    buildField('qp-api-url', t('apiForm.urlLabel'), urlInput, doc, [urlPreview]),
    testBtn, testStatus,
    buildField('qp-api-model', t('apiForm.modelLabel'), modelInput, doc, [node('p', t('apiForm.modelRefreshHint'), 'qp-field-hint qp-muted', doc), modelList]),
    buildField('qp-api-parallel', t('apiForm.parallelLabel'), parallelInput, doc),
    errorBanner, actions,
  );
  return { form, providerLabel, nameInput, keyInput, toggleBtn, urlInput, urlPreview, testBtn, testStatus, modelInput, modelList, parallelInput, errorBanner, saveBtn, cancelBtn };
}

function makeCtx(els, options) {
  const { t } = options;
  const state = { busy: false, models: [] };
  return {
    ...els, ...options, state,
    showError: msg => {
      els.errorBanner.textContent = msg;
      els.errorBanner.hidden = !msg;
      return null;
    },
    wipeKey: () => {
      els.keyInput.value = '';
      els.keyInput.type = 'password';
      els.toggleBtn.textContent = t('apiForm.showKey');
      els.toggleBtn.setAttribute('aria-pressed', 'false');
    },
    setBusy: (next, mode) => {
      state.busy = next;
      els.testBtn.disabled = next;
      els.saveBtn.disabled = next;
      els.testBtn.textContent = next && mode === 'test' ? t('apiForm.testing') : t('apiForm.testBtn');
      els.saveBtn.textContent = next && mode === 'save' ? t('apiForm.saving') : t('apiForm.saveBtn');
    },
  };
}

export function renderApiForm(options = {}) {
  const { container, t, preset = {}, initialPool = null, hasSavedKey = false, onCancel, doc = globalThis.document } = options;
  formCleanups.get(container)?.();
  container.replaceChildren();
  const els = buildFormDom(t, preset, initialPool, hasSavedKey, doc);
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
  els.urlInput.addEventListener('input', () => {
    ctx.showError('');
    updateUrlPreview(els.urlInput, els.urlPreview, preset?.id, t);
  });
  els.modelInput.addEventListener('input', () => ctx.state.models.length > 0 && renderModelOptions(els.modelList, ctx.state.models, els.modelInput.value, els.modelInput, doc));
  els.testBtn.addEventListener('click', () => runConnectionTest(ctx));
  els.cancelBtn.addEventListener('click', () => {
    ctx.wipeKey();
    onCancel?.();
  });
  els.form.addEventListener('submit', event => handleFormSubmit(event, ctx));
  return els.form;
}
