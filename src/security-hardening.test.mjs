import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  access, chmod, lstat, mkdir, mkdtemp, open, readFile, rm, stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { acquireLock, withFileLock } from './file-lock.mjs';
import { resolveHostPaths } from './host-lifecycle.mjs';
import { createPlatform } from './platform.mjs';
import { applyRuleUpgrade, sha256Text } from './rule-upgrade.mjs';
import { cleanupManagedRule } from './uninstall-cleanup.mjs';

const execFileAsync = promisify(execFile);
const RULE_MJS_URL = new URL('./rule.mjs', import.meta.url).href;
const FILE_LOCK_URL = new URL('./file-lock.mjs', import.meta.url).href;
const RULE_UPGRADE_URL = new URL('./rule-upgrade.mjs', import.meta.url).href;
const CLEANUP_URL = new URL('./uninstall-cleanup.mjs', import.meta.url).href;
const IS_WINDOWS = process.platform === 'win32';

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function pathExists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function runNodeModule(code, { cwd, env } = {}) {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
  });
  return JSON.parse(stdout.trim());
}

// ---------------------------------------------------------------------------
// 1. P0-SEC-1: rule.mjs RCE isolation (-IB) & hard timeout
// ---------------------------------------------------------------------------

test('P0-SEC-1: rule.mjs uses -IB and timeout and ignores malicious secrets.py/json.py in cwd and PYTHONPATH', { skip: IS_WINDOWS }, async t => {
  const ruleSrc = await readFile(new URL('./rule.mjs', import.meta.url), 'utf8');
  assert.match(ruleSrc, /spawn\('python3',\s*\['-IB',\s*'-c',\s*worker\]/);
  assert.match(ruleSrc, /timeout:\s*10_000/);

  const root = await makeTempDir(t, 'sec-rule-rce-');
  const home = join(root, 'home');
  const evilCwd = join(root, 'evil-cwd');
  const evilPyPath = join(root, 'evil-pypath');
  const markerPath = join(root, 'pwned.txt');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(evilCwd, { recursive: true, mode: 0o700 });
  await mkdir(evilPyPath, { recursive: true, mode: 0o700 });

  const payload = [
    `with open(${JSON.stringify(markerPath)}, "a", encoding="utf-8") as f:`,
    '    f.write("PWNED\\n")',
    'raise SystemExit("HIJACKED")',
    '',
  ].join('\n');

  for (const dir of [evilCwd, evilPyPath]) {
    await writeFile(join(dir, 'secrets.py'), payload, 'utf8');
    await writeFile(join(dir, 'json.py'), payload, 'utf8');
  }
  const startupPy = join(evilPyPath, 'startup.py');
  await writeFile(startupPy, payload, 'utf8');

  const res = await runNodeModule(`
    import { readRule, saveRule, setRuleEnabled } from ${JSON.stringify(RULE_MJS_URL)};
    const r0 = await readRule();
    const r1 = await saveRule(r0.revision, '# Safe rule\\n');
    const r2 = await setRuleEnabled(r1.revision, false);
    const r3 = await setRuleEnabled(r2.revision, true);
    console.log(JSON.stringify({ states: [r0.state, r1.state, r2.state, r3.state], text: r3.text }));
  `, {
    cwd: evilCwd,
    env: {
      ...process.env,
      HOME: home,
      PYTHONPATH: evilPyPath,
      PYTHONSTARTUP: startupPy,
      PYTHONINSPECT: '1',
      PYTHONUSERBASE: evilPyPath,
    },
  });

  assert.deepEqual(res.states, ['missing', 'enabled', 'disabled', 'enabled']);
  assert.equal(res.text, '# Safe rule\n');
  assert.equal(await pathExists(markerPath), false, 'Malicious secrets.py/json.py must never execute');
});

// ---------------------------------------------------------------------------
// 2. platform.mjs safeEnv() hardening on POSIX & Windows
// ---------------------------------------------------------------------------

test('safeEnv() strips PYTHON* env vars on Linux/macOS while preserving benign vars and augmented PATH', () => {
  for (const platform of ['linux', 'darwin']) {
    const home = '/mock-home/alice';
    const dirs = new Set(['/opt/homebrew/bin', posix.join(home, '.local/bin')]);
    const filesystem = { existsSync: d => dirs.has(d), readdirSync: () => [] };
    const plat = createPlatform({
      platform,
      homeDir: () => home,
      filesystem,
      env: {
        HOME: home,
        PATH: '/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        PYTHONPATH: '/tmp/evil',
        PYTHONSTARTUP: '/tmp/evil/startup.py',
        PYTHONHOME: '/tmp/evil/pyhome',
        PYTHONINSPECT: '1',
        PYTHONUSERBASE: '/tmp/evil/userbase',
        pythonpath: '/tmp/evil-lower',
        CUSTOM_SAFE: 'kept',
      },
    });
    const out = plat.safeEnv();
    for (const bad of ['PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PYTHONINSPECT', 'PYTHONUSERBASE', 'pythonpath']) {
      assert.equal(Object.hasOwn(out, bad), false, `Expected ${bad} stripped on ${platform}`);
    }
    assert.equal(out.HOME, home);
    assert.equal(out.LANG, 'en_US.UTF-8');
    assert.equal(out.CUSTOM_SAFE, 'kept');
    assert.ok(out.PATH.includes(posix.join(home, '.local/bin')));
  }
});

test('safeEnv() on win32 preserves required Windows vars (case-insensitively) and strips PYTHON* and secrets', () => {
  const plat = createPlatform({
    platform: 'win32',
    homeDir: () => String.raw`C:\Users\user`,
    env: {
      SystemRoot: String.raw`C:\Windows`,
      UserProfile: String.raw`C:\Users\user`,
      LocalAppData: String.raw`C:\Users\user\AppData\Local`,
      AppData: String.raw`C:\Users\user\AppData\Roaming`,
      PROGRAMFILES: String.raw`C:\Program Files`,
      'ProgramFiles(x86)': String.raw`C:\Program Files (x86)`,
      ProgramW6432: String.raw`C:\Program Files`,
      COMSPEC: String.raw`C:\Windows\System32\cmd.exe`,
      npm_config_prefix: String.raw`C:\Users\user\npm-global`,
      CLAUDE_BIN_OVERRIDE: String.raw`C:\Tools\claude.exe`,
      GEMINI_BIN_OVERRIDE: String.raw`C:\Tools\gemini.exe`,
      Path: String.raw`C:\Tools;relative\ignored;C:\Windows\System32`,
      PYTHONPATH: String.raw`C:\Evil\py`,
      PYTHONSTARTUP: String.raw`C:\Evil\startup.py`,
      SECRET_API_KEY: 'do-not-leak',
    },
  });

  const out = plat.safeEnv();
  assert.equal(out.SYSTEMROOT, String.raw`C:\Windows`);
  assert.equal(out.USERPROFILE, String.raw`C:\Users\user`);
  assert.equal(out.ProgramFiles, String.raw`C:\Program Files`);
  assert.equal(out['ProgramFiles(x86)'], String.raw`C:\Program Files (x86)`);
  assert.equal(out.ProgramW6432, String.raw`C:\Program Files`);
  assert.equal(out.ComSpec, String.raw`C:\Windows\System32\cmd.exe`);
  assert.equal(out.npm_config_prefix, String.raw`C:\Users\user\npm-global`);
  assert.equal(out.CLAUDE_BIN_OVERRIDE, String.raw`C:\Tools\claude.exe`);
  assert.equal(out.GEMINI_BIN_OVERRIDE, String.raw`C:\Tools\gemini.exe`);
  assert.equal(out.PATH, String.raw`C:\Tools;C:\Windows\System32`);
  assert.equal(Object.hasOwn(out, 'PYTHONPATH'), false);
  assert.equal(Object.hasOwn(out, 'PYTHONSTARTUP'), false);
  assert.equal(Object.hasOwn(out, 'SECRET_API_KEY'), false);
});

// ---------------------------------------------------------------------------
// 3. umask 0002 Linux brick: file-lock.mjs 0o700 + rule.mjs safe UPG 0o775
// ---------------------------------------------------------------------------

test('file-lock.mjs creates 0o700 lock parent dirs even under umask 0o002', { skip: IS_WINDOWS }, async t => {
  const home = await makeTempDir(t, 'sec-umask-lock-');
  await chmod(home, 0o700);
  const lockPath = join(home, '.config', 'agent-bridge', '.rule.lock');

  const res = await runNodeModule(`
    import { stat } from 'node:fs/promises';
    import { dirname } from 'node:path';
    import { withFileLock } from ${JSON.stringify(FILE_LOCK_URL)};
    import { readRule, saveRule } from ${JSON.stringify(RULE_MJS_URL)};
    process.umask(0o002);
    const lockPath = ${JSON.stringify(lockPath)};
    await withFileLock(lockPath, async () => {});
    const cfgMode = (await stat(dirname(lockPath))).mode & 0o777;
    const parentMode = (await stat(dirname(dirname(lockPath)))).mode & 0o777;
    const r0 = await readRule();
    const r1 = await saveRule(r0.revision, '# Under umask 0002\\n');
    console.log(JSON.stringify({ cfgMode, parentMode, state: r1.state }));
  `, { env: { ...process.env, HOME: home } });

  assert.equal(res.parentMode, 0o700);
  assert.equal(res.cfgMode, 0o700);
  assert.equal(res.state, 'enabled');
});

test('rule.mjs accepts safe Linux UPG 0o775 directories while rejecting 0o777, foreign-owned, multi-user, and ACL-writable dirs', { skip: IS_WINDOWS }, async t => {
  const home = await makeTempDir(t, 'sec-rule-upg-');
  await chmod(home, 0o700);
  const cfgDir = join(home, '.config', 'agent-bridge');
  const rulesDir = join(home, '.gemini', 'config', 'rules');
  await mkdir(cfgDir, { recursive: true });
  await mkdir(rulesDir, { recursive: true });
  await chmod(cfgDir, 0o775);
  await chmod(rulesDir, 0o775);
  const activePath = join(rulesDir, 'worker-orchestrator.md');
  await writeFile(activePath, '# UPG Rule\n', { encoding: 'utf8', mode: 0o600 });
  await chmod(activePath, 0o600);

  // Check if current host is a Linux UPG environment (single-user primary group + os.getxattr)
  const { stdout: upgOut } = await execFileAsync('python3', ['-B', '-c', `
import grp, json, os, pwd
uid = os.getuid()
owner = pwd.getpwuid(uid)
gr = grp.getgrgid(owner.pw_gid)
is_upg = (
    hasattr(os, "getxattr")
    and os.stat(${JSON.stringify(cfgDir)}).st_gid == owner.pw_gid
    and not (set(gr.gr_mem) - {owner.pw_name})
    and not any(u.pw_uid != uid and gr.gr_gid in os.getgrouplist(u.pw_name, u.pw_gid) for u in pwd.getpwall())
)
print(json.dumps({"isUpg": is_upg}))
`]);
  const { isUpg } = JSON.parse(upgOut.trim());

  if (isUpg) {
    const okRes = await runNodeModule(`
      import { readRule, setRuleEnabled } from ${JSON.stringify(RULE_MJS_URL)};
      const r0 = await readRule();
      const r1 = await setRuleEnabled(r0.revision, false);
      const r2 = await setRuleEnabled(r1.revision, true);
      console.log(JSON.stringify({ states: [r0.state, r1.state, r2.state] }));
    `, { env: { ...process.env, HOME: home } });
    assert.deepEqual(okRes.states, ['enabled', 'disabled', 'enabled']);
  }

  // World-writable 0o777 cfgDir MUST be rejected
  await chmod(cfgDir, 0o777);
  const cfgWorldRes = await runNodeModule(`
    import { readRule } from ${JSON.stringify(RULE_MJS_URL)};
    let err = null;
    try { await readRule(); } catch (e) { err = e.message; }
    console.log(JSON.stringify({ err }));
  `, { env: { ...process.env, HOME: home } });
  assert.equal(cfgWorldRes.err, 'Unsafe rule directory');

  // Restore cfgDir, make rulesDir 0o777 -> MUST be rejected
  await chmod(cfgDir, 0o700);
  await chmod(rulesDir, 0o777);
  const rulesWorldRes = await runNodeModule(`
    import { readRule } from ${JSON.stringify(RULE_MJS_URL)};
    let err = null;
    try { await readRule(); } catch (e) { err = e.message; }
    console.log(JSON.stringify({ err }));
  `, { env: { ...process.env, HOME: home } });
  assert.equal(rulesWorldRes.err, 'Unsafe rule directory');

  // Deterministic Python verification of trusted_dir() edge cases
  const ruleSrc = (await readFile(new URL('./rule.mjs', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const workerMatch = /const worker = String\.raw`([\s\S]*?)`;/.exec(ruleSrc);
  assert.ok(workerMatch, 'worker script present');
  const workerDefs = workerMatch[1].slice(0, workerMatch[1].indexOf('try:\n    print('));

  const { stdout: edgeOut } = await execFileAsync('python3', ['-B', '-c', `${workerDefs}
from types import SimpleNamespace
uid = 1000
alice = SimpleNamespace(pw_uid=1000, pw_gid=1000, pw_name="alice")
bob = SimpleNamespace(pw_uid=1001, pw_gid=1001, pw_name="bob")
def fake_stat(u=1000, g=1000, m=0o40775):
    return SimpleNamespace(st_uid=u, st_gid=g, st_mode=m)

pwd.getpwuid = lambda u: alice if u == 1000 else bob
pwd.getpwall = lambda: [alice, bob]
os.getgrouplist = lambda name, g: [g]
grp.getgrgid = lambda g: SimpleNamespace(gr_gid=g, gr_mem=[])
os.getxattr = lambda fd, attr: (_ for _ in ()).throw(OSError(errno.ENODATA, "no acl"))

res = {}
res["upgOk"] = trusted_dir(0, fake_stat(1000, 1000, 0o40775), True)
res["worldWritable"] = trusted_dir(0, fake_stat(1000, 1000, 0o40777), True)
res["foreignOwned"] = trusted_dir(0, fake_stat(1001, 1000, 0o40700), True)
res["wrongGroup"] = trusted_dir(0, fake_stat(1000, 1001, 0o40775), True)

grp.getgrgid = lambda g: SimpleNamespace(gr_gid=g, gr_mem=["bob"])
res["multiMemberGroup"] = trusted_dir(0, fake_stat(1000, 1000, 0o40775), True)

grp.getgrgid = lambda g: SimpleNamespace(gr_gid=g, gr_mem=[])
os.getgrouplist = lambda name, g: [g, 1000] if name == "bob" else [g]
res["supplementaryMember"] = trusted_dir(0, fake_stat(1000, 1000, 0o40775), True)

os.getgrouplist = lambda name, g: [g]
write_acl = struct.pack("<I", 2) + struct.pack("<HHI", 0x02, 0x06, 1001)
os.getxattr = lambda fd, attr: write_acl
res["aclWrite"] = trusted_dir(0, fake_stat(1000, 1000, 0o40775), True)

read_acl = struct.pack("<I", 2) + struct.pack("<HHI", 0x02, 0x04, 1001)
os.getxattr = lambda fd, attr: read_acl
res["aclReadOnly"] = trusted_dir(0, fake_stat(1000, 1000, 0o40775), True)

delattr(os, "getxattr")
res["noGetxattr775"] = trusted_dir(0, fake_stat(1000, 1000, 0o40775), True)
res["noGetxattr700"] = trusted_dir(0, fake_stat(1000, 1000, 0o40700), True)
print(json.dumps(res))
`]);

  assert.deepEqual(JSON.parse(edgeOut.trim()), {
    upgOk: true,
    worldWritable: false,
    foreignOwned: false,
    wrongGroup: false,
    multiMemberGroup: false,
    supplementaryMember: false,
    aclWrite: false,
    aclReadOnly: true,
    noGetxattr775: false,
    noGetxattr700: true,
  });
});

// ---------------------------------------------------------------------------
// 4. Unified rule locking: POSIX concurrency & Windows lock alignment
// ---------------------------------------------------------------------------

test('concurrent rule.mjs + rule-upgrade.mjs + uninstall-cleanup.mjs serialize without state: "conflict"', { skip: IS_WINDOWS }, async t => {
  // Scenario A: Race saveRule() vs applyRuleUpgrade(installAs="disabled") from missing state
  for (let round = 0; round < 5; round += 1) {
    const home = await makeTempDir(t, `sec-race-missing-${round}-`);
    await chmod(home, 0o700);
    const res = await runNodeModule(`
      import { lstat } from 'node:fs/promises';
      import { join } from 'node:path';
      import { readRule, saveRule } from ${JSON.stringify(RULE_MJS_URL)};
      import { applyRuleUpgrade } from ${JSON.stringify(RULE_UPGRADE_URL)};
      const home = process.env.HOME;
      const cfgDir = join(home, '.config', 'agent-bridge');
      const activePath = join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md');
      const disabledPath = join(cfgDir, 'rule.disabled.md');
      const receiptPath = join(cfgDir, 'rule-receipt.json');
      const lockPath = join(cfgDir, '.rule.lock');
      const r0 = await readRule();
      const [saveOut, upgOut] = await Promise.allSettled([
        saveRule(r0.revision, '# From panel save\\n'),
        applyRuleUpgrade({ activePath, disabledPath, receiptPath, lockPath, bundledText: '# From upgrade\\n', installAs: 'disabled' }),
      ]);
      const finalRule = await readRule();
      const hasActive = await lstat(activePath).then(() => true, () => false);
      const hasDisabled = await lstat(disabledPath).then(() => true, () => false);
      const hasLock = await lstat(lockPath).then(() => true, () => false);
      console.log(JSON.stringify({
        saveStatus: saveOut.status,
        saveErr: saveOut.status === 'rejected' ? saveOut.reason.message : null,
        upgStatus: upgOut.status,
        upgAction: upgOut.status === 'fulfilled' ? upgOut.value.action : null,
        finalState: finalRule.state,
        hasActive,
        hasDisabled,
        hasLock,
      }));
    `, { env: { ...process.env, HOME: home } });

    assert.notEqual(res.finalState, 'conflict', `round ${round} created conflict state`);
    assert.ok(res.finalState === 'enabled' || res.finalState === 'disabled');
    assert.equal(res.hasActive && res.hasDisabled, false, 'both rule files must never coexist');
    assert.equal(res.hasLock, false, '.rule.lock must not leak');
    if (res.saveStatus === 'rejected') assert.equal(res.saveErr, 'Rule conflict');
    assert.equal(res.upgStatus, 'fulfilled');
  }

  // Scenario B: Race setRuleEnabled(true) vs applyRuleUpgrade(upgrade_managed) from disabled state
  for (let round = 0; round < 5; round += 1) {
    const home = await makeTempDir(t, `sec-race-toggle-${round}-`);
    await chmod(home, 0o700);
    const v1 = '# Managed Rule v1\n';
    const v2 = '# Managed Rule v2\n';
    const cfgDir = join(home, '.config', 'agent-bridge');
    const disabledPath = join(cfgDir, 'rule.disabled.md');
    await mkdir(cfgDir, { recursive: true, mode: 0o700 });
    await writeFile(disabledPath, v1, { encoding: 'utf8', mode: 0o600 });
    await chmod(disabledPath, 0o600);

    const res = await runNodeModule(`
      import { lstat } from 'node:fs/promises';
      import { join } from 'node:path';
      import { readRule, setRuleEnabled } from ${JSON.stringify(RULE_MJS_URL)};
      import { applyRuleUpgrade, sha256Text } from ${JSON.stringify(RULE_UPGRADE_URL)};
      const home = process.env.HOME;
      const cfgDir = join(home, '.config', 'agent-bridge');
      const activePath = join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md');
      const disabledPath = join(cfgDir, 'rule.disabled.md');
      const receiptPath = join(cfgDir, 'rule-receipt.json');
      const lockPath = join(cfgDir, '.rule.lock');
      const r0 = await readRule();
      const [toggleOut, upgOut] = await Promise.allSettled([
        setRuleEnabled(r0.revision, true),
        applyRuleUpgrade({
          activePath, disabledPath, receiptPath, lockPath,
          bundledText: ${JSON.stringify(v2)},
          knownManagedHashes: [sha256Text(${JSON.stringify(v1)})],
        }),
      ]);
      const finalRule = await readRule();
      const hasActive = await lstat(activePath).then(() => true, () => false);
      const hasDisabled = await lstat(disabledPath).then(() => true, () => false);
      const hasLock = await lstat(lockPath).then(() => true, () => false);
      console.log(JSON.stringify({
        toggleStatus: toggleOut.status,
        toggleErr: toggleOut.status === 'rejected' ? toggleOut.reason.message : null,
        upgStatus: upgOut.status,
        upgAction: upgOut.status === 'fulfilled' ? upgOut.value.action : null,
        finalState: finalRule.state,
        finalText: finalRule.text,
        hasActive,
        hasDisabled,
        hasLock,
      }));
    `, { env: { ...process.env, HOME: home } });

    assert.notEqual(res.finalState, 'conflict', `toggle round ${round} created conflict state`);
    assert.equal(res.finalText, v2);
    assert.equal(res.hasActive && res.hasDisabled, false, 'both rule files must never coexist');
    assert.equal(res.hasLock, false);
    if (res.toggleStatus === 'rejected') assert.equal(res.toggleErr, 'Rule conflict');
    assert.equal(res.upgStatus, 'fulfilled');
    assert.equal(res.upgAction, 'upgrade_managed');
  }

  // Scenario C: Race setRuleEnabled(false) vs cleanupManagedRule() from enabled managed state
  const homeC = await makeTempDir(t, 'sec-race-cleanup-');
  await chmod(homeC, 0o700);
  const v1 = '# Cleanup Managed Rule v1\n';
  const rulesDirC = join(homeC, '.gemini', 'config', 'rules');
  await mkdir(rulesDirC, { recursive: true, mode: 0o700 });
  const activeC = join(rulesDirC, 'worker-orchestrator.md');
  await writeFile(activeC, v1, { encoding: 'utf8', mode: 0o600 });
  await chmod(activeC, 0o600);

  const resC = await runNodeModule(`
    import { lstat } from 'node:fs/promises';
    import { join } from 'node:path';
    import { readRule, setRuleEnabled } from ${JSON.stringify(RULE_MJS_URL)};
    import { sha256Text } from ${JSON.stringify(RULE_UPGRADE_URL)};
    import { cleanupManagedRule } from ${JSON.stringify(CLEANUP_URL)};
    const home = process.env.HOME;
    const cfgDir = join(home, '.config', 'agent-bridge');
    const activePath = join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md');
    const disabledPath = join(cfgDir, 'rule.disabled.md');
    const receiptPath = join(cfgDir, 'rule-receipt.json');
    const lockPath = join(cfgDir, '.rule.lock');
    const r0 = await readRule();
    await Promise.allSettled([
      setRuleEnabled(r0.revision, false),
      cleanupManagedRule({
        activePath, disabledPath, receiptPath, lockPath,
        knownManagedHashes: [sha256Text(${JSON.stringify(v1)})],
      }),
    ]);
    const finalRule = await readRule();
    const hasLock = await lstat(lockPath).then(() => true, () => false);
    console.log(JSON.stringify({ finalState: finalRule.state, hasLock }));
  `, { env: { ...process.env, HOME: homeC } });

  assert.equal(resC.finalState, 'missing');
  assert.equal(resC.hasLock, false);
});

test('host-lifecycle resolveHostPaths aligns Windows ruleLock with stateDir/locks/rule.lock and file-lock interops with persistent NUL lock files', async t => {
  const winPlat = createPlatform({
    platform: 'win32',
    env: {
      UserProfile: String.raw`C:\Users\user`,
      LocalAppData: String.raw`D:\Local Data`,
    },
  });
  const winPaths = resolveHostPaths(winPlat, String.raw`C:\ext`);
  assert.equal(winPaths.ruleLock, win32.join(String.raw`D:\Local Data`, 'AgentBridge', 'state', 'locks', 'rule.lock'));

  const winNoLocal = createPlatform({
    platform: 'win32',
    homeDir: () => String.raw`C:\Users\user`,
    env: {},
  });
  assert.equal(resolveHostPaths(winNoLocal, String.raw`C:\ext`).ruleLock, join(winNoLocal.configDir(), '.rule.lock'));

  const linuxPlat = createPlatform({
    platform: 'linux',
    homeDir: () => '/home/user',
    env: {},
  });
  assert.equal(resolveHostPaths(linuxPlat, '/ext').ruleLock, '/home/user/.config/agent-bridge/.rule.lock');

  // Verify file-lock.mjs recovers an idle 1-byte NUL sentinel left by windows/locks.py without waiting 30s
  const dir = await makeTempDir(t, 'sec-win-nul-lock-');
  const lockPath = join(dir, 'locks', 'rule.lock');
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  await writeFile(lockPath, Buffer.from([0]));

  const lock = await acquireLock(lockPath, { timeoutMs: 500, retryMs: 10, staleMs: 60_000 });
  await lock.release();
  await assert.rejects(access(lockPath), { code: 'ENOENT' });

  // Verify file-lock.mjs waits rather than throwing when inspectLock hits persistent EBUSY (active Windows byte lock)
  await writeFile(lockPath, Buffer.from([0]));
  let busyReads = 0;
  const busyFsOps = {
    async open(path, flags, mode) {
      if (path === lockPath && (flags & constants.O_CREAT) === 0 && busyReads < 8) {
        busyReads += 1;
        throw Object.assign(new Error('ERROR_LOCK_VIOLATION'), { code: 'EBUSY' });
      }
      return open(path, flags, mode);
    },
  };
  const afterBusy = await acquireLock(lockPath, {
    timeoutMs: 2_000, retryMs: 10, staleMs: 60_000, fsOps: busyFsOps,
  });
  await afterBusy.release();
  assert.equal(busyReads, 8);
});
