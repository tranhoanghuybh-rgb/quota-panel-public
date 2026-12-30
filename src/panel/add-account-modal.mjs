import { SUBSCRIPTION_PROVIDERS, listApiProviderGroups } from '../providers/catalog.mjs';
import { node } from './formatters.mjs';

const detectIsEn = t => t('common.cancel') !== 'Hủy';
const resolveShortcut = shortcut => (typeof shortcut === 'string' && shortcut.trim() ? shortcut.trim() : 'Ctrl+Shift+N');

function buildPlanButton(item, t, isEn, onChoosePlan, doc) {
  const btn = node('button', '', 'qp-provider-btn', doc);
  btn.type = 'button';
  btn.dataset.provider = item.id;
  btn.dataset.kind = 'plan';

  const label = item.i18nKey ? t(item.i18nKey) : item.name;
  btn.append(node('span', label, 'qp-provider-name', doc));
  if (item.comingSoon) {
    btn.disabled = true;
    btn.dataset.comingSoon = 'true';
    btn.setAttribute('aria-disabled', 'true');
    btn.append(node('span', isEn ? 'Phase 2 · Soon' : 'Phase 2 · Sắp có', 'qp-tag qp-tag-soon', doc));
  } else {
    if (item.hintI18nKey) {
      btn.append(node('span', t(item.hintI18nKey), 'qp-provider-hint qp-muted', doc));
    }
    btn.addEventListener('click', () => onChoosePlan?.(item));
  }
  return btn;
}

function buildApiButton(preset, t, onChooseApi, doc) {
  const btn = node('button', '', 'qp-provider-btn', doc);
  btn.type = 'button';
  btn.dataset.provider = preset.id;
  btn.dataset.kind = 'api';

  const label = preset.i18nKey ? t(preset.i18nKey) : preset.name;
  btn.append(node('span', label, 'qp-provider-name', doc));
  if (preset.hintI18nKey) {
    btn.append(node('span', t(preset.hintI18nKey), 'qp-provider-hint qp-muted', doc));
  }
  btn.addEventListener('click', () => onChooseApi?.(preset));
  return btn;
}

function buildPlanSection({ t, shortcut, onChoosePlan, doc }) {
  const isEn = detectIsEn(t);
  const section = node('section', '', 'qp-picker-group', doc);
  section.dataset.group = 'plan';
  section.append(
    node('h3', t('addModal.groupPlan'), 'qp-group-title', doc),
    node('p', t('addModal.groupPlanDesc'), 'qp-muted qp-group-desc', doc),
  );
  const grid = node('div', '', 'qp-provider-grid', doc);
  for (const item of SUBSCRIPTION_PROVIDERS) {
    grid.append(buildPlanButton(item, t, isEn, onChoosePlan, doc));
  }
  const tip = node('p', t('login.incognitoTip', { shortcut: resolveShortcut(shortcut) }), 'qp-callout qp-incognito-tip', doc);
  section.append(grid, tip);
  return section;
}

function buildMoreToggle(more, moreGrid, t, onChooseApi, doc) {
  let hydrated = false;
  const toggleBtn = node('button', t('addModal.moreProviders'), 'qp-btn qp-btn-ghost qp-more-toggle', doc);
  toggleBtn.type = 'button';
  toggleBtn.dataset.action = 'toggle-more';
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.addEventListener('click', () => {
    const expanding = moreGrid.hidden;
    if (expanding && !hydrated) {
      hydrated = true;
      for (const preset of more) moreGrid.append(buildApiButton(preset, t, onChooseApi, doc));
    }
    moreGrid.hidden = !expanding;
    toggleBtn.setAttribute('aria-expanded', String(expanding));
    toggleBtn.textContent = expanding ? t('addModal.lessProviders') : t('addModal.moreProviders');
  });
  return toggleBtn;
}

function buildApiSection({ t, onChooseApi, doc }) {
  const { popular, more } = listApiProviderGroups();
  const section = node('section', '', 'qp-picker-group', doc);
  section.dataset.group = 'api';
  section.append(
    node('h3', t('addModal.groupApi'), 'qp-group-title', doc),
    node('p', t('addModal.groupApiDesc'), 'qp-muted qp-group-desc', doc),
  );

  const popularGrid = node('div', '', 'qp-provider-grid', doc);
  popularGrid.dataset.apiList = 'popular';
  for (const preset of popular) popularGrid.append(buildApiButton(preset, t, onChooseApi, doc));

  const moreGrid = node('div', '', 'qp-provider-grid qp-more-grid', doc);
  moreGrid.dataset.apiList = 'more';
  moreGrid.hidden = true;

  section.append(popularGrid, buildMoreToggle(more, moreGrid, t, onChooseApi, doc), moreGrid);
  return section;
}

function buildPickerHeader(t, onCancel, doc) {
  const head = node('div', '', 'qp-dialog-head', doc);
  const title = node('h2', t('addModal.title'), 'qp-dialog-title', doc);
  title.id = 'qp-picker-title';
  const closeBtn = node('button', '×', 'qp-icon-btn qp-dialog-close', doc);
  closeBtn.type = 'button';
  closeBtn.dataset.action = 'cancel';
  closeBtn.setAttribute('aria-label', t('addModal.cancel'));
  closeBtn.addEventListener('click', () => onCancel?.());
  head.append(title, closeBtn);
  return head;
}

export function renderAddAccountPicker({
  container, t, shortcut = 'Ctrl+Shift+N', onChoosePlan, onChooseApi, onCancel, doc = globalThis.document,
}) {
  container.replaceChildren();
  const wrap = node('section', '', 'qp-picker', doc);
  wrap.setAttribute('aria-labelledby', 'qp-picker-title');

  const actions = node('div', '', 'qp-dialog-actions', doc);
  const cancelBtn = node('button', t('addModal.cancel'), 'qp-btn qp-btn-secondary', doc);
  cancelBtn.type = 'button';
  cancelBtn.dataset.action = 'cancel-picker';
  cancelBtn.addEventListener('click', () => onCancel?.());
  actions.append(cancelBtn);

  wrap.append(
    buildPickerHeader(t, onCancel, doc),
    node('p', t('addModal.subtitle'), 'qp-muted', doc),
    buildPlanSection({ t, shortcut, onChoosePlan, doc }),
    buildApiSection({ t, onChooseApi, doc }),
    actions,
  );
  container.append(wrap);
  return wrap;
}
