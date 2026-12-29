import { node } from './formatters.mjs';

export const TABS = Object.freeze(['quota', 'accounts', 'settings']);

const TAB_KEYS = Object.freeze({
  quota: 'tab.quota',
  accounts: 'tab.accounts',
  settings: 'tab.settings',
});

function resolveActiveTab(tab) {
  return TABS.includes(tab) ? tab : TABS[0];
}

function resolveHeaderRoot(container, doc) {
  const isHeader = container.id === 'qp-header'
    || String(container.tagName || '').toLowerCase() === 'header';
  container.replaceChildren();
  const header = isHeader ? container : doc.createElement('header');
  header.id = 'qp-header';
  header.className = 'qp-header';
  if (!isHeader) container.append(header);
  return header;
}

function buildOrchSwitch({ t, orchestratorOn, busy, onToggleOrch, doc }) {
  const button = node('button', '', 'qp-switch', doc);
  button.id = 'qp-orch-switch';
  button.type = 'button';
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', String(Boolean(orchestratorOn)));
  button.setAttribute('aria-label', t('header.orchLabel'));
  button.disabled = Boolean(busy);

  let inFlight = false;
  button.addEventListener('click', () => {
    if (button.disabled || inFlight) return;
    const result = onToggleOrch?.(!orchestratorOn);
    if (!result || typeof result.then !== 'function') return;
    inFlight = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    Promise.resolve(result).finally(() => {
      inFlight = false;
      button.disabled = Boolean(busy);
      button.removeAttribute('aria-busy');
    });
  });
  return button;
}

function buildTopRow(opts) {
  const { t, orchestratorOn, enabledCount, onOpenGuide, doc } = opts;
  const row = node('div', '', 'qp-header-top', doc);
  const orchWrap = node('div', '', 'qp-orch-wrap', doc);
  const count = Number.isFinite(enabledCount) && enabledCount > 0 ? Math.trunc(enabledCount) : 0;
  const statusText = orchestratorOn
    ? t('header.orchStatusOn', { count })
    : t('header.orchStatusOff');

  const status = node('span', statusText, 'qp-orch-status', doc);
  status.title = statusText;
  status.dataset.state = orchestratorOn ? 'on' : 'off';
  orchWrap.append(buildOrchSwitch(opts), status);

  const guideBtn = node('button', t('header.quickGuide'), 'qp-btn qp-btn-ghost qp-guide-btn', doc);
  guideBtn.id = 'qp-quick-guide-btn';
  guideBtn.type = 'button';
  guideBtn.addEventListener('click', () => onOpenGuide?.());

  row.append(orchWrap, guideBtn);
  return row;
}

function nextTabIndex(key, index, total) {
  if (key === 'ArrowRight') return (index + 1) % total;
  if (key === 'ArrowLeft') return (index - 1 + total) % total;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return -1;
}

function buildTabBar({ t, activeTab, onSelectTab, doc }) {
  const bar = node('nav', '', 'qp-tabs', doc);
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', t('app.title'));
  const buttons = [];

  for (let i = 0; i < TABS.length; i += 1) {
    const tab = TABS[i];
    const selected = tab === activeTab;
    const btn = node('button', t(TAB_KEYS[tab]), 'qp-tab', doc);
    btn.id = `qp-tab-${tab}`;
    btn.type = 'button';
    btn.dataset.tab = tab;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(selected));
    btn.setAttribute('aria-controls', `qp-panel-${tab}`);
    btn.tabIndex = selected ? 0 : -1;
    btn.addEventListener('click', () => {
      if (tab !== activeTab) onSelectTab?.(tab);
    });
    btn.addEventListener('keydown', event => {
      const targetIndex = nextTabIndex(event.key, i, TABS.length);
      if (targetIndex < 0) return;
      event.preventDefault();
      buttons[targetIndex]?.focus?.();
      onSelectTab?.(TABS[targetIndex]);
    });
    buttons.push(btn);
    bar.append(btn);
  }
  return bar;
}

export function renderHeader(options = {}) {
  const { container, t, activeTab = 'quota', onSelectTab, doc = globalThis.document } = options;
  const current = resolveActiveTab(activeTab);
  const header = resolveHeaderRoot(container, doc);
  header.append(
    buildTopRow({ ...options, doc }),
    buildTabBar({ t, activeTab: current, onSelectTab, doc }),
  );
  return header;
}

export function renderTabPanel({ container, activeTab = 'quota', renderers = {}, doc = globalThis.document }) {
  const current = resolveActiveTab(activeTab);
  container.replaceChildren();
  const panel = node('section', '', 'qp-tabpanel', doc);
  panel.id = `qp-panel-${current}`;
  panel.dataset.tab = current;
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', `qp-tab-${current}`);
  panel.tabIndex = 0;
  container.append(panel);
  if (typeof renderers[current] === 'function') renderers[current](panel);
  return panel;
}
