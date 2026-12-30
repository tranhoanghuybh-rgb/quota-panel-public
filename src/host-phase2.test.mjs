import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';

import { ALERT_THRESHOLDS_KEY, createPhase2HostController, isAllowedReleaseUrl, LOCALE_KEY } from './host-phase2.mjs';
import { RELEASE_API_URL, RELEASE_HTML_PREFIX, RELEASE_STATE_KEY } from './release-check.mjs';

const execFileAsync = promisify(execFile);

const TEST_CRED = 'test-cred-001';
const REV_1 = '1'.repeat(64);
const REV_2 = '2'.repeat(64);
const REV_3 = '3'.repeat(64);

function makeMemoryState(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    get: key => map.get(key),
    update: async (key, val) => { map.set(key, val); },
  };
}

function makeFixture(root, opts = {}) {
  const posted = [];
  const clipboard = [];
  const openedUrls = [];
  const warnings = [];
  const terminals = [];
  const closeListeners = new Set();
  const nativeClosedEvents = [];
  const savedFiles = [];
  const savedPools = [];
  const savedPriorities = [];
  const savedAliases = [];
  const stateStore = makeMemoryState(opts.initialState);
  let locale = opts.locale ?? 'en';
  let snapshot = opts.snapshot ?? {
    version: 1,
    revision: REV_1,
    order: ['codex1'],
    rows: [
      {
        version: 1, id: 'codex1', name: 'Codex 1', engine: 'codex', provider: 'codex',
        model: null, base_url: null, key_env: null, max_parallel: 4, enabled: true,
      },
    ],
    hidden: [],
  };
  let aliases = { ...(opts.aliases ?? {}) };
  let revCounter = 2;

  const panel = { postMessage: async msg => { posted.push(msg); } };
  const vscode = {
    env: {
      language: locale,
      clipboard: { writeText: async text => { clipboard.push(text); } },
      openExternal: async uri => { openedUrls.push(String(uri)); return true; },
    },
    Uri: { parse: s => ({ toString: () => String(s), raw: String(s) }) },
    window: {
      showWarningMessage: async (msg, ...btns) => {
        warnings.push({ msg, btns });
        return opts.warningChoice === 'first' ? btns[0] : opts.warningChoice;
      },
      onDidCloseTerminal: listener => {
        closeListeners.add(listener);
        return { dispose: () => closeListeners.delete(listener) };
      },
      createTerminal: options => {
        const record = { options, shown: false, exitStatus: null };
        const term = {
          show: () => { record.shown = true; },
          close: (code = 0) => {
            term.exitStatus = { code };
            record.exitStatus = { code };
            for (const fn of [...closeListeners]) fn(term);
          },
        };
        record.term = term;
        terminals.push(record);
        return term;
      },
      ...(opts.withSaveDialog ? {
        showSaveDialog: async dialogOpts => opts.saveDialogUri ?? { fsPath: join(root, 'backup.json'), dialogOpts },
      } : {}),
    },
    workspace: {
      fs: {
        writeFile: async (uri, bytes) => {
          savedFiles.push({ uri, text: Buffer.from(bytes).toString('utf8') });
        },
      },
    },
  };

  const platform = {
    platform: opts.isWindows ? 'win32' : 'linux',
    isWindows: Boolean(opts.isWindows),
    homeDir: () => root,
    safeEnv: () => opts.env ?? { PATH: '' },
  };

  const controller = createPhase2HostController({
    vscode,
    context: { extensionPath: root, globalState: stateStore, extension: { packageJSON: { version: '1.2.0' } } },
    platform,
    env: opts.env ?? { PATH: '' },
    filesystem: opts.filesystem,
    resolveCliBinary: opts.resolveCliBinary,
    getSnapshot: () => snapshot,
    getAliases: () => aliases,
    getLocale: () => locale,
    getLocalePreference: opts.getLocalePreference,
    getCurrentVersion: () => opts.currentVersion ?? '1.2.0',
    fetchImpl: opts.fetchImpl,
    now: opts.now ?? (() => Date.UTC(2026, 11, 30, 0, 0, 0)),
    onNativeCliClosed: opts.onNativeCliClosed ?? (evt => { nativeClosedEvents.push(evt); }),
    savePoolAction: opts.savePoolAction ?? (async (rev, pool, meta) => {
      savedPools.push({ rev, pool, meta });
      const nextRev = String(revCounter++).repeat(64).slice(0, 64);
      const nextRows = meta.create
        ? [...snapshot.rows, pool]
        : snapshot.rows.map(r => (r.id === pool.id ? pool : r));
      const nextOrder = meta.create ? [...snapshot.order, pool.id] : [...snapshot.order];
      snapshot = { ...snapshot, revision: nextRev, rows: nextRows, order: nextOrder };
      return snapshot;
    }),
    savePriorityAction: opts.savePriorityAction ?? (async (rev, order) => {
      savedPriorities.push({ rev, order });
      snapshot = { ...snapshot, order: [...order] };
      return snapshot;
    }),
    setAliasAction: opts.setAliasAction ?? (async (cardId, next) => {
      savedAliases.push({ cardId, next });
      aliases = { ...aliases, [cardId]: next };
    }),
  });

  return {
    controller, panel, posted, clipboard, openedUrls, warnings, terminals, nativeClosedEvents,
    savedFiles, savedPools, savedPriorities, savedAliases, stateStore,
    setLocale: next => { locale = next; },
    setSnapshot: next => { snapshot = next; },
    getSnapshot: () => snapshot,
    getAliases: () => aliases,
  };
}

