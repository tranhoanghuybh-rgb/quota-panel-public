import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';

import { loadPricingTable, summarizeDailyUsage } from './daily-cost.mjs';
import { createTranslator, detectIncognitoShortcut } from './i18n/index.mjs';
import { getProviderPreset } from './providers/catalog.mjs';
import { openSafeDeleteDialog, renderAccountsTab } from './panel/accounts-tab.mjs';
import { renderAddAccountPicker } from './panel/add-account-modal.mjs';
import { renderApiForm } from './panel/api-form.mjs';
import { renderFirstRunCard, renderQuickGuideDialog, renderReadyBanner } from './panel/onboarding.mjs';
import { renderQuotaTab } from './panel/quota-tab.mjs';
import { buildAlertsSection, buildBackupSection, buildUpdateSection } from './panel/phase2-settings.mjs';
import { renderSettingsTab } from './panel/settings-tab.mjs';
import { TABS, renderHeader, renderTabPanel } from './panel/tabs.mjs';
import { syncStaticDomLocale } from './panel/static-i18n.mjs';
import { buildPanelViewModel, createRawRuleController } from './panel/view-model.mjs';

const TEST_CRED = 'test-cred-001';

function toKebab(prop) {
  return prop.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function toCamel(attr) {
  return attr.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesSelector(el, selector) {
  const parts = selector.trim().match(/(?:^[a-z0-9-]+|#[a-z0-9_-]+|\.[a-z0-9_-]+|\[[^\]]+\])/gi);
  if (!parts || parts.join('') !== selector.trim()) return false;
  for (const part of parts) {
    if (part.startsWith('#')) {
      if (el.id !== part.slice(1)) return false;
    } else if (part.startsWith('.')) {
      if (!el.className.split(/\s+/).includes(part.slice(1))) return false;
    } else if (part.startsWith('[')) {
      const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const actual = el.getAttribute(m[1]);
      if (actual === null) return false;
      if (m[2] !== undefined && actual !== m[2]) return false;
    } else if (el.tagName.toLowerCase() !== part.toLowerCase()) {
      return false;
    }
  }
  return true;
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.textContent = '';
    this.value = '';
    this.type = '';
    this.name = '';
    this.placeholder = '';
    this.title = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.tabIndex = 0;
    this.draggable = false;
    this.max = 0;
    this.min = '';
    this.step = '';
    this.rows = 0;
    this.noValidate = false;
    this.autocomplete = '';
    this.spellcheck = true;
    this.focused = false;
    this.classList = {
      add: (...cls) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        this.className = [...set].join(' ');
      },
      remove: (...cls) => {
        const drop = new Set(cls);
        this.className = this.className.split(/\s+/).filter(c => c && !drop.has(c)).join(' ');
      },
      contains: c => this.className.split(/\s+/).includes(c),
    };
    this.dataset = new Proxy({}, {
      get: (_, prop) => (typeof prop === 'string' ? this.attributes.get(`data-${toKebab(prop)}`) : undefined),
      set: (_, prop, val) => {
        if (typeof prop === 'string') this.attributes.set(`data-${toKebab(prop)}`, String(val));
        return true;
      },
    });
  }

  get id() {
    return this.attributes.get('id') || '';
  }

  set id(val) {
    if (val) this.attributes.set('id', String(val));
    else this.attributes.delete('id');
  }

  get className() {
    return this.attributes.get('class') || '';
  }

  set className(val) {
    if (val) this.attributes.set('class', String(val));
    else this.attributes.delete('class');
  }

  setAttribute(name, val) {
    this.attributes.set(name, String(val));
    if (name === 'id') this.attributes.set('id', String(val));
    if (name.startsWith('data-')) this.dataset[toCamel(name.slice(5))] = String(val);
  }

  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  append(...nodes) {
    for (const child of nodes) {
      if (!child) continue;
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.textContent = '';
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  contains(target) {
    if (target === this) return true;
    return this.children.some(child => child.contains(target));
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event) {
    const ev = {
      type: event.type,
      key: event.key,
      clientX: event.clientX,
      clientY: event.clientY,
      dataTransfer: event.dataTransfer,
      target: event.target ?? this,
      bubbles: event.bubbles ?? true,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
    let current = this;
    while (current) {
      for (const fn of [...(current.listeners.get(ev.type) || [])]) fn(ev);
      if (!ev.bubbles || ev.propagationStopped) break;
      current = current.parentNode;
    }
    if (ev.bubbles && !ev.propagationStopped) {
      this.ownerDocument?.dispatchEvent(ev);
    }
    return ev;
  }

  focus() {
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
  }

  querySelectorAll(selector) {
    const results = [];
    const walk = node => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getAllText() {
    const parts = [];
    if (this.textContent) parts.push(this.textContent);
    for (const child of this.children) {
      if (!child.hidden) parts.push(child.getAllText());
    }
    return parts.join(' ').trim();
  }
}

function createMockDoc() {
  const listeners = new Map();
  const doc = {
    activeElement: null,
    createElement: tag => new MockElement(tag, doc),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
    },
    querySelector: sel => doc.body.querySelector(sel),
    querySelectorAll: sel => doc.body.querySelectorAll(sel),
  };
  doc.body = new MockElement('body', doc);
  return doc;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('tabs.mjs: compact 2-row header, keyboard nav, anti-double-click & lazy tab rendering', () => {
  it('renders explicit Quick Guide label (never ?) and 3 short tabs in VI and EN', () => {
    assert.deepEqual(TABS, ['quota', 'accounts', 'settings']);
    assert.ok(Object.isFrozen(TABS));

    for (const [pref, expectedGuide, expectedTabs] of [
      ['vi', 'Hướng dẫn nhanh', ['Hạn mức', 'Tài khoản', 'Cài đặt']],
      ['en', 'Quick Guide', ['Quota', 'Accounts', 'Settings']],
    ]) {
      const doc = createMockDoc();
      const { t } = createTranslator({ preference: pref });
      const root = doc.createElement('div');
      let guideOpened = 0;
      const selected = [];

      renderHeader({
        container: root, t, orchestratorOn: true, enabledCount: 2, activeTab: 'quota',
        onOpenGuide: () => { guideOpened += 1; },
        onSelectTab: tab => selected.push(tab),
        doc,
      });

      const guideBtn = root.querySelector('#qp-quick-guide-btn');
      assert.equal(guideBtn.textContent, expectedGuide);
      assert.notEqual(guideBtn.textContent, '?');
      guideBtn.dispatchEvent({ type: 'click' });
      assert.equal(guideOpened, 1);

      const tabButtons = root.querySelectorAll('[role="tab"]');
      assert.deepEqual(tabButtons.map(b => b.textContent), expectedTabs);
      assert.equal(tabButtons[0].getAttribute('aria-selected'), 'true');
      assert.equal(tabButtons[1].getAttribute('aria-selected'), 'false');

      tabButtons[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
      assert.equal(selected.at(-1), 'accounts');
      assert.equal(doc.activeElement, tabButtons[1]);

      tabButtons[0].dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
      assert.equal(selected.at(-1), 'settings');
      tabButtons[1].dispatchEvent({ type: 'keydown', key: 'Home' });
      assert.equal(selected.at(-1), 'quota');
      tabButtons[0].dispatchEvent({ type: 'keydown', key: 'End' });
      assert.equal(selected.at(-1), 'settings');
    }
  });

  it('renders 3 side-by-side header action buttons in exact order with Coffee CTA and VI/EN toggle callbacks', () => {
    for (const [locale, expectedCoffee, expectedGuide, nextLocale] of [
      ['vi', '☕ Mời cà phê', 'Hướng dẫn nhanh', 'en'],
      ['en', '☕ Buy a coffee', 'Quick Guide', 'vi'],
    ]) {
      const doc = createMockDoc();
      const { t } = createTranslator({ preference: locale });
      const root = doc.createElement('div');
      let coffeeClicks = 0;
      const toggledLocales = [];

      renderHeader({
        container: root, t, locale, orchestratorOn: true, enabledCount: 1, activeTab: 'quota',
        onOpenCoffee: () => { coffeeClicks += 1; },
        onToggleLocale: next => toggledLocales.push(next),
        doc,
      });

      const actionsRow = root.querySelector('.qp-header-actions');
      assert.ok(actionsRow);
      assert.deepEqual(
        actionsRow.children.map(btn => btn.id),
        ['qp-coffee-btn', 'qp-quick-guide-btn', 'qp-lang-toggle-btn'],
      );

      const [coffeeBtn, guideBtn, langBtn] = actionsRow.children;
      assert.equal(coffeeBtn.textContent, expectedCoffee);
      assert.equal(guideBtn.textContent, expectedGuide);
      assert.equal(langBtn.children.map(el => el.textContent).join(''), 'VI/EN');

      const codes = langBtn.querySelectorAll('.qp-lang-code');
      assert.equal(codes.length, 2);
      assert.equal(codes[0].textContent, 'VI');
      assert.equal(codes[1].textContent, 'EN');
      assert.equal(codes[0].dataset.active, String(locale === 'vi'));
      assert.equal(codes[1].dataset.active, String(locale === 'en'));

      coffeeBtn.dispatchEvent({ type: 'click' });
      assert.equal(coffeeClicks, 1);

      langBtn.dispatchEvent({ type: 'click' });
      assert.deepEqual(toggledLocales, [nextLocale]);
    }
  });

  it('syncStaticDomLocale translates all static shell elements in VI and EN with zero Vietnamese characters in EN', () => {
    const VI_CHAR_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
    const doc = createMockDoc();
    const specs = [
      ['h2', 'bridge-install-title'],
      ['p', 'bridge-install-desc'],
      ['p', 'bridge-install-steps'],
      ['button', 'bridge-install-button'],
      ['h2', 'coffee-title'],
      ['button', 'coffee-close'],
      ['p', 'coffee-thanks'],
      ['img', 'coffee-qr-img'],
      ['button', 'coffee-copy'],
      ['label', 'login-url-label'],
      ['button', 'open-login'],
      ['button', 'copy-login'],
      ['button', 'configure-deepseek'],
      ['summary', 'rule-summary'],
      ['button', 'rule-edit'],
      ['textarea', 'rule-text'],
      ['button', 'rule-save'],
      ['button', 'rule-cancel'],
      ['button', 'rule-reload'],
      ['button', 'add'],
      ['p', 'state'],
    ];
    const byId = new Map();
    for (const [tag, id] of specs) {
      const el = doc.createElement(tag);
      el.id = id;
      doc.body.append(el);
      byId.set(id, el);
    }
    byId.get('state').classList.add('loading');

    const win = {};
    const { t: tVi } = createTranslator({ preference: 'vi' });
    const viLabels = syncStaticDomLocale(doc, tVi, win);
    assert.equal(win.__qpStaticLabels, viLabels);
    assert.equal(byId.get('bridge-install-title').textContent, 'Chưa có bộ điều phối worker');
    assert.equal(byId.get('bridge-install-button').textContent, 'Cài đặt');
    assert.equal(byId.get('coffee-title').textContent, 'Mời cà phê');
    assert.equal(byId.get('coffee-copy').textContent, 'Sao chép STK');
    assert.equal(byId.get('coffee-close').getAttribute('aria-label'), 'Đóng');
    assert.equal(byId.get('login-url-label').textContent, 'Liên kết đăng nhập');
    assert.equal(byId.get('open-login').textContent, 'Mở bằng trình duyệt đã chọn');
    assert.equal(byId.get('copy-login').textContent, 'Sao chép liên kết');
    assert.equal(byId.get('configure-deepseek').textContent, 'Cấu hình DeepSeek');
    assert.equal(byId.get('rule-summary').textContent, 'Rule toàn máy');
    assert.equal(byId.get('rule-edit').textContent, 'Sửa rule');
    assert.equal(byId.get('rule-save').textContent, 'Lưu');
    assert.equal(byId.get('rule-cancel').textContent, 'Hủy');
    assert.equal(byId.get('rule-reload').textContent, 'Tải phiên bản mới');
    assert.equal(byId.get('state').textContent, 'Đang tải tài khoản…');

    byId.get('bridge-install-button').dataset.state = 'retry';
    const { t: tEn } = createTranslator({ preference: 'en' });
    const enLabels = syncStaticDomLocale(doc, tEn, win);
    assert.equal(win.__qpStaticLabels, enLabels);
    assert.equal(byId.get('bridge-install-title').textContent, 'Worker orchestrator not installed');
    assert.equal(byId.get('bridge-install-button').textContent, 'Try again');
    assert.equal(byId.get('coffee-title').textContent, 'Buy a coffee');
    assert.equal(byId.get('coffee-copy').textContent, 'Copy account no.');
    assert.equal(byId.get('coffee-close').getAttribute('aria-label'), 'Close');
    assert.equal(byId.get('coffee-qr-img').getAttribute('alt'), 'ACB VietQR code');
    assert.equal(byId.get('login-url-label').textContent, 'Sign-in link');
    assert.equal(byId.get('open-login').textContent, 'Open in selected browser');
    assert.equal(byId.get('copy-login').textContent, 'Copy link');
    assert.equal(byId.get('configure-deepseek').textContent, 'Configure DeepSeek');
    assert.equal(byId.get('rule-summary').textContent, 'Global orchestration rule');
    assert.equal(byId.get('rule-edit').textContent, 'Edit rule');
    assert.equal(byId.get('rule-text').getAttribute('aria-label'), 'Global orchestration rule');
    assert.equal(byId.get('rule-text').placeholder, 'Paste rule content here');
    assert.equal(byId.get('rule-save').textContent, 'Save');
    assert.equal(byId.get('rule-cancel').textContent, 'Cancel');
    assert.equal(byId.get('rule-reload').textContent, 'Reload latest version');
    assert.equal(byId.get('state').textContent, 'Loading accounts...');

    for (const [id, el] of byId.entries()) {
      for (const sample of [el.textContent, el.placeholder, el.getAttribute('aria-label'), el.getAttribute('alt')]) {
        if (sample) assert.equal(VI_CHAR_RE.test(sample), false, `EN DOM #${id} must not contain Vietnamese characters: ${sample}`);
      }
    }
    for (const [key, val] of Object.entries(enLabels)) {
      assert.equal(VI_CHAR_RE.test(val), false, `EN static label "${key}" must not contain Vietnamese characters: ${val}`);
    }
  });

  it('panel.mjs pre-accounts bridge installer formats counts, fixes zero-count ready text, and respects __qpStaticLabels', () => {
    const panelSrc = readFileSync(new URL('./panel.mjs', import.meta.url), 'utf8');
    const preAccounts = panelSrc.slice(0, panelSrc.indexOf('const accounts ='));
    assert.doesNotMatch(preAccounts, /^\s*import\b/m, 'Zero ES imports allowed before const accounts =');

    const elements = new Map();
    const win = new EventTarget();
    const posted = [];
    win.acquireVsCodeApi = () => ({ postMessage: msg => posted.push(msg) });
    const { t: tEn } = createTranslator({ preference: 'en' });
    syncStaticDomLocale(null, tEn, win);

    vm.runInNewContext(preAccounts, {
      window: win,
      Event,
      document: {
        querySelector(sel) {
          if (!elements.has(sel)) elements.set(sel, Object.assign(new EventTarget(), { hidden: true, dataset: {} }));
          return elements.get(sel);
        },
      },
    });
    win.acquireVsCodeApi();

    const btn = elements.get('#bridge-install-button');
    const status = elements.get('#bridge-install-status');
    win.dispatchEvent(new MessageEvent('message', { data: { type: 'bridgeStatus', canInstall: true, installed: false } }));

    btn.dispatchEvent(new Event('click'));
    assert.equal(btn.textContent, 'Installing...');
    assert.equal(status.textContent, 'Installing...');

    win.dispatchEvent(new MessageEvent('message', { data: { type: 'installBridge', exitCode: 0, summary: { installed: 0, skipped: 19, backedUp: 0 } } }));
    assert.equal(status.textContent, 'Worker orchestrator is ready.');
    assert.equal(btn.dataset.state, 'install');
    assert.equal(btn.textContent, 'Install');

    btn.dispatchEvent(new Event('click'));
    win.dispatchEvent(new MessageEvent('message', { data: { type: 'installBridge', exitCode: 0, summary: { installed: 2, skipped: 0, backedUp: 1 } } }));
    assert.equal(status.textContent, 'Installed 2 file(s), backed up 1.');
    assert.equal(btn.dataset.state, 'install');

    btn.dispatchEvent(new Event('click'));
    win.dispatchEvent(new MessageEvent('message', { data: { type: 'installBridge', exitCode: null, reason: 'cancelled' } }));
    assert.equal(status.textContent, 'Installation cancelled.');
    assert.equal(btn.dataset.state, 'retry');
    assert.equal(btn.textContent, 'Try again');
  });

  it('prevents double-click on orchestrator switch while toggle is in flight', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'en' });
    const root = doc.createElement('div');
    const pending = deferred();
    let calls = 0;

    renderHeader({
      container: root, t, orchestratorOn: false, enabledCount: 1, activeTab: 'quota',
      onToggleOrch: () => {
        calls += 1;
        return pending.promise;
      },
      doc,
    });

    const sw = root.querySelector('#qp-orch-switch');
    assert.equal(sw.getAttribute('role'), 'switch');
    assert.equal(sw.getAttribute('aria-checked'), 'false');
    sw.dispatchEvent({ type: 'click' });
    assert.equal(sw.disabled, true);
    sw.dispatchEvent({ type: 'click' });
    assert.equal(calls, 1);

    pending.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sw.disabled, false);
  });

  it('lazily renders ONLY the active tab panel and skips inactive renderers', () => {
    const doc = createMockDoc();
    const host = doc.createElement('div');
    const calls = { quota: 0, accounts: 0, settings: 0 };
    const renderers = {
      quota: p => {
        calls.quota += 1;
        p.append(doc.createElement('div'));
      },
      accounts: p => {
        calls.accounts += 1;
        p.append(doc.createElement('ul'));
      },
      settings: p => {
        calls.settings += 1;
        p.append(doc.createElement('section'));
      },
    };

    const panel1 = renderTabPanel({ container: host, activeTab: 'quota', renderers, doc });
    assert.equal(panel1.getAttribute('role'), 'tabpanel');
    assert.equal(panel1.id, 'qp-panel-quota');
    assert.deepEqual(calls, { quota: 1, accounts: 0, settings: 0 });
    assert.equal(host.children.length, 1);

    const panel2 = renderTabPanel({ container: host, activeTab: 'settings', renderers, doc });
    assert.equal(panel2.id, 'qp-panel-settings');
    assert.deepEqual(calls, { quota: 1, accounts: 0, settings: 1 });
    assert.equal(host.children.length, 1);
  });
});

describe('onboarding.mjs & quota-tab.mjs: first-run clean slate, skeleton, 2-tier cards, errors & daily cost', () => {
  it('renders Clean First-Run Slate with ONLY Antigravity + empty card (zero phantom cards)', () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const root = doc.createElement('div');
    let addClicks = 0;
    let guideClicks = 0;

    renderQuotaTab({
      container: root,
      t,
      state: {
        runMode: 'first_run_clean',
        antigravity: [{ label: 'Claude / Gemini', windows: [{ window: '5h', remaining: 85 }] }],
        accounts: [{ id: 'codex', name: 'Phantom Codex', enabled: true }],
      },
      onAddAccount: () => { addClicks += 1; },
      onOpenGuide: () => { guideClicks += 1; },
      doc,
    });

    assert.ok(root.querySelector('[data-card="antigravity"]'));
    assert.ok(root.querySelector('[data-first-run="true"]'));
    assert.equal(root.querySelectorAll('.qp-quota-card').length, 0);
    assert.equal(root.querySelector('.qp-daily-cost'), null);

    const addBtn = root.querySelector('[data-action="add-account"]');
    const guideBtn = root.querySelector('[data-action="quick-guide"]');
    assert.equal(addBtn.textContent, '+ Thêm tài khoản / API');
    assert.equal(guideBtn.textContent, 'Hướng dẫn nhanh');
    addBtn.dispatchEvent({ type: 'click' });
    guideBtn.dispatchEvent({ type: 'click' });
    assert.equal(addClicks, 1);
    assert.equal(guideClicks, 1);
  });

  it('renders Ready Banner and 3-step Quick Guide closing on button, backdrop, and Escape', () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'en' });
    const bannerHost = doc.createElement('div');
    let dismissed = 0;
    renderReadyBanner({ container: bannerHost, t, onDismiss: () => { dismissed += 1; }, doc });
    assert.match(bannerHost.getAllText(), /All set!/);
    bannerHost.querySelector('[data-action="dismiss-ready"]').dispatchEvent({ type: 'click' });
    assert.equal(dismissed, 1);
    assert.equal(bannerHost.children.length, 0);

    const dialog = doc.createElement('dialog');
    let closedCount = 0;
    renderQuickGuideDialog({
      dialog, t, shortcut: detectIncognitoShortcut('darwin'), onClose: () => { closedCount += 1; }, doc,
    });
    assert.equal(dialog.open, true);
    assert.equal(dialog.querySelectorAll('.qp-guide-step').length, 3);
    assert.match(dialog.getAllText(), /Cmd\+Shift\+N/);

    dialog.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(dialog.open, false);
    assert.equal(closedCount, 1);

    // Re-open and test backdrop click (must not stack duplicate listeners).
    renderQuickGuideDialog({
      dialog, t, shortcut: detectIncognitoShortcut('linux'), onClose: () => { closedCount += 1; }, doc,
    });
    assert.equal(dialog.open, true);
    assert.match(dialog.getAllText(), /Ctrl\+Shift\+N/);
    dialog.dispatchEvent({ type: 'click', target: dialog });
    assert.equal(dialog.open, false);
    assert.equal(closedCount, 2);

    // Standalone first-run card smoke check.
    const emptyHost = doc.createElement('div');
    renderFirstRunCard({ container: emptyHost, t, doc });
    assert.equal(emptyHost.querySelector('[data-action="quick-guide"]').textContent, 'Quick Guide');
  });

  it('renders skeleton loading state, then 2-tier quota cards (balance, resting, error + Fix now) and daily cost', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'en' });
    const root = doc.createElement('div');

    renderQuotaTab({ container: root, t, state: { loading: true }, doc });
    assert.equal(root.querySelectorAll('.qp-skeleton-card').length, 3);

    const pricing = loadPricingTable({ pricesUsdPerMillion: { deepseek: { 'deepseek-chat': { cacheMiss: 0.27, output: 1.1 } } } });
    const dailyCost = summarizeDailyUsage([{ provider: 'deepseek', model: 'deepseek-chat', inputTokens: 100_000, outputTokens: 50_000 }], pricing);

    const fixDeferred = deferred();
    const fixed = [];
    renderQuotaTab({
      container: root,
      t,
      state: {
        runMode: 'configured',
        locale: 'en',
        showReadyBanner: true,
        antigravity: [{ label: 'Antigravity', windows: [{ window: '5h', remaining: 70 }] }],
        accounts: [
          { id: 'codex1', displayName: 'Main Codex', remainingPct: 82, status: 'READY', usedSlots: 1, maxSlots: 4, running: 1 },
          { id: 'deepseek-1', displayName: 'DeepSeek Work', balance: { state: 'ok', balances: [{ currency: 'USD', total: '14.50' }] }, status: 'READY', maxSlots: 4 },
          { id: 'codex2', displayName: 'Backup Codex', remainingPct: 0, status: 'COOLDOWN', cooldownSeconds: 5400, maxSlots: 4 },
          { id: 'bad-api', displayName: 'Broken API', error: { status: 401 }, maxSlots: 2 },
          { id: 'disabled-1', displayName: 'Paused Pool', enabled: false },
        ],
        dailyCost,
      },
      onFixAccount: acc => {
        fixed.push(acc.id);
        return fixDeferred.promise;
      },
      doc,
    });

    const cards = root.querySelectorAll('.qp-quota-card');
    assert.equal(cards.length, 4); // disabled-1 excluded!
    assert.match(cards[0].getAllText(), /Main Codex/);
    assert.match(cards[0].getAllText(), /82% left/);
    assert.match(cards[0].getAllText(), /1\/4 active/);
    assert.match(cards[1].getAllText(), /Balance: 14\.50 USD/);
    assert.match(cards[2].getAllText(), /Resting · resets in 1h 30m/);
    assert.match(cards[3].getAllText(), /API key or sign-in expired/);
    assert.match(root.querySelector('.qp-daily-cost').textContent, /Today: ~\$0\.08 · 150k tokens/);

    const fixBtn = cards[3].querySelector('[data-action="fix-account"]');
    assert.equal(fixBtn.textContent, 'Fix now');
    fixBtn.dispatchEvent({ type: 'click' });
    assert.equal(fixBtn.disabled, true);
    fixBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(fixed, ['bad-api']);
    fixDeferred.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fixBtn.disabled, false);

    // Vietnamese locale preserves comma decimal formatting for balances.
    const { t: tVi } = createTranslator({ preference: 'vi' });
    const viRoot = doc.createElement('div');
    renderQuotaTab({
      container: viRoot,
      t: tVi,
      state: {
        runMode: 'configured',
        locale: 'vi',
        accounts: [
          { id: 'deepseek-1', displayName: 'DeepSeek', balance: { state: 'ok', balances: [{ currency: 'USD', total: '14.50' }] }, status: 'READY', maxSlots: 4 },
        ],
      },
      doc,
    });
    assert.match(viRoot.querySelector('.qp-quota-card').getAllText(), /Số dư: 14,50 USD/);
  });
});

