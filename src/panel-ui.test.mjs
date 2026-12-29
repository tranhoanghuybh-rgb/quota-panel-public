import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { loadPricingTable, summarizeDailyUsage } from './daily-cost.mjs';
import { createTranslator, detectIncognitoShortcut } from './i18n/index.mjs';
import { getProviderPreset } from './providers/catalog.mjs';
import { openSafeDeleteDialog, renderAccountsTab } from './panel/accounts-tab.mjs';
import { renderAddAccountPicker } from './panel/add-account-modal.mjs';
import { renderApiForm } from './panel/api-form.mjs';
import { renderFirstRunCard, renderQuickGuideDialog, renderReadyBanner } from './panel/onboarding.mjs';
import { renderQuotaTab } from './panel/quota-tab.mjs';
import { renderSettingsTab } from './panel/settings-tab.mjs';
import { TABS, renderHeader, renderTabPanel } from './panel/tabs.mjs';
import { createRawRuleController } from './panel/view-model.mjs';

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
    this.open = false;
    this.tabIndex = 0;
    this.draggable = false;
    this.max = 0;
    this.min = '';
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
    assert.equal(planButtons[0].dataset.provider, 'codex');
    assert.equal(planButtons[0].disabled, false);
    assert.equal(planButtons[1].disabled, true);
    assert.equal(planButtons[2].disabled, true);
    planButtons[0].dispatchEvent({ type: 'click' });
    assert.deepEqual(chosenPlans, ['codex']);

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
  });
});

describe('Security & CSS invariants across all Wave 1D-2 modules', () => {
  it('contains zero innerHTML assignments and zero inline on*= handlers across all new panel modules', () => {
    const files = [
      './panel/tabs.mjs',
      './panel/onboarding.mjs',
      './panel/quota-tab.mjs',
      './panel/accounts-tab.mjs',
      './panel/add-account-modal.mjs',
      './panel/api-form.mjs',
      './panel/settings-tab.mjs',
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
});