async function makeFakeExecutable(dir, name) {
  await mkdir(dir, { recursive: true });
  const target = join(dir, name);
  await writeFile(target, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(target, 0o755);
  return target;
}

describe('host-phase2.mjs — hydration & dispatch basics', () => {
  it('hydrates defaults and persisted state via getPhase2State and ignores unknown messages', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-init-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const fresh = makeFixture(root);
    const state = fresh.controller.getPhase2State();
    assert.deepEqual(state.thresholds, { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 });
    assert.equal(state.release.currentVersion, '1.2.0');
    assert.equal(state.release.hasUpdate, false);
    assert.equal(await fresh.controller.handlePhase2Message({ type: 'unrelatedAction' }, fresh.panel), false);

    const hydrated = makeFixture(root, {
      initialState: {
        [ALERT_THRESHOLDS_KEY]: { enabled: false, lowQuotaPercent: 15, lowBalanceUsd: 5.5 },
        [RELEASE_STATE_KEY]: {
          lastCheckedAt: Date.UTC(2026, 11, 29),
          dismissedVersion: '1.3.0',
          lastResult: {
            ok: true, hasUpdate: true, currentVersion: '1.2.0', latestVersion: '1.3.0',
            releaseUrl: `${RELEASE_HTML_PREFIX}tag/v1.3.0`, checkedAt: '2026-12-29T00:00:00.000Z',
          },
        },
      },
    });
    const nextState = hydrated.controller.getPhase2State();
    assert.deepEqual(nextState.thresholds, { enabled: false, lowQuotaPercent: 15, lowBalanceUsd: 5.5 });
    assert.equal(nextState.release.latestVersion, '1.3.0');
    assert.equal(nextState.release.dismissed, true);
    assert.equal(nextState.release.hasUpdate, false);
  });
});

