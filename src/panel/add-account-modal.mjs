import { SUBSCRIPTION_PROVIDERS, listApiProviderGroups } from '../providers/catalog.mjs';
import { node } from './formatters.mjs';
import { resolvePasteShortcut } from './onboarding.mjs';

const PLAN_FALLBACK_HINTS = Object.freeze({ codex: 'addModal.planChatgptHint' });
const PLAN_TOOL_MAP = Object.freeze({ codex: 'codex', claude: 'claude', gemini: 'gemini' });
const TOOL_LABELS = Object.freeze({ codex: 'Codex CLI', claude: 'Claude Code', gemini: 'Gemini CLI', cline: 'Cline CLI' });
const resolveShortcut = s => (typeof s === 'string' && s.trim() ? s.trim() : 'Ctrl+Shift+N');

function normalizeMissingTools(missingTools) {
  if (!Array.isArray(missingTools)) return [];
  const seen = new Set();
  const list = [];
  for (const raw of missingTools) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    const key = clean.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
  }
  return list;
}

function buildPlanButton(item, t, missingSet, onChoosePlan, doc) {
  const btn = node('button', '', 'qp-provider-btn', doc);
  btn.type = 'button';
  btn.dataset.provider = item.id;
  btn.dataset.kind = 'plan';
  btn.append(node('span', item.i18nKey ? t(item.i18nKey) : item.name, 'qp-provider-name', doc));
  if (item.comingSoon) {
    btn.disabled = true;
    btn.dataset.comingSoon = 'true';
    btn.setAttribute('aria-disabled', 'true');
    btn.append(node('span', t('addModal.soon'), 'qp-tag qp-tag-soon', doc));
    return btn;
  }
  const hintKey = item.hintI18nKey || PLAN_FALLBACK_HINTS[item.id];
  if (hintKey) btn.append(node('span', t(hintKey), 'qp-provider-hint qp-muted', doc));
  const toolId = PLAN_TOOL_MAP[item.id];
  if (toolId && missingSet.has(toolId)) btn.append(node('span', t('tools.missingTag'), 'qp-tag', doc));
  btn.addEventListener('click', () => onChoosePlan?.(item));
  return btn;
}

function buildToolsBanner({ missingList, shortcut, t, onInstallTools, doc }) {
  const banner = node('div', '', 'qp-tools-banner', doc);
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  const tools = missingList.map(item => TOOL_LABELS[item.toLowerCase()] || item).join(', ');
  const defaultLabel = t('tools.askInstallBtn');
  const copiedLabel = t('tools.copiedInline', { shortcut: resolvePasteShortcut(shortcut) });
  const btn = node('button', defaultLabel, 'qp-btn qp-tools-btn', doc);
  btn.type = 'button';
  btn.dataset.action = 'install-tools';
  let timer = null;
  const flashCopied = () => {
    clearTimeout(timer);
    btn.textContent = copiedLabel;
    timer = setTimeout(() => { btn.textContent = defaultLabel; }, 3000);
    timer?.unref?.();
  };
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    const res = onInstallTools(missingList);
    if (res && typeof res.then === 'function') {
      btn.disabled = true;
      Promise.resolve(res).then(r => { if (r?.ok !== false) flashCopied(); }, () => {}).finally(() => { btn.disabled = false; });
      return;
    }
    if (res?.ok !== false) flashCopied();
  });
  banner.append(node('span', t('tools.missingBanner', { tools }), 'qp-tools-banner-text', doc), btn);
  return banner;
}

function buildApiButton(preset, t, onChooseApi, doc) {
  const btn = node('button', '', 'qp-provider-btn', doc);
  btn.type = 'button';
  btn.dataset.provider = preset.id;
  btn.dataset.kind = 'api';
  btn.append(node('span', preset.i18nKey ? t(preset.i18nKey) : preset.name, 'qp-provider-name', doc));
  if (preset.hintI18nKey) btn.append(node('span', t(preset.hintI18nKey), 'qp-provider-hint qp-muted', doc));
  btn.addEventListener('click', () => onChooseApi?.(preset));
  return btn;
}

