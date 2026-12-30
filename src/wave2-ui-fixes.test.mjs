import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { createWindowsBrowserLogin } from './browser-login.mjs';
import { browserArguments } from './browsers.mjs';
import { runChooseBrowser } from './host-dialogs.mjs';
import { createTranslator } from './i18n/index.mjs';
import { renderApiForm } from './panel/api-form.mjs';
import { buildAlertsSection, buildBackupSection } from './panel/phase2-settings.mjs';
import { getProviderPreset } from './providers/catalog.mjs';

const exec = promisify(execFile);

function toKebab(prop) {
  return prop.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

function matchesSelector(el, selector) {
  const parts = selector.trim().match(/(?:^[a-z0-9-]+|#[a-z0-9_-]+|\.[a-z0-9_-]+|\[[^\]]+\])/gi);
  if (!parts || parts.join('') !== selector.trim()) return false;
  for (const part of parts) {
    if (part.startsWith('#')) { if (el.id !== part.slice(1)) return false; }
    else if (part.startsWith('.')) { if (!el.className.split(/\s+/).includes(part.slice(1))) return false; }
    else if (part.startsWith('[')) {
      const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const actual = el.getAttribute(m[1]);
      if (actual === null || (m[2] !== undefined && actual !== m[2])) return false;
    } else if (el.tagName.toLowerCase() !== part.toLowerCase()) return false;
  }
  return true;
}

class MockEl {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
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
    this.noValidate = false;
    this.classList = {
      add: (...c) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...c])].join(' '); },
      remove: (...c) => { const d = new Set(c); this.className = this.className.split(/\s+/).filter(x => x && !d.has(x)).join(' '); },
      contains: c => this.className.split(/\s+/).includes(c),
    };
    this.dataset = new Proxy({}, {
      get: (_, p) => (typeof p === 'string' ? this.attributes.get(`data-${toKebab(p)}`) : undefined),
      set: (_, p, v) => { if (typeof p === 'string') this.attributes.set(`data-${toKebab(p)}`, String(v)); return true; },
    });
  }
  get id() { return this.attributes.get('id') || ''; }
  set id(v) { if (v) this.attributes.set('id', String(v)); else this.attributes.delete('id'); }
  get className() { return this.attributes.get('class') || ''; }
  set className(v) { if (v) this.attributes.set('class', String(v)); else this.attributes.delete('class'); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) {
    for (const n of nodes) {
      if (!n || typeof n === 'string') continue;
      if (n.parentNode) n.parentNode.children = n.parentNode.children.filter(c => c !== n);
      n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) { for (const c of this.children) c.parentNode = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; } }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const e = { preventDefault() {}, stopPropagation() {}, target: this, currentTarget: this, ...ev };
    for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e);
  }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent({ type: 'close' }); }
  contains(node) { return node === this || this.children.some(c => c.contains(node)); }
  querySelectorAll(sel) {
    const out = [];
    const sels = sel.split(',').map(s => s.trim()).filter(Boolean);
    const walk = n => { for (const c of n.children) { if (sels.some(s => matchesSelector(c, s))) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function createPanelDom() {
  const doc = {
    documentElement: { lang: 'vi' },
    activeElement: null,
    createElement(tag) { return new MockEl(tag, this); },
    body: null,
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) { return this.body.querySelector(sel); },
    querySelectorAll(sel) { return this.body.querySelectorAll(sel); },
  };
  doc.body = new MockEl('body', doc);
  const add = (tag, id, cls = '') => {
    const el = doc.createElement(tag);
    if (id) el.id = id;
    if (cls) el.className = cls;
    doc.body.append(el);
    return el;
  };
  add('div', 'qp-header');
  add('div', 'qp-tab-content');
  add('dialog', 'qp-modal-dialog');
  add('dialog', 'qp-guide-dialog');
  add('dialog', 'qp-confirm-dialog');
  add('p', 'login-message');
  add('p', 'stale-message');
  const state = add('p', 'state');
  state.hidden = true;
  add('button', 'add');
  add('ul', 'accounts');
  add('button', 'coffee-open');
  const coffeeDialog = add('dialog', 'coffee-dialog');
  const coffeeClose = doc.createElement('button'); coffeeClose.id = 'coffee-close';
  const coffeeCopy = doc.createElement('button'); coffeeCopy.id = 'coffee-copy';
  const coffeeStatus = doc.createElement('p'); coffeeStatus.id = 'coffee-status';
  coffeeDialog.append(coffeeClose, coffeeCopy, coffeeStatus);
  const loginLink = add('div', 'login-link'); loginLink.hidden = true;
  const loginUrl = doc.createElement('input'); loginUrl.id = 'login-url';
  const openLogin = doc.createElement('button'); openLogin.id = 'open-login';
  const copyLogin = doc.createElement('button'); copyLogin.id = 'copy-login';
  loginLink.append(loginUrl, openLogin, copyLogin);
  const ruleDetails = add('details', '', 'rule-details');
  const ruleForm = doc.createElement('form'); ruleForm.id = 'rule-form'; ruleForm.hidden = true;
  const ruleText = doc.createElement('textarea'); ruleText.id = 'rule-text';
  const ruleSave = doc.createElement('button'); ruleSave.id = 'rule-save';
  const ruleCancel = doc.createElement('button'); ruleCancel.id = 'rule-cancel';
  const ruleReload = doc.createElement('button'); ruleReload.id = 'rule-reload'; ruleReload.hidden = true;
  ruleForm.append(ruleText, ruleSave, ruleCancel, ruleReload);
  ruleDetails.append(ruleForm);
  return doc;
}

function installGlobals(doc) {
  const prev = { document: globalThis.document, window: globalThis.window, Event: globalThis.Event };
  const listeners = new Map();
  globalThis.document = doc;
  globalThis.Event = class FakeEvent { constructor(type) { this.type = type; } };
  globalThis.window = {
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(ev) { for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev); },
  };
  return () => { globalThis.document = prev.document; globalThis.window = prev.window; globalThis.Event = prev.Event; };
}

describe('Wave 2A UI, MCP & Browser Login Fixes', () => {
  it('styles.css hides .qp-provider-grid[hidden] with display: none', async () => {
    const css = await readFile(new URL('./panel/styles.css', import.meta.url), 'utf8');
    assert.match(css, /\.qp-provider-grid\[hidden\][^{]*\{\s*display:\s*none;\s*\}/);
  });

  it('panel-vscode.mjs sends openLoginUrl on #open-login and uses >30s timeout for OS file dialogs', async () => {
    const src = await readFile(new URL('./panel-vscode.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /openExternalLogin/);
    assert.match(src, /#open-login[\s\S]{0,160}type:\s*'openLoginUrl'/);
    const panelVscodeUrl = new URL('./panel-vscode.mjs', import.meta.url).href;
    const script = `
      const posted = [];
      const timeouts = [];
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...rest) => { timeouts.push(ms); return realSetTimeout(fn, ms, ...rest); };
      const listeners = new Map();
      const openLoginBtn = { addEventListener(t, fn) { listeners.set('open-' + t, fn); } };
      const noopEl = { hidden: false, disabled: false, value: 'https://auth.openai.com/oauth/authorize?state=1', addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [], replaceChildren() {}, append() {}, classList: { remove() {}, add() {}, contains: () => false } };
      globalThis.document = {
        documentElement: { lang: 'vi' },
        activeElement: null,
        querySelector(sel) { return sel === '#open-login' ? openLoginBtn : noopEl; },
        querySelectorAll() { return []; },
        createElement() { return { ...noopEl, children: [], dataset: {} }; },
      };
      const winListeners = new Map();
      globalThis.window = {
        acquireVsCodeApi: () => ({ postMessage: msg => posted.push(msg) }),
        addEventListener(t, fn) { if (!winListeners.has(t)) winListeners.set(t, new Set()); winListeners.get(t).add(fn); },
        removeEventListener() {},
        dispatchEvent() {},
      };
      globalThis.acquireVsCodeApi = globalThis.window.acquireVsCodeApi;
      globalThis.Event = class { constructor(t) { this.type = t; } };
      await import(${JSON.stringify(panelVscodeUrl)});
      listeners.get('open-click')?.();
      console.log(JSON.stringify({ posted, timeouts }));
      process.exit(0);
    `;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script]);
    const res = JSON.parse(stdout);
    assert.ok(res.posted.some(m => m.type === 'openLoginUrl'));
    assert.ok(!res.posted.some(m => m.type === 'openExternalLogin'));
    assert.match(src, /DIALOG_TIMEOUT_MS\s*=\s*5\s*\*\s*60_000/);
    assert.match(src, /callHost\('exportConfigBackup',\s*\{\s*payload:\s*\{\}\s*\},\s*DIALOG_TIMEOUT_MS\)/);
    assert.match(src, /callHost\('pickBackupFile',\s*\{\s*payload:\s*\{\}\s*\},\s*DIALOG_TIMEOUT_MS\)/);
  });

  it('panel.mjs preserves settingsStatus on host setLocaleState push', async () => {
    const doc = createPanelDom();
    const restore = installGlobals(doc);
    try {
      const { setupManagement } = await import(`./panel.mjs?test=locale-status-${Date.now()}`);
      const mgmt = setupManagement(async () => ({ status: 'ok', result: { state: 'enabled', revision: 'a'.repeat(64) } }), {
        applyConfigRestore: async () => ({ ok: true, apiPoolsNeedingKey: [{ id: 'api1', name: 'API 1' }] }),
        previewConfigRestore: async () => ({ ok: true, plan: { add: 1, update: 0, keysNeeded: 1 } }),
      });
      doc.querySelector('#qp-tab-settings').dispatchEvent({ type: 'click' });
      const input = doc.querySelector('#qp-backup-input');
      input.value = '{"version":1}';
      doc.querySelector('[data-action="preview-backup"]').dispatchEvent({ type: 'click' });
      await new Promise(r => setTimeout(r, 10));
      doc.querySelector('[data-action="apply-backup"]').dispatchEvent({ type: 'click' });
      await new Promise(r => setTimeout(r, 10));
      const before = doc.querySelector('.qp-settings-status').textContent;
      assert.ok(before.includes('API 1'), `expected restore warning, got: ${before}`);
      mgmt.setLocaleState({ preference: 'en', locale: 'en' });
      const after = doc.querySelector('.qp-settings-status').textContent;
      assert.equal(after, before);
    } finally {
      restore();
    }
  });

  it('raw rule save conflict keeps stale revision until explicit #rule-reload click', async () => {
    const doc = createPanelDom();
    const restore = installGlobals(doc);
    try {
      const { setupManagement } = await import(`./panel.mjs?test=rule-conflict-${Date.now()}`);
      let readCalls = 0;
      const saveRevisions = [];
      let currentRule = { state: 'enabled', revision: 'rev-1', text: '# v1' };
      setupManagement(async (type, rev) => {
        if (type === 'readRule') { readCalls += 1; return { status: 'ok', result: currentRule }; }
        if (type === 'saveRule') {
          saveRevisions.push(rev);
          if (rev === 'rev-1') { currentRule = { state: 'enabled', revision: 'rev-2', text: '# disk-edit' }; return { status: 'conflict' }; }
          return { status: 'ok', result: { state: 'enabled', revision: 'rev-3', text: '# v3' } };
        }
        return { status: 'ok' };
      });
      doc.querySelector('#qp-tab-settings').dispatchEvent({ type: 'click' });
      doc.querySelector('[data-action="edit-raw-rule"]').dispatchEvent({ type: 'click' });
      await new Promise(r => setTimeout(r, 10));
      assert.equal(readCalls, 1);
      doc.querySelector('#rule-text').value = '# my-edit';
      doc.querySelector('#rule-form').dispatchEvent({ type: 'submit' });
      await new Promise(r => setTimeout(r, 10));
      assert.equal(readCalls, 1, 'conflict must NOT auto-call readRule');
      assert.equal(doc.querySelector('#rule-reload').hidden, false);
      assert.ok(doc.querySelector('#rule-error').textContent.length > 0);
      // Second save without reload still sends stale rev-1 (cannot silently overwrite rev-2)
      doc.querySelector('#rule-form').dispatchEvent({ type: 'submit' });
      await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(saveRevisions, ['rev-1', 'rev-1']);
      // Explicit #rule-reload updates revision & text
      doc.querySelector('#rule-reload').dispatchEvent({ type: 'click' });
      await new Promise(r => setTimeout(r, 10));
      assert.equal(readCalls, 2);
      assert.equal(doc.querySelector('#rule-text').value, '# disk-edit');
      assert.equal(doc.querySelector('#rule-reload').hidden, true);
    } finally {
      restore();
    }
  });

  it('reorderAccount filters order to snapshot.rows IDs excluding extraNativeCliRows', async () => {
    const doc = createPanelDom();
    const restore = installGlobals(doc);
    try {
      const { setupManagement } = await import(`./panel.mjs?test=reorder-filter-${Date.now()}`);
      const priorityCalls = [];
      const mgmt = setupManagement(async (type, _rev, payload) => {
        if (type === 'savePriority') { priorityCalls.push(payload.order); return { status: 'ok', result: snapshot }; }
        return { status: 'ok', result: { state: 'enabled', revision: 'r1' } };
      });
      const snapshot = {
        revision: 'a'.repeat(64), canWrite: true, order: ['codex1', 'api1'], hidden: [],
        rows: [
          { id: 'codex1', name: 'Codex 1', engine: 'codex', enabled: true },
          { id: 'api1', name: 'API 1', engine: 'openai-compatible', enabled: true },
        ],
      };
      const quota = {
        accounts: [
          { id: 'codex1', engine: 'codex', status: 'READY' },
          { id: 'claude1', engine: 'claude', status: 'UNAUTHED' },
          { id: 'api1', engine: 'openai-compatible', status: 'READY' },
        ],
      };
      mgmt.update(snapshot, quota, 1);
      doc.querySelector('#qp-tab-accounts').dispatchEvent({ type: 'click' });
      const rows = doc.querySelectorAll('.qp-account-row');
      assert.equal(rows.length, 3);
      // Move first row (codex1) down
      const downBtn = rows[0].querySelector('[data-action="move-down"]');
      downBtn.dispatchEvent({ type: 'click' });
      await new Promise(r => setTimeout(r, 10));
      assert.equal(priorityCalls.length, 1);
      assert.ok(!priorityCalls[0].includes('claude1'), 'must exclude extraNativeCliRows');
      assert.deepEqual([...priorityCalls[0]].sort(), ['api1', 'codex1']);
    } finally {
      restore();
    }
  });

  it('phase2-settings.mjs renders fallback error on silent { ok: false } for Alerts & Export', async () => {
    const doc = createPanelDom();
    const { t } = createTranslator({ preference: 'en' });
    const statusEl = doc.createElement('p');
    statusEl.textContent = 'Stale green success';
    const alerts = buildAlertsSection(t, { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 }, async () => ({ ok: false }), statusEl, doc);
    alerts.querySelector('[data-action="save-alerts"]').dispatchEvent({ type: 'click' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(statusEl.textContent, t('error.unknown'));
    assert.equal(statusEl.dataset.tone, 'error');

    statusEl.textContent = 'Stale export ok';
    statusEl.removeAttribute('data-tone');
    const backup = buildBackupSection(t, { onExportBackup: async () => ({ ok: false, reason: 'timeout' }) }, statusEl, doc);
    backup.querySelector('[data-action="export-backup"]').dispatchEvent({ type: 'click' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(statusEl.textContent, t('error.unknown'));
    assert.equal(statusEl.dataset.tone, 'error');
  });

  it('panel-mcp.mjs reveals #state on connect failure and prevents fake green success in read-only mode', async () => {
    const mcpUrl = new URL('./panel-mcp.mjs', import.meta.url).href;
    const runMcp = async shouldFail => {
      const script = `
        import { register } from 'node:module';
        const loader = \`
          export function resolve(spec, ctx, next) {
            if (spec === '@modelcontextprotocol/ext-apps') {
              return {
                url: 'data:text/javascript,' + encodeURIComponent(\\\`
                  export class App {
                    async connect() { if (${shouldFail}) throw new Error('boom'); }
                    getHostContext() { return {}; }
                    async callServerTool() { return { structuredContent: { accounts: [] } }; }
                  }
                  export function applyDocumentTheme() {}
                  export function applyHostStyleVariables() {}
                \\\`),
                shortCircuit: true,
              };
            }
            return next(spec, ctx);
          }
        \`;
        register('data:text/javascript,' + encodeURIComponent(loader));
        const { createDom } = await import('data:text/javascript,' + encodeURIComponent(\`
          export function createDom() {
            const byId = new Map();
            const mk = (tag, id = '') => {
              const el = {
                tagName: tag.toUpperCase(), id, className: '', textContent: '', value: '', hidden: id === 'state', disabled: false, open: false, checked: false,
                children: [], attributes: new Map(), listeners: new Map(),
                classList: { add() {}, remove() {}, contains: () => false },
                dataset: new Proxy({}, { get: (_, p) => el.attributes.get('data-' + p), set: (_, p, v) => { el.attributes.set('data-' + p, String(v)); return true; } }),
                setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'id') { this.id = String(v); byId.set(this.id, this); } },
                getAttribute(k) { return this.attributes.get(k) ?? null; },
                removeAttribute(k) { this.attributes.delete(k); },
                append(...ns) { for (const n of ns) if (n && typeof n === 'object') { this.children.push(n); if (n.id) byId.set(n.id, n); } },
                replaceChildren(...ns) { this.children = []; this.append(...ns); },
                addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); },
                removeEventListener() {},
                dispatchEvent(e) { for (const fn of [...(this.listeners.get(e.type) || [])]) fn({ preventDefault() {}, target: this, ...e }); },
                focus() {},
                querySelectorAll(sel) {
                  const out = [];
                  const walk = n => { for (const c of n.children || []) {
                    if ((sel.startsWith('#') && c.id === sel.slice(1)) ||
                        (sel.startsWith('.') && c.className.split(' ').includes(sel.slice(1))) ||
                        (sel.startsWith('[data-action="') && c.getAttribute('data-action') === sel.slice(14, -2))) out.push(c);
                    walk(c);
                  } };
                  walk(this);
                  return out;
                },
                querySelector(sel) { return sel.startsWith('#') && byId.has(sel.slice(1)) ? byId.get(sel.slice(1)) : this.querySelectorAll(sel)[0] || null; },
              };
              if (id) byId.set(id, el);
              return el;
            };
            const body = mk('body');
            for (const id of ['qp-header', 'qp-tab-content', 'qp-modal-dialog', 'qp-guide-dialog', 'qp-confirm-dialog', 'login-message', 'stale-message', 'state', 'add', 'accounts', 'coffee-open', 'coffee-dialog', 'coffee-close', 'coffee-copy', 'coffee-status']) body.append(mk('div', id));
            return { documentElement: { lang: 'vi' }, body, createElement: tag => mk(tag), querySelector: sel => body.querySelector(sel), querySelectorAll: sel => body.querySelectorAll(sel) };
          }
        \`));
        globalThis.document = createDom();
        globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
        await import(${JSON.stringify(mcpUrl)});
        if (${!shouldFail}) {
          document.querySelector('#qp-tab-settings')?.dispatchEvent({ type: 'click' });
          document.querySelector('[data-action="save-alerts"]')?.dispatchEvent({ type: 'click' });
          await new Promise(r => setTimeout(r, 10));
        }
        const st = document.querySelector('#state');
        const settingsSt = document.querySelector('.qp-settings-status');
        console.log(JSON.stringify({ stateHidden: st.hidden, stateText: st.textContent, settingsTone: settingsSt?.dataset?.tone || '', settingsText: settingsSt?.textContent || '' }));
        process.exit(0);
      `;
      const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script]);
      return JSON.parse(stdout);
    };
    const failed = await runMcp(true);
    assert.equal(failed.stateHidden, false);
    assert.match(failed.stateText, /Không kết nối được/);
    const ok = await runMcp(false);
    assert.equal(ok.settingsTone, 'error');
    assert.match(ok.settingsText, /VS Code/);
  });

  it('api-form.mjs preserves enabled: false and key_env when editing a paused API pool', async () => {
    const doc = createPanelDom();
    const { t } = createTranslator({ preference: 'en' });
    const root = doc.createElement('div');
    let saved = null;
    const form = renderApiForm({
      container: root, t, create: false, hasSavedKey: true,
      preset: getProviderPreset('deepseek'),
      initialPool: { id: 'ds1', name: 'DeepSeek Paused', provider: 'deepseek', base_url: 'https://api.deepseek.com/v1', enabled: false, key_env: 'DS_API_KEY' },
      onSave: async data => { saved = data; return { ok: true }; },
      doc,
    });
    form.dispatchEvent({ type: 'submit' });
    await new Promise(r => setTimeout(r, 10));
    assert.ok(saved);
    assert.equal(saved.enabled, false);
    assert.equal(saved.key_env, 'DS_API_KEY');
  });

  it('browsers.mjs omits --user-data-dir for Flatpak launchers while keeping it for native', () => {
    const flatpak = {
      id: 'chrome:flatpak',
      command: ['/usr/bin/flatpak', 'run', 'com.google.Chrome'],
      firefox: false,
      config: '/home/user/.var/app/com.google.Chrome/config/google-chrome',
    };
    const fpArgs = browserArguments(flatpak, { id: 'Profile 1' }, true);
    assert.ok(!fpArgs.some(a => a.startsWith('--user-data-dir=')));
    assert.ok(fpArgs.includes('--profile-directory=Profile 1'));
    assert.ok(fpArgs.includes('--incognito'));

    const native = {
      id: 'chrome:native',
      command: ['/usr/bin/google-chrome'],
      firefox: false,
      config: '/home/user/.config/google-chrome',
    };
    const natArgs = browserArguments(native, { id: 'Profile 1' }, false);
    assert.ok(natArgs.includes('--user-data-dir=/home/user/.config/google-chrome'));
    assert.ok(natArgs.includes('--profile-directory=Profile 1'));
  });

  it('host-dialogs.mjs falls back to copy-link mode on headless Linux when no browsers found', async () => {
    const linuxRes = await runChooseBrowser({
      vscode: { window: { showQuickPick: async () => { throw new Error('should not prompt'); } } },
      isWindows: false, saved: undefined, token: undefined, discoverBrowsers: async () => [],
      platform: 'linux',
    });
    assert.equal(linuxRes.browser?.id, 'copy-link');
    assert.deepEqual(linuxRes.browserArgs, []);
    assert.deepEqual(browserArguments(linuxRes.browser, undefined, undefined), []);

    const macRes = await runChooseBrowser({
      vscode: { window: { showQuickPick: async () => undefined } },
      isWindows: false, saved: undefined, token: undefined, discoverBrowsers: async () => [],
      platform: 'darwin',
    });
    assert.equal(macRes.browser, undefined);
    assert.match(macRes.message, /Không tìm thấy trình duyệt/);
  });

  it('browser-login.mjs passes file credential store config in createWindowsBrowserLogin', async t => {
    const home = await mkdtemp(join(tmpdir(), 'win-login-args-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const login = await createWindowsBrowserLogin({ command: 'codex.exe', args: [] }, home);
    t.after(() => login.dispose());
    assert.deepEqual(login.options.shellArgs, ['-c', 'cli_auth_credentials_store="file"', 'login']);
    const src = await readFile(new URL('./browser-login.mjs', import.meta.url), 'utf8');
    assert.match(src, /WINDOWS_LOGIN_ARGS\s*=\s*\['-c',\s*'cli_auth_credentials_store="file"',\s*'login'\]/);
  });
});