describe('accounts-tab.mjs: reorder, anti-double-click toggle, card popover Esc/outside-click & safe delete', () => {
  it('reorders via arrow buttons and drag-drop, guards toggle switch, and manages card-anchored popover', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const root = doc.createElement('div');
    doc.body.append(root);

    const reorders = [];
    const toggleDeferred = deferred();
    const toggles = [];
    const actions = [];

    renderAccountsTab({
      container: root,
      t,
      state: {
        accounts: [
          { id: 'codex1', displayName: 'Acc Chính', pool: 'codex', enabled: true, status: 'READY' },
          { id: 'ds1', displayName: 'DeepSeek API', provider: 'deepseek', enabled: true, status: 'READY' },
        ],
      },
      onReorder: (id, target) => reorders.push([id, target]),
      onToggleEnabled: (acc, next) => {
        toggles.push([acc.id, next]);
        return toggleDeferred.promise;
      },
      onRename: acc => actions.push(['rename', acc.id]),
      onEdit: acc => actions.push(['edit', acc.id]),
      onDuplicate: acc => actions.push(['duplicate', acc.id]),
      onDelete: acc => actions.push(['delete', acc.id]),
      doc,
    });

    const rows = root.querySelectorAll('.qp-account-row');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('[data-action="move-up"]').disabled, true);
    assert.equal(rows[1].querySelector('[data-action="move-down"]').disabled, true);

    rows[0].querySelector('[data-action="move-down"]').dispatchEvent({ type: 'click' });
    rows[1].querySelector('[data-action="move-up"]').dispatchEvent({ type: 'click' });
    assert.deepEqual(reorders, [['codex1', 1], ['ds1', 0]]);

    // Drag-drop reorder from row 0 onto row 1.
    rows[0].querySelector('.qp-drag-handle').dispatchEvent({ type: 'dragstart' });
    rows[1].dispatchEvent({ type: 'dragover' });
    rows[1].dispatchEvent({ type: 'drop' });
    assert.deepEqual(reorders.at(-1), ['codex1', 1]);

    // Anti-double-click toggle lock.
    const sw = rows[0].querySelector('[data-action="toggle-enabled"]');
    sw.dispatchEvent({ type: 'click' });
    assert.equal(sw.disabled, true);
    sw.dispatchEvent({ type: 'click' });
    assert.equal(toggles.length, 1);
    toggleDeferred.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sw.disabled, false);

    // Popover open on Monthly Plan row omits Duplicate, Esc closes and restores focus.
    const menuBtn0 = rows[0].querySelector('[data-action="more-actions"]');
    menuBtn0.dispatchEvent({ type: 'click' });
    let menu = rows[0].querySelector('[role="menu"]');
    assert.ok(menu);
    assert.deepEqual(
      menu.querySelectorAll('[role="menuitem"]').map(el => el.textContent),
      ['Đổi tên', 'Sửa', 'Xóa'],
    );
    assert.equal(menuBtn0.getAttribute('aria-expanded'), 'true');

    doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    assert.equal(rows[0].querySelector('[role="menu"]'), null);
    assert.equal(menuBtn0.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, menuBtn0);

    // Re-open on last row (API row, flips up, includes Duplicate) and close on outside click.
    const menuBtn1 = rows[1].querySelector('[data-action="more-actions"]');
    menuBtn1.dispatchEvent({ type: 'click' });
    menu = rows[1].querySelector('[role="menu"]');
    assert.ok(menu.classList.contains('qp-popover-up'));
    assert.deepEqual(
      menu.querySelectorAll('[role="menuitem"]').map(el => el.textContent),
      ['Đổi tên', 'Sửa', 'Nhân bản', 'Xóa'],
    );
    doc.dispatchEvent({ type: 'click', target: doc.body });
    assert.equal(rows[1].querySelector('[role="menu"]'), null);

    // Click Duplicate action on API row.
    menuBtn1.dispatchEvent({ type: 'click' });
    rows[1].querySelector('[data-action="duplicate"]').dispatchEvent({ type: 'click' });
    assert.deepEqual(actions, [['duplicate', 'ds1']]);

    // Hidden rows use dedicated Restore label instead of generic Confirm.
    const restored = [];
    renderAccountsTab({
      container: root,
      t,
      state: { accounts: [], hidden: ['codex2'] },
      onRestore: id => restored.push(id),
      doc,
    });
    const restoreBtn = root.querySelector('[data-action="restore-account"]');
    assert.equal(restoreBtn.textContent, 'Hiện lại');
    restoreBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(restored, ['codex2']);
  });

  it('shows reassuring safe delete copy and last-account warning only when isLastEnabled', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const dialog = doc.createElement('dialog');
    let confirmed = 0;
    let cancelled = 0;

    openSafeDeleteDialog({
      dialog, t, accountName: 'Acc Chính', isLastEnabled: true,
      onConfirm: () => { confirmed += 1; },
      onCancel: () => { cancelled += 1; },
      doc,
    });
    assert.equal(dialog.open, true);
    assert.match(dialog.getAllText(), /chỉ gỡ khỏi Quota Panel, không ảnh hưởng tài khoản thật/);
    assert.ok(dialog.querySelector('[data-last-warning="true"]'));

    dialog.querySelector('[data-action="cancel-delete"]').dispatchEvent({ type: 'click' });
    assert.equal(dialog.open, false);
    assert.equal(cancelled, 1);

    const pending = deferred();
    openSafeDeleteDialog({
      dialog, t, accountName: 'DeepSeek', isLastEnabled: false,
      onConfirm: () => {
        confirmed += 1;
        return pending.promise;
      },
      doc,
    });
    assert.equal(dialog.querySelector('[data-last-warning="true"]'), null);
    const confirmBtn = dialog.querySelector('[data-action="confirm-delete"]');
    confirmBtn.dispatchEvent({ type: 'click' });
    confirmBtn.dispatchEvent({ type: 'click' });
    assert.equal(confirmed, 1);
    assert.equal(dialog.open, true); // stays open until async confirm resolves
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(dialog.open, false);
  });
});

