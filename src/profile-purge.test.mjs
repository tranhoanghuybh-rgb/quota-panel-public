import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createExtendedHost, DISMISSED_TOOLS_KEY } from './host-extended.mjs';
import { isPrimaryNativeId, isPurgeableNativeId, purgeNativeProfile, validatePurgeTarget } from './profile-purge.mjs';

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function makeHostFixture(root, opts = {}) {
  const posted = [];
  const clipboard = [];
  const stateMap = new Map(Object.entries(opts.initialState ?? {}));
  const globalState = {
    map: stateMap,
    get: key => stateMap.get(key),
    update: async (key, val) => { stateMap.set(key, val); },
  };
  const panel = { postMessage: async msg => { posted.push(msg); } };
  const cfgDir = join(root, '.config', 'agent-bridge');
  let codexBin = opts.codexBin ?? null;
  let snapshot = opts.snapshot ?? {
    version: 1,
    revision: 'a'.repeat(64),
    order: ['codex1', 'codex2'],
    rows: [
      { id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true },
      { id: 'codex2', name: 'Codex 2', pool: 'codex', engine: 'codex2', enabled: true },
    ],
    hidden: [],
  };
  const vscode = {
    env: {
      language: opts.locale ?? 'en',
      appName: opts.appName ?? 'Antigravity Test IDE',
      clipboard: { writeText: async text => { clipboard.push(text); } },
    },
    Uri: { parse: s => s },
    window: { showInformationMessage: async () => {}, showWarningMessage: async () => {} },
  };
  const platform = {
    platform: opts.isWindows ? 'win32' : 'linux',
    isWindows: Boolean(opts.isWindows),
    homeDir: () => root,
    configDir: () => cfgDir,
    safeEnv: () => ({ PATH: '' }),
    resolveCodexBinary: () => codexBin,
    agentBridgeRoot: () => opts.agentBridgeRoot ?? undefined,
  };
  const nativeClosedCalls = [];
  let quota = opts.quota ?? { accounts: [] };
  const host = createExtendedHost({
    vscode,
    context: { extensionPath: root, globalState },
    platform,
    version: opts.version ?? '1.2.3',
    getState: () => ({ snapshot, quota, bridgeStatus: { installed: true, state: 'ready' } }),
    onNativeCliClosed: async info => {
      nativeClosedCalls.push(info);
      if (opts.onNativeCliClosed) await opts.onNativeCliClosed(info);
    },
    readRuleAction: async () => opts.readRuleAction ? opts.readRuleAction() : null,
    saveRuleAction: async () => null,
    setRuleEnabledAction: async (rev, enabled) => opts.setRuleEnabledAction ? opts.setRuleEnabledAction(rev, enabled) : null,
    savePoolAction: async () => snapshot,
    restoreCardAction: opts.restoreCardAction,
  });
  return {
    host, panel, posted, clipboard, globalState, cfgDir, nativeClosedCalls,
    setCodexBin: next => { codexBin = next; },
    setSnapshot: next => { snapshot = next; },
    setQuota: next => { quota = next; },
  };
}

describe('profile-purge.mjs — ID guards', () => {
  it('accepts only strict codex/claude/gemini 1..N IDs and marks only codex1/claude1 as primary', () => {
    for (const id of ['codex1', 'codex2', 'codex10', 'claude1', 'claude2', 'claude99', 'gemini1', 'gemini2', 'gemini42']) {
      assert.equal(isPurgeableNativeId(id), true, `expected valid: ${id}`);
    }
    for (const bad of [
      'cline', 'antigravity', 'deepseek-official', 'openrouter-1', '../outside',
      'codex0', 'codex01', 'claude-1', 'claude0', 'gemini0', 'codex', 'claude', 'gemini',
      'codex1/auth.json', 'codex1\n', 'CODEX1', '', null, undefined, 123, {},
    ]) {
      assert.equal(isPurgeableNativeId(bad), false, `expected invalid: ${String(bad)}`);
    }
    assert.equal(isPrimaryNativeId('codex1'), true);
    assert.equal(isPrimaryNativeId('claude1'), true);
    for (const nonPrimary of ['codex2', 'claude2', 'gemini1', 'gemini2', 'cline', 'antigravity', '', null]) {
      assert.equal(isPrimaryNativeId(nonPrimary), false);
    }
  });
});

