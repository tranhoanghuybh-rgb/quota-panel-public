import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createFailoverTracker } from './failover.mjs';
import { createExtendedHost } from './host-extended.mjs';
import { buildPoolSchema, ORCH_PREFS_KEY, pingNativeRow, reconcileOrchestratorLifecycle } from './host-lifecycle.mjs';
import { formatStatusBar } from './status-bar.mjs';

const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);
const TEST_KEY_1 = 'test-api-cred-001';
const TEST_KEY_2 = 'test-api-cred-002';
const VALID_OAUTH_URL = 'https://auth.openai.com/oauth/authorize?client_id=test&response_type=code';

function makeMemoryState(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get: key => map.get(key),
    update: async (key, val) => { map.set(key, val); },
  };
}

function makeMemorySecrets(initial = {}) {
  const map = new Map(Object.entries(initial));
  const listeners = [];
  return {
    map,
    get: async key => map.get(key),
    store: async (key, val) => {
      map.set(key, val);
      for (const fn of listeners) fn({ key });
    },
    delete: async key => {
      map.delete(key);
      for (const fn of listeners) fn({ key });
    },
    onDidChange: fn => {
      listeners.push(fn);
      return { dispose() {} };
    },
  };
}

function makeHostFixture(root, opts = {}) {
  const posted = [];
  const openedUrls = [];
  const savedPools = [];
  const savedRules = [];
  const toggledRules = [];
  const ruleChangedEvents = [];
  const snapshotUpdates = [];
  const stateStore = makeMemoryState(opts.initialState);
  const secrets = makeMemorySecrets(opts.initialSecrets);
  let ruleState = opts.ruleState !== undefined ? opts.ruleState : { state: 'enabled', revision: REV_A, text: '# Rule' };
  let snapshot = opts.snapshot !== undefined ? opts.snapshot : {
    version: 1, revision: REV_A, order: ['codex1'],
    rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true, max_parallel: 4 }],
    hidden: [], canWrite: true,
  };
  let quota = opts.quota !== undefined ? opts.quota : {
    accounts: [{ id: 'codex1', engine: 'codex1', status: 'READY', quota: [{ windowMinutes: 300, usedPercent: 20 }] }],
    antigravity: [], balancesById: {}, credentialStates: {},
  };
  const panel = { postMessage: async msg => { posted.push(msg); } };
  let clipboardText = '';
  const vscode = {
    env: {
      language: 'en',
      clipboard: { writeText: async text => { clipboardText = text; } },
      openExternal: async uri => { openedUrls.push(String(uri)); return true; },
    },
    Uri: { parse: s => s },
    commands: { executeCommand: async () => {} },
    window: { showInformationMessage: async () => {}, showWarningMessage: async () => {} },
  };
  const cfgDir = join(root, '.config', 'agent-bridge');
  const rulesDir = join(root, '.gemini', 'config', 'rules');
  const platform = {
    platform: opts.isWindows ? 'win32' : 'linux',
    isWindows: Boolean(opts.isWindows),
    homeDir: () => root,
    configDir: () => cfgDir,
    ruleActivePath: () => join(rulesDir, 'worker-orchestrator.md'),
    ruleDisabledPath: () => join(cfgDir, 'rule.disabled.md'),
    codexProfiles: () => opts.codexProfiles ?? [],
  };
  const host = createExtendedHost({
    vscode,
    context: { extensionPath: root, globalState: stateStore, secrets },
    platform,
    installer: {
      bridgeStatus: async () => ({ installed: true, state: 'ready' }),
      installBridge: async () => ({ exitCode: 0, reason: null, status: { installed: true, state: 'ready' } }),
    },
    fetchImpl: opts.fetchImpl,
    version: '1.2.0',
    getState: () => ({ snapshot, quota, bridgeStatus: { installed: true, state: 'ready' } }),
    onRuleChanged: next => { ruleChangedEvents.push(next); },
    onSnapshotUpdated: opts.onSnapshotUpdated ?? (async next => { snapshotUpdates.push(next); snapshot = next; }),
    readRuleAction: opts.readRuleAction ?? (async () => ruleState),
    saveRuleAction: opts.saveRuleAction ?? (async (rev, text) => {
      savedRules.push({ rev, text });
      ruleState = { ...ruleState, text, revision: REV_B };
      return ruleState;
    }),
    setRuleEnabledAction: opts.setRuleEnabledAction ?? (async (rev, enabled) => {
      toggledRules.push({ rev, enabled });
      ruleState = { ...ruleState, state: enabled ? 'enabled' : 'disabled', revision: REV_B };
      return ruleState;
    }),
    savePoolAction: opts.savePoolAction ?? (async (rev, pool, meta) => {
      savedPools.push({ rev, pool, meta });
      const idx = snapshot.rows.findIndex(r => r.id === pool.id);
      const rows = idx >= 0 ? snapshot.rows.map((r, i) => (i === idx ? pool : r)) : [...snapshot.rows, pool];
      return { ...snapshot, rows };
    }),
    savePriorityAction: opts.savePriorityAction ?? (async (_rev, order) => ({ ...snapshot, order: [...order] })),
  });
  return {
    host, panel, posted, openedUrls, savedPools, savedRules, toggledRules, ruleChangedEvents,
    snapshotUpdates, stateStore, secrets, cfgDir, rulesDir,
    setSnapshot: next => { snapshot = next; },
    setQuota: next => { quota = next; },
    setRuleStateObj: next => { ruleState = next; },
    lastClipboard: () => clipboardText,
  };
}