describe('add-account-modal.mjs: payment-model grouping, deploy.com in Top 6, zero Local LLM', () => {
  it('groups Monthly Plan vs API Key, includes deploy.com in Top 6, expands More providers, and has zero Local LLM', () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const root = doc.createElement('div');
    const chosenPlans = [];
    const chosenApis = [];

    renderAddAccountPicker({
      container: root, t, shortcut: 'Cmd+Shift+N',
      onChoosePlan: p => chosenPlans.push(p.id),
      onChooseApi: a => chosenApis.push(a.id),
      doc,
    });

    const planGroup = root.querySelector('[data-group="plan"]');
    const apiGroup = root.querySelector('[data-group="api"]');
    assert.match(planGroup.getAllText(), /Gói tháng \(Đăng nhập\)/);
    assert.match(planGroup.getAllText(), /Cmd\+Shift\+N/);
    assert.match(apiGroup.getAllText(), /Trả theo lượt \(API Key\)/);

    const planButtons = planGroup.querySelectorAll('.qp-provider-btn');
    assert.equal(planButtons.length, 3);
    assert.deepEqual(planButtons.map(b => b.dataset.provider), ['codex', 'claude', 'gemini']);
    for (const btn of planButtons) {
      assert.equal(btn.disabled, false);
      assert.equal(btn.dataset.comingSoon, undefined);
      btn.dispatchEvent({ type: 'click' });
    }
    assert.deepEqual(chosenPlans, ['codex', 'claude', 'gemini']);
    assert.match(planButtons[1].getAllText(), /Claude Code/i);
    assert.match(planButtons[2].getAllText(), /Gemini CLI/i);

    const enDoc = createMockDoc();
    const { t: tEn } = createTranslator({ preference: 'en' });
    const enRoot = enDoc.createElement('div');
    const enPlans = [];
    renderAddAccountPicker({
      container: enRoot, t: tEn, onChoosePlan: p => enPlans.push(p.id), doc: enDoc,
    });
    const enPlanBtns = enRoot.querySelector('[data-group="plan"]').querySelectorAll('.qp-provider-btn');
    assert.match(enPlanBtns[1].getAllText(), /Claude Code CLI/i);
    assert.match(enPlanBtns[2].getAllText(), /Gemini CLI/i);
    enPlanBtns[1].dispatchEvent({ type: 'click' });
    enPlanBtns[2].dispatchEvent({ type: 'click' });
    assert.deepEqual(enPlans, ['claude', 'gemini']);

    const top6 = apiGroup.querySelector('[data-api-list="popular"]').querySelectorAll('.qp-provider-btn');
    assert.equal(top6.length, 6);
    const customBtn = top6.find(b => b.dataset.provider === 'custom');
    assert.ok(customBtn);
    assert.match(customBtn.getAllText(), /deploy\.com/);
    customBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(chosenApis, ['custom']);

    const moreGrid = apiGroup.querySelector('[data-api-list="more"]');
    const moreToggle = apiGroup.querySelector('[data-action="toggle-more"]');
    assert.equal(moreGrid.hidden, true);
    moreToggle.dispatchEvent({ type: 'click' });
    assert.equal(moreGrid.hidden, false);
    assert.equal(moreToggle.getAttribute('aria-expanded'), 'true');
    assert.ok(moreGrid.querySelectorAll('.qp-provider-btn').length >= 10);

    const fullText = root.getAllText().toLowerCase();
    for (const forbidden of ['ollama', 'lm studio', 'lmstudio', 'vllm', 'local llm']) {
      assert.equal(fullText.includes(forbidden), false, `Must not contain Local LLM option: ${forbidden}`);
    }
  });
});