describe('host-phase2.mjs — addNativeCliAccount (Claude & Gemini CLI)', () => {
  it('launches isolated terminals for Claude (claude1..N) and Gemini (gemini1..N) without touching ~/.gemini/config/rules', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-cli-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binDir = join(root, 'bin');
    const claudeBin = await makeFakeExecutable(binDir, 'claude');
    const geminiBin = await makeFakeExecutable(binDir, 'gemini');
    const fx = makeFixture(root, { env: { PATH: binDir } });

    assert.equal(await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'cl1', payload: { provider: 'claude' } }, fx.panel), true);
    assert.equal(fx.terminals.length, 1);
    assert.equal(fx.terminals[0].shown, true);
    assert.equal(fx.terminals[0].options.shellPath, claudeBin);
    assert.deepEqual(fx.terminals[0].options.shellArgs, ['auth', 'login']);
    assert.equal(fx.terminals[0].options.env.CLAUDE_CONFIG_DIR, join(root, '.claude'));
    assert.equal(fx.posted.at(-1).id, 'claude1');

    // Second Claude account automatically allocates claude2 (~/.claude-acc2)
    assert.equal(await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'cl2', payload: { provider: 'claude' } }, fx.panel), true);
    assert.equal(fx.terminals[1].options.env.CLAUDE_CONFIG_DIR, join(root, '.claude-acc2'));
    assert.equal(fx.posted.at(-1).id, 'claude2');

    // Gemini account uses isolated ~/.config/agent-bridge/gemini-profiles/acc1..2 (NEVER ~/.gemini/config/rules)
    assert.equal(await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'gm1', payload: { provider: 'gemini' } }, fx.panel), true);
    const gm1Home = fx.terminals[2].options.env.GEMINI_CLI_HOME;
    assert.equal(fx.terminals[2].options.shellPath, geminiBin);
    assert.deepEqual(fx.terminals[2].options.shellArgs, []);
    assert.equal(gm1Home, join(root, '.config', 'agent-bridge', 'gemini-profiles', 'acc1'));
    assert.equal(/\.gemini/.test(gm1Home), false);
    assert.equal(fx.posted.at(-1).id, 'gemini1');

    assert.equal(await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'gm2', payload: { provider: 'gemini' } }, fx.panel), true);
    const gm2Home = fx.terminals[3].options.env.GEMINI_CLI_HOME;
    assert.equal(gm2Home, join(root, '.config', 'agent-bridge', 'gemini-profiles', 'acc2'));
    assert.equal(/\.gemini/.test(gm2Home), false);
    assert.equal(fx.posted.at(-1).id, 'gemini2');
  });

  it('shows concise missing-CLI install prompt, copies install cmd on click, and blocks invalid/symlink targets', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-missing-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const fx = makeFixture(root, {
      locale: 'vi',
      warningChoice: 'first',
      resolveCliBinary: () => null,
    });
    await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'm1', payload: { provider: 'claude' } }, fx.panel);
    assert.equal(fx.terminals.length, 0);
    assert.equal(fx.warnings.length, 1);
    assert.match(fx.warnings[0].msg, /@anthropic-ai\/claude-code/);
    assert.deepEqual(fx.clipboard, ['npm install -g @anthropic-ai/claude-code']);
    assert.equal(fx.posted.at(-1).ok, false);
    assert.equal(fx.posted.at(-1).reason, 'cli_not_found');

    fx.setLocale('en');
    await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'm2', payload: { provider: 'gemini' } }, fx.panel);
    assert.equal(fx.terminals.length, 0);
    assert.match(fx.warnings[1].msg, /@google\/gemini-cli/);
    assert.equal(fx.clipboard.at(-1), 'npm install -g @google/gemini-cli');

    // Invalid provider & invalid account are rejected cleanly
    await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'bad1', payload: { provider: 'ollama' } }, fx.panel);
    assert.equal(fx.posted.at(-1).reason, 'invalid_provider');
    await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'bad2', payload: { provider: 'claude', account: '../escape' } }, fx.panel);
    assert.equal(fx.posted.at(-1).reason, 'invalid_account');

    // Symlinked profile dir is rejected fail-closed
    const binDir = join(root, 'bin');
    await makeFakeExecutable(binDir, 'claude');
    const decoy = join(root, 'decoy');
    await mkdir(decoy, { recursive: true });
    await symlink(decoy, join(root, '.claude-acc9'));
    const symFx = makeFixture(root, { env: { PATH: binDir } });
    await symFx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'sym1', payload: { provider: 'claude', account: 'claude9' } }, symFx.panel);
    assert.equal(symFx.terminals.length, 0);
    assert.equal(symFx.posted.at(-1).ok, false);
    assert.equal(symFx.posted.at(-1).reason, 'unsafe_profile_home');
  });

  it('resolves Windows npm JS entries via %APPDATA%\\npm (never raw .cmd shellPath), falls back to cmd.exe, and cleans up cancelled login dirs', async t => {
    const fakeRoot = 'C:\\Users\\test';
    const npmDir = 'C:\\Users\\test\\AppData\\Roaming\\npm';
    const claudePkg = `${npmDir}\\node_modules\\@anthropic-ai\\claude-code`;
    const claudeCliJs = `${claudePkg}\\cli.js`;
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
    const geminiCmd = 'C:\\Tools\\gemini.cmd';
    const cmdExe = 'C:\\Windows\\System32\\cmd.exe';
    const files = new Set([`${npmDir}\\claude.cmd`, claudeCliJs, `${claudePkg}\\package.json`, nodeExe, geminiCmd, cmdExe]);
    const fakeFs = {
      readdirSync: () => [],
      readFileSync: target => (target === `${claudePkg}\\package.json` ? JSON.stringify({ bin: { claude: 'cli.js' } }) : ''),
      statSync: target => ({
        isDirectory: () => target === fakeRoot,
        isFile: () => files.has(target),
      }),
      lstatSync: target => {
        if (target === fakeRoot) return { isSymbolicLink: () => false, isDirectory: () => true };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      mkdirSync: () => {},
    };
    const fx = makeFixture(fakeRoot, {
      isWindows: true,
      env: { PATH: 'C:\\Tools', APPDATA: 'C:\\Users\\test\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      filesystem: fakeFs,
    });
    // Claude resolved via %APPDATA%\npm -> [node.exe, cli.js] even though %APPDATA%\npm is NOT in PATH
    await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'w1', payload: { provider: 'claude' } }, fx.panel);
    assert.equal(fx.terminals.length, 1);
    assert.equal(fx.terminals[0].options.shellPath, nodeExe);
    assert.deepEqual(fx.terminals[0].options.shellArgs, [claudeCliJs, 'auth', 'login']);
    assert.equal(fx.terminals[0].options.env.CLAUDE_CONFIG_DIR, 'C:\\Users\\test\\.claude');

    // Standalone .cmd shim without node_modules entry falls back to cmd.exe /d /c (NEVER raw .cmd shellPath)
    await fx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'w2', payload: { provider: 'gemini' } }, fx.panel);
    assert.equal(fx.terminals.length, 2);
    assert.equal(fx.terminals[1].options.shellPath, cmdExe);
    assert.deepEqual(fx.terminals[1].options.shellArgs, ['/d', '/c', geminiCmd]);

    // Real filesystem test: cancelled login cleans empty dir & reuses acc1; completed login keeps dir & triggers onNativeCliClosed(hasAuth=true)
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-cancel-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binDir = join(root, 'bin');
    await makeFakeExecutable(binDir, 'claude');
    await makeFakeExecutable(binDir, 'gemini');
    const realFx = makeFixture(root, { env: { PATH: binDir } });

    await realFx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'c1', payload: { provider: 'claude' } }, realFx.panel);
    assert.equal(realFx.posted.at(-1).id, 'claude1');
    realFx.terminals[0].term.close(1);
    assert.equal(realFx.nativeClosedEvents.at(-1).hasAuth, false);
    await assert.rejects(stat(join(root, '.claude')), { code: 'ENOENT' });

    // Next click reuses acc1 instead of skipping to acc2!
    await realFx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'c2', payload: { provider: 'claude' } }, realFx.panel);
    assert.equal(realFx.posted.at(-1).id, 'claude1');
    await writeFile(join(root, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');
    realFx.terminals[1].term.close(0);
    assert.equal(realFx.nativeClosedEvents.at(-1).hasAuth, true);
    assert.equal(realFx.nativeClosedEvents.at(-1).id, 'claude1');
    assert.ok((await stat(join(root, '.claude'))).isDirectory());

    // Now next click allocates claude2!
    await realFx.controller.handlePhase2Message({ type: 'addNativeCliAccount', callId: 'c3', payload: { provider: 'claude' } }, realFx.panel);
    assert.equal(realFx.posted.at(-1).id, 'claude2');
    realFx.controller.dispose();
  });
});