describe('profile-purge.mjs — Codex, Claude & Gemini purge behavior', () => {
  it('codex1 removes auth.json AND preserves config.toml and directory', async t => {
    const home = await mkdtemp(join(tmpdir(), 'qp-purge-codex1-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const codexDir = join(home, '.codex');
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, 'auth.json'), '{"token":"secret"}\n', 'utf8');
    await writeFile(join(codexDir, 'config.toml'), 'model = "o3"\n', 'utf8');
    await writeFile(join(codexDir, 'history.jsonl'), '{}\n', 'utf8');

    const res = await purgeNativeProfile('codex1', { home });
    assert.deepEqual(res, { ok: true, id: 'codex1', mode: 'cleared_auth' });
    assert.equal(await exists(join(codexDir, 'auth.json')), false);
    assert.equal(await readFile(join(codexDir, 'config.toml'), 'utf8'), 'model = "o3"\n');
    assert.equal(await exists(join(codexDir, 'history.jsonl')), true);

    // Repeating when auth.json is already gone still succeeds and preserves config.toml
    const second = await purgeNativeProfile('codex1', { home });
    assert.deepEqual(second, { ok: true, id: 'codex1', mode: 'cleared_auth' });
    assert.equal(await readFile(join(codexDir, 'config.toml'), 'utf8'), 'model = "o3"\n');
  });

  it('codex2 removes .codex-acc2 completely without touching .codex or outside symlink targets', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-purge-codex2-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const outsideFile = join(root, 'keep-me.txt');
    await mkdir(join(home, '.codex'), { recursive: true });
    await mkdir(join(home, '.codex-acc2', 'nested'), { recursive: true });
    await writeFile(join(home, '.codex', 'config.toml'), 'keep = true\n', 'utf8');
    await writeFile(join(home, '.codex-acc2', 'auth.json'), '{}\n', 'utf8');
    await writeFile(join(home, '.codex-acc2', 'nested', 'state.json'), '{}\n', 'utf8');
    await writeFile(outsideFile, 'safe\n', 'utf8');
    await symlink(outsideFile, join(home, '.codex-acc2', 'link-out'));

    const res = await purgeNativeProfile('codex2', { home });
    assert.deepEqual(res, { ok: true, id: 'codex2', mode: 'removed_dir' });
    assert.equal(await exists(join(home, '.codex-acc2')), false);
    assert.equal(await exists(join(home, '.codex', 'config.toml')), true);
    assert.equal(await readFile(outsideFile, 'utf8'), 'safe\n');

    // Absent secondary profile returns already_absent
    const absent = await purgeNativeProfile('codex2', { home });
    assert.deepEqual(absent, { ok: true, id: 'codex2', mode: 'already_absent' });
  });

  it('claude1 removes auth markers AND preserves settings.json and directory', async t => {
    const home = await mkdtemp(join(tmpdir(), 'qp-purge-claude1-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const claudeDir = join(home, '.claude');
    await mkdir(join(claudeDir, 'projects'), { recursive: true });
    await writeFile(join(claudeDir, '.credentials.json'), '{"a":1}\n', 'utf8');
    await writeFile(join(claudeDir, 'credentials.json'), '{"b":2}\n', 'utf8');
    await writeFile(join(claudeDir, 'oauth_creds.json'), '{"c":3}\n', 'utf8');
    await writeFile(join(claudeDir, 'settings.json'), '{"theme":"dark"}\n', 'utf8');
    await writeFile(join(claudeDir, 'projects', 'note.txt'), 'keep\n', 'utf8');

    const res = await purgeNativeProfile('claude1', { home });
    assert.deepEqual(res, { ok: true, id: 'claude1', mode: 'cleared_auth' });
    assert.equal(await exists(join(claudeDir, '.credentials.json')), false);
    assert.equal(await exists(join(claudeDir, 'credentials.json')), false);
    assert.equal(await exists(join(claudeDir, 'oauth_creds.json')), false);
    assert.equal(await readFile(join(claudeDir, 'settings.json'), 'utf8'), '{"theme":"dark"}\n');
    assert.equal(await exists(join(claudeDir, 'projects', 'note.txt')), true);
  });

  it('claude2 removes .claude-acc2 completely while leaving .claude untouched', async t => {
    const home = await mkdtemp(join(tmpdir(), 'qp-purge-claude2-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', 'settings.json'), '{}\n', 'utf8');
    await mkdir(join(home, '.claude-acc2'), { recursive: true });
    await writeFile(join(home, '.claude-acc2', '.credentials.json'), '{}\n', 'utf8');

    const res = await purgeNativeProfile('claude2', { home });
    assert.deepEqual(res, { ok: true, id: 'claude2', mode: 'removed_dir' });
    assert.equal(await exists(join(home, '.claude-acc2')), false);
    assert.equal(await exists(join(home, '.claude', 'settings.json')), true);

    assert.deepEqual(await purgeNativeProfile('claude9', { home }), { ok: true, id: 'claude9', mode: 'already_absent' });
  });

  it('gemini1 removes <cfgDir>/gemini-profiles/acc1 AND leaves ~/.gemini/antigravity 100% untouched', async t => {
    const home = await mkdtemp(join(tmpdir(), 'qp-purge-gemini1-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const cfgDir = join(home, '.config', 'agent-bridge');
    const acc1 = join(cfgDir, 'gemini-profiles', 'acc1');
    const acc2 = join(cfgDir, 'gemini-profiles', 'acc2');
    const agDir = join(home, '.gemini', 'antigravity');
    await mkdir(acc1, { recursive: true });
    await mkdir(acc2, { recursive: true });
    await mkdir(agDir, { recursive: true });
    await writeFile(join(acc1, 'oauth_creds.json'), '{}\n', 'utf8');
    await writeFile(join(acc2, 'oauth_creds.json'), '{}\n', 'utf8');
    await writeFile(join(agDir, 'state.json'), '{"antigravity":true}\n', 'utf8');

    const res = await purgeNativeProfile('gemini1', { home, configDir: cfgDir, isWindows: false });
    assert.deepEqual(res, { ok: true, id: 'gemini1', mode: 'removed_dir' });
    assert.equal(await exists(acc1), false);
    assert.equal(await exists(acc2), true);
    assert.equal(await readFile(join(agDir, 'state.json'), 'utf8'), '{"antigravity":true}\n');

    // Windows always targets <configDir>/gemini-profiles/accN (even if agentBridgeRoot is passed)
    await mkdir(acc1, { recursive: true });
    await writeFile(join(acc1, 'oauth_creds.json'), '{}\n', 'utf8');
    const winRoot = join(home, 'LocalAppData', 'AgentBridge');
    const decoyWinAcc1 = join(winRoot, 'gemini-profiles', 'acc1');
    await mkdir(decoyWinAcc1, { recursive: true });
    await writeFile(join(decoyWinAcc1, 'keep.txt'), 'untouched\n', 'utf8');
    const winRes = await purgeNativeProfile('gemini1', { home, configDir: cfgDir, agentBridgeRoot: winRoot, isWindows: true });
    assert.deepEqual(winRes, { ok: true, id: 'gemini1', mode: 'removed_dir' });
    assert.equal(await exists(acc1), false);
    assert.equal(await readFile(join(decoyWinAcc1, 'keep.txt'), 'utf8'), 'untouched\n');
    assert.equal(await readFile(join(agDir, 'state.json'), 'utf8'), '{"antigravity":true}\n');

    // Windows default (without configDir) also targets <home>/.config/agent-bridge/gemini-profiles/accN
    await mkdir(acc1, { recursive: true });
    await writeFile(join(acc1, 'oauth_creds.json'), '{}\n', 'utf8');
    const winDefaultRes = await purgeNativeProfile('gemini1', { home, agentBridgeRoot: winRoot, isWindows: true });
    assert.deepEqual(winDefaultRes, { ok: true, id: 'gemini1', mode: 'removed_dir' });
    assert.equal(await exists(acc1), false);
    assert.equal(await readFile(join(decoyWinAcc1, 'keep.txt'), 'utf8'), 'untouched\n');

    // Safety guard: refuses if configDir points to ~/.gemini on any OS
    const badCfg = await purgeNativeProfile('gemini1', { home, configDir: join(home, '.gemini'), isWindows: false });
    assert.equal(badCfg.ok, false);
    assert.equal(badCfg.reason, 'unsafe_path');
    const badWin = await purgeNativeProfile('gemini1', { home, configDir: join(home, '.gemini'), isWindows: true });
    assert.equal(badWin.ok, false);
    assert.equal(badWin.reason, 'unsafe_path');
    assert.equal(await readFile(join(agDir, 'state.json'), 'utf8'), '{"antigravity":true}\n');
  });

  it('refuses symlinked ~/.config ancestor and outside configDir, while supporting macOS-style symlinked home root', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-purge-ancestor-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1. P0 regression: ~/.config -> /tmp/.../victim with explicit configDir MUST be refused
    const homeA = join(root, 'home-a');
    const victim = join(root, 'victim');
    const victimAcc1 = join(victim, 'agent-bridge', 'gemini-profiles', 'acc1');
    await mkdir(homeA, { recursive: true });
    await mkdir(victimAcc1, { recursive: true });
    await writeFile(join(victimAcc1, 'precious.txt'), 'do-not-delete\n', 'utf8');
    await symlink(victim, join(homeA, '.config'));

    const withCfg = await purgeNativeProfile('gemini1', { home: homeA, configDir: join(homeA, '.config', 'agent-bridge') });
    assert.deepEqual(withCfg, { ok: false, reason: 'unsafe_path' });
    const withoutCfg = await purgeNativeProfile('gemini1', { home: homeA });
    assert.deepEqual(withoutCfg, { ok: false, reason: 'unsafe_path' });
    assert.equal(await readFile(join(victimAcc1, 'precious.txt'), 'utf8'), 'do-not-delete\n');

    // 2. Outside-of-$HOME configDir MUST be refused
    const homeB = join(root, 'home-b');
    await mkdir(homeB, { recursive: true });
    const outsideRes = await purgeNativeProfile('gemini1', { home: homeB, configDir: join(victim, 'agent-bridge') });
    assert.deepEqual(outsideRes, { ok: false, reason: 'unsafe_path' });
    assert.equal(await readFile(join(victimAcc1, 'precious.txt'), 'utf8'), 'do-not-delete\n');

    // 3. Symlinked home root (e.g., macOS /var -> /private/var) still works when interior segments are real dirs
    const realHomeC = join(root, 'private-home-c');
    const symHomeC = join(root, 'var-home-c');
    const realAcc1 = join(realHomeC, '.config', 'agent-bridge', 'gemini-profiles', 'acc1');
    await mkdir(realAcc1, { recursive: true });
    await writeFile(join(realAcc1, 'oauth_creds.json'), '{}\n', 'utf8');
    await symlink(realHomeC, symHomeC);
    const macSafe = await purgeNativeProfile('gemini1', { home: symHomeC, configDir: join(symHomeC, '.config', 'agent-bridge'), isWindows: false });
    assert.deepEqual(macSafe, { ok: true, id: 'gemini1', mode: 'removed_dir' });
    assert.equal(await exists(realAcc1), false);
  });
});

describe('profile-purge.mjs — symlink escape refusal & invalid IDs', () => {
  it('refuses symlinked profile dirs and symlinked auth files without touching targets', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-purge-sym-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const decoyDir = join(root, 'decoy-dir');
    const decoyFile = join(root, 'decoy-secret.json');
    await mkdir(home, { recursive: true });
    await mkdir(decoyDir, { recursive: true });
    await writeFile(join(decoyDir, 'auth.json'), 'precious\n', 'utf8');
    await writeFile(decoyFile, 'precious-file\n', 'utf8');

    // 1. Symlinked .codex-acc2 directory
    await symlink(decoyDir, join(home, '.codex-acc2'));
    const symCodex2 = await purgeNativeProfile('codex2', { home });
    assert.equal(symCodex2.ok, false);
    assert.equal(symCodex2.reason, 'unsafe_path');
    assert.equal(await readFile(join(decoyDir, 'auth.json'), 'utf8'), 'precious\n');

    // 2. Symlinked .codex/auth.json file
    await mkdir(join(home, '.codex'), { recursive: true });
    await symlink(decoyFile, join(home, '.codex', 'auth.json'));
    const symAuth = await purgeNativeProfile('codex1', { home });
    assert.equal(symAuth.ok, false);
    assert.equal(symAuth.reason, 'unsafe_path');
    assert.equal(await readFile(decoyFile, 'utf8'), 'precious-file\n');

    // 3. Symlinked .claude/oauth_creds.json refuses before deleting sibling .credentials.json
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', '.credentials.json'), 'keep-on-abort\n', 'utf8');
    await symlink(decoyFile, join(home, '.claude', 'oauth_creds.json'));
    const symClaude1 = await purgeNativeProfile('claude1', { home });
    assert.equal(symClaude1.ok, false);
    assert.equal(symClaude1.reason, 'unsafe_path');
    assert.equal(await readFile(join(home, '.claude', '.credentials.json'), 'utf8'), 'keep-on-abort\n');
    assert.equal(await readFile(decoyFile, 'utf8'), 'precious-file\n');

    // 4. Symlinked .claude-acc2 & gemini-profiles/acc1 & gemini-profiles -> ~/.gemini
    await symlink(decoyDir, join(home, '.claude-acc2'));
    assert.equal((await purgeNativeProfile('claude2', { home })).ok, false);

    const cfgDir = join(home, '.config', 'agent-bridge');
    await mkdir(join(cfgDir, 'gemini-profiles'), { recursive: true });
    await symlink(decoyDir, join(cfgDir, 'gemini-profiles', 'acc1'));
    assert.equal((await purgeNativeProfile('gemini1', { home, configDir: cfgDir })).ok, false);
    assert.equal(await exists(join(decoyDir, 'auth.json')), true);

    const symCfg = join(home, 'sym-cfg');
    await mkdir(join(home, '.gemini', 'antigravity'), { recursive: true });
    await symlink(join(home, '.gemini'), symCfg);
    assert.equal((await purgeNativeProfile('gemini1', { home, configDir: symCfg })).ok, false);
    assert.equal(await exists(join(home, '.gemini', 'antigravity')), true);
  });

  it('refuses invalid IDs and handles missing home safely without leaking paths', async t => {
    const home = await mkdtemp(join(tmpdir(), 'qp-purge-bad-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    for (const bad of ['cline', 'antigravity', 'deepseek-official', '../outside', 'codex0', 'claude-1']) {
      const res = await purgeNativeProfile(bad, { home });
      assert.deepEqual(res, { ok: false, reason: 'invalid_id' });
    }
    const missingHomeRes = await purgeNativeProfile('codex2', { home: join(home, 'does-not-exist') });
    assert.deepEqual(missingHomeRes, { ok: false, reason: 'purge_failed' });
  });
});

describe('host-extended.mjs — dismissToolsBanner, purgeNativeProfile & install_cli prompt', () => {
  it('persists dismissedToolsSig in globalState and restores dismissed state until missing tools change', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-tools-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fx = makeHostFixture(root, { initialState: { 'quota-panel.locale': 'en' } });

    await fx.host.pushReadyMeta(fx.panel);
    const initial = fx.posted.findLast(m => m.type === 'missingTools');
    assert.ok(initial.missingTools.includes('codex'));
    assert.equal(initial.dismissed, false);

    assert.equal(await fx.host.handleMessage({ type: 'dismissToolsBanner' }, fx.panel), true);
    const expectedSig = initial.missingTools.slice().sort().join(',');
    assert.equal(fx.globalState.get(DISMISSED_TOOLS_KEY), expectedSig);
    const afterDismiss = fx.posted.findLast(m => m.type === 'missingTools');
    assert.equal(afterDismiss.dismissed, true);

    await fx.host.pushReadyMeta(fx.panel);
    assert.equal(fx.posted.findLast(m => m.type === 'missingTools').dismissed, true);

    // When a previously missing tool becomes installed, signature changes -> dismissed resets to false
    fx.setCodexBin('/usr/local/bin/codex');
    await fx.host.pushReadyMeta(fx.panel);
    const afterInstall = fx.posted.findLast(m => m.type === 'missingTools');
    assert.equal(afterInstall.missingTools.includes('codex'), false);
    assert.equal(afterInstall.dismissed, false);
  });

  it('handles purgeNativeProfile end-to-end (removes dir/auth, clears alias, posts profilePurged) and passes install_cli context', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-purge-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, '.codex'), { recursive: true });
    await writeFile(join(root, '.codex', 'auth.json'), '{}\n', 'utf8');
    await writeFile(join(root, '.codex', 'config.toml'), 'ok = true\n', 'utf8');
    await mkdir(join(root, '.codex-acc2'), { recursive: true });
    await writeFile(join(root, '.codex-acc2', 'auth.json'), '{}\n', 'utf8');

    const fx = makeHostFixture(root, { initialState: { 'quota-panel.locale': 'en' } });
    await fx.host.handleMessage({ type: 'setAlias', callId: 'a1', id: 'codex2', alias: 'Work Codex' }, fx.panel);
    assert.equal(fx.host.getAliases().codex2, 'Work Codex');

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'p1', id: 'codex2' }, fx.panel), true);
    assert.equal(await exists(join(root, '.codex-acc2')), false);
    assert.equal(fx.host.getAliases().codex2, undefined);
    const purged2 = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(purged2.callId, 'p1');
    assert.equal(purged2.ok, true);
    assert.equal(purged2.id, 'codex2');
    assert.equal(purged2.mode, 'removed_dir');
    assert.match(purged2.message, /Work Codex/);
    assert.equal(fx.posted.findLast(m => m.type === 'aliases').aliases.codex2, undefined);
    assert.equal(fx.nativeClosedCalls.length, 1);
    assert.deepEqual(fx.nativeClosedCalls[0], { hasAuth: true, panel: fx.panel });

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'p2', id: 'codex1' }, fx.panel), true);
    assert.equal(await exists(join(root, '.codex', 'auth.json')), false);
    assert.equal(await exists(join(root, '.codex', 'config.toml')), true);
    assert.equal(fx.posted.findLast(m => m.type === 'profilePurged').mode, 'cleared_auth');
    assert.equal(fx.nativeClosedCalls.length, 2);

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'p3', id: 'cline' }, fx.panel), true);
    const bad = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(bad.callId, 'p3');
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'invalid_id');
    assert.match(bad.message, /Could not remove/);
    assert.equal(fx.nativeClosedCalls.length, 2);

    assert.equal(await fx.host.handleMessage({ type: 'copyAgentPrompt', callId: 'cp1', kind: 'install_cli', missingTools: ['codex'] }, fx.panel), true);
    assert.equal(fx.clipboard.length, 1);
    assert.match(fx.clipboard[0], /codex/);
    assert.match(fx.clipboard[0], /Antigravity Test IDE/);
    assert.match(fx.clipboard[0], /v1\.2\.3/);
    assert.match(fx.clipboard[0], /Existing accounts: 2/);

    // Clean first run with phantom default rows reports 0 existing accounts (omits "Existing accounts:")
    fx.setSnapshot({
      version: 1,
      revision: 'b'.repeat(64),
      order: ['codex', 'cline', 'deepseek-official'],
      rows: [
        { id: 'codex', name: 'Codex', pool: 'codex', engine: 'codex', enabled: true },
        { id: 'cline', name: 'Cline', pool: 'cline', engine: 'cline', enabled: true },
        { id: 'deepseek-official', name: 'DeepSeek', pool: 'deepseek-official', engine: 'openai-compatible', enabled: false },
      ],
      hidden: [],
    });
    fx.setQuota({ accounts: [], cline: { usage: null }, balancesById: {}, credentialStates: { 'deepseek-official': false } });
    assert.equal(await fx.host.handleMessage({ type: 'copyAgentPrompt', callId: 'cp2', kind: 'install_cli', missingTools: ['codex'] }, fx.panel), true);
    assert.equal(fx.clipboard.length, 2);
    assert.doesNotMatch(fx.clipboard[1], /Existing accounts:/);
  });

  it('triggers orchestrator auto-off via onNativeCliClosed when purging the last enabled native account (ACCT-04-AC02)', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-purge-orch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, '.codex-acc2'), { recursive: true });
    await writeFile(join(root, '.codex-acc2', 'auth.json'), '{}\n', 'utf8');

    const toggled = [];
    let rule = { state: 'enabled', revision: 'r'.repeat(64), text: '# Nano' };
    let fx;
    fx = makeHostFixture(root, {
      initialState: { 'quota-panel.locale': 'en' },
      snapshot: {
        version: 1,
        revision: 'a'.repeat(64),
        order: ['codex2'],
        rows: [{ id: 'codex2', name: 'Codex 2', pool: 'codex', engine: 'codex2', enabled: true }],
        hidden: [],
      },
      readRuleAction: async () => rule,
      setRuleEnabledAction: async (rev, enabled) => {
        toggled.push({ rev, enabled });
        rule = { ...rule, state: enabled ? 'enabled' : 'disabled', revision: 'd'.repeat(64) };
        return rule;
      },
      onNativeCliClosed: async ({ hasAuth, panel }) => {
        // Simulate extension.mjs refreshAfterMutation(hasAuth ? panel : null): refresh snapshot then reconcileOrch
        fx.setSnapshot({ version: 1, revision: 'e'.repeat(64), order: [], rows: [], hidden: [] });
        if (hasAuth && panel) await fx.host.reconcileOrch(panel);
      },
    });

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'last1', id: 'codex2' }, fx.panel), true);
    assert.equal(await exists(join(root, '.codex-acc2')), false);
    assert.equal(toggled.length, 1);
    assert.equal(toggled[0].enabled, false);
    assert.ok(fx.posted.some(m => m.type === 'ruleUpdated' && m.rule?.state === 'disabled'));
  });
});

