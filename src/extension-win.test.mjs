import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const disposable = () => ({ dispose() {} });
let provider;
const vscode = {
  StatusBarAlignment: { Left: 1 },
  commands: { registerCommand: disposable },
  window: {
    createStatusBarItem: () => ({ ...disposable(), show() {} }),
    createOutputChannel: () => ({ ...disposable(), appendLine() {} }),
    onDidCloseTerminal: disposable,
    registerWebviewViewProvider(_id, value) {
      provider = value;
      return disposable();
    },
  },
};

const extensionUrl = new URL('./extension.mjs', import.meta.url).href;
const stubs = {
  vscode: 'export default {}; export const { StatusBarAlignment, commands, window } = globalThis.quotaPanelVscode;',
  './bridge.mjs': 'export const listAccounts = async () => [];',
  './cline.mjs': 'export const readCline = async () => ({ usage: {} });',
  './antigravity.mjs': 'export const readAntigravityPools = async () => [{ name: "Antigravity" }];',
};
globalThis.quotaPanelVscode = vscode;
const loader = `
  let extensionUrl, stubs;
  export function initialize(data) { ({ extensionUrl, stubs } = data); }
  export function resolve(specifier, context, next) {
    if (context.parentURL === extensionUrl && Object.hasOwn(stubs, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    }
    return next(specifier, context);
  }
`;
register('data:text/javascript,' + encodeURIComponent(loader), { data: { extensionUrl, stubs } });
const { activate } = await import(extensionUrl);
delete globalThis.quotaPanelVscode;