describe('host-phase2.mjs — saveAlertThresholds & evaluateAlertsAndNotify', () => {
  it('persists normalized thresholds and fires VS Code warning notifications at most once per cycle', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-alerts-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeFixture(root, {
      locale: 'en',
      aliases: { codex1: 'Main Work' },
      snapshot: {
        version: 1,
        revision: REV_1,
        order: ['codex1', 'deepseek-official'],
        rows: [
          { id: 'codex1', name: 'Codex 1', enabled: true, hidden: false },
          { id: 'deepseek-official', name: 'DeepSeek', enabled: true, hidden: false },
        ],
        hidden: [],
      },
    });

    // Save clamped thresholds
    await fx.controller.handlePhase2Message({
      type: 'saveAlertThresholds',
      callId: 'a1',
      payload: { thresholds: { enabled: true, lowQuotaPercent: 25, lowBalanceUsd: 3.5 } },
    }, fx.panel);
    assert.deepEqual(fx.stateStore.get(ALERT_THRESHOLDS_KEY), { enabled: true, lowQuotaPercent: 25, lowBalanceUsd: 3.5 });
    assert.equal(fx.posted.at(-1).type, 'phase2State');
    assert.deepEqual(fx.posted.at(-1).thresholds, { enabled: true, lowQuotaPercent: 25, lowBalanceUsd: 3.5 });

    const payload = {
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 80, resetsAt: 1_700_000_000 }] }],
      balancesById: { 'deepseek-official': { state: 'ok', currency: 'USD', total: 2.25 } },
    };
    const first = fx.controller.evaluateAlertsAndNotify(payload);
    assert.equal(first.length, 2);
    assert.equal(fx.warnings.length, 2);
    assert.match(fx.warnings[0].msg, /Main Work/);
    assert.match(fx.warnings[1].msg, /\$2\.25/);

    // Repeat evaluation in the SAME cycle fires ZERO additional notifications
    const repeat = fx.controller.evaluateAlertsAndNotify(payload);
    assert.equal(repeat.length, 0);
    assert.equal(fx.warnings.length, 2);

    // New reset cycle in Vietnamese locale fires once in Vietnamese
    fx.setLocale('vi');
    const nextCycle = fx.controller.evaluateAlertsAndNotify({
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 85, resetsAt: 1_700_050_000 }] }],
      balancesById: { 'deepseek-official': { state: 'ok', currency: 'USD', total: 2.25 } },
    });
    assert.equal(nextCycle.length, 1);
    assert.match(fx.warnings[2].msg, /sắp hết hạn mức/);

    // Disabling alerts suppresses all notifications
    await fx.controller.handlePhase2Message({
      type: 'saveAlertThresholds',
      payload: { thresholds: { enabled: false, lowQuotaPercent: 25, lowBalanceUsd: 3.5 } },
    }, fx.panel);
    assert.deepEqual(fx.controller.evaluateAlertsAndNotify({
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 95, resetsAt: 1_700_090_000 }] }],
    }), []);
    assert.equal(fx.warnings.length, 3);
  });
});

