import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { readFallbackKeyFile } from './host-credentials.mjs';
import { createExtendedHost } from './host-extended.mjs';
import { ORCH_PREFS_KEY } from './host-lifecycle.mjs';
import { buildPanelViewModel } from './panel/view-model.mjs';

const TEST_KEY = 'test-cred-001';
const REV_A = 'a'.repeat(64);

function makeMemoryState() {
  const map = new Map();
  return {
    map,
    get: key => map.get(key),
    update: async (key, val) => { map.set(key, val); },
  };
}

function makeMemorySecrets() {
  const map = new Map();
  return {
    map,
    get: async key => map.get(key),
    store: async (key, val) => { map.set(key, val); },
    delete: async key => { map.delete(key); },
  };
}

function makeHostFixture(root, opts = {}) {
  const posted = [];
  const clipboard = [];
  const openedUrls = [];
  const infoMessages = [];
  const warnings = [];
  const savedPools = [];
  const savedRules = [];
  const toggledRules = [];
  const stateStore = makeMemoryState();
  const secrets = makeMemorySecrets();
  let ruleState = opts.ruleState ?? { state: 'disabled', revision: REV_A, text: '# Custom' };
  let snapshot = opts.snapshot ?? {
    version: 1,
    revision: REV_A,
    order: ['codex1'],
    rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true, max_parallel: 4 }],
    hidden: [],
    canWrite: true,
  };
  let quota = opts.quota ?? {
    accounts: [{ id: 'codex1', engine: 'codex1', status: 'READY', load: 1, capacity: 4, quota: [{ windowMinutes: 300, usedPercent: 25 }] }],
    antigravity: [],
    balancesById: {},
    credentialStates: {},
  };

  const panel = { postMessage: async msg => { posted.push(msg); } };
  const vscode = {
    env: {
      language: 'vi',
      clipboard: { writeText: async text => { clipboard.push(text); } },
      openExternal: async uri => { openedUrls.push(String(uri)); return true; },
    },
    Uri: { parse: s => s },
    commands: { executeCommand: async () => {} },
    window: {
      showInformationMessage: async (msg, ...btns) => {
        infoMessages.push({ msg, btns });
        return btns[0];
      },
      showWarningMessage: async msg => { warnings.push(msg); },
    },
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
  const installer = {
    bridgeStatus: async () => ({ installed: false, state: 'absent' }),
    installBridge: async () => ({ exitCode: 0, reason: null, status: { installed: true, state: 'ready' } }),
  };

  const host = createExtendedHost({
    vscode,
    context: { extensionPath: root, globalState: stateStore, secrets },
    platform,
    installer,
    fetchImpl: opts.fetchImpl,
    version: opts.version ?? '1.1.0',
    getState: () => ({ snapshot, quota, bridgeStatus: { installed: true, state: 'ready' } }),
    onSnapshotUpdated: async next => { snapshot = next; },
    savePriorityAction: async (_rev, order) => {
      snapshot = { ...snapshot, order: [...order] };
      return snapshot;
    },
    readRuleAction: async () => ruleState,
    saveRuleAction: async (rev, text) => {
      savedRules.push({ rev, text });
      ruleState = { ...ruleState, text, revision: 'b'.repeat(64) };
      return ruleState;
    },
    setRuleEnabledAction: opts.setRuleEnabledAction ?? (async (rev, enabled) => {
      toggledRules.push({ rev, enabled });
      ruleState = { ...ruleState, state: enabled ? 'enabled' : 'disabled', revision: 'c'.repeat(64) };
      return ruleState;
    }),
    savePoolAction: opts.savePoolAction ?? (async (rev, pool, meta) => {
      savedPools.push({ rev, pool, meta });
      return { ...snapshot, rows: [...snapshot.rows, pool], order: [...snapshot.order, pool.id] };
    }),
  });

  return {
    host, panel, posted, clipboard, openedUrls, infoMessages, warnings,
    savedPools, savedRules, toggledRules, stateStore, secrets, cfgDir, rulesDir,
    setSnapshot: next => { snapshot = next; },
    setQuota: next => { quota = next; },
  };
}