function buildPlanSection({ t, shortcut, missingTools, onChoosePlan, onInstallTools, doc }) {
  const missingList = normalizeMissingTools(missingTools);
  const missingSet = new Set(missingList.map(item => item.toLowerCase()));
  const section = node('section', '', 'qp-picker-group', doc);
  section.dataset.group = 'plan';
  section.append(node('h3', t('addModal.groupPlan'), 'qp-group-title', doc), node('p', t('addModal.groupPlanDesc'), 'qp-muted qp-group-desc', doc));
  const grid = node('div', '', 'qp-provider-grid', doc);
  for (const item of SUBSCRIPTION_PROVIDERS) grid.append(buildPlanButton(item, t, missingSet, onChoosePlan, doc));
  section.append(grid);
  if (missingList.length > 0 && typeof onInstallTools === 'function') {
    section.append(buildToolsBanner({ missingList, shortcut, t, onInstallTools, doc }));
  }
  section.append(node('p', t('login.incognitoTip', { shortcut: resolveShortcut(shortcut) }), 'qp-callout qp-incognito-tip', doc));
  return section;
}

function buildMoreToggle(moreProviders, moreGrid, t, onChooseApi, doc) {
  let hydrated = false;
  const closedLabel = `${t('addModal.moreProviders')} (${moreProviders.length}) ▾`;
  const openLabel = `${t('addModal.lessProviders')} ▴`;
  const toggleBtn = node('button', closedLabel, 'qp-btn qp-btn-ghost qp-more-toggle', doc);
  toggleBtn.type = 'button';
  toggleBtn.dataset.action = 'toggle-more';
  toggleBtn.setAttribute('aria-expanded', 'false');
  toggleBtn.addEventListener('click', () => {
    const expanding = moreGrid.hidden;
    if (expanding && !hydrated) {
      hydrated = true;
      for (const preset of moreProviders) moreGrid.append(buildApiButton(preset, t, onChooseApi, doc));
    }
    moreGrid.hidden = !expanding;
    toggleBtn.setAttribute('aria-expanded', String(expanding));
    toggleBtn.textContent = expanding ? openLabel : closedLabel;
  });
  return toggleBtn;
}

function buildApiSection({ t, onChooseApi, doc }) {
  const { popular, more } = listApiProviderGroups();
  const section = node('section', '', 'qp-picker-group', doc);
  section.dataset.group = 'api';
  section.append(node('h3', t('addModal.groupApi'), 'qp-group-title', doc), node('p', t('addModal.groupApiDesc'), 'qp-muted qp-group-desc', doc));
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
  const title = Object.assign(node('h2', t('addModal.title'), 'qp-dialog-title', doc), { id: 'qp-picker-title' });
  const closeBtn = Object.assign(node('button', '×', 'qp-icon-btn qp-dialog-close', doc), { type: 'button' });
  closeBtn.dataset.action = 'cancel';
  closeBtn.setAttribute('aria-label', t('addModal.cancel'));
  closeBtn.addEventListener('click', () => onCancel?.());
  head.append(title, closeBtn);
  return head;
}

export function renderAddAccountPicker({
  container, t, shortcut = 'Ctrl+Shift+N', missingTools = [], onInstallTools,
  onChoosePlan, onChooseApi, onCancel, doc = globalThis.document,
}) {
  container.replaceChildren();
  container.removeAttribute?.('aria-describedby');
  container.removeAttribute?.('role');
  container.setAttribute?.('aria-labelledby', 'qp-picker-title');
  const wrap = node('section', '', 'qp-picker', doc);
  wrap.setAttribute('aria-labelledby', 'qp-picker-title');
  const actions = node('div', '', 'qp-dialog-actions', doc);
  const cancelBtn = Object.assign(node('button', t('addModal.cancel'), 'qp-btn qp-btn-secondary', doc), { type: 'button' });
  cancelBtn.dataset.action = 'cancel-picker';
  cancelBtn.addEventListener('click', () => onCancel?.());
  actions.append(cancelBtn);
  wrap.append(
    buildPickerHeader(t, onCancel, doc),
    node('p', t('addModal.subtitle'), 'qp-muted', doc),
    buildPlanSection({ t, shortcut, missingTools, onChoosePlan, onInstallTools, doc }),
    buildApiSection({ t, onChooseApi, doc }),
    actions,
  );
  container.append(wrap);
  return wrap;
}