describe('profile-purge.mjs — validatePurgeTarget (non-destructive)', () => {
  it('validates existing and missing-but-valid native profiles without deleting anything from disk', async t => {
    const home = await mkdtemp(join(tmpdir(), 'qp-validate-ok-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const cfgDir = join(home, '.config', 'agent-bridge');
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(home, '.codex', 'auth.json'), '{"k":"v"}\n', 'utf8');
    await mkdir(join(home, '.codex-acc2'), { recursive: true });
    await writeFile(join(home, '.codex-acc2', 'auth.json'), '{}\n', 'utf8');
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', '.credentials.json'), '{}\n', 'utf8');
    await mkdir(join(home, '.claude-acc2'), { recursive: true });
    await mkdir(join(cfgDir, 'gemini-profiles', 'acc1'), { recursive: true });
    await writeFile(join(cfgDir, 'gemini-profiles', 'acc1', 'oauth_creds.json'), '{}\n', 'utf8');

    const rCodex1 = await validatePurgeTarget('codex1', { home });
    assert.equal(rCodex1.ok, true);
    assert.equal(rCodex1.exists, true);
    assert.equal(rCodex1.mode, 'cleared_auth');
    assert.equal(await exists(join(home, '.codex', 'auth.json')), true);

    const rCodex2 = await validatePurgeTarget('codex2', { home });
    assert.equal(rCodex2.ok, true);
    assert.equal(rCodex2.exists, true);
    assert.equal(rCodex2.mode, 'removed_dir');
    assert.equal(await exists(join(home, '.codex-acc2', 'auth.json')), true);

    const rClaude1 = await validatePurgeTarget('claude1', { home });
    assert.equal(rClaude1.ok, true);
    assert.equal(rClaude1.exists, true);
    assert.equal(await exists(join(home, '.claude', '.credentials.json')), true);

    const rClaude2 = await validatePurgeTarget('claude2', { home });
    assert.equal(rClaude2.ok, true);
    assert.equal(rClaude2.exists, true);
    assert.equal(await exists(join(home, '.claude-acc2')), true);

    const rGemini1 = await validatePurgeTarget('gemini1', { home, configDir: cfgDir });
    assert.equal(rGemini1.ok, true);
    assert.equal(rGemini1.exists, true);
    assert.equal(rGemini1.mode, 'removed_dir');
    assert.equal(await exists(join(cfgDir, 'gemini-profiles', 'acc1', 'oauth_creds.json')), true);

    // Missing-but-valid profiles return { ok: true, exists: false }
    for (const missingId of ['codex9', 'claude9', 'gemini9']) {
      const m = await validatePurgeTarget(missingId, { home, configDir: cfgDir });
      assert.equal(m.ok, true, `expected ok for missing ${missingId}`);
      assert.equal(m.exists, false, `expected exists=false for missing ${missingId}`);
      assert.equal(m.mode, 'already_absent');
    }
    // Primary profile whose directory exists but auth file is already gone -> ok: true, exists: false
    await rm(join(home, '.codex', 'auth.json'));
    const clearedPrimary = await validatePurgeTarget('codex1', { home });
    assert.equal(clearedPrimary.ok, true);
    assert.equal(clearedPrimary.exists, false);
    assert.equal(clearedPrimary.mode, 'cleared_auth');
  });

  it('rejects symlinks, path traversal, ~/.gemini, and non-purgeable IDs without touching disk', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-validate-bad-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const decoyDir = join(root, 'decoy');
    const decoyFile = join(root, 'secret.json');
    await mkdir(join(home, '.codex'), { recursive: true });
    await mkdir(join(home, '.gemini', 'antigravity'), { recursive: true });
    await mkdir(decoyDir, { recursive: true });
    await writeFile(join(decoyDir, 'keep.txt'), 'safe\n', 'utf8');
    await writeFile(decoyFile, 'secret\n', 'utf8');
    await writeFile(join(home, '.gemini', 'antigravity', 'state.json'), '{"keep":true}\n', 'utf8');
    await symlink(decoyDir, join(home, '.codex-acc2'));
    await symlink(decoyFile, join(home, '.codex', 'auth.json'));
    await symlink(join(home, '.gemini'), join(home, 'sym-gemini'));

    assert.deepEqual(await validatePurgeTarget('codex2', { home }), { ok: false, reason: 'unsafe_path' });
    assert.deepEqual(await validatePurgeTarget('codex1', { home }), { ok: false, reason: 'unsafe_path' });
    assert.deepEqual(await validatePurgeTarget('gemini1', { home, configDir: join(home, '.gemini') }), { ok: false, reason: 'unsafe_path' });
    assert.deepEqual(await validatePurgeTarget('gemini1', { home, configDir: join(home, 'sym-gemini') }), { ok: false, reason: 'unsafe_path' });
    assert.deepEqual(await validatePurgeTarget('gemini1', { home, configDir: join(home, '.config', '..', '.gemini') }), { ok: false, reason: 'unsafe_path' });
    assert.deepEqual(await validatePurgeTarget('gemini1', { home, configDir: decoyDir }), { ok: false, reason: 'unsafe_path' });

    for (const badId of ['../outside', 'codex1/auth.json', 'cline', 'antigravity', 'deepseek-official', 'openrouter-1', 'codex0', 'claude-1']) {
      assert.deepEqual(await validatePurgeTarget(badId, { home }), { ok: false, reason: 'invalid_id' });
    }

    assert.equal(await readFile(join(decoyDir, 'keep.txt'), 'utf8'), 'safe\n');
    assert.equal(await readFile(decoyFile, 'utf8'), 'secret\n');
    assert.equal(await readFile(join(home, '.gemini', 'antigravity', 'state.json'), 'utf8'), '{"keep":true}\n');
  });
});