describe('api-form.mjs: password DOM wipe, live URL normalization, model discovery & error preservation', () => {
  it('shows live URL normalization, toggles password visibility, discovers & filters models, and wipes key on submit/cancel', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'en' });
    const root = doc.createElement('div');
    const customPreset = getProviderPreset('custom');
    const saved = [];
    let cancelled = 0;

    const form = renderApiForm({
      container: root,
      t,
      preset: customPreset,
      onTestConnection: async req => ({
        ok: true,
        models: ['deepseek-chat', 'claude-sonnet-4-5', 'gpt-4o'],
        echoBase: req.baseUrl,
      }),
      onSave: async payload => {
        saved.push(payload);
        return { ok: true };
      },
      onCancel: () => { cancelled += 1; },
      doc,
    });

    const keyInput = form.querySelector('#qp-api-key');
    const toggleBtn = form.querySelector('[data-action="toggle-key"]');
    const urlInput = form.querySelector('#qp-api-url');
    const urlPreview = form.querySelector('#qp-api-url-preview');
    const modelInput = form.querySelector('#qp-api-model');
    const nameInput = form.querySelector('#qp-api-name');

    assert.equal(keyInput.type, 'password');
    toggleBtn.dispatchEvent({ type: 'click' });
    assert.equal(keyInput.type, 'text');
    assert.equal(toggleBtn.getAttribute('aria-pressed'), 'true');

    urlInput.value = 'deploy.com';
    urlInput.dispatchEvent({ type: 'input' });
    assert.match(urlPreview.textContent, /https:\/\/deploy\.com\/v1/);
    assert.equal(urlPreview.dataset.state, 'ok');

    // Invalid localhost URL triggers error preview.
    urlInput.value = 'https://localhost:8080/v1';
    urlInput.dispatchEvent({ type: 'input' });
    assert.equal(urlPreview.dataset.state, 'error');
    assert.equal(urlInput.getAttribute('aria-invalid'), 'true');

    // Restore valid reseller URL and test connection.
    urlInput.value = 'https://deploy.com/v1/chat/completions';
    urlInput.dispatchEvent({ type: 'input' });
    keyInput.value = TEST_CRED;
    nameInput.value = 'Deploy Reseller';

    form.querySelector('[data-action="test-connection"]').dispatchEvent({ type: 'click' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(modelInput.value, 'deepseek-chat');
    assert.equal(form.querySelectorAll('.qp-model-option').length, 3);

    // Searchable filter narrows model options.
    modelInput.value = 'claude';
    modelInput.dispatchEvent({ type: 'input' });
    const filtered = form.querySelectorAll('.qp-model-option');
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].textContent, 'claude-sonnet-4-5');
    filtered[0].dispatchEvent({ type: 'click' });
    assert.equal(modelInput.value, 'claude-sonnet-4-5');

    // Submit immediately wipes keyInput.value AND resets type="password".
    form.dispatchEvent({ type: 'submit' });
    assert.equal(keyInput.value, '');
    assert.equal(keyInput.type, 'password');
    await Promise.resolve();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].baseUrl, 'https://deploy.com/v1');
    assert.equal(saved[0].apiKey, TEST_CRED);
    assert.equal(saved[0].model, 'claude-sonnet-4-5');

    // Cancel also immediately wipes keyInput.value.
    keyInput.value = TEST_CRED;
    keyInput.type = 'text';
    form.querySelector('[data-action="cancel"]').dispatchEvent({ type: 'click' });
    assert.equal(keyInput.value, '');
    assert.equal(keyInput.type, 'password');
    assert.equal(cancelled, 1);

    // Dialog cancel/close events also immediately wipe plaintext key input (SEC-02).
    keyInput.value = TEST_CRED;
    keyInput.type = 'text';
    root.dispatchEvent({ type: 'cancel' });
    assert.equal(keyInput.value, '');
    assert.equal(keyInput.type, 'password');

    keyInput.value = TEST_CRED;
    keyInput.type = 'text';
    root.dispatchEvent({ type: 'close' });
    assert.equal(keyInput.value, '');
    assert.equal(keyInput.type, 'password');
  });

  it('preserves form values and displays plain-language redacted inline error on test failure', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const root = doc.createElement('div');
    const pendingTest = deferred();
    let testCalls = 0;

    const form = renderApiForm({
      container: root,
      t,
      preset: getProviderPreset('deepseek'),
      onTestConnection: () => {
        testCalls += 1;
        return pendingTest.promise;
      },
      doc,
    });

    const keyInput = form.querySelector('#qp-api-key');
    const nameInput = form.querySelector('#qp-api-name');
    nameInput.value = 'DeepSeek Chính';
    keyInput.value = TEST_CRED;

    const testBtn = form.querySelector('[data-action="test-connection"]');
    testBtn.dispatchEvent({ type: 'click' });
    assert.equal(testBtn.disabled, true);
    testBtn.dispatchEvent({ type: 'click' });
    assert.equal(testCalls, 1);

    pendingTest.resolve({ ok: false, error: { status: 401, raw: TEST_CRED } });
    await Promise.resolve();
    await Promise.resolve();

    const errEl = form.querySelector('#qp-api-error');
    assert.equal(errEl.hidden, false);
    assert.match(errEl.textContent, /Chưa kết nối được/);
    assert.equal(errEl.textContent.includes(TEST_CRED), false);
    assert.equal(nameInput.value, 'DeepSeek Chính');
  });
});