describe('host-extended.mjs full Wave 1D integration', () => {
  it('handles setLocale, setAlias, copyDiagnostics, copyAgentPrompt, openExternalLogin, and pingWorkers', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-ext-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeHostFixture(root);

    assert.equal(await fx.host.handleMessage({ type: 'setLocale', preference: 'en' }, fx.panel), true);
    assert.equal(fx.posted.at(-1).type, 'locale');
    assert.equal(fx.posted.at(-1).locale, 'en');

    assert.equal(await fx.host.handleMessage({ type: 'setAlias', callId: 'c1', id: 'codex1', alias: 'Main Work' }, fx.panel), true);
    assert.equal(fx.host.getAliases().codex1, 'Main Work');
    const bar = fx.host.formatStatus({ accounts: [], snapshot: { rows: [{ id: 'codex1', enabled: true, status: 'READY' }], order: ['codex1'] } });
    assert.match(bar.text, /Main Work/);

    assert.equal(await fx.host.handleMessage({ type: 'copyDiagnostics', callId: 'c2' }, fx.panel), true);
    assert.equal(fx.clipboard.length, 1);
    assert.match(fx.clipboard[0], /Version: 1\.1\.0/);
    assert.equal(fx.clipboard[0].includes(TEST_KEY), false);

    assert.equal(await fx.host.handleMessage({ type: 'copyAgentPrompt', callId: 'c3', kind: 'install_cli', missingTools: ['codex'] }, fx.panel), true);
    assert.equal(fx.clipboard.length, 2);
    assert.match(fx.clipboard[1], /codex/);

    assert.equal(await fx.host.handleMessage({ type: 'openExternalLogin', url: 'https://auth.openai.com/oauth/authorize?client_id=test' }, fx.panel), true);
    assert.deepEqual(fx.openedUrls, ['https://auth.openai.com/oauth/authorize?client_id=test']);
    assert.equal(await fx.host.handleMessage({ type: 'openExternalLogin', url: 'https://auth.example.com/login' }, fx.panel), true);
    assert.equal(await fx.host.handleMessage({ type: 'openExternalLogin', url: 'javascript:alert(1)' }, fx.panel), true);
    assert.equal(fx.openedUrls.length, 1);

    assert.equal(await fx.host.handleMessage({ type: 'pingWorkers', callId: 'c4' }, fx.panel), true);
    const pingMsg = fx.posted.find(m => m.type === 'pingResults');
    assert.equal(pingMsg.results.length, 1);
    assert.equal(pingMsg.results[0].ok, true);
    assert.equal(pingMsg.results[0].name, 'Main Work');
    assert.equal(pingMsg.results[0].reason, null);
  });

  it('handles saveApiWithSecret with URL normalization, SecretStorage, and zero key echoing; blocks SSRF in probeApiModels', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-api-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeHostFixture(root);

    await fx.host.handleMessage({
      type: 'probeApiModels',
      callId: 'p1',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: TEST_KEY,
      providerId: 'custom',
    }, fx.panel);
    const probeMsg = fx.posted.find(m => m.type === 'probeResult');
    assert.equal(probeMsg.result.ok, false);
    assert.equal(JSON.stringify(probeMsg).includes(TEST_KEY), false);

    await fx.host.handleMessage({
      type: 'saveApiWithSecret',
      callId: 's1',
      revision: REV_A,
      create: true,
      apiKey: TEST_KEY,
      pool: { name: 'Deploy Proxy', provider: 'custom', baseUrl: 'deploy.com', model: 'claude-sonnet-4-5', maxParallel: 3 },
    }, fx.panel);
    assert.equal(fx.savedPools.length, 1);
    assert.equal(fx.savedPools[0].pool.engine, 'openai-compatible');
    assert.equal(fx.savedPools[0].pool.base_url, 'https://deploy.com/v1');
    assert.equal(fx.secrets.map.get(`${fx.savedPools[0].pool.id}@https://deploy.com`), TEST_KEY);
    const saveReply = fx.posted.find(m => m.type === 'saveApiResult');
    assert.equal(saveReply.ok, true);
    assert.equal(JSON.stringify(saveReply).includes(TEST_KEY), false);
  });

  it('handles auto-install welcome toast, resetRule, cleanupRule, and orchestrator auto-reconciliation', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-life-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bundledRuleDir = join(root, 'resources', 'worker-orchestrator', 'rule');
    const bundledSkillDir = join(root, 'resources', 'worker-orchestrator', 'skill', 'worker-orchestrator-playbook');
    await mkdir(bundledRuleDir, { recursive: true });
    await mkdir(bundledSkillDir, { recursive: true });
    await writeFile(join(bundledRuleDir, 'worker-orchestrator.md'), '# Bundled Nano Rule\n', 'utf8');
    await writeFile(join(bundledSkillDir, 'SKILL.md'), '# Bundled Playbook\n', 'utf8');

    const fx = makeHostFixture(root);
    const outcome = await fx.host.runAutoInstall();
    assert.equal(outcome.action, 'installed');
    assert.equal(outcome.showWelcomeToast, true);
    assert.equal(fx.infoMessages.length, 1);

    await fx.host.handleMessage({ type: 'resetRule', callId: 'r1' }, fx.panel);
    assert.equal(fx.savedRules.length, 1);
    assert.equal(fx.savedRules[0].text, '# Bundled Nano Rule\n');

    await fx.host.reconcileOrch(fx.panel);
    assert.equal(fx.toggledRules.length, 1);
    assert.equal(fx.toggledRules[0].enabled, true);
    assert.ok(fx.posted.some(m => m.type === 'ruleUpdated' && m.rule?.state === 'enabled' && m.rule?.revision === 'c'.repeat(64)));
    assert.ok(fx.posted.some(m => m.type === 'readyBanner' && m.show === true));

    await fx.host.handleMessage({ type: 'cleanupRule', callId: 'cl1' }, fx.panel);
    const cleanedRule = await readFile(join(fx.cfgDir, 'rule.disabled.md'), 'utf8').catch(() => null);
    assert.equal(cleanedRule, null);
  });

  it('does not persist readyBannerShown or post readyBanner when setRuleEnabledAction fails', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-orchfail-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeHostFixture(root, {
      setRuleEnabledAction: async () => {
        throw new Error('Registry revision conflict');
      },
    });
    const out = await fx.host.reconcileOrch(fx.panel);
    assert.equal(out, null);
    assert.equal(fx.stateStore.get(ORCH_PREFS_KEY), undefined);
    assert.equal(fx.posted.some(m => m.type === 'readyBanner'), false);
    assert.equal(fx.posted.some(m => m.type === 'ruleUpdated'), false);
  });

  it('does not write SecretStorage when savePoolAction fails, classifies conflict/save errors properly, and cleans up deleted secrets', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-savefail-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const conflictFx = makeHostFixture(root, {
      savePoolAction: async () => {
        throw new Error('Registry revision conflict');
      },
    });
    await conflictFx.host.handleMessage({
      type: 'saveApiWithSecret',
      callId: 'sf1',
      revision: REV_A,
      create: true,
      apiKey: TEST_KEY,
      pool: { name: 'Conflict API', provider: 'custom', baseUrl: 'https://api.deploy.com/v1' },
    }, conflictFx.panel);
    assert.equal(conflictFx.secrets.map.size, 0);
    const conflictReply = conflictFx.posted.find(m => m.callId === 'sf1');
    assert.equal(conflictReply.ok, false);
    assert.equal(conflictReply.error.code, 'CONFLICT');
    assert.equal(conflictReply.error.i18nKey, 'error.conflict');

    const schemaFx = makeHostFixture(root, {
      savePoolAction: async () => {
        throw new Error('Invalid pool or priority schema');
      },
    });
    await schemaFx.host.handleMessage({
      type: 'saveApiWithSecret',
      callId: 'sf2',
      revision: REV_A,
      create: true,
      apiKey: TEST_KEY,
      pool: { name: 'Bad Schema', provider: 'custom', baseUrl: 'https://api.deploy.com/v1' },
    }, schemaFx.panel);
    assert.equal(schemaFx.secrets.map.size, 0);
    const schemaReply = schemaFx.posted.find(m => m.callId === 'sf2');
    assert.equal(schemaReply.ok, false);
    assert.equal(schemaReply.error.code, 'SAVE_FAILED');
    assert.equal(schemaReply.error.i18nKey, 'error.unknown');

    // Secret cleanup on deletePool removes stored key.
    const okFx = makeHostFixture(root);
    await okFx.secrets.store('custom-1@https://api.deploy.com', TEST_KEY);
    await okFx.host.removeSecretForRow({ id: 'custom-1', base_url: 'https://api.deploy.com/v1', provider: 'custom' });
    assert.equal(okFx.secrets.map.has('custom-1@https://api.deploy.com'), false);
  });

  it('parses 0o600 [origin, credential] fallback files, resolves Linux/GNOME & Windows credentialStates, and keeps clean first-run status bar', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-creds-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cfgDir = join(root, '.config', 'agent-bridge');
    const secDir = join(cfgDir, 'secrets');
    await mkdir(secDir, { recursive: true });

    // Valid 0o600 JSON [origin, credential]
    const goodPath = join(secDir, 'legacy-api.key');
    await writeFile(goodPath, JSON.stringify(['https://api.deploy.com', TEST_KEY]), 'utf8');
    await chmod(goodPath, 0o600);
    assert.equal(await readFallbackKeyFile(cfgDir, 'legacy-api', 'https://api.deploy.com'), TEST_KEY);
    assert.equal(await readFallbackKeyFile(cfgDir, 'legacy-api', 'https://evil.example.com'), null);

    // Loose permissions (0o644), raw plaintext, and symlinks are rejected.
    const loosePath = join(secDir, 'loose-api.key');
    await writeFile(loosePath, JSON.stringify(['https://api.deploy.com', TEST_KEY]), 'utf8');
    await chmod(loosePath, 0o644);
    assert.equal(await readFallbackKeyFile(cfgDir, 'loose-api', 'https://api.deploy.com'), null);

    const rawPath = join(secDir, 'raw-api.key');
    await writeFile(rawPath, TEST_KEY, 'utf8');
    await chmod(rawPath, 0o600);
    assert.equal(await readFallbackKeyFile(cfgDir, 'raw-api', 'https://api.deploy.com'), null);

    const linkPath = join(secDir, 'link-api.key');
    await symlink(goodPath, linkPath);
    assert.equal(await readFallbackKeyFile(cfgDir, 'link-api', 'https://api.deploy.com'), null);

    // GNOME desktop: key in SecretStorage or libsecret (reason: null) resolves true with no .key file!
    const gnomeFx = makeHostFixture(root);
    await gnomeFx.secrets.store('saved-ui@https://api.openai.com', TEST_KEY);
    const posixCreds = await gnomeFx.host.resolveCredentialStates({
      rows: [
        { id: 'saved-ui', engine: 'openai-compatible', provider: 'openai', base_url: 'https://api.openai.com/v1', enabled: true, reason: 'api-config-unavailable' },
        { id: 'gnome-keyring', engine: 'openai-compatible', provider: 'deepseek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', enabled: true, reason: null },
        { id: 'legacy-api', engine: 'openai-compatible', provider: 'custom', base_url: 'https://api.deploy.com/v1', enabled: true },
        { id: 'missing-api', engine: 'openai-compatible', provider: 'custom', base_url: 'https://api.other.com/v1', model: 'm1', enabled: true, reason: 'api-config-unavailable' },
      ],
    }, {});
    assert.equal(posixCreds['saved-ui'], true);
    assert.equal(posixCreds['gnome-keyring'], true);
    assert.equal(posixCreds['legacy-api'], true);
    assert.equal(posixCreds['missing-api'], false);

    // Windows: SecretStorage marks non-DeepSeek API pools as saved (hasSavedKey=true).
    const winFx = makeHostFixture(root, { isWindows: true });
    await winFx.secrets.store('deploy-1@https://api.deploy.com', TEST_KEY);
    const winCreds = await winFx.host.resolveCredentialStates({
      rows: [
        { id: 'deploy-1', engine: 'openai-compatible', provider: 'custom', base_url: 'https://api.deploy.com/v1', enabled: true },
        { id: 'deepseek-official', engine: 'openai-compatible', provider: 'deepseek', base_url: 'https://api.deepseek.com/v1', enabled: false },
      ],
    }, {});
    assert.equal(winCreds['deploy-1'], true);
    assert.equal(winCreds['deepseek-official'], false);

    // Clean first run POSIX snapshot with phantom codex/cline rows shows "$(dashboard) Quota", not "AI · Codex".
    const firstRunFx = makeHostFixture(root, {
      snapshot: {
        version: 1,
        revision: REV_A,
        order: ['codex', 'cline', 'deepseek-official'],
        rows: [
          { id: 'codex', name: 'Codex', pool: 'codex', engine: 'codex', enabled: true },
          { id: 'cline', name: 'Cline', pool: 'cline', engine: 'cline', enabled: true },
          { id: 'deepseek-official', name: 'DeepSeek', pool: 'deepseek-official', engine: 'openai-compatible', enabled: false },
        ],
        hidden: [],
      },
      quota: { accounts: [], cline: { usage: null }, balancesById: {}, credentialStates: { 'deepseek-official': false } },
    });
    const statusBar = firstRunFx.host.formatStatus({ workerReady: true });
    assert.equal(statusBar.text, '$(dashboard) Quota');
  });

  it('hydrates phase2State on ready, routes Phase 2 messages, evaluates 1-shot alerts, and checks startup release', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-p2-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const releaseUrl = 'https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v1.3.0';
    const fx = makeHostFixture(root, {
      version: '1.2.0',
      fetchImpl: async () => ({
        status: 200,
        headers: new Map([['content-length', '120']]),
        text: async () => JSON.stringify({ tag_name: 'v1.3.0', html_url: releaseUrl, draft: false, prerelease: false }),
      }),
    });

    await fx.host.pushReadyMeta(fx.panel);
    const hydrated = fx.posted.find(m => m.type === 'phase2State');
    assert.ok(hydrated);
    assert.equal(hydrated.release.currentVersion, '1.2.0');
    assert.equal(hydrated.thresholds.lowQuotaPercent, 20);

    await fx.host.checkReleaseOnStartup(() => fx.panel);
    const afterCheck = fx.posted.findLast(m => m.type === 'phase2State');
    assert.equal(afterCheck.release.hasUpdate, true);
    assert.equal(afterCheck.release.latestVersion, '1.3.0');

    assert.equal(await fx.host.handleMessage({
      type: 'saveAlertThresholds', callId: 't1', payload: { thresholds: { enabled: true, lowQuotaPercent: 80, lowBalanceUsd: 5 } },
    }, fx.panel), true);
    const firstAlerts = fx.host.evaluateAlerts();
    assert.equal(firstAlerts.length, 1);
    assert.equal(fx.warnings.length, 1);
    assert.equal(fx.host.evaluateAlerts().length, 0);

    assert.equal(await fx.host.handleMessage({ type: 'exportConfigBackup', callId: 'b1', payload: { saveToFile: false } }, fx.panel), true);
    const exp = fx.posted.find(m => m.type === 'backupExported');
    assert.equal(exp.ok, true);
    assert.equal(exp.containsSecrets, false);
    const rawBackup = fx.clipboard.at(-1);

    assert.equal(await fx.host.handleMessage({ type: 'previewConfigRestore', callId: 'b2', payload: { rawText: rawBackup } }, fx.panel), true);
    assert.equal(fx.posted.find(m => m.type === 'backupPreview').ok, true);

    // Switch locale to 'en' before restoring the 'vi' backup -> verify locale is restored & emitted!
    await fx.host.handleMessage({ type: 'setLocale', preference: 'en' }, fx.panel);
    assert.equal(fx.stateStore.get('quota-panel.locale'), 'en');
    const enExport = JSON.parse(rawBackup);
    enExport.data.locale = 'vi';
    assert.equal(await fx.host.handleMessage({ type: 'applyConfigRestore', callId: 'b3', payload: { rawText: JSON.stringify(enExport) } }, fx.panel), true);
    const appliedMsg = fx.posted.find(m => m.type === 'backupApplied');
    assert.equal(appliedMsg.ok, true);
    assert.equal(appliedMsg.applied.localeUpdated, true);
    assert.equal(fx.stateStore.get('quota-panel.locale'), 'vi');
    assert.equal(fx.posted.findLast(m => m.type === 'locale')?.preference, 'vi');

    // listNativeCliProfiles discovers authenticated Claude & Gemini profiles
    await mkdir(join(root, '.claude'), { recursive: true });
    await writeFile(join(root, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');
    const nativeProfiles = fx.host.listNativeCliProfiles();
    assert.deepEqual(nativeProfiles.claudeProfiles.map(p => p.id), ['claude1']);
    fx.host.dispose();
  });

  it('openSupportUrl strictly opens only https://ko-fi.com/tonycraft, ignoring any injected url, and settles callId', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-support-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeHostFixture(root);

    assert.equal(
      await fx.host.handleMessage({ type: 'openSupportUrl', callId: 'c1', url: 'https://evil.example/phish' }, fx.panel),
      true,
    );
    assert.deepEqual(fx.openedUrls, ['https://ko-fi.com/tonycraft']);
    const reply = fx.posted.find(m => m.callId === 'c1');
    assert.ok(reply);
    assert.equal(reply.type, 'hostNotice');
    assert.equal(reply.action, 'openSupportUrl');
    assert.equal(reply.ok, true);
    fx.host.dispose();
  });
});