describe('host-extended.mjs — purgeNativeProfile unhides hidden accounts before disk deletion', () => {
  it('(a) calls restoreCardAction(revision, id) BEFORE deleting files when id is in snapshot.hidden', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-purge-hidden-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const profileDir = join(root, '.codex-acc2');
    const authFile = join(profileDir, 'auth.json');
    await mkdir(profileDir, { recursive: true });
    await writeFile(authFile, '{"token":"hidden"}\n', 'utf8');

    const revision = 'f'.repeat(64);
    const restoreCalls = [];
    const fx = makeHostFixture(root, {
      initialState: { 'quota-panel.locale': 'en' },
      snapshot: {
        version: 1,
        revision,
        order: ['codex1'],
        rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true }],
        hidden: ['codex2'],
      },
      restoreCardAction: async (rev, id) => {
        const stillExistsOnDisk = await exists(authFile);
        restoreCalls.push({ rev, id, stillExistsOnDisk });
        return {
          version: 1,
          revision: 'e'.repeat(64),
          order: ['codex1', 'codex2'],
          rows: [
            { id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true },
            { id: 'codex2', name: 'Codex 2', pool: 'codex', engine: 'codex2', enabled: true },
          ],
          hidden: [],
        };
      },
    });

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'h1', id: 'codex2' }, fx.panel), true);
    assert.equal(restoreCalls.length, 1);
    assert.deepEqual(restoreCalls[0], { rev: revision, id: 'codex2', stillExistsOnDisk: true });
    assert.equal(await exists(profileDir), false);
    const purged = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(purged.ok, true);
    assert.equal(purged.id, 'codex2');
    assert.equal(purged.mode, 'removed_dir');
    assert.match(purged.message, /Codex 2/);
    assert.equal(fx.nativeClosedCalls.length, 1);
  });

  it('(b) never calls restoreCardAction when target is an unsafe symlink or invalid ID even if in snapshot.hidden', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-purge-unsafe-hidden-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const decoyDir = join(root, 'decoy');
    await mkdir(home, { recursive: true });
    await mkdir(decoyDir, { recursive: true });
    await writeFile(join(decoyDir, 'precious.txt'), 'keep\n', 'utf8');
    await symlink(decoyDir, join(home, '.codex-acc2'));

    const restoreCalls = [];
    const fx = makeHostFixture(home, {
      initialState: { 'quota-panel.locale': 'en' },
      snapshot: {
        version: 1,
        revision: 'a'.repeat(64),
        order: ['codex1'],
        rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true }],
        hidden: ['codex2', 'cline'],
      },
      restoreCardAction: async (rev, id) => { restoreCalls.push({ rev, id }); },
    });

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'u1', id: 'codex2' }, fx.panel), true);
    assert.equal(restoreCalls.length, 0);
    assert.equal(await readFile(join(decoyDir, 'precious.txt'), 'utf8'), 'keep\n');
    const badSym = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(badSym.ok, false);
    assert.equal(badSym.reason, 'unsafe_path');
    assert.equal(fx.nativeClosedCalls.length, 0);

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'u2', id: 'cline' }, fx.panel), true);
    assert.equal(restoreCalls.length, 0);
    const badId = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(badId.ok, false);
    assert.equal(badId.reason, 'invalid_id');
    assert.equal(fx.nativeClosedCalls.length, 0);
  });

  it('(c) does not call restoreCardAction when id is not in snapshot.hidden and deletes profile cleanly', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-purge-visible-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const profileDir = join(root, '.codex-acc2');
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, 'auth.json'), '{}\n', 'utf8');

    const restoreCalls = [];
    const fx = makeHostFixture(root, {
      initialState: { 'quota-panel.locale': 'en' },
      snapshot: {
        version: 1,
        revision: 'a'.repeat(64),
        order: ['codex1', 'codex2'],
        rows: [
          { id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true },
          { id: 'codex2', name: 'Codex 2', pool: 'codex', engine: 'codex2', enabled: true },
        ],
        hidden: ['claude2'],
      },
      restoreCardAction: async (rev, id) => { restoreCalls.push({ rev, id }); },
    });

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'v1', id: 'codex2' }, fx.panel), true);
    assert.equal(restoreCalls.length, 0);
    assert.equal(await exists(profileDir), false);
    const purged = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(purged.ok, true);
    assert.equal(purged.id, 'codex2');
    assert.equal(purged.mode, 'removed_dir');
    assert.equal(fx.nativeClosedCalls.length, 1);
  });

  it('(d) still succeeds cleanly when hidden profile files were already missing or restoreCardAction rejects', async t => {
    const root = await mkdtemp(join(tmpdir(), 'qp-host-purge-missing-hidden-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const restoreCalls = [];
    const fx = makeHostFixture(root, {
      initialState: { 'quota-panel.locale': 'en' },
      snapshot: {
        version: 1,
        revision: 'c'.repeat(64),
        order: ['codex1'],
        rows: [{ id: 'codex1', name: 'Codex 1', pool: 'codex', engine: 'codex1', enabled: true }],
        hidden: ['codex2'],
      },
      restoreCardAction: async (rev, id) => {
        restoreCalls.push({ rev, id });
        throw new Error('Unknown pool ID');
      },
    });

    assert.equal(await fx.host.handleMessage({ type: 'purgeNativeProfile', callId: 'm1', id: 'codex2' }, fx.panel), true);
    assert.equal(restoreCalls.length, 1);
    const purged = fx.posted.findLast(m => m.type === 'profilePurged');
    assert.equal(purged.ok, true);
    assert.equal(purged.mode, 'already_absent');
    assert.equal(fx.nativeClosedCalls.length, 1);
  });
});