describe('host-phase2.mjs — 0%-key exportConfigBackup, previewConfigRestore & applyConfigRestore', () => {
  it('exports 0%-key backup to clipboard & optional save dialog, then previews and applies restore cleanly', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-backup-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const sourceFx = makeFixture(root, {
      withSaveDialog: true,
      aliases: { codex1: 'Main Work', 'openrouter-1': 'Backup OR' },
      snapshot: {
        version: 1,
        revision: REV_1,
        order: ['openrouter-1', 'codex1'],
        hidden: [],
        rows: [
          {
            version: 1, id: 'codex1', name: 'Codex 1', engine: 'codex', provider: 'codex',
            model: null, base_url: null, key_env: null, max_parallel: 4, enabled: true,
            apiKey: TEST_CRED,
          },
          {
            version: 1, id: 'openrouter-1', name: 'OpenRouter Main', engine: 'openai-compatible', provider: 'openrouter',
            model: 'anthropic/claude-sonnet-4', base_url: 'https://openrouter.ai/api/v1', key_env: null, max_parallel: 3, enabled: true,
            token: TEST_CRED,
          },
        ],
      },
    });
    await sourceFx.controller.handlePhase2Message({
      type: 'saveAlertThresholds',
      payload: { thresholds: { enabled: true, lowQuotaPercent: 15, lowBalanceUsd: 4 } },
    }, sourceFx.panel);
    await sourceFx.controller.handlePhase2Message({ type: 'exportConfigBackup', callId: 'ex1' }, sourceFx.panel);

    const exportReply = sourceFx.posted.at(-1);
    assert.equal(exportReply.type, 'backupExported');
    assert.equal(exportReply.ok, true);
    assert.equal(exportReply.poolCount, 2);
    assert.equal(exportReply.aliasCount, 2);
    assert.equal(exportReply.containsSecrets, false);
    assert.equal(sourceFx.clipboard.length, 1);
    assert.equal(sourceFx.savedFiles.length, 1);
    assert.equal(sourceFx.clipboard[0].includes(TEST_CRED), false);
    assert.equal(sourceFx.savedFiles[0].text, sourceFx.clipboard[0]);

    // Preview & apply into a clean target controller (codex1 is native & skipped for savePoolAction, while its priority & alias are preserved!)
    const targetFx = makeFixture(root, {
      locale: 'vi',
      snapshot: {
        version: 1,
        revision: REV_1,
        order: ['codex1'],
        hidden: [],
        rows: [
          {
            version: 1, id: 'codex1', name: 'Old Codex', engine: 'codex', provider: 'codex',
            model: null, base_url: null, key_env: null, max_parallel: 2, enabled: true,
          },
        ],
      },
    });
    const rawBackup = sourceFx.clipboard[0];
    await targetFx.controller.handlePhase2Message({
      type: 'previewConfigRestore', callId: 'pr1', payload: { rawText: rawBackup },
    }, targetFx.panel);
    const previewMsg = targetFx.posted.at(-1);
    assert.equal(previewMsg.type, 'backupPreview');
    assert.equal(previewMsg.ok, true);
    assert.equal(previewMsg.plan.poolsToAdd.length, 1);
    assert.equal(previewMsg.plan.poolsToUpdate.length, 0);
    assert.equal(previewMsg.plan.poolsSkipped.length, 1);
    assert.equal(previewMsg.plan.poolsSkipped[0].id, 'codex1');
    assert.equal(previewMsg.plan.apiPoolsNeedingKey.length, 1);
    assert.equal(previewMsg.plan.apiPoolsNeedingKey[0].id, 'openrouter-1');

    await targetFx.controller.handlePhase2Message({
      type: 'applyConfigRestore', callId: 'ap1', payload: { rawText: rawBackup },
    }, targetFx.panel);
    const applyMsg = targetFx.posted.find(m => m.type === 'backupApplied');
    assert.equal(applyMsg.ok, true);
    assert.deepEqual(applyMsg.applied, {
      poolsAdded: 1, poolsUpdated: 0, poolsSkipped: 1, priorityUpdated: true,
      aliasesUpdated: 2, thresholdsUpdated: true, localeUpdated: true, locale: 'en',
    });
    assert.deepEqual(applyMsg.apiPoolsNeedingKey.map(p => p.id), ['openrouter-1']);
    assert.deepEqual(applyMsg.skippedPools.map(p => p.id), ['codex1']);
    // Ensure savePoolAction was ONLY called for writable API pool (NEVER native codex1) with ZERO credentials
    assert.equal(targetFx.savedPools.length, 1);
    assert.equal(targetFx.savedPools[0].pool.id, 'openrouter-1');
    assert.equal(targetFx.savedPools[0].rev, REV_1);
    assert.equal(targetFx.savedPools[0].meta.create, true);
    assert.equal(Object.hasOwn(targetFx.savedPools[0].meta, 'credential'), false);
    assert.deepEqual(targetFx.savedPriorities[0].order, ['openrouter-1', 'codex1']);
    assert.equal(targetFx.savedPriorities[0].rev, REV_2);
    assert.deepEqual(targetFx.getAliases(), { codex1: 'Main Work', 'openrouter-1': 'Backup OR' });
    assert.deepEqual(targetFx.controller.getPhase2State().thresholds, { enabled: true, lowQuotaPercent: 15, lowBalanceUsd: 4 });
    // MINOR-1: locale restored to globalState & posted to panel
    assert.equal(targetFx.stateStore.get(LOCALE_KEY), 'en');
    assert.deepEqual(targetFx.posted.find(m => m.type === 'locale'), { type: 'locale', preference: 'en', locale: 'en' });
  });

  it('BLOCKER-1 real POSIX & Windows registry integration: backup with native cards restores cleanly through real savePool/registry validation', { skip: process.platform === 'win32' }, async t => {
    const realHome = userInfo().homedir;
    const posixHome = await mkdtemp(join(realHome, '.qp-p2-real-posix-'));
    t.after(() => rm(posixHome, { recursive: true, force: true }));
    const binDir = join(posixHome, '.local', 'bin');
    const stateDir = join(posixHome, '.local', 'state', 'agent-bridge');
    const poolsDir = join(posixHome, '.config', 'agent-bridge', 'pools.d');
    for (const d of [binDir, stateDir, poolsDir]) await mkdir(d, { recursive: true, mode: 0o700 });
    for (const f of ['bridge_pools.py', 'native_profiles.py', 'bridge_platform.py']) {
      await copyFile(new URL(`../worker-orchestrator/bin/${f}`, import.meta.url), join(binDir, f));
    }
    await mkdir(join(posixHome, '.codex'), { mode: 0o700 });
    await writeFile(join(posixHome, '.codex', 'auth.json'), '{}', { mode: 0o600 });
    await mkdir(join(posixHome, '.claude'), { mode: 0o700 });
    await writeFile(join(posixHome, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n', { mode: 0o600 });

    const poolsSrc = (await readFile(new URL('./pools.mjs', import.meta.url), 'utf8'))
      .replace('home = Path(pwd.getpwuid(os.getuid()).pw_dir)', `home = Path(${JSON.stringify(posixHome)})`);
    const poolsMod = join(posixHome, 'pools.mjs');
    const prioMod = join(posixHome, 'priority.mjs');
    await writeFile(poolsMod, poolsSrc, 'utf8');
    await copyFile(new URL('./priority.mjs', import.meta.url), prioMod);
    const { savePool } = await import(pathToFileURL(poolsMod).href);
    const { readSnapshot, savePriority } = await import(pathToFileURL(prioMod).href);

    let liveSnap = await readSnapshot();
    assert.deepEqual(liveSnap.order, ['codex1', 'claude1']);

    // Backup exported from a machine that ALSO had gemini1, cline, an unsupported anthropic-engine entry, plus 2 API pools
    const rawBackup = JSON.stringify({
      schemaVersion: 1,
      appVersion: '1.2.0',
      exportedAt: '2026-12-30T00:00:00.000Z',
      containsSecrets: false,
      data: {
        pools: [
          { version: 1, id: 'codex1', name: 'Codex 1', engine: 'codex', provider: 'codex', model: null, base_url: null, key_env: null, max_parallel: 4, enabled: true },
          { version: 1, id: 'claude1', name: 'Claude 1', engine: 'claude', provider: 'claude', model: null, base_url: null, key_env: null, max_parallel: 2, enabled: true },
          { version: 1, id: 'gemini1', name: 'Gemini 1', engine: 'gemini', provider: 'gemini', model: null, base_url: null, key_env: null, max_parallel: 2, enabled: true },
          { version: 1, id: 'cline', name: 'Cline', engine: 'cline', provider: 'cline', model: null, base_url: null, key_env: null, max_parallel: 4, enabled: true },
          { version: 1, id: 'legacy-ant', name: 'Anthropic Raw', engine: 'anthropic', provider: 'anthropic', model: 'claude-3-5-haiku', base_url: 'https://api.anthropic.com/v1', key_env: null, max_parallel: 2, enabled: true },
          { version: 1, id: 'openrouter-1', name: 'OpenRouter', engine: 'openai-compatible', provider: 'openrouter', model: 'openai/gpt-4o-mini', base_url: 'https://openrouter.ai/api/v1', key_env: null, max_parallel: 3, enabled: true },
          { version: 1, id: 'deepseek-official', name: 'DeepSeek', engine: 'openai-compatible', provider: 'deepseek', model: 'deepseek-chat', base_url: 'https://api.deepseek.com/v1', key_env: 'DEEPSEEK_API_KEY', max_parallel: 4, enabled: true },
        ],
        priority: { version: 2, order: ['openrouter-1', 'claude1', 'gemini1', 'deepseek-official', 'codex1'], hidden: [] },
        aliases: { claude1: 'Claude Work', 'openrouter-1': 'OR Main' },
        thresholds: { enabled: true, lowQuotaPercent: 18, lowBalanceUsd: 3 },
        locale: 'vi',
      },
    });

    const posixFx = makeFixture(posixHome, {
      snapshot: liveSnap,
      savePoolAction: async (rev, pool, meta) => {
        liveSnap = await savePool(rev, pool, meta);
        posixFx.setSnapshot(liveSnap);
        return liveSnap;
      },
      savePriorityAction: async (rev, order) => {
        liveSnap = await savePriority(rev, order);
        posixFx.setSnapshot(liveSnap);
        return liveSnap;
      },
    });
    await posixFx.controller.handlePhase2Message({ type: 'applyConfigRestore', callId: 'real-posix', payload: { rawText: rawBackup } }, posixFx.panel);
    const posixRes = posixFx.posted.find(m => m.type === 'backupApplied');
    assert.equal(posixRes.ok, true, JSON.stringify(posixRes));
    assert.equal(posixRes.applied.poolsAdded, 2);
    assert.equal(posixRes.applied.poolsSkipped, 5);
    assert.equal(posixRes.applied.priorityUpdated, true);
    assert.equal(posixRes.applied.localeUpdated, true);
    const afterPosix = await readSnapshot();
    assert.deepEqual(afterPosix.order, ['openrouter-1', 'claude1', 'deepseek-official', 'codex1']);
    assert.deepEqual(posixFx.getAliases(), { claude1: 'Claude Work', 'openrouter-1': 'OR Main' });

    // Real Windows registry.py + rpc.py integration check
    const winHome = await mkdtemp(join(tmpdir(), 'qp-p2-real-win-'));
    const winLocal = await mkdtemp(join(tmpdir(), 'qp-p2-real-win-local-'));
    t.after(() => rm(winHome, { recursive: true, force: true }));
    t.after(() => rm(winLocal, { recursive: true, force: true }));
    await mkdir(join(winHome, '.claude'), { recursive: true });
    await writeFile(join(winHome, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');
    const winDir = new URL('../worker-orchestrator/windows', import.meta.url).pathname;
    const callWinRpc = async (action, args) => {
      const py = [
        'import json, sys; from time import monotonic',
        'sys.path.insert(0, sys.argv[1]); import paths, rpc',
        'r = paths.roots(home=sys.argv[2], local=sys.argv[3])',
        'req = {"id": "r1", "version": 1, "action": sys.argv[4], "args": json.loads(sys.argv[5]), "timeoutMs": 5000}',
        'print(json.dumps(rpc.dispatch(r, req, monotonic() + 5)))',
      ].join('\n');
      const { stdout } = await execFileAsync('python3', ['-B', '-c', py, winDir, winHome, winLocal, action, JSON.stringify(args)]);
      const resp = JSON.parse(stdout);
      if (!resp.ok) throw Object.assign(new Error(resp.error.message), { code: resp.error.code });
      return resp.data;
    };
    let winSnap = await callWinRpc('pools.snapshot', {});
    assert.deepEqual(winSnap.order, ['claude1']);
    const winFx = makeFixture(winHome, {
      isWindows: true,
      snapshot: winSnap,
      savePoolAction: async (rev, pool, meta) => {
        winSnap = await callWinRpc('pools.save', { revision: rev, pool, create: meta.create });
        winFx.setSnapshot(winSnap);
        return winSnap;
      },
      savePriorityAction: async (rev, order) => {
        winSnap = await callWinRpc('priority.save', { revision: rev, order });
        winFx.setSnapshot(winSnap);
        return winSnap;
      },
    });
    await winFx.controller.handlePhase2Message({ type: 'applyConfigRestore', callId: 'real-win', payload: { rawText: rawBackup } }, winFx.panel);
    const winRes = winFx.posted.find(m => m.type === 'backupApplied');
    assert.equal(winRes.ok, true, JSON.stringify(winRes));
    assert.equal(winRes.applied.poolsAdded, 2);
    assert.equal(winRes.applied.poolsSkipped, 5);
    const afterWin = await callWinRpc('pools.snapshot', {});
    assert.deepEqual(afterWin.order, ['openrouter-1', 'claude1', 'deepseek-official']);
  });

  it('rejects secrets, localhost URLs, prototype pollution, and unvalidated client plans on preview & apply', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-reject-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeFixture(root);

    const badPayloads = [
      // Contains forbidden secret key
      JSON.stringify({
        schemaVersion: 1, containsSecrets: false,
        data: { pools: [{ version: 1, id: 'p1', name: 'P1', engine: 'openai-compatible', provider: 'custom', model: null, base_url: 'https://api.example.com/v1', key_env: null, max_parallel: 2, enabled: true, apiKey: TEST_CRED }], priority: null, aliases: {}, thresholds: null, locale: 'auto' },
      }),
      // Localhost SSRF base_url
      JSON.stringify({
        schemaVersion: 1, containsSecrets: false,
        data: { pools: [{ version: 1, id: 'local1', name: 'Local', engine: 'openai-compatible', provider: 'custom', model: null, base_url: 'http://127.0.0.1:11434/v1', key_env: null, max_parallel: 2, enabled: true }], priority: null, aliases: {}, thresholds: null, locale: 'auto' },
      }),
      // Prototype pollution key
      '{"schemaVersion":1,"containsSecrets":false,"__proto__":{"polluted":true},"data":{"pools":[],"priority":null,"aliases":{},"thresholds":null,"locale":"auto"}}',
    ];

    for (const rawText of badPayloads) {
      await fx.controller.handlePhase2Message({ type: 'previewConfigRestore', payload: { rawText } }, fx.panel);
      assert.equal(fx.posted.at(-1).ok, false);
      assert.ok(fx.posted.at(-1).errors.length > 0);

      // Even if a malicious webview supplies a forged `plan`, applyConfigRestore MUST ignore it and reject!
      await fx.controller.handlePhase2Message({
        type: 'applyConfigRestore',
        payload: {
          rawText,
          plan: { poolsToAdd: [{ version: 1, id: 'evil', name: 'Evil', engine: 'codex', provider: 'codex', model: null, base_url: null, key_env: null, max_parallel: 1, enabled: true }] },
        },
      }, fx.panel);
      assert.equal(fx.posted.at(-1).ok, false);
    }
    assert.equal(fx.savedPools.length, 0);
    assert.equal(fx.savedPriorities.length, 0);
    assert.equal(fx.savedAliases.length, 0);
    assert.equal(({}).polluted, undefined);
  });
});

describe('host-phase2.mjs — telemetry-free release check, dismiss & URL allowlist', () => {
  it('checks GitHub Releases with zero telemetry, throttles/forces cleanly, dismisses versions, and enforces URL allowlist', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-p2-rel-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fetchCalls = [];
    let clock = Date.UTC(2026, 11, 30, 0, 0, 0);
    const releaseUrl = `${RELEASE_HTML_PREFIX}tag/v1.3.0`;
    const fetchImpl = async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        status: 200,
        headers: new Map([['content-length', '120']]),
        text: async () => JSON.stringify({ tag_name: 'v1.3.0', html_url: releaseUrl, draft: false, prerelease: false }),
      };
    };

    const fx = makeFixture(root, { fetchImpl, now: () => clock });
    await fx.controller.handlePhase2Message({ type: 'checkReleaseUpdate', callId: 'r1', payload: { force: false } }, fx.panel);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, RELEASE_API_URL);
    assert.equal(fetchCalls[0].init.redirect, 'error');
    assert.equal(fetchCalls[0].init.headers['User-Agent'], 'quota-panel-update-check');
    assert.equal(fx.posted.at(-1).type, 'phase2State');
    assert.equal(fx.posted.at(-1).release.hasUpdate, true);
    assert.equal(fx.posted.at(-1).release.latestVersion, '1.3.0');
    assert.equal(fx.posted.at(-1).release.throttled, false);

    // Non-forced check within 24h uses cached state without hitting network
    clock += 60_000;
    await fx.controller.handlePhase2Message({ type: 'checkReleaseUpdate', callId: 'r2', payload: { force: false } }, fx.panel);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fx.posted.at(-1).release.throttled, true);

    // Forced check hits network
    await fx.controller.handlePhase2Message({ type: 'checkReleaseUpdate', callId: 'r3', payload: { force: true } }, fx.panel);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fx.posted.at(-1).release.throttled, false);

    // Dismissing v1.3.0 clears hasUpdate and persists dismissedVersion
    await fx.controller.handlePhase2Message({ type: 'dismissReleaseUpdate', callId: 'd1', payload: { version: '1.3.0' } }, fx.panel);
    assert.equal(fx.posted.at(-1).release.dismissed, true);
    assert.equal(fx.posted.at(-1).release.hasUpdate, false);
    assert.equal(fx.controller.getPhase2State().release.dismissedVersion, '1.3.0');

    // URL allowlist enforcement: accepts official releases prefix, rejects arbitrary/traversal/XSS URLs
    assert.equal(isAllowedReleaseUrl(releaseUrl), true);
    await fx.controller.handlePhase2Message({ type: 'openReleaseUrl', callId: 'u1', payload: { url: releaseUrl } }, fx.panel);
    assert.deepEqual(fx.openedUrls, [releaseUrl]);
    assert.equal(fx.posted.at(-1).ok, true);

    const maliciousUrls = [
      'https://evil.example.com/releases/tag/v1.3.0',
      'javascript:alert(1)',
      'http://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v1.3.0',
      `${RELEASE_HTML_PREFIX}../../other-owner/evil`,
      `${RELEASE_HTML_PREFIX}..%2F..%2Fevil`,
      'https://user:pass@github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v1.3.0',
      `${RELEASE_HTML_PREFIX}tag/v1.3.0\nLocation: evil`,
    ];
    for (const badUrl of maliciousUrls) {
      assert.equal(isAllowedReleaseUrl(badUrl), false, `Expected rejected URL: ${badUrl}`);
      await fx.controller.handlePhase2Message({ type: 'openReleaseUrl', payload: { url: badUrl } }, fx.panel);
      assert.equal(fx.posted.at(-1).ok, false);
      assert.equal(fx.posted.at(-1).reason, 'invalid_url');
    }
    assert.equal(fx.openedUrls.length, 1);

    // Startup throttled background check uses cache within 24h and pushes phase2State to panel getter
    const beforeCalls = fetchCalls.length;
    const startupRes = await fx.controller.checkReleaseOnStartup(() => fx.panel);
    assert.equal(fetchCalls.length, beforeCalls);
    assert.equal(startupRes.throttled, true);
    assert.equal(fx.posted.at(-1).type, 'phase2State');

    // Startup check with failing fetch never throws
    const errFx = makeFixture(root, { fetchImpl: async () => { throw new Error('offline'); } });
    const safeRes = await errFx.controller.checkReleaseOnStartup(() => errFx.panel);
    assert.equal(safeRes.ok, false);
    assert.equal(safeRes.hasUpdate, false);
  });
});