describe('Wave 2B: Status Bar phantom fallback filter', () => {
  it('filters phantom deepseek-official in fallback branch so first-run and post-delete stay clean and non-red', () => {
    const firstRun = formatStatusBar({
      accounts: [{ id: 'deepseek-official', engine: 'openai-compatible', status: 'UNAUTHORIZED', enabled: true }],
      snapshot: {
        order: ['deepseek-official'],
        rows: [{ id: 'deepseek-official', name: 'DeepSeek', engine: 'openai-compatible', enabled: true }],
        hidden: [],
      },
      quota: { credentialStates: { 'deepseek-official': false }, balancesById: {} },
      locale: 'en',
      isFirstRun: true,
    });
    assert.equal(firstRun.text, '$(dashboard) Quota');
    assert.equal(firstRun.severity, 'normal');
    assert.doesNotMatch(firstRun.tooltip, /deepseek-official/i);
    assert.doesNotMatch(firstRun.tooltip, /Sign-in needed/i);

    // After user deletes last real account (isFirstRun = false, snapshot only has phantom default)
    const afterDelete = formatStatusBar({
      accounts: [{ id: 'deepseek-official', engine: 'openai-compatible', status: 'UNAUTHORIZED', enabled: true }],
      snapshot: {
        order: ['deepseek-official'],
        rows: [{ id: 'deepseek-official', name: 'DeepSeek', engine: 'openai-compatible', enabled: true }],
        hidden: [],
      },
      quota: { credentialStates: { 'deepseek-official': false }, balancesById: {} },
      locale: 'en',
      isFirstRun: false,
    });
    assert.equal(afterDelete.text, '$(dashboard) Quota');
    assert.equal(afterDelete.severity, 'normal');
    assert.doesNotMatch(afterDelete.tooltip, /deepseek-official/i);
  });
});

describe('Wave 2B: Windows Codex status:null + valid quota in Ping & Failover', () => {
  it('treats healthy Windows Codex rows as READY in pingNativeRow and failover tracker', () => {
    const winCodex = {
      id: 'codex1', engine: 'codex', pool: 'codex', status: null,
      quota: [{ windowMinutes: 300, usedPercent: 25 }],
    };
    const pingOk = pingNativeRow({ id: 'codex1', engine: 'codex', pool: 'codex' }, [winCodex]);
    assert.equal(pingOk.ok, true);
    assert.equal(pingOk.status, 'ok');
    assert.equal(pingOk.message, 'PONG');

    // Empty quota with status:null must still fail ping
    const pingBad = pingNativeRow(
      { id: 'codex1', engine: 'codex', pool: 'codex' },
      [{ id: 'codex1', engine: 'codex', status: null, quota: [] }],
    );
    assert.equal(pingBad.ok, false);

    // Failover recognizes Windows Codex status:null + valid quota as READY backup
    const tracker = createFailoverTracker({ locale: 'en' });
    const evt = tracker.observe({
      accounts: [
        { id: 'codex1', engine: 'codex', status: null, quota: [{ windowMinutes: 300, usedPercent: 100 }] },
        { id: 'codex2', engine: 'codex', status: null, quota: [{ windowMinutes: 300, usedPercent: 15 }] },
      ],
      snapshot: {
        order: ['codex1', 'codex2'],
        rows: [
          { id: 'codex1', name: 'Codex 1', engine: 'codex', enabled: true },
          { id: 'codex2', name: 'Codex 2', engine: 'codex', enabled: true },
        ],
      },
    });
    assert.equal(evt.notified, true);
    assert.equal(evt.fromId, 'codex1');
    assert.equal(evt.toId, 'codex2');
  });
});