test('Windows host keeps Phase A on failed install and refreshes registry and rule in place on success', async t => {
  const root = await mkdtemp(join(tmpdir(), 'quota-extension-win-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'dist', 'panel-vscode.html'),
    '<style nonce="__QUOTA_NONCE__"></style><button id="add">Thêm</button>');

  const subscriptions = [];
  const context = { extensionPath: root, subscriptions, secrets: {
    get: async () => undefined, onDidChange: disposable,
  } };
  const pointer = join(root, 'current.json');
  const versions = join(root, 'versions');
  const manifest = JSON.stringify({ arch: 'x64', runtime: null });
  const digest = createHash('sha256').update(manifest).digest('hex');
  const versionDir = join(versions, digest);
  const pythonExe = 'C:\\Fixture\\python.exe';
  const launchPy = join(root, 'launch.py');
  const env = { SYSTEMROOT: 'C:\\Windows' };
  const platform = {
    isWindows: true, pathApi: { join }, codexProfiles: () => [{ id: 'codex1' }],
    agentBridgeCurrentJson: () => pointer, agentBridgeVersionsDir: () => versions,
    agentBridgeLaunchPy: () => launchPy, safeEnv: () => env,
  };
  const absent = { installed: false, state: 'absent', canInstall: true };
  const ready = { installed: true, state: 'ready', canInstall: true };
  let state = absent;
  let attempt = 0;
  let rule = { state: 'enabled', revision: 'a'.repeat(64), text: '# Fixture' };
  const registry = { revision: 'b'.repeat(64), order: [], rows: [], hidden: [], canWrite: true };
  const calls = [];
  activate(context, {
    platform,
    makeInstaller(options) {
      assert.equal(options.platform, platform);
      assert.equal(options.payloadDir, join(root, 'resources', 'worker-orchestrator', 'windows'));
      return {
        bridgeStatus: async () => state,
        async installBridge() {
          if (++attempt === 1) return { exitCode: 1, reason: 'INTEGRITY', status: absent };
          await mkdir(versionDir, { recursive: true });
          await writeFile(join(versionDir, 'manifest.json'), manifest);
          await writeFile(pointer, JSON.stringify({ digest }));
          state = ready;
          return { exitCode: 0, reason: null, summary: { installed: 3, skipped: 1, backedUp: 0 }, status: ready };
        },
      };
    },
    async resolvePython(actualPlatform, dir, actualManifest) {
      assert.equal(actualPlatform, platform);
      assert.equal(dir, versionDir);
      assert.deepEqual(actualManifest, JSON.parse(manifest));
      return pythonExe;
    },
    makeWorkerClient(options) {
      assert.deepEqual(options, { pythonExe, launchPy, env });
      return { async call(action, args) {
        calls.push([action, args]);
        if (action === 'bridge.status') return state;
        if (action === 'pools.snapshot' || action === 'priority.save') return registry;
        if (action === 'rule.enable') {
          if (args.revision !== rule.revision) throw Object.assign(new Error(), { code: 'CONFLICT' });
          rule = { ...rule, state: args.enabled ? 'enabled' : 'disabled', revision: 'c'.repeat(64) };
        }
        return rule;
      } };
    },
  });

  const elements = new Map();
  const window = new EventTarget();
  const listeners = new Map();
  const requests = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => requests.push(message) });
  const panelSource = await readFile(new URL('./panel.mjs', import.meta.url), 'utf8');
  vm.runInNewContext(panelSource.slice(0, panelSource.indexOf('const accounts =')), {
    window, Event, document: { querySelector(id) {
      if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), { hidden: true }));
      return elements.get(id);
    } },
  });
  window.acquireVsCodeApi();

  const sent = [];
  let receive;
  const panel = {
    onDidReceiveMessage(listener) { receive = listener; return disposable(); },
    async postMessage(data) {
      sent.push(data);
      window.dispatchEvent(new MessageEvent('message', { data }));
      listeners.get(data.type)?.(data);
    },
  };
  const view = { webview: panel, visible: true, onDidChangeVisibility: disposable, onDidDispose() {} };
  t.after(() => { for (const item of subscriptions) item.dispose(); });
  await provider.resolveWebviewView(view);
  assert.deepEqual(panel.options.enableCommandUris, ['quota-panel.configureDeepSeek']);
  assert.match(panel.html, /nonce="[a-zA-Z0-9+/]{24}"/);
  assert.doesNotMatch(panel.html, /(?:pool-add|rule-details|bridge-install)[^{]*\{[^}]*display:\s*none\s*!important/);
  const nextQuota = new Promise(resolve => listeners.set('quota', resolve));
  await receive({ type: 'ready' });
  await nextQuota;
  listeners.delete('quota');
  await receive(requests.shift());
  assert.equal(elements.get('#bridge-install').hidden, false);
  const latestQuota = () => sent.findLast(item => item.type === 'quota');
  assert.equal(latestQuota().snapshot.canWrite, false);
  assert.equal(latestQuota().snapshot.canLogin, true);
  assert.ok(latestQuota().snapshot.order.includes('codex1'));
  assert.ok(latestQuota().snapshot.order.includes('cline'));
  assert.equal(latestQuota().quota.antigravity[0].name, 'Antigravity');

  elements.get('#bridge-install-button').dispatchEvent(new Event('click'));
  await receive(requests.shift());
  assert.equal(sent.findLast(item => item.type === 'installBridge').reason, 'INTEGRITY');
  assert.equal(elements.get('#bridge-install').hidden, false);
  assert.deepEqual(calls, []);

  const before = latestQuota().sequence;
  const hostRequest = (type, revision, payload, requestId) => receive({ type, revision, payload, requestId });
  let ruleReload;
  window.addEventListener('bridge-installed', () => { ruleReload = hostRequest('readRule', null, {}, 'read'); });
  elements.get('#bridge-install-button').dispatchEvent(new Event('click'));
  await receive(requests.shift());
  await ruleReload;
  assert.equal(elements.get('#bridge-install').hidden, true);
  assert.equal(sent.findLast(item => item.type === 'bridgeStatus').state, 'ready');
  assert.deepEqual(sent.findLast(item => item.type === 'installBridge').summary, { installed: 3, skipped: 1, backedUp: 0 });
  assert.ok(latestQuota().sequence > before);
  assert.equal(latestQuota().snapshot.canToggleRule, true);
  assert.equal(latestQuota().snapshot.canWrite, true);

  const ack = () => sent.findLast(item => item.type === 'hostResponse');
  assert.equal(ack().result.state, 'enabled');
  const previousRevision = rule.revision;
  await hostRequest('setRuleEnabled', previousRevision, { enabled: false }, 'toggle');
  assert.deepEqual(calls.find(([name]) => name === 'rule.enable'),
    ['rule.enable', { revision: previousRevision, enabled: false }]);
  assert.equal(ack().requestId, 'toggle');
  assert.equal(ack().result.state, 'disabled');
  await hostRequest('setRuleEnabled', previousRevision, { enabled: true }, 'stale');
  assert.equal(ack().status, 'conflict');
  await hostRequest('savePriority', registry.revision, { order: [] }, 'priority');
  assert.equal(ack().status, 'ok');
  assert.deepEqual(calls.find(([name]) => name === 'priority.save'),
    ['priority.save', { revision: registry.revision, order: [] }]);
});