describe('settings-tab.mjs: language switch, Ping, assistant actions, VI/EN coffee & advanced cleanup', () => {
  it('renders language selector, 1-tap Ping with busy lock, assistant triggers, coffee modes, and advanced details', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const root = doc.createElement('div');
    const events = [];
    const pingDeferred = deferred();
    let pingCalls = 0;

    renderSettingsTab({
      container: root,
      t,
      state: { locale: 'vi', localePreference: 'auto', ruleCustomized: false },
      handlers: {
        onChangeLocale: v => events.push(['locale', v]),
        onPing: () => {
          pingCalls += 1;
          return pingDeferred.promise;
        },
        onOpenGuide: () => events.push(['guide']),
        onCustomizeRule: () => events.push(['customize']),
        onResetRule: () => ({ ok: true }),
        onInstallMissingTools: () => ({ ok: true }),
        onCopyDiagnostics: () => ({ ok: true }),
        onOpenSupport: info => events.push(['support', info.mode, info.locale]),
        onCleanupRule: () => ({ ok: true }),
        onEditRawRule: () => events.push(['raw-rule']),
      },
      doc,
    });

    const select = root.querySelector('#qp-lang-select');
    assert.equal(select.value, 'auto');
    select.value = 'en';
    select.dispatchEvent({ type: 'change' });
    assert.deepEqual(events.at(-1), ['locale', 'en']);

    const pingBtn = root.querySelector('[data-action="ping"]');
    pingBtn.dispatchEvent({ type: 'click' });
    assert.equal(pingBtn.disabled, true);
    pingBtn.dispatchEvent({ type: 'click' });
    assert.equal(pingCalls, 1);

    pingDeferred.resolve([
      { id: 'codex1', name: 'Acc Chính', ok: true, latencyMs: 142 },
      { id: 'ds1', name: 'DeepSeek', ok: false, message: 'API Key đã hết hạn' },
    ]);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(pingBtn.disabled, false);
    const pingRows = root.querySelectorAll('.qp-ping-row');
    assert.equal(pingRows.length, 2);
    assert.equal(pingRows[0].dataset.tone, 'ok');
    assert.match(pingRows[0].textContent, /142 ms/);
    assert.equal(pingRows[1].dataset.tone, 'fail');
    assert.match(pingRows[1].textContent, /API Key đã hết hạn/);

    // Raw rule controller unhides/opens .rule-details and re-hides on close/Escape (SET-01).
    const ruleDetails = doc.createElement('details');
    ruleDetails.hidden = true;
    ruleDetails.open = false;
    const ruleForm = doc.createElement('form');
    ruleForm.hidden = true;
    const ruleText = doc.createElement('textarea');
    const ruleSave = doc.createElement('button');
    const ruleCancel = doc.createElement('button');
    const ruleReload = doc.createElement('button');
    ruleReload.hidden = true;
    ruleForm.append(ruleText, ruleSave, ruleCancel, ruleReload);
    ruleDetails.append(ruleForm);
    let currentRule = { revision: 'a'.repeat(64), text: '# Nano Rule\n' };
    const ctrl = createRawRuleController({
      els: { ruleDetails, ruleForm, ruleText, ruleSave, ruleCancel, ruleReload },
      getRule: () => currentRule,
      setRule: next => { currentRule = next; },
      getTranslator: () => createTranslator({ preference: 'en' }),
      loadRuleState: async () => {},
      requestRuleSave: async () => ({ status: 'ok', result: currentRule }),
      onFailure: () => {},
      onSaved: () => {},
    });
    ctrl.bind();
    await ctrl.open();
    assert.equal(ruleDetails.hidden, false);
    assert.equal(ruleDetails.open, true);
    assert.equal(ruleForm.hidden, false);
    assert.equal(ruleText.value, '# Nano Rule\n');
    assert.equal(ruleSave.textContent, 'Save');
    assert.equal(ruleCancel.textContent, 'Cancel');
    ruleForm.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(ruleForm.hidden, true);
    assert.equal(ruleDetails.open, false);
    assert.equal(ruleDetails.hidden, true);

    root.querySelector('[data-action="quick-guide"]').dispatchEvent({ type: 'click' });
    root.querySelector('[data-action="customize-rule"]').dispatchEvent({ type: 'click' });
    root.querySelector('[data-action="support"]').dispatchEvent({ type: 'click' });
    assert.ok(events.some(e => e[0] === 'support' && e[1] === 'vietqr' && e[2] === 'vi'));

    const adv = root.querySelector('details[data-section="advanced"]');
    assert.ok(adv);
    adv.querySelector('[data-action="cleanup-rule"]').dispatchEvent({ type: 'click' });
    assert.match(root.querySelector('.qp-settings-status').textContent, /Đã dọn sạch luật/);
    adv.querySelector('[data-action="edit-raw-rule"]').dispatchEvent({ type: 'click' });
    assert.ok(events.some(e => e[0] === 'raw-rule'));

    // EN mode reveals soft international text instead of VietQR.
    const enDoc = createMockDoc();
    const { t: tEn } = createTranslator({ preference: 'en' });
    const enRoot = enDoc.createElement('div');
    const enModes = [];
    renderSettingsTab({
      container: enRoot,
      t: tEn,
      state: { locale: 'en', localePreference: 'en' },
      handlers: { onOpenSupport: info => enModes.push(info.mode) },
      doc: enDoc,
    });
    const intlBox = enRoot.querySelector('[data-support-mode="international"]');
    assert.equal(intlBox.hidden, true);
    enRoot.querySelector('[data-action="support"]').dispatchEvent({ type: 'click' });
    assert.equal(intlBox.hidden, false);
    assert.deepEqual(enModes, ['international']);

    assert.ok(root.querySelector('[data-section="update"]'));
    assert.ok(root.querySelector('[data-section="alerts"]'));
    assert.ok(root.querySelector('[data-section="backup"]'));

    // MINOR-4a: statusEl is positioned right after Backup and before Assistant (visible near Update/Alerts/Backup)
    const sectionOrder = root.children.map(el => el.dataset.section || el.className);
    const backupIdx = sectionOrder.indexOf('backup');
    const assistantIdx = sectionOrder.indexOf('assistant');
    const statusIdx = sectionOrder.findIndex(v => v.includes('qp-settings-status'));
    assert.equal(statusIdx, backupIdx + 1);
    assert.ok(statusIdx < assistantIdx);

    // MINOR-2: statusMessage hydrates across re-renders so trailing host updates do not wipe restore status
    const hydratedRoot = doc.createElement('div');
    renderSettingsTab({
      container: hydratedRoot,
      t,
      state: { locale: 'vi', localePreference: 'vi', statusMessage: 'Đã khôi phục cấu hình an toàn.' },
      handlers: {},
      doc,
    });
    assert.equal(hydratedRoot.querySelector('.qp-settings-status').textContent, 'Đã khôi phục cấu hình an toàn.');
  });
});