describe('Wave 2B: host-lifecycle & host-extended fixes', () => {
  it('preserves enabled:false when editing a paused API pool via buildPoolSchema and saveApiWithSecret', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-paused-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const direct = buildPoolSchema(
      { id: 'or-1', name: 'OpenRouter', provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
      { baseUrl: 'https://openrouter.ai/api/v1' },
      false,
      ['or-1'],
      { id: 'or-1', enabled: false },
    );
    assert.equal(direct.enabled, false);

    const fx = makeHostFixture(root, {
      snapshot: {
        version: 1, revision: REV_A, order: ['or-1'], hidden: [], canWrite: true,
        rows: [{
          id: 'or-1', name: 'OpenRouter', engine: 'openai-compatible', provider: 'openrouter',
          base_url: 'https://openrouter.ai/api/v1', enabled: false, max_parallel: 4,
        }],
      },
    });
    await fx.host.handleMessage({
      type: 'saveApiWithSecret', callId: 'save-paused', revision: REV_A, create: false, apiKey: TEST_KEY_1,
      pool: { id: 'or-1', name: 'OpenRouter Edited', provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
    }, fx.panel);
    assert.equal(fx.savedPools.length, 1);
    assert.equal(fx.savedPools[0].pool.enabled, false);
    assert.equal(fx.posted.find(m => m.callId === 'save-paused')?.ok, true);
  });

  it('does not auto-disable active rule or wipe manualOverride when workspace is degraded_offline', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-degraded-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const savedPrefs = { autoEnabledOnce: true, readyBannerShown: true, manualOverride: 'enabled' };
    const fx = makeHostFixture(root, {
      initialState: { [ORCH_PREFS_KEY]: savedPrefs },
      snapshot: { version: null, revision: null, rows: [], order: [], hidden: [] },
      quota: { accounts: null, balancesById: {}, credentialStates: {} },
      ruleState: { state: 'enabled', revision: REV_A, text: '# Active rule' },
    });

    const res = await fx.host.reconcileOrch(fx.panel);
    assert.equal(res.action, 'noop');
    assert.equal(res.rule.state, 'enabled');
    assert.equal(fx.toggledRules.length, 0);
    assert.deepEqual(fx.stateStore.get(ORCH_PREFS_KEY), savedPrefs);
  });

  it('isolates concurrent delegatePhase2Lifecycle calls so snapshot & locale updates are never zeroed out', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-conc-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    let releaseSave;
    const saveGate = new Promise(resolve => { releaseSave = resolve; });
    let latestSnap = {
      version: 1, revision: REV_A, order: ['codex1'], hidden: [], canWrite: true,
      rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true }],
    };
    const fx = makeHostFixture(root, {
      savePoolAction: async (_rev, pool) => {
        await saveGate;
        latestSnap = {
          version: 1, revision: REV_B, order: ['codex1', pool.id], hidden: [], canWrite: true,
          rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true }, pool],
        };
        return latestSnap;
      },
      savePriorityAction: async (_rev, order) => ({ ...latestSnap, order }),
    });

    await fx.host.handleMessage({ type: 'exportConfigBackup', callId: 'exp-conc', payload: { saveToFile: false } }, fx.panel);
    const backupObj = JSON.parse(fx.lastClipboard());
    backupObj.data.pools.push({
      version: 1, id: 'or-restored', name: 'OpenRouter', engine: 'openai-compatible', provider: 'openrouter',
      model: null, base_url: 'https://openrouter.ai/api/v1', key_env: null, enabled: true, max_parallel: 2,
    });
    backupObj.data.locale = 'vi';
    const backupPayload = JSON.stringify(backupObj);

    // Launch restore (which pauses on savePoolAction), then interleave another Phase 2 message
    const restorePromise = fx.host.handleMessage({
      type: 'applyConfigRestore', callId: 'r-conc', payload: { rawText: backupPayload },
    }, fx.panel);
    const otherPromise = fx.host.handleMessage({
      type: 'previewConfigRestore', callId: 'p-conc', payload: { rawText: backupPayload },
    }, fx.panel);
    await otherPromise;
    releaseSave();
    await restorePromise;

    assert.equal(fx.snapshotUpdates.length, 1);
    assert.ok(fx.snapshotUpdates[0].rows.some(r => r.id === 'or-restored'));
    assert.equal(fx.posted.findLast(m => m.type === 'locale')?.preference, 'vi');
  });

  it('validates openExternalLogin with isValidOpenAiAuthUrl and rejects arbitrary https URLs', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-oauth-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeHostFixture(root);

    await fx.host.handleMessage({ type: 'openExternalLogin', url: 'https://evil.example/phish' }, fx.panel);
    await fx.host.handleMessage({ type: 'openExternalLogin', url: 'https://auth.example.com/login' }, fx.panel);
    assert.deepEqual(fx.openedUrls, []);

    await fx.host.handleMessage({ type: 'openExternalLogin', url: VALID_OAUTH_URL }, fx.panel);
    assert.deepEqual(fx.openedUrls, [VALID_OAUTH_URL]);
  });

  it('returns ok:false on resetRule when readRuleAction fails or returns null', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-reset-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bundledDir = join(root, 'resources', 'worker-orchestrator', 'rule');
    await mkdir(bundledDir, { recursive: true });
    await writeFile(join(bundledDir, 'worker-orchestrator.md'), '# Bundled Rule\n', 'utf8');

    const nullFx = makeHostFixture(root, { readRuleAction: async () => null });
    await nullFx.host.handleMessage({ type: 'resetRule', callId: 'rst-null' }, nullFx.panel);
    assert.equal(nullFx.posted.find(m => m.callId === 'rst-null')?.ok, false);
    assert.equal(nullFx.posted.some(m => m.type === 'ruleUpdated'), false);

    const errFx = makeHostFixture(root, { readRuleAction: async () => { throw new Error('disk fail'); } });
    await errFx.host.handleMessage({ type: 'resetRule', callId: 'rst-err' }, errFx.panel);
    assert.equal(errFx.posted.find(m => m.callId === 'rst-err')?.ok, false);
    assert.equal(errFx.posted.some(m => m.type === 'ruleUpdated'), false);
  });

  it('syncs ruleState/onRuleChanged/ruleUpdated on cleanupRule and returns ok:false when custom rule is preserved', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-clean-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bundledDir = join(root, 'resources', 'worker-orchestrator', 'rule');
    await mkdir(bundledDir, { recursive: true });
    await writeFile(join(bundledDir, 'worker-orchestrator.md'), '# Bundled Rule\n', 'utf8');

    const fx = makeHostFixture(root);
    await mkdir(fx.rulesDir, { recursive: true });
    const activePath = join(fx.rulesDir, 'worker-orchestrator.md');
    await writeFile(activePath, '# User Custom Rule — DO NOT DELETE\n', 'utf8');
    fx.setRuleStateObj({ state: 'enabled', revision: REV_A, text: '# User Custom Rule — DO NOT DELETE\n' });

    await fx.host.handleMessage({ type: 'cleanupRule', callId: 'cl-custom' }, fx.panel);
    assert.equal(await readFile(activePath, 'utf8'), '# User Custom Rule — DO NOT DELETE\n');
    assert.equal(fx.posted.find(m => m.callId === 'cl-custom')?.ok, false);
    assert.equal(fx.ruleChangedEvents.length, 1);
    assert.ok(fx.posted.some(m => m.type === 'ruleUpdated' && m.rule?.state === 'enabled'));

    // Replace with managed bundled rule -> cleanup removes it and reports ok:true + ruleUpdated
    await writeFile(activePath, '# Bundled Rule\n', 'utf8');
    fx.setRuleStateObj({ state: 'absent', revision: null, text: '' });
    await fx.host.handleMessage({ type: 'cleanupRule', callId: 'cl-managed' }, fx.panel);
    assert.equal(fx.posted.find(m => m.callId === 'cl-managed')?.ok, true);
    assert.equal(fx.ruleChangedEvents.length, 2);
    assert.ok(fx.posted.findLast(m => m.type === 'ruleUpdated')?.rule?.state === 'absent');
  });
});

