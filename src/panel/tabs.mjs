import { node } from './formatters.mjs';

export const TABS = Object.freeze(['quota', 'accounts', 'settings']);
const TAB_KEYS = Object.freeze({ quota: 'tab.quota', accounts: 'tab.accounts', settings: 'tab.settings' });
const panelCleanups = new WeakMap();

const resolveActiveTab = tab => (TABS.includes(tab) ? tab : TABS[0]);

function safeText(t, key, fallback) {
  const value = typeof t === 'function' ? t(key) : '';
  return value && value !== key ? value : fallback;
}

function isVietnamese(opts) {
  if (typeof opts?.locale === 'string' && opts.locale.trim()) {
    return /^vi(?:$|[-_])/i.test(opts.locale.trim());
  }
  return typeof opts?.t === 'function' && opts.t('common.cancel') === 'Hủy';
}

function runPanelCleanup(target) {
  const cleanup = target && panelCleanups.get(target);
  if (!cleanup) return;
  panelCleanups.delete(target);
  cleanup();
}

export function registerPanelCleanup(container, fn) {
  if (!container || typeof fn !== 'function') return;
  const prev = panelCleanups.get(container);
  if (!prev) { panelCleanups.set(container, fn); return; }
  if (prev !== fn) panelCleanups.set(container, () => { prev(); fn(); });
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
  const { t, orchestratorOn, enabledCount, doc } = opts;
  const row = node('div', '', 'qp-header-top', doc);
  const orchWrap = node('div', '', 'qp-orch-wrap', doc);
  const count = Number.isFinite(enabledCount) && enabledCount > 0 ? Math.trunc(enabledCount) : 0;
  const statusText = orchestratorOn
    ? (count === 1 ? safeText(t, 'header.orchStatusOnOne', t('header.orchStatusOn', { count })) : t('header.orchStatusOn', { count }))
    : t('header.orchStatusOff');
  const status = node('span', statusText, 'qp-orch-status', doc);
  status.title = statusText;
  status.dataset.state = orchestratorOn ? 'on' : 'off';
  orchWrap.append(buildOrchSwitch(opts), status);
  row.append(orchWrap);
  return row;
}

function buildLangButton({ t, isVi, onToggleLocale, doc }) {
  const langBtn = node('button', '', 'qp-btn qp-btn-ghost qp-lang-btn', doc);
  langBtn.id = 'qp-lang-toggle-btn';
  langBtn.type = 'button';
  const langLabel = safeText(t, isVi ? 'header.switchToEn' : 'header.switchToVi', isVi ? 'Switch to English' : 'Chuyển sang tiếng Việt');
  langBtn.setAttribute('aria-label', langLabel);
  langBtn.title = langLabel;
  langBtn.dataset.locale = isVi ? 'vi' : 'en';
  const viSpan = node('span', 'VI', 'qp-lang-code', doc);
  viSpan.dataset.active = String(isVi);
  const enSpan = node('span', 'EN', 'qp-lang-code', doc);
  enSpan.dataset.active = String(!isVi);
  langBtn.append(viSpan, node('span', '/', 'qp-lang-sep', doc), enSpan);
  langBtn.addEventListener('click', () => onToggleLocale?.(isVi ? 'en' : 'vi'));
  return langBtn;
}

function buildActionsRow(opts) {
  const { t, onOpenCoffee, onOpenGuide, onToggleLocale, doc } = opts;
  const isVi = isVietnamese(opts);
  const row = node('div', '', 'qp-header-actions', doc);
  const coffeeBtn = node('button', `☕ ${safeText(t, 'header.coffee', isVi ? 'Mời cà phê' : 'Buy a coffee')}`, 'qp-btn qp-coffee-btn', doc);
  coffeeBtn.id = 'qp-coffee-btn';
  coffeeBtn.type = 'button';
  coffeeBtn.setAttribute('aria-haspopup', 'dialog');
  coffeeBtn.setAttribute('aria-controls', 'coffee-dialog');
  coffeeBtn.addEventListener('click', () => onOpenCoffee?.());
  const guideBtn = node('button', t('header.quickGuide'), 'qp-btn qp-btn-ghost qp-guide-btn', doc);
  guideBtn.id = 'qp-quick-guide-btn';
  guideBtn.type = 'button';
  guideBtn.addEventListener('click', () => onOpenGuide?.());
  row.append(coffeeBtn, guideBtn, buildLangButton({ t, isVi, onToggleLocale, doc }));
  return row;
}

function nextTabIndex(key, index, total) {
  if (key === 'ArrowRight') return (index + 1) % total;
  if (key === 'ArrowLeft') return (index - 1 + total) % total;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return -1;
}

function buildTabBar({ t, activeTab, onSelectTab, hasUpdate = false, doc }) {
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
    if (hasUpdate === true && tab === 'settings') {
      const dot = node('span', '', 'qp-tab-dot', doc);
      dot.setAttribute('aria-hidden', 'true');
      btn.append(dot);
    }
    btn.addEventListener('click', () => { if (tab !== activeTab) onSelectTab?.(tab); });
    btn.addEventListener('keydown', event => {
      const targetIndex = nextTabIndex(event.key, i, TABS.length);
      if (targetIndex < 0) return;
      event.preventDefault();
      const nextTab = TABS[targetIndex];
      onSelectTab?.(nextTab);
      (doc.querySelector?.(`#qp-tab-${nextTab}`) || buttons[targetIndex])?.focus?.();
    });
    buttons.push(btn);
    bar.append(btn);
  }
  return bar;
}

export function renderHeader(options = {}) {
  const { container, t, activeTab = 'quota', onSelectTab, hasUpdate = false, doc = globalThis.document } = options;
  const current = resolveActiveTab(activeTab);
  const header = resolveHeaderRoot(container, doc);
  header.append(
    buildTopRow({ ...options, doc }),
    buildActionsRow({ ...options, doc }),
    buildTabBar({ t, activeTab: current, onSelectTab, hasUpdate: hasUpdate === true, doc }),
  );
  return header;
}

export function renderTabPanel({ container, activeTab = 'quota', renderers = {}, doc = globalThis.document }) {
  const current = resolveActiveTab(activeTab);
  for (const child of [...(container.children || [])]) runPanelCleanup(child);
  runPanelCleanup(container);
  container.replaceChildren();
  const panel = node('section', '', 'qp-tabpanel', doc);
  panel.id = `qp-panel-${current}`;
  panel.dataset.tab = current;
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', `qp-tab-${current}`);
  panel.tabIndex = 0;
  container.append(panel);
  if (typeof renderers[current] === 'function') {
    const cleanup = renderers[current](panel);
    if (typeof cleanup === 'function') registerPanelCleanup(container, cleanup);
  }
  return panel;
}
