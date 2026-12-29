import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_ORCH = join(ROOT, 'worker-orchestrator', 'bin', 'orch');
const WIN_ORCH = join(ROOT, 'worker-orchestrator', 'windows', 'orch.py');
const WIN_LAUNCH = join(ROOT, 'worker-orchestrator', 'windows', 'launch.py');
const BIN_BUDGET = join(ROOT, 'worker-orchestrator', 'bin', 'bridge_budget.py');
const WIN_BUDGET = join(ROOT, 'worker-orchestrator', 'windows', 'bridge_budget.py');
const RULE_MJS_URL = new URL('./rule.mjs', import.meta.url).href;

let cachedPython = null;
async function findPython() {
  if (cachedPython) return cachedPython;
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      await execFileAsync(cmd, ['--version']);
      cachedPython = cmd;
      return cmd;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 executable not found');
}

async function makeTempDir(t, prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function runCmd(command, args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

async function mkdirPrivate(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

async function writePrivate(filePath, content) {
  await mkdirPrivate(dirname(filePath));
  await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
  await chmod(filePath, 0o600);
}

async function makeHomeEnv(t, prefix = 'orch-home-') {
  const home = await makeTempDir(t, prefix);
  await chmod(home, 0o700);
  const local = join(home, 'AppData', 'Local');
  await mkdirPrivate(local);
  return {
    home,
    local,
    active: join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md'),
    disabled: join(home, '.config', 'agent-bridge', 'rule.disabled.md'),
    winLock: join(local, 'AgentBridge', 'state', 'locks', 'rule.lock'),
    env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: local },
  };
}

async function callRuleMjs(home, code) {
  const res = await runCmd(process.execPath, ['--input-type=module', '-e', code], { HOME: home });
  assert.equal(res.code, 0, `rule.mjs helper failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function sha256Hex(value) {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
}

async function seedRun(stateRoot, cwd, runId, { session, usage, attempts, result, winHash = false }) {
  const realCwd = await realpath(cwd);
  const hashInput = winHash && process.platform === 'win32' ? realCwd.toLowerCase() : realCwd;
  const projectDir = join(stateRoot, 'projects', sha256Hex(hashInput));
  const runDir = join(projectDir, 'runs', runId);
  await mkdir(runDir, { recursive: true });
  if (session !== undefined) {
    await writeFile(join(runDir, 'session.json'), JSON.stringify(session), 'utf8');
  }
  if (result !== undefined) {
    await writeFile(join(runDir, 'result.json'), JSON.stringify(result), 'utf8');
  }
  if (usage !== undefined) {
    await writeFile(join(runDir, 'usage.json'), JSON.stringify(usage), 'utf8');
  }
  if (attempts) {
    for (const [seq, attemptUsage] of Object.entries(attempts)) {
      const attemptDir = join(runDir, 'attempts', seq);
      await mkdir(attemptDir, { recursive: true });
      await writeFile(join(attemptDir, 'usage.json'), JSON.stringify(attemptUsage), 'utf8');
    }
  }
  return projectDir;
}

test('bin/orch handles status, on, off, no-op, backups, missing, conflict, and CLI errors', { skip: process.platform === 'win32' }, async t => {
  const fx = await makeHomeEnv(t, 'orch-posix-');
  const ruleText = '# Worker Orchestrator\nQuy tắc điều phối tiếng Việt\n';

  // Help & invalid arguments
  const help = await runCmd(BIN_ORCH, ['--help'], fx.env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: orch/);
  const bad = await runCmd(BIN_ORCH, ['bogus'], fx.env);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Unknown argument/);

  // Missing state: status exits 0, on/off exit 1
  const missingStatus = await runCmd(BIN_ORCH, ['status', '--json'], fx.env);
  assert.equal(missingStatus.code, 0);
  const missingJson = JSON.parse(missingStatus.stdout);
  assert.equal(missingJson.ok, true);
  assert.equal(missingJson.state, 'missing');
  assert.equal(missingJson.changed, false);

  const defaultStatus = await runCmd(BIN_ORCH, ['--json'], fx.env);
  assert.equal(defaultStatus.code, 0);
  assert.equal(JSON.parse(defaultStatus.stdout).revision, missingJson.revision);

  const onMissing = await runCmd(BIN_ORCH, ['on', '--json'], fx.env);
  assert.equal(onMissing.code, 1);
  assert.equal(JSON.parse(onMissing.stdout).ok, false);
  assert.equal(JSON.parse(onMissing.stdout).state, 'missing');

  const offMissing = await runCmd(BIN_ORCH, ['off'], fx.env);
  assert.equal(offMissing.code, 1);
  assert.match(offMissing.stderr, /missing/i);

  // Disabled -> on (creates rule dir + .bak + .bak.<YYYYMMDD-HHMM>)
  await writePrivate(fx.disabled, ruleText);
  const disStatus = await runCmd(BIN_ORCH, ['status'], fx.env);
  assert.equal(disStatus.code, 0);
  assert.match(disStatus.stdout, /disabled/);

  const turnedOn = await runCmd(BIN_ORCH, ['--json', 'on'], fx.env);
  assert.equal(turnedOn.code, 0, turnedOn.stderr);
  const onJson = JSON.parse(turnedOn.stdout);
  assert.equal(onJson.ok, true);
  assert.equal(onJson.state, 'enabled');
  assert.equal(onJson.changed, true);
  assert.equal(await readFile(fx.active, 'utf8'), ruleText);

  const groupEntries = await readdir(dirname(fx.disabled));
  assert.ok(groupEntries.includes('rule.disabled.md.bak'));
  assert.ok(groupEntries.some(name => /^rule\.disabled\.md\.bak\.\d{8}-\d{4}$/.test(name)));
  assert.equal(await readFile(join(dirname(fx.disabled), 'rule.disabled.md.bak'), 'utf8'), ruleText);

  // No-op on when already enabled
  const noopOn = await runCmd(BIN_ORCH, ['on'], fx.env);
  assert.equal(noopOn.code, 0);
  assert.match(noopOn.stdout, /enabled.*unchanged/);
  const noopOnJson = await runCmd(BIN_ORCH, ['on', '--json'], fx.env);
  assert.equal(noopOnJson.code, 0);
  assert.equal(JSON.parse(noopOnJson.stdout).changed, false);

  // Enabled -> off (creates .bak + .bak.<YYYYMMDD-HHMM> in rules dir)
  const turnedOff = await runCmd(BIN_ORCH, ['off', '--json'], fx.env);
  assert.equal(turnedOff.code, 0, turnedOff.stderr);
  const offJson = JSON.parse(turnedOff.stdout);
  assert.equal(offJson.ok, true);
  assert.equal(offJson.state, 'disabled');
  assert.equal(offJson.changed, true);
  assert.equal(await readFile(fx.disabled, 'utf8'), ruleText);

  const ruleEntries = await readdir(dirname(fx.active));
  assert.ok(ruleEntries.includes('worker-orchestrator.md.bak'));
  assert.ok(ruleEntries.some(name => /^worker-orchestrator\.md\.bak\.\d{8}-\d{4}$/.test(name)));

  // No-op off when already disabled
  const noopOff = await runCmd(BIN_ORCH, ['off', '--json'], fx.env);
  assert.equal(noopOff.code, 0);
  assert.equal(JSON.parse(noopOff.stdout).changed, false);

  // Conflict state: both files exist -> status exits 0 with conflict, on/off exit 1 without destroying either file
  await writePrivate(fx.active, '# Active conflicting copy\n');
  const conflictStatus = await runCmd(BIN_ORCH, ['status', '--json'], fx.env);
  assert.equal(conflictStatus.code, 0);
  assert.equal(JSON.parse(conflictStatus.stdout).state, 'conflict');

  const onConflict = await runCmd(BIN_ORCH, ['on', '--json'], fx.env);
  assert.equal(onConflict.code, 1);
  assert.equal(JSON.parse(onConflict.stdout).ok, false);
  assert.equal(JSON.parse(onConflict.stdout).state, 'conflict');

  const offConflict = await runCmd(BIN_ORCH, ['off'], fx.env);
  assert.equal(offConflict.code, 1);
  assert.match(offConflict.stderr, /conflict/i);
  assert.equal(await readFile(fx.active, 'utf8'), '# Active conflicting copy\n');
  assert.equal(await readFile(fx.disabled, 'utf8'), ruleText);
});

test('bin/orch syncs 2-way with src/rule.mjs (identical revisions and toggles)', { skip: process.platform === 'win32' }, async t => {
  const fx = await makeHomeEnv(t, 'orch-sync-');
  const ruleText = '# Shared Rule\n2-way sync payload\n';
  await writePrivate(fx.disabled, ruleText);

  const panelBefore = await callRuleMjs(
    fx.home,
    `import { readRule } from ${JSON.stringify(RULE_MJS_URL)}; console.log(JSON.stringify(await readRule()));`,
  );
  const cliBefore = JSON.parse((await runCmd(BIN_ORCH, ['status', '--json'], fx.env)).stdout);
  assert.equal(cliBefore.state, panelBefore.state);
  assert.equal(cliBefore.revision, panelBefore.revision);

  // CLI turns ON -> Panel sees enabled + identical revision
  const cliOn = JSON.parse((await runCmd(BIN_ORCH, ['on', '--json'], fx.env)).stdout);
  const panelAfterOn = await callRuleMjs(
    fx.home,
    `import { readRule } from ${JSON.stringify(RULE_MJS_URL)}; console.log(JSON.stringify(await readRule()));`,
  );
  assert.equal(panelAfterOn.state, 'enabled');
  assert.equal(panelAfterOn.text, ruleText);
  assert.equal(panelAfterOn.revision, cliOn.revision);

  // Panel turns OFF -> CLI sees disabled + identical revision
  const panelAfterOff = await callRuleMjs(
    fx.home,
    `import { setRuleEnabled } from ${JSON.stringify(RULE_MJS_URL)}; console.log(JSON.stringify(await setRuleEnabled(${JSON.stringify(panelAfterOn.revision)}, false)));`,
  );
  const cliAfterOff = JSON.parse((await runCmd(BIN_ORCH, ['status', '--json'], fx.env)).stdout);
  assert.equal(cliAfterOff.state, 'disabled');
  assert.equal(cliAfterOff.revision, panelAfterOff.revision);
});

test('bin/orch rejects unsafe symlinked and group-writable rule files', { skip: process.platform === 'win32' }, async t => {
  const fx = await makeHomeEnv(t, 'orch-unsafe-');
  const outside = join(fx.home, 'outside.md');
  await writePrivate(outside, '# outside\n');
  await mkdirPrivate(dirname(fx.active));
  await symlink(outside, fx.active);

  const symRes = await runCmd(BIN_ORCH, ['status', '--json'], fx.env);
  assert.equal(symRes.code, 1);
  assert.equal(JSON.parse(symRes.stdout).ok, false);

  await rm(fx.active);
  await writePrivate(fx.active, '# group writable\n');
  await chmod(fx.active, 0o620);
  const modeRes = await runCmd(BIN_ORCH, ['status', '--json'], fx.env);
  assert.equal(modeRes.code, 1);
  assert.match(JSON.parse(modeRes.stdout).error, /Unsafe rule file/);
});

test('windows/orch.py shares paths.py + rule.py lock/revision guard and matches bin/orch contract', async t => {
  const py = await findPython();
  const fx = await makeHomeEnv(t, 'orch-win-');
  const ruleText = '# Windows Rule\nNội dung đồng bộ Windows\n';

  // On real Windows, paths.roots() validates USERPROFILE/LOCALAPPDATA against Known Folders,
  // so invoke orch.run_orch(action, r=paths.roots(home=..., local=...)) on win32 and the CLI on POSIX.
  const callWinOrch = async action => {
    if (process.platform !== 'win32') {
      const res = await runCmd(py, ['-B', WIN_ORCH, action, '--json'], fx.env);
      return { code: res.code, json: JSON.parse(res.stdout), stderr: res.stderr };
    }
    const helper = [
      'import json, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import orch, paths',
      'r = paths.roots(home=sys.argv[2], local=sys.argv[3])',
      'res = orch.run_orch(sys.argv[4], r=r)',
      'print(json.dumps(res, ensure_ascii=False))',
      'raise SystemExit(0 if res["ok"] else 1)',
    ].join('\n');
    const res = await runCmd(py, ['-B', '-c', helper, dirname(WIN_ORCH), fx.home, fx.local, action]);
    return { code: res.code, json: JSON.parse(res.stdout), stderr: res.stderr };
  };

  // CLI --help and invalid arg exit codes work on all platforms
  const help = await runCmd(py, ['-B', WIN_ORCH, '--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: orch/);
  const badArg = await runCmd(py, ['-B', WIN_ORCH, '--bad']);
  assert.equal(badArg.code, 2);

  // Missing state
  const missing = await callWinOrch('status');
  assert.equal(missing.code, 0, missing.stderr);
  assert.equal(missing.json.state, 'missing');
  if (process.platform !== 'win32') {
    const posixMissing = JSON.parse((await runCmd(BIN_ORCH, ['status', '--json'], fx.env)).stdout);
    assert.equal(missing.json.revision, posixMissing.revision);
  }

  // Lock file created at <LOCALAPPDATA>/AgentBridge/state/locks/rule.lock
  const lockStat = await readFile(fx.winLock);
  assert.ok(lockStat.length >= 1);

  // On missing -> exit 1
  const onMissing = await callWinOrch('on');
  assert.equal(onMissing.code, 1);
  assert.equal(onMissing.json.state, 'missing');

  // Disabled -> on -> no-op on -> off -> no-op off
  await writePrivate(fx.disabled, ruleText);
  const turnedOn = await callWinOrch('on');
  assert.equal(turnedOn.code, 0, turnedOn.stderr);
  assert.equal(turnedOn.json.state, 'enabled');
  assert.equal(turnedOn.json.changed, true);
  assert.equal(await readFile(fx.active, 'utf8'), ruleText);

  // Backups (.bak and .bak.<YYYYMMDD-HHMM>) exist (written under FileLock by rule.py)
  const groupFiles = await readdir(dirname(fx.disabled));
  assert.ok(groupFiles.includes('rule.disabled.md.bak'));
  assert.ok(groupFiles.some(name => /^rule\.disabled\.md\.bak\.\d{8}-\d{4}$/.test(name)));

  // Revision parity with POSIX bin/orch
  if (process.platform !== 'win32') {
    const posixEnabled = JSON.parse((await runCmd(BIN_ORCH, ['status', '--json'], fx.env)).stdout);
    assert.equal(turnedOn.json.revision, posixEnabled.revision);
  }

  const noopOn = await callWinOrch('on');
  assert.equal(noopOn.code, 0);
  assert.equal(noopOn.json.changed, false);

  const turnedOff = await callWinOrch('off');
  assert.equal(turnedOff.code, 0, turnedOff.stderr);
  assert.equal(turnedOff.json.state, 'disabled');
  assert.equal(turnedOff.json.changed, true);

  const ruleFiles = await readdir(dirname(fx.active));
  assert.ok(ruleFiles.includes('worker-orchestrator.md.bak'));
  assert.ok(ruleFiles.some(name => /^worker-orchestrator\.md\.bak\.\d{8}-\d{4}$/.test(name)));

  // Conflict state
  await writePrivate(fx.active, '# Conflicting Windows rule\n');
  const conflictStatus = await callWinOrch('status');
  assert.equal(conflictStatus.code, 0);
  assert.equal(conflictStatus.json.state, 'conflict');

  const onConflict = await callWinOrch('on');
  assert.equal(onConflict.code, 1);
  assert.equal(onConflict.json.ok, false);
  assert.match(onConflict.json.error, /conflict/i);
});

test('Blocker 1: isolated python -I -B launch.py orch and orch.py work end-to-end', async t => {
  const py = await findPython();
  const fx = await makeHomeEnv(t, 'orch-launch-isolated-');
  const ruleText = '# Isolated Launcher Rule\n';

  const help = await runCmd(py, ['-I', '-B', WIN_LAUNCH, 'orch', '--help'], fx.env);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage: orch/);

  if (process.platform === 'win32') return;

  await writePrivate(fx.active, ruleText);

  const launchStatus = await runCmd(py, ['-I', '-B', WIN_LAUNCH, 'orch', 'status', '--json'], fx.env);
  assert.equal(launchStatus.code, 0, launchStatus.stderr);
  const statusJson = JSON.parse(launchStatus.stdout);
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.state, 'enabled');

  const directStatus = await runCmd(py, ['-I', '-B', WIN_ORCH, 'status', '--json'], fx.env);
  assert.equal(directStatus.code, 0, directStatus.stderr);
  const directJson = JSON.parse(directStatus.stdout);
  assert.equal(directJson.ok, true);
  assert.equal(directJson.state, 'enabled');
  assert.equal(directJson.revision, statusJson.revision);

  const launchOff = await runCmd(py, ['-I', '-B', WIN_LAUNCH, 'orch', 'off', '--json'], fx.env);
  assert.equal(launchOff.code, 0, launchOff.stderr);
  const offJson = JSON.parse(launchOff.stdout);
  assert.equal(offJson.ok, true);
  assert.equal(offJson.state, 'disabled');
  assert.equal(offJson.changed, true);
  assert.equal(await readFile(fx.disabled, 'utf8'), ruleText);

  const launchOn = await runCmd(py, ['-I', '-B', WIN_LAUNCH, 'orch', 'on', '--json'], fx.env);
  assert.equal(launchOn.code, 0, launchOn.stderr);
  const onJson = JSON.parse(launchOn.stdout);
  assert.equal(onJson.ok, true);
  assert.equal(onJson.state, 'enabled');
  assert.equal(onJson.changed, true);
  assert.equal(await readFile(fx.active, 'utf8'), ruleText);
});

test('bin/orch and windows/orch.py preserve both backups on same-minute toggle collision', { skip: process.platform === 'win32' }, async t => {
  const py = await findPython();

  // 1. POSIX bin/orch: off -> on -> (edit) -> off in the same minute creates .bak.<stamp> AND .bak.<stamp>-1
  const fxPosix = await makeHomeEnv(t, 'orch-collision-posix-');
  await writePrivate(fxPosix.active, '# Posix Rule v1\n');
  const posixScript = [
    'import datetime, importlib.machinery, importlib.util, os, sys',
    'from pathlib import Path',
    'loader = importlib.machinery.SourceFileLoader("posix_orch", sys.argv[1])',
    'spec = importlib.util.spec_from_loader(loader.name, loader)',
    'mod = importlib.util.module_from_spec(spec)',
    'loader.exec_module(mod)',
    'class FixedDt:',
    '    @classmethod',
    '    def now(cls): return datetime.datetime(2026, 6, 15, 14, 22, 0)',
    'mod.datetime = FixedDt',
    'active = Path(sys.argv[2])',
    'assert mod.run_orch("off")["ok"] is True',
    'assert mod.run_orch("on")["ok"] is True',
    'active.write_text("# Posix Rule v2\\n", encoding="utf-8")',
    'os.chmod(active, 0o600)',
    'assert mod.run_orch("off")["ok"] is True',
    'b0 = active.with_name("worker-orchestrator.md.bak.20260615-1422")',
    'b1 = active.with_name("worker-orchestrator.md.bak.20260615-1422-1")',
    'assert b0.is_file() and b0.read_text(encoding="utf-8") == "# Posix Rule v1\\n", b0',
    'assert b1.is_file() and b1.read_text(encoding="utf-8") == "# Posix Rule v2\\n", b1',
    'print("OK")',
  ].join('\n');
  const posixRes = await runCmd(py, ['-B', '-c', posixScript, BIN_ORCH, fxPosix.active], fxPosix.env);
  assert.equal(posixRes.code, 0, posixRes.stderr);
  assert.equal(posixRes.stdout.trim(), 'OK');

  // 2. Windows windows/orch.py: off -> on -> (edit) -> off in the same minute creates .bak.<stamp> AND .bak.<stamp>-1
  const fxWin = await makeHomeEnv(t, 'orch-collision-win-');
  await writePrivate(fxWin.active, '# Win Rule v1\n');
  const winScript = [
    'import datetime, os, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import orch, paths, rule',
    'class FixedDt:',
    '    @classmethod',
    '    def now(cls): return datetime.datetime(2026, 6, 15, 14, 22, 0)',
    'rule.datetime = FixedDt',
    'r = paths.roots(home=sys.argv[2], local=sys.argv[3])',
    'assert orch.run_orch("off", r=r)["ok"] is True',
    'assert orch.run_orch("on", r=r)["ok"] is True',
    'r.active.write_text("# Win Rule v2\\n", encoding="utf-8")',
    'os.chmod(r.active, 0o600)',
    'assert orch.run_orch("off", r=r)["ok"] is True',
    'b0 = r.active.with_name("worker-orchestrator.md.bak.20260615-1422")',
    'b1 = r.active.with_name("worker-orchestrator.md.bak.20260615-1422-1")',
    'assert b0.is_file() and b0.read_text(encoding="utf-8") == "# Win Rule v1\\n", b0',
    'assert b1.is_file() and b1.read_text(encoding="utf-8") == "# Win Rule v2\\n", b1',
    'print("OK")',
  ].join('\n');
  const winRes = await runCmd(py, ['-B', '-c', winScript, dirname(WIN_ORCH), fxWin.home, fxWin.local], fxWin.env);
  assert.equal(winRes.code, 0, winRes.stderr);
  assert.equal(winRes.stdout.trim(), 'OK');
});

test('bin/orch rename_exclusive rolls back dst if os.unlink(src) fails after os.link', { skip: process.platform === 'win32' }, async t => {
  const py = await findPython();
  const dir = await makeTempDir(t, 'orch-rollback-');
  const script = [
    'import ctypes, errno, importlib.machinery, importlib.util, os, sys',
    'from pathlib import Path',
    'loader = importlib.machinery.SourceFileLoader("posix_orch", sys.argv[1])',
    'spec = importlib.util.spec_from_loader(loader.name, loader)',
    'mod = importlib.util.module_from_spec(spec)',
    'loader.exec_module(mod)',
    'root = Path(sys.argv[2])',
    'src = root / "src.md"',
    'dst = root / "dst.md"',
    'src.write_text("# rollback test\\n", encoding="utf-8")',
    'dir_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)',
    'orig_cdll, orig_unlink = ctypes.CDLL, os.unlink',
    'class NoRenameAt2: pass',
    'try:',
    '    ctypes.CDLL = lambda *a, **kw: NoRenameAt2()',
    '    unlinked = []',
    '    def fake_unlink(name, *a, **kw):',
    '        if name == "src.md":',
    '            raise PermissionError("simulated unlink(src) failure")',
    '        unlinked.append(name)',
    '        return orig_unlink(name, *a, **kw)',
    '    os.unlink = fake_unlink',
    '    try:',
    '        mod.rename_exclusive(dir_fd, "src.md", dir_fd, "dst.md")',
    '        raise AssertionError("expected PermissionError")',
    '    except PermissionError:',
    '        pass',
    '    assert src.is_file() and src.read_text(encoding="utf-8") == "# rollback test\\n"',
    '    assert not dst.exists() and "dst.md" in unlinked',
    '    # Also verify EINVAL & EOPNOTSUPP fall back to os.link cleanly',
    '    os.unlink = orig_unlink',
    '    for code, a, b in ((errno.EINVAL, "src.md", "dst.md"), (errno.EOPNOTSUPP, "dst.md", "src.md")):',
    '        class ErrFn:',
    '            def __init__(self, c): self._c = c',
    '            def __call__(self, *args):',
    '                ctypes.set_errno(self._c)',
    '                return -1',
    '        class ErrLib:',
    '            def __init__(self, c): self.renameat2 = ErrFn(c)',
    '        ctypes.CDLL = (lambda c: (lambda *args, **kw: ErrLib(c)))(code)',
    '        mod.rename_exclusive(dir_fd, a, dir_fd, b)',
    '        assert (root / b).is_file() and not (root / a).exists()',
    'finally:',
    '    ctypes.CDLL = orig_cdll',
    '    os.unlink = orig_unlink',
    '    os.close(dir_fd)',
    'print("OK")',
  ].join('\n');
  const res = await runCmd(py, ['-B', '-c', script, BIN_ORCH, dir]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'OK');
});

for (const [label, scriptPath] of [
  ['bin/bridge_budget.py', BIN_BUDGET],
  ['windows/bridge_budget.py', WIN_BUDGET],
]) {
  test(`${label} satisfies shared Python API contract (constants, clamping, budgets, session scan)`, async t => {
    const py = await findPython();
    const isWin = label.startsWith('windows/');
    const temp = await makeTempDir(t, 'budget-api-');
    const stateRoot = join(temp, 'state');
    const projectCwd = join(temp, 'Dự án ngân sách', 'kho mã');
    await mkdir(projectCwd, { recursive: true });

    // Seed Codex runs (149,999 ok vs 150,000 exceed) and Cline run (96,000 < 100k exceeds 95k)
    const projectDir = await seedRun(stateRoot, projectCwd, 'run-codex-1', {
      session: { id: 'codex-ok', engine: 'codex' },
      usage: { turns: 4, in_tok: 100000, cached_tok: 40000, out_tok: 9999, reason_tok: 50000 },
      winHash: isWin,
    });
    await seedRun(stateRoot, projectCwd, 'run-codex-2', {
      session: { id: 'codex-over', engine: 'codex' },
      usage: { turns: 6, in_tok: 90000, cached_tok: 50000, out_tok: 10000, reason_tok: 999 },
      winHash: isWin,
    });
    await seedRun(stateRoot, projectCwd, 'run-cline-1', {
      session: { id: 'cline-over', engine: 'cline' },
      usage: { turns: 2, in_tok: 1000, cached_tok: 0, out_tok: 500, reason_tok: 0 },
      attempts: {
        1: { in_tok: 60000, cached_tok: 30000, out_tok: 6000, reason_tok: 20000 },
      },
      winHash: isWin,
    });
    // Corrupt usage file and 0-byte sessions.sqlite3 should never crash
    const corruptDir = join(projectDir, 'runs', 'run-corrupt');
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, 'session.json'), '{bad json', 'utf8');
    await writeFile(join(corruptDir, 'usage.json'), '{bad json', 'utf8');
    if (isWin) {
      await writeFile(join(projectDir, 'sessions.sqlite3'), Buffer.alloc(0));
    }

    const pyCheck = `
import importlib.util, json, sys
from pathlib import Path
script = Path(sys.argv[1])
sys.path.insert(0, str(script.parent))
spec = importlib.util.spec_from_file_location("bb", script)
bb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bb)

state_root, cwd, missing_dir = sys.argv[2], sys.argv[3], sys.argv[4]
out = {
  "constants": {
    "exit": bb.EXIT_BUDGET_EXCEEDED,
    "codex": bb.DEFAULT_CODEX_MAX_CONTEXT,
    "cline": bb.DEFAULT_CLINE_MAX_CONTEXT,
    "tool": bb.DEFAULT_TOOL_TOKENS,
  },
  "max_ctx": {
    "codex_def": bb.resolve_max_context("codex", env={}),
    "cline_def": bb.resolve_max_context("cline", env={}),
    "codex_env": bb.resolve_max_context("codex", env={"CODEX_MAX_CONTEXT_TOKENS": "180000"}),
    "cline_env": bb.resolve_max_context("cline", env={"CLINE_MAX_CONTEXT_TOKENS": "80000"}),
    "override": bb.resolve_max_context("codex", override=120000, env={"CODEX_MAX_CONTEXT_TOKENS": "180000"}),
    "invalid_env": bb.resolve_max_context("cline", override=True, env={"CLINE_MAX_CONTEXT_TOKENS": "-5"}),
  },
  "tool_clamp": {
    "default": bb.resolve_tool_token_limit(None, env={}),
    "low": bb.resolve_tool_token_limit(50, env={}),
    "mid": bb.resolve_tool_token_limit("4200", env={}),
    "high": bb.resolve_tool_token_limit(999999, env={}),
    "invalid": bb.resolve_tool_token_limit("abc", env={}),
    "bool_reject": bb.resolve_tool_token_limit(True, env={}),
    "env": bb.resolve_tool_token_limit(None, env={"BRIDGE_MAX_TOOL_TOKENS": "6000"}),
  },
  "resume_codex_ok": bb.check_resume_budget("codex", 149999, env={}),
  "resume_codex_hit": bb.check_resume_budget("codex", 150000, env={}),
  "resume_cline_ok": bb.check_resume_budget("cline", 94999, env={}),
  "resume_cline_hit": bb.check_resume_budget("cline", 95000, env={}),
  "run_codex_ok": bb.check_run_budget(state_root, cwd, "codex", "codex-ok", env={}),
  "run_codex_over": bb.check_run_budget(state_root, cwd, "codex", "codex-over", env={}),
  "run_cline_over": bb.check_run_budget(state_root, cwd, "cline", "cline-over", env={}),
  "run_projects_root": bb.session_context_tokens(Path(state_root) / "projects", cwd, "codex", "codex-over"),
  "run_wrong_engine": bb.session_context_tokens(state_root, cwd, "cline", "codex-over"),
  "run_missing": bb.session_context_tokens(missing_dir, missing_dir, "codex", "nope"),
}
print(json.dumps(out))
`;
    const res = await runCmd(py, ['-B', '-c', pyCheck, scriptPath, stateRoot, projectCwd, join(temp, 'absent')]);
    assert.equal(res.code, 0, res.stderr);
    const data = JSON.parse(res.stdout);

    assert.deepEqual(data.constants, { exit: 78, codex: 150000, cline: 95000, tool: 2500 });
    assert.ok(data.constants.cline < 100000);
    assert.deepEqual(data.max_ctx, {
      codex_def: 150000,
      cline_def: 95000,
      codex_env: 180000,
      cline_env: 80000,
      override: 120000,
      invalid_env: 95000,
    });
    assert.deepEqual(data.tool_clamp, {
      default: 2500,
      low: 200,
      mid: 4200,
      high: 100000,
      invalid: 2500,
      bool_reject: 2500,
      env: 6000,
    });

    assert.deepEqual(data.resume_codex_ok, { ok: true, exit_code: 0, tokens: 149999, limit: 150000, reason: null });
    assert.equal(data.resume_codex_hit.ok, false);
    assert.equal(data.resume_codex_hit.exit_code, 78);
    assert.equal(data.resume_codex_hit.tokens, 150000);
    assert.equal(data.resume_codex_hit.limit, 150000);
    assert.equal(typeof data.resume_codex_hit.reason, 'string');

    assert.deepEqual(data.resume_cline_ok, { ok: true, exit_code: 0, tokens: 94999, limit: 95000, reason: null });
    assert.equal(data.resume_cline_hit.ok, false);
    assert.equal(data.resume_cline_hit.exit_code, 78);

    // reason_tok (50,000) is NOT counted in in_tok + cached_tok + out_tok
    assert.equal(data.run_codex_ok.ok, true);
    assert.equal(data.run_codex_ok.tokens, 149999);
    assert.equal(data.run_codex_over.ok, false);
    assert.equal(data.run_codex_over.exit_code, 78);
    assert.equal(data.run_codex_over.tokens, 150000);
    assert.equal(data.run_cline_over.ok, false);
    assert.equal(data.run_cline_over.exit_code, 78);
    assert.equal(data.run_cline_over.tokens, 96000);
    assert.equal(data.run_projects_root, 150000);
    assert.equal(data.run_wrong_engine, 0);
    assert.equal(data.run_missing, 0);
  });

  test(`${label} CLI check-resume returns exit 0 / exit 78 and clamp-tool-tokens clamps cleanly`, async t => {
    const py = await findPython();
    const fx = await makeHomeEnv(t, 'budget-cli-');
    const isWin = label.startsWith('windows/');
    const stateRoot = isWin
      ? join(fx.local, 'AgentBridge', 'state')
      : join(fx.home, '.local', 'state', 'agent-bridge');
    const projectCwd = join(fx.home, 'my workspace');
    await mkdir(projectCwd, { recursive: true });

    await seedRun(stateRoot, projectCwd, 'r-codex-ok', {
      session: { id: 'sess-codex-ok', engine: 'codex' },
      usage: { in_tok: 120000, cached_tok: 20000, out_tok: 5000 },
      winHash: isWin,
    });
    await seedRun(stateRoot, projectCwd, 'r-codex-hit', {
      session: { id: 'sess-codex-hit', engine: 'codex' },
      usage: { in_tok: 100000, cached_tok: 40000, out_tok: 12000 },
      winHash: isWin,
    });
    await seedRun(stateRoot, projectCwd, 'r-cline-hit', {
      session: { id: 'sess-cline-hit', engine: 'cline' },
      usage: { in_tok: 70000, cached_tok: 20000, out_tok: 5500 },
      winHash: isWin,
    });

    const cliEnv = process.platform === 'win32'
      ? { ...fx.env, BRIDGE_STATE_DIR: stateRoot }
      : fx.env;
    const invoke = args => runCmd(py, ['-B', scriptPath, ...args], cliEnv);

    // Codex under 150k -> exit 0; over 150k -> exit 78 + 1-line stderr hint
    const okRes = await invoke(['check-resume', 'codex', projectCwd, 'sess-codex-ok']);
    assert.equal(okRes.code, 0, okRes.stderr);

    const codexHit = await invoke(['check-resume', 'codex', projectCwd, 'sess-codex-hit']);
    assert.equal(codexHit.code, 78);
    assert.equal(codexHit.stderr.trim().split(/\r?\n/).length, 1);
    assert.match(codexHit.stderr, /152000.*150000/);

    // Cline at 95,500 (< 100k) -> exit 78 against 95k default
    const clineHit = await invoke(['check-resume', 'cline', projectCwd, 'sess-cline-hit']);
    assert.equal(clineHit.code, 78);
    assert.equal(clineHit.stderr.trim().split(/\r?\n/).length, 1);
    assert.match(clineHit.stderr, /95500.*95000/);

    // Explicit max_tokens CLI arg overrides default
    const overrideOk = await invoke(['check-resume', 'cline', projectCwd, 'sess-cline-hit', '100000']);
    assert.equal(overrideOk.code, 0, overrideOk.stderr);

    // Missing session -> exit 0 (never crashes)
    const missingSess = await invoke(['check-resume', 'codex', projectCwd, 'unknown-sess']);
    assert.equal(missingSess.code, 0);

    // clamp-tool-tokens
    assert.equal((await invoke(['clamp-tool-tokens', '50'])).stdout.trim(), '200');
    assert.equal((await invoke(['clamp-tool-tokens', '3500'])).stdout.trim(), '3500');
    assert.equal((await invoke(['clamp-tool-tokens', '500000'])).stdout.trim(), '100000');
    assert.equal((await invoke(['clamp-tool-tokens', 'not-a-number'])).stdout.trim(), '2500');

    // Invalid subcommand -> exit 2
    const badCli = await invoke(['unknown-subcmd']);
    assert.equal(badCli.code, 2);

    // Also verify direct executable invocation for POSIX bin/bridge_budget.py
    if (!isWin && process.platform !== 'win32') {
      const direct = await runCmd(BIN_BUDGET, ['clamp-tool-tokens', '150'], fx.env);
      assert.equal(direct.code, 0);
      assert.equal(direct.stdout.trim(), '200');
    }
  });
}