describe('Wave 2B: extension.mjs Windows startup & OpenRouter balance cache', () => {
  it('connects Windows workerClient on startup (Status Bar not red), runs update on headless auto-install, and preserves/invalidates OpenRouter balance cache', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-w2-ext-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const statusBar = { text: '', tooltip: '', backgroundColor: undefined, name: '', show() {}, dispose() {} };
    let provider;
    const disposable = () => ({ dispose() {} });
    const vscodeStub = {
      StatusBarAlignment: { Left: 1 },
      ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
      env: { language: 'en' },
      commands: { registerCommand: disposable },
      window: {
        createStatusBarItem: () => statusBar,
        createOutputChannel: () => ({ ...disposable(), appendLine() {} }),
        onDidCloseTerminal: disposable,
        registerWebviewViewProvider(_id, val) { provider = val; return disposable(); },
      },
    };

    let listAccountsCalls = 0;
    let orFetchCalls = 0;
    let orFetchState = 'auth';
    let posixSnapshot = {
      version: 1, revision: REV_A, order: ['or-1'], hidden: [], canWrite: true, canReadBalance: true,
      rows: [{
        id: 'or-1', name: 'OpenRouter', engine: 'openai-compatible', provider: 'openrouter',
        metricKind: 'openrouterBalance', base_url: 'https://openrouter.ai/api/v1', enabled: true,
      }],
    };
    globalThis.__qpW2Ext = {
      vscode: vscodeStub,
      listAccounts: async () => { listAccountsCalls += 1; return []; },
      readSnapshot: async () => posixSnapshot,
      savePool: async () => posixSnapshot,
      fetchOpenRouter: async url => {
        if (!String(url).includes('openrouter.ai')) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
        orFetchCalls += 1;
        return orFetchState === 'auth'
          ? new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })
          : new Response(JSON.stringify({ data: { total_credits: 10, total_usage: 2 } }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
      },
    };

    const extUrl = new URL('./extension.mjs', import.meta.url).href;
    const extTestUrl = `${extUrl}?w2test=1`;
    const loader = `
      let extTestUrl;
      export function initialize(data) { extTestUrl = data.extTestUrl; }
      export function resolve(specifier, context, next) {
        if (specifier === 'vscode') return { url: 'data:text/javascript,export default {}; export const { StatusBarAlignment, ThemeColor, env, commands, window } = globalThis.__qpW2Ext.vscode;', shortCircuit: true };
        if (context.parentURL === extTestUrl && specifier === './bridge.mjs') return { url: 'data:text/javascript,export const listAccounts = () => globalThis.__qpW2Ext.listAccounts();', shortCircuit: true };
        if (context.parentURL === extTestUrl && specifier === './cline.mjs') return { url: 'data:text/javascript,export const readCline = async () => null;', shortCircuit: true };
        if (context.parentURL === extTestUrl && specifier === './antigravity.mjs') return { url: 'data:text/javascript,export const readAntigravityPools = async () => [];', shortCircuit: true };
        if (context.parentURL === extTestUrl && specifier === './priority.mjs') return { url: 'data:text/javascript,export const readSnapshot = () => globalThis.__qpW2Ext.readSnapshot(); export const savePriority = async () => null;', shortCircuit: true };
        if (context.parentURL === extTestUrl && specifier === './pools.mjs') return { url: 'data:text/javascript,export const savePool = (...a) => globalThis.__qpW2Ext.savePool(...a); export const deletePool = async () => null; export const restoreCard = async () => null;', shortCircuit: true };
        return next(specifier, context);
      }
    `;
    register('data:text/javascript,' + encodeURIComponent(loader), { data: { extTestUrl } });
    const { activate } = await import(extTestUrl);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (...args) => globalThis.__qpW2Ext.fetchOpenRouter(...args);
    t.after(() => {
      globalThis.fetch = origFetch;
      delete globalThis.__qpW2Ext;
    });

    // 1) Windows startup without opening sidebar: workerClient connects early & Status Bar is NOT red
    const winRoot = join(root, 'win');
    const pointer = join(winRoot, 'current.json');
    const versions = join(winRoot, 'versions');
    const manifest = JSON.stringify({ arch: 'x64', runtime: null });
    const digest = createHash('sha256').update(manifest).digest('hex');
    await mkdir(join(versions, digest), { recursive: true });
    await writeFile(join(versions, digest, 'manifest.json'), manifest);
    await writeFile(pointer, JSON.stringify({ digest }));

    const winSubs = [];
    t.after(() => { for (const s of winSubs) s.dispose(); });
    const winState = makeMemoryState();
    const winSecrets = makeMemorySecrets();
    const winPlatform = {
      isWindows: true, platform: 'win32', pathApi: { join },
      homeDir: () => winRoot, configDir: () => join(winRoot, 'cfg'),
      codexProfiles: () => [{ id: 'codex1', home: join(winRoot, '.codex') }],
      agentBridgeCurrentJson: () => pointer, agentBridgeVersionsDir: () => versions,
      agentBridgeLaunchPy: () => join(winRoot, 'launch.py'), safeEnv: () => ({}),
    };
    const ready = { installed: true, state: 'ready', canInstall: true };
    const winRegistry = {
      version: 1, revision: REV_A, order: ['codex1'], hidden: [], canWrite: true,
      rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true, status: 'READY' }],
    };
    let workerClientCreated = 0;
    activate({ extensionPath: winRoot, subscriptions: winSubs, globalState: winState, secrets: winSecrets }, {
      platform: winPlatform,
      makeInstaller: () => ({
        bridgeStatus: async () => ready,
        installBridge: async () => ({ exitCode: 0, reason: null, status: ready }),
      }),
      resolvePython: async () => 'C:\\Fixture\\python.exe',
      makeWorkerClient: () => {
        workerClientCreated += 1;
        return {
          async call(action) {
            if (action === 'bridge.status') return ready;
            if (action === 'pools.snapshot') return winRegistry;
            return { state: 'enabled', revision: REV_A, text: '' };
          },
        };
      },
    });
    await new Promise(r => setTimeout(r, 80));
    assert.ok(workerClientCreated >= 1, 'Windows workerClient must initialize on startup before sidebar opens');
    assert.notEqual(statusBar.backgroundColor?.id, 'statusBarItem.errorBackground');
    assert.match(statusBar.text, /Codex 1/);
    assert.ok(listAccountsCalls >= 1);
    for (const s of winSubs) s.dispose();

    // 2) OpenRouter balance cache survives repeated polls without DeepSeek, and clears on key rotation (same revision)
    const posixRoot = join(root, 'posix');
    await mkdir(join(posixRoot, 'dist'), { recursive: true });
    await writeFile(join(posixRoot, 'dist', 'panel-vscode.html'), '<style nonce="__QUOTA_NONCE__"></style>');
    const posixSubs = [];
    t.after(() => { for (const s of posixSubs) s.dispose(); });
    const posixSecrets = makeMemorySecrets({ 'or-1@https://openrouter.ai': TEST_KEY_1 });
    activate({ extensionPath: posixRoot, subscriptions: posixSubs, globalState: makeMemoryState(), secrets: posixSecrets }, {
      platform: {
        isWindows: false, platform: 'linux', homeDir: () => posixRoot, configDir: () => join(posixRoot, 'cfg'),
        codexProfiles: () => [], resolveCodexBinary: () => null, safeEnv: () => ({}),
      },
      makeInstaller: () => ({
        bridgeStatus: async () => ({ installed: true, state: 'ready' }),
        installBridge: async () => ({ exitCode: 0, reason: null, status: { installed: true, state: 'ready' } }),
      }),
    });

    const posted = [];
    let receive;
    const panel = {
      onDidReceiveMessage(fn) { receive = fn; return disposable(); },
      async postMessage(msg) { posted.push(msg); },
    };
    let onVisChange;
    await provider.resolveWebviewView({
      webview: panel, visible: true,
      onDidChangeVisibility: fn => { onVisChange = fn; return disposable(); },
      onDidDispose() {},
    });
    await receive({ type: 'ready' });
    await new Promise(r => setTimeout(r, 80));
    const fetchesAfterFirstLoad = orFetchCalls;
    assert.ok(fetchesAfterFirstLoad >= 1, 'OpenRouter balance should be fetched on initial load');
    assert.equal(posted.findLast(m => m.type === 'quota')?.quota?.balancesById?.['or-1']?.state, 'auth');

    // Trigger another poll (same revision, no DeepSeek card) -> OpenRouter cache must NOT be wiped!
    onVisChange();
    await new Promise(r => setTimeout(r, 80));
    assert.equal(orFetchCalls, fetchesAfterFirstLoad, 'OpenRouter cache must survive polls when DeepSeek is absent');

    // Rotate API key via saveApiWithSecret with SAME snapshot revision -> cache MUST clear and fetch new key!
    orFetchState = 'ok';
    await receive({
      type: 'saveApiWithSecret', callId: 'rot-1', revision: REV_A, create: false, apiKey: TEST_KEY_2,
      pool: { id: 'or-1', name: 'OpenRouter', provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
    });
    await new Promise(r => setTimeout(r, 80));
    assert.ok(orFetchCalls > fetchesAfterFirstLoad, 'Rotating OpenRouter API key must invalidate cached auth error immediately');
    assert.equal(posted.findLast(m => m.type === 'quota')?.quota?.balancesById?.['or-1']?.state, 'ok');
    for (const s of posixSubs) s.dispose();
  });
});