describe('phase2-settings.mjs: alerts thresholds, 0%-key backup/restore preview & release update banner', () => {
  it('clamps alert thresholds, guards Save against double-click, and updates status', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'en' });
    const statusEl = doc.createElement('p');
    const saved = [];
    const pending = deferred();

    const section = buildAlertsSection(
      t,
      { enabled: false, lowQuotaPercent: 99, lowBalanceUsd: 0.01 },
      payload => {
        saved.push(payload);
        return pending.promise;
      },
      statusEl,
      doc,
    );

    const checkbox = section.querySelector('#qp-alerts-enabled');
    const quotaInput = section.querySelector('#qp-alerts-quota');
    const balanceInput = section.querySelector('#qp-alerts-balance');
    const saveBtn = section.querySelector('[data-action="save-alerts"]');

    assert.equal(checkbox.checked, false);
    assert.equal(quotaInput.value, '90');
    assert.equal(balanceInput.value, '0.1');
    assert.equal(quotaInput.getAttribute('min'), '1');
    assert.equal(quotaInput.getAttribute('max'), '90');
    assert.equal(balanceInput.getAttribute('min'), '0.1');
    assert.equal(balanceInput.getAttribute('max'), '1000');

    checkbox.checked = true;
    quotaInput.value = '0';
    balanceInput.value = '1234.567';
    saveBtn.dispatchEvent({ type: 'click' });
    assert.equal(saveBtn.disabled, true);
    saveBtn.dispatchEvent({ type: 'click' });
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { enabled: true, lowQuotaPercent: 1, lowBalanceUsd: 1000 });
    assert.equal(quotaInput.value, '1');
    assert.equal(balanceInput.value, '1000');

    pending.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(saveBtn.disabled, false);
    assert.equal(statusEl.textContent, 'Alert limits saved.');

    // Failed save does not display saved status.
    const errStatus = doc.createElement('p');
    const errSec = buildAlertsSection(t, null, () => ({ ok: false, message: 'Write failed' }), errStatus, doc);
    errSec.querySelector('[data-action="save-alerts"]').dispatchEvent({ type: 'click' });
    assert.equal(errStatus.textContent, 'Write failed');
  });

  it('shows 0%-key backup note, guards Export, previews restore counts, clears textarea after Apply', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'vi' });
    const statusEl = doc.createElement('p');
    const exportDeferred = deferred();
    const applyDeferred = deferred();
    const applied = [];
    let exportCalls = 0;

    const section = buildBackupSection(
      t,
      {
        onExportBackup: () => {
          exportCalls += 1;
          return exportDeferred.promise;
        },
        onPreviewRestore: raw => {
          if (raw === 'bad') return { ok: false };
          return {
            ok: true,
            plan: {
              poolsToAdd: [{ id: 'deepseek' }, { id: 'openrouter' }],
              poolsToUpdate: [{ id: 'openai' }],
              apiPoolsNeedingKey: [{ id: 'deepseek' }, { id: 'openrouter' }],
            },
          };
        },
        onApplyRestore: raw => {
          applied.push(raw);
          return applyDeferred.promise;
        },
      },
      statusEl,
      doc,
    );

    assert.match(section.querySelector('[data-backup-note="zero-key"]').textContent, /0%\s*API Key/i);

    const exportBtn = section.querySelector('[data-action="export-backup"]');
    exportBtn.dispatchEvent({ type: 'click' });
    assert.equal(exportBtn.disabled, true);
    exportBtn.dispatchEvent({ type: 'click' });
    assert.equal(exportCalls, 1);
    exportDeferred.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(exportBtn.disabled, false);
    assert.match(statusEl.textContent, /0%\s*API Key/i);

    const input = section.querySelector('#qp-backup-input');
    const previewBtn = section.querySelector('[data-action="preview-backup"]');
    const applyBtn = section.querySelector('[data-action="apply-backup"]');
    const previewEl = section.querySelector('[data-backup-preview="true"]');
    assert.equal(applyBtn.disabled, true);
    assert.equal(previewEl.hidden, true);

    // Invalid payload keeps Apply disabled.
    input.value = 'bad';
    previewBtn.dispatchEvent({ type: 'click' });
    assert.equal(applyBtn.disabled, true);
    assert.equal(previewEl.hidden, false);
    assert.equal(previewEl.dataset.tone, 'error');

    // Valid payload displays {add, update, keys} summary and enables Apply.
    input.value = '{"schemaVersion":1,"containsSecrets":false,"data":{"pools":[]}}';
    previewBtn.dispatchEvent({ type: 'click' });
    assert.equal(applyBtn.disabled, false);
    assert.equal(previewEl.dataset.tone, 'ok');
    assert.match(previewEl.textContent, /thêm 2, cập nhật 1.*2 tài khoản API/);

    // Editing textarea invalidates preview and disables Apply.
    input.dispatchEvent({ type: 'input' });
    assert.equal(applyBtn.disabled, true);
    assert.equal(previewEl.hidden, true);

    // Re-preview and Apply clears textarea and stays disabled after apply.
    previewBtn.dispatchEvent({ type: 'click' });
    assert.equal(applyBtn.disabled, false);
    applyBtn.dispatchEvent({ type: 'click' });
    assert.equal(applyBtn.disabled, true);
    applyBtn.dispatchEvent({ type: 'click' });
    assert.equal(applied.length, 1);

    applyDeferred.resolve({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(input.value, '');
    assert.equal(applyBtn.disabled, true);
    assert.equal(previewEl.hidden, true);
    assert.equal(statusEl.textContent, 'Đã khôi phục cấu hình an toàn.');

    // BLOCKER-1 & MINOR-2: preview shows skipped native count, apply shows apiPoolsNeedingKey + skipped, and runtime error never shows backupInvalid
    const statusEvents = [];
    const status2 = doc.createElement('p');
    let nextApplyResp = {
      ok: true,
      applied: { poolsAdded: 1, poolsUpdated: 0, poolsSkipped: 2 },
      apiPoolsNeedingKey: [{ id: 'openrouter-1', name: 'OpenRouter Main' }],
      skippedPools: [{ id: 'codex1' }, { id: 'claude1' }],
    };
    const section2 = buildBackupSection(
      createTranslator({ preference: 'en' }).t,
      {
        onStatusChange: msg => statusEvents.push(msg),
        onPreviewRestore: () => ({
          ok: true,
          plan: {
            poolsToAdd: [{ id: 'openrouter-1' }],
            poolsToUpdate: [],
            poolsSkipped: [{ id: 'codex1' }, { id: 'claude1' }],
            apiPoolsNeedingKey: [{ id: 'openrouter-1', name: 'OpenRouter Main' }],
          },
        }),
        onApplyRestore: () => nextApplyResp,
      },
      status2,
      doc,
    );
    const input2 = section2.querySelector('#qp-backup-input');
    const previewBtn2 = section2.querySelector('[data-action="preview-backup"]');
    const applyBtn2 = section2.querySelector('[data-action="apply-backup"]');
    const previewEl2 = section2.querySelector('[data-backup-preview="true"]');
    input2.value = '{"schemaVersion":1,"containsSecrets":false,"data":{"pools":[]}}';
    previewBtn2.dispatchEvent({ type: 'click' });
    assert.match(previewEl2.textContent, /Skipped 2 sign-in\/unsupported/);
    applyBtn2.dispatchEvent({ type: 'click' });
    assert.match(status2.textContent, /Settings restored safely\./);
    assert.match(status2.textContent, /OpenRouter Main/);
    assert.match(status2.textContent, /Skipped 2/);
    assert.equal(statusEvents.at(-1), status2.textContent);

    // Runtime failure with errors[] (no message) must display actual error, NOT backupInvalid
    nextApplyResp = { ok: false, reason: 'runtime_failed', errors: ['Registry revision conflict'] };
    input2.value = '{"schemaVersion":1,"containsSecrets":false,"data":{"pools":[]}}';
    previewBtn2.dispatchEvent({ type: 'click' });
    applyBtn2.dispatchEvent({ type: 'click' });
    assert.equal(previewEl2.dataset.tone, 'error');
    assert.equal(previewEl2.textContent, 'Registry revision conflict');
    assert.doesNotMatch(previewEl2.textContent, /invalid or contains sensitive data/i);
  });

  it('buildPanelViewModel surfaces claude1/gemini1 accounts and cooldownUntil timers cleanly', () => {
    const futureMs = Date.now() + 90_000;
    const vm = buildPanelViewModel({
      snapshot: {
        version: 1,
        revision: 'a'.repeat(64),
        order: ['codex', 'cline'],
        rows: [
          { id: 'codex', name: 'Codex', pool: 'codex', engine: 'codex', enabled: true },
          { id: 'cline', name: 'Cline', pool: 'cline', engine: 'cline', enabled: true },
        ],
        hidden: [],
      },
      quota: {
        accounts: [
          { id: 'claude1', engine: 'claude', pool: 'claude', status: 'READY', load: 0, capacity: 2, quota: [] },
          { id: 'gemini1', engine: 'gemini', pool: 'gemini', status: 'COOLDOWN', load: 0, capacity: 2, cooldownUntil: futureMs, quota: [] },
        ],
      },
      aliases: { claude1: 'Claude Work' },
    });
    assert.equal(vm.runMode, 'configured');
    assert.deepEqual(vm.accounts.map(a => a.id), ['claude1', 'gemini1']);
    assert.equal(vm.accounts[0].displayName, 'Claude Work');
    assert.equal(vm.accounts[1].resting, true);
    assert.ok(vm.accounts[1].cooldownSeconds >= 80 && vm.accounts[1].cooldownSeconds <= 95);
  });

  it('renders current version, check updates flow, non-intrusive update banner, view release & dismiss', async () => {
    const doc = createMockDoc();
    const { t } = createTranslator({ preference: 'en' });
    const root = doc.createElement('div');
    const opened = [];
    const dismissed = [];
    const checkDeferred = deferred();
    let checkCalls = 0;

    renderSettingsTab({
      container: root,
      t,
      state: {
        locale: 'en',
        localePreference: 'en',
        updateState: {
          currentVersion: '1.2.0',
          hasUpdate: true,
          latestVersion: '1.3.0',
          releaseUrl: 'https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v1.3.0',
        },
      },
      handlers: {
        onCheckUpdate: () => {
          checkCalls += 1;
          return checkDeferred.promise;
        },
        onOpenRelease: state => opened.push(state.latestVersion),
        onDismissUpdate: ver => {
          dismissed.push(ver);
          return { ok: true };
        },
      },
      doc,
    });

    const updateCard = root.querySelector('[data-section="update"]');
    assert.equal(updateCard.querySelector('.qp-update-version').textContent, 'v1.2.0');
    const banner = updateCard.querySelector('[data-update-banner="true"]');
    assert.ok(banner);
    assert.match(banner.getAllText(), /v1\.3\.0/);

    banner.querySelector('[data-action="open-release"]').dispatchEvent({ type: 'click' });
    assert.deepEqual(opened, ['1.3.0']);

    banner.querySelector('[data-action="dismiss-update"]').dispatchEvent({ type: 'click' });
    assert.deepEqual(dismissed, ['1.3.0']);
    assert.equal(updateCard.querySelector('[data-update-banner="true"]'), null);

    // Manual update check: locks button while in flight, updates status & banner when resolved.
    const checkBtn = updateCard.querySelector('[data-action="check-update"]');
    checkBtn.dispatchEvent({ type: 'click' });
    assert.equal(checkBtn.disabled, true);
    assert.equal(checkBtn.textContent, 'Checking...');
    checkBtn.dispatchEvent({ type: 'click' });
    assert.equal(checkCalls, 1);

    checkDeferred.resolve({ ok: true, hasUpdate: false, currentVersion: '1.2.0', latestVersion: '1.2.0' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(checkBtn.disabled, false);
    assert.equal(checkBtn.textContent, 'Check for updates');
    assert.equal(root.querySelector('.qp-settings-status').textContent, 'You are using the latest version.');
    assert.equal(updateCard.querySelector('[data-update-banner="true"]'), null);

    // Standalone buildUpdateSection dynamically reveals banner when check finds a newer version.
    const status2 = doc.createElement('p');
    const card2 = buildUpdateSection(
      t,
      { currentVersion: '1.2.0', hasUpdate: false },
      { onCheckUpdate: () => ({ ok: true, hasUpdate: true, latestVersion: 'v1.4.0', releaseUrl: 'https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v1.4.0' }) },
      status2,
      doc,
    );
    assert.equal(card2.querySelector('[data-update-banner="true"]'), null);
    card2.querySelector('[data-action="check-update"]').dispatchEvent({ type: 'click' });
    assert.ok(card2.querySelector('[data-update-banner="true"]'));
    assert.match(card2.querySelector('[data-update-banner="true"]').getAllText(), /v1\.4\.0/);
    assert.match(status2.textContent, /v1\.4\.0/);
  });
});