describe('panel/view-model.mjs', () => {
  it('hides default phantom rows on clean first run and enriches configured rows with aliases & daily cost', () => {
    const firstRunVm = buildPanelViewModel({
      snapshot: {
        version: 1,
        revision: REV_A,
        order: ['codex', 'cline', 'deepseek-official'],
        rows: [
          { id: 'codex', name: 'Codex', pool: 'codex', enabled: true },
          { id: 'cline', name: 'Cline', pool: 'cline', enabled: true },
          { id: 'deepseek-official', name: 'DeepSeek', pool: 'api', enabled: false },
        ],
      },
      quota: { accounts: [], cline: { usage: null }, antigravity: [{ label: 'Gemini', windows: [{ window: '5h', remaining: 90 }] }], balancesById: {}, credentialStates: { 'deepseek-official': false } },
      aliases: {},
    });
    assert.equal(firstRunVm.runMode, 'first_run_clean');
    assert.equal(firstRunVm.accounts.length, 0);

    const cfgVm = buildPanelViewModel({
      snapshot: {
        version: 1,
        revision: REV_A,
        order: ['codex1'],
        rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', enabled: true, max_parallel: 4 }],
      },
      quota: {
        accounts: [{ id: 'codex1', status: 'READY', load: 2, capacity: 4, quota: [{ windowMinutes: 300, usedPercent: 20 }] }],
        cline: { usage: { today: { inputTokens: 10000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedUsd: 0.15, unpriced: false } } },
        antigravity: [],
        balancesById: {},
        credentialStates: {},
      },
      aliases: { codex1: 'Main Work' },
    });
    assert.equal(cfgVm.runMode, 'configured');
    assert.equal(cfgVm.accounts[0].displayName, 'Main Work');
    assert.equal(cfgVm.dailyCost.hasUsage, true);
    assert.equal(cfgVm.dailyCost.totalUsd, 0.15);
  });
});