describe('Security & CSS invariants across all Wave 1D-2 modules', () => {
  it('contains zero innerHTML assignments and zero inline on*= handlers across all new panel modules', () => {
    const files = [
      './panel/tabs.mjs',
      './panel/static-i18n.mjs',
      './panel/onboarding.mjs',
      './panel/quota-tab.mjs',
      './panel/accounts-tab.mjs',
      './panel/add-account-modal.mjs',
      './panel/api-form.mjs',
      './panel/dialogs.mjs',
      './panel/phase2-settings.mjs',
      './panel/settings-tab.mjs',
      './panel/view-model.mjs',
    ];
    for (const rel of files) {
      const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
      assert.equal(src.includes('innerHTML'), false, `${rel} must never use innerHTML`);
      assert.equal(src.includes('outerHTML'), false, `${rel} must never use outerHTML`);
      assert.equal(src.includes('insertAdjacentHTML'), false, `${rel} must never use insertAdjacentHTML`);
      assert.doesNotMatch(src, /setAttribute\s*\(\s*['"]on[a-z]+['"]/i, `${rel} must never set inline on* attributes`);
      assert.doesNotMatch(src, /<[a-z][^>]*\son[a-z]+\s*=/i, `${rel} must never contain inline HTML event handlers`);
    }
  });

  it('enforces --vscode-* tokens, zero hardcoded hex (except #ffffff QR box), and locked CSS invariants', () => {
    const css = readFileSync(new URL('./panel/styles.css', import.meta.url), 'utf8');
    assert.ok(css.includes('--vscode-foreground'));
    assert.ok(css.includes('#coffee-dialog'));
    assert.ok(css.includes('#bridge-install'));
    assert.ok(css.includes('#accounts'));
    assert.ok(css.includes('@media (max-width: 544px)'));
    assert.match(css, /@media\s*\(min-width:\s*545px\)\s*\{[^}]*#pool-list\s+\.pool-quota\s*\{[^}]*justify-content:\s*flex-end\b/);
    assert.equal(css.includes('@media (max-width: 360px)'), false);
    assert.doesNotMatch(css, /(?:pool-add|rule-details|bridge-install)[^{]*\{[^}]*display:\s*none\s*!important/);
    assert.doesNotMatch(css, /https?:\/\//i);
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
    assert.ok(css.includes('min-height: 28px'));
    assert.ok(css.includes('min-width: 28px'));

    // Scan only CSS declaration blocks ({ prop: value; }) so ID selectors like :not(#add) are excluded.
    const declBodies = [...css.matchAll(/\{([^{}]+)\}/g)].map(m => m[1]).join('\n');
    const propHexes = [...declBodies.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(m => m[0].toLowerCase());
    assert.deepEqual(propHexes, ['#ffffff']);
  });

  it('classifies Gemini/Claude Cloud API pools (engine openai-compatible) as API, never native plan', async () => {
    const vmMod = await import('./panel/view-model.mjs');
    const geminiApi = {
      id: 'gemini',
      pool: 'gemini',
      engine: 'openai-compatible',
      provider: 'gemini',
      name: 'Gemini API',
      enabled: true,
    };
    const claudeApi = {
      id: 'claude',
      pool: 'claude',
      engine: 'openai-compatible',
      provider: 'anthropic',
      name: 'Claude API',
      enabled: true,
    };
    const geminiCli = {
      id: 'gemini1',
      pool: 'gemini',
      engine: 'gemini',
      provider: 'gemini',
      name: 'Gemini 1',
      enabled: true,
    };
    const claudeCli = {
      id: 'claude1',
      pool: 'claude',
      engine: 'claude',
      provider: 'claude',
      name: 'Claude 1',
      enabled: true,
    };

    assert.equal(vmMod.isApiEngineAccount(geminiApi), true);
    assert.equal(vmMod.isNativePlanAccount(geminiApi), false);
    assert.equal(vmMod.isNativeManagedAccount(geminiApi), false);
    assert.equal(vmMod.isApiEngineAccount(claudeApi), true);
    assert.equal(vmMod.isNativeManagedAccount(claudeApi), false);

    assert.equal(vmMod.isApiEngineAccount(geminiCli), false);
    assert.equal(vmMod.isNativePlanAccount(geminiCli), true);
    assert.equal(vmMod.isNativeManagedAccount(geminiCli), true);
    assert.equal(vmMod.isNativePlanAccount(claudeCli), true);
    assert.equal(vmMod.isNativeManagedAccount(claudeCli), true);

    const vm = vmMod.buildPanelViewModel({
      snapshot: { version: 2, order: ['gemini', 'gemini1'], rows: [geminiApi, geminiCli], hidden: [], canWrite: true },
      quota: { accounts: [], antigravity: [], balancesById: {}, credentialStates: { gemini: false, gemini1: false } },
      aliases: {},
    });
    const vmGeminiApi = vm.accounts.find(a => a.id === 'gemini');
    const vmGeminiCli = vm.accounts.find(a => a.id === 'gemini1');
    assert.deepEqual(vmGeminiApi?.error, { code: 'AUTH' });
    assert.equal(vmGeminiCli?.error, null);

    const doc = createMockDoc();
    const root = doc.createElement('div');
    doc.body.append(root);
    const { t } = createTranslator({ preference: 'en' });
    const duplicated = [];
    renderAccountsTab({
      container: root,
      t,
      state: { accounts: [vmGeminiApi, vmGeminiCli], hidden: [] },
      onDuplicate: acc => duplicated.push(acc.id),
      doc,
    });
    const rows = root.querySelectorAll('.qp-account-row');
    assert.equal(rows.length, 2);
    assert.match(rows[0].getAllText(), /API Key/);
    assert.match(rows[1].getAllText(), /Monthly plan/i);

    rows[0].querySelector('[data-action="more-actions"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    const dupBtn = rows[0].querySelector('[data-action="duplicate"]');
    assert.ok(dupBtn, 'Gemini API pool must expose Duplicate in popover menu');
    dupBtn.dispatchEvent({ type: 'click' });
    assert.deepEqual(duplicated, ['gemini']);

    rows[1].querySelector('[data-action="more-actions"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(rows[1].querySelector('[data-action="duplicate"]'), null, 'Native Gemini CLI must not expose Duplicate');

    const panelSrc = readFileSync(new URL('./panel.mjs', import.meta.url), 'utf8');
    assert.match(panelSrc, /async function toggleAccountEnabled[\s\S]*?const native = isNativeManagedAccount\(acc\);/);
    assert.match(panelSrc, /onDuplicate:\s*acc\s*=>\s*\{\s*if\s*\(isNativeManagedAccount\(acc\)\)\s*return;/);

    // Coexistence regression: gemini API must never steal gemini1 CLI cooldown/error runtime via findRuntime.
    const coVm = vmMod.buildPanelViewModel({
      snapshot: { version: 2, order: ['gemini1', 'gemini'], rows: [geminiCli, geminiApi], hidden: [], canWrite: true },
      quota: {
        accounts: [
          {
            id: 'gemini1',
            engine: 'gemini',
            pool: 'gemini',
            status: 'COOLDOWN',
            load: 1,
            capacity: 2,
            cooldownUntil: Date.now() + 300_000,
            error: { code: 'RATE_LIMIT' },
          },
        ],
        antigravity: [],
        balancesById: {},
        credentialStates: { gemini: false, gemini1: false },
      },
      aliases: {},
    });
    const coApi = coVm.accounts.find(a => a.id === 'gemini');
    const coCli = coVm.accounts.find(a => a.id === 'gemini1');
    assert.equal(coApi?.resting, false);
    assert.equal(coApi?.cooldownSeconds, 0);
    assert.deepEqual(coApi?.error, { code: 'AUTH' });
    assert.equal(coCli?.resting, true);
    assert.deepEqual(coCli?.error, { code: 'RATE_LIMIT' });

    // !snapshot fallback: bridge.mjs emits { id: 'codex1', engine: 'codex1', pool: 'codex' }.
    const fallbackCodex = { id: 'codex1', engine: 'codex1', pool: 'codex' };
    assert.equal(vmMod.isNativePlanAccount(fallbackCodex), true);
    assert.equal(vmMod.isNativeManagedAccount(fallbackCodex), true);
  });
});
