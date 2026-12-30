import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'bin');
const WIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'windows');

async function findPython() {
  for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try {
      await execFileAsync(candidate, ['--version']);
      return candidate;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 executable not found');
}

async function runPython(code, args = [], extraEnv = {}) {
  const py = await findPython();
  return execFileAsync(py, ['-B', '-c', code, ...args], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...extraEnv },
  });
}

async function safePosixTempBase() {
  const uid = process.getuid?.() ?? 0;
  const candidates = [process.env.XDG_RUNTIME_DIR, `/run/user/${uid}`, homedir(), tmpdir()].filter(Boolean);
  for (const raw of candidates) {
    try {
      const dir = await realpath(raw);
      let cur = dir;
      let ok = true;
      while (true) {
        const st = await stat(cur);
        if ((st.uid !== 0 && st.uid !== uid) || (st.mode & 0o022) !== 0) {
          ok = false;
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (ok) return dir;
    } catch {
      // try next
    }
  }
  return tmpdir();
}

async function makeTempDir(t, prefix, base = tmpdir()) {
  const dir = await realpath(await mkdtemp(join(base, prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setupPosixSandbox(t, { customXdg = false } = {}) {
  const base = await safePosixTempBase();
  const home = await makeTempDir(t, '.bridge-sec-home-', base);
  await chmod(home, 0o700);
  const localBin = join(home, '.local', 'bin');
  const proj = join(home, 'proj');
  const xdgState = customXdg ? join(home, 'custom-xdg-state') : join(home, '.local', 'state');
  const cfgRoot = join(home, '.config');
  const claudeHome = join(home, '.claude');
  const geminiHome = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc1');
  const clineHome = join(home, '.cline', 'data');

  for (const dir of [localBin, proj, cfgRoot, join(cfgRoot, 'agent-bridge', 'pools.d'), claudeHome, geminiHome, clineHome]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }
  if (customXdg) {
    await mkdir(xdgState, { recursive: true, mode: 0o700 });
    await chmod(xdgState, 0o700);
  }
  // Seed minimal auth files so native discovery sees claude1, gemini1 & cline as READY
  await writeFile(join(claudeHome, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"tok"}}\n', { mode: 0o600 });
  await writeFile(join(geminiHome, 'oauth_creds.json'), '{"access_token":"tok"}\n', { mode: 0o600 });
  await writeFile(join(clineHome, 'globalState.json'), '{"apiProvider":"deepseek"}\n', { mode: 0o600 });
  await writeFile(join(clineHome, 'secrets.json'), '{"deepSeekApiKey":"sk-test-cline"}\n', { mode: 0o600 });

  for (const name of await readdir(BIN_DIR)) {
    if (name === '__pycache__') continue;
    const dst = join(localBin, name);
    await copyFile(join(BIN_DIR, name), dst);
    await chmod(dst, 0o755);
  }

  const logFile = join(home, 'mock-cli.jsonl');
  const writeMockCli = async (name, extraLines = '') => {
    const script = [
      '#!/usr/bin/env -S python3 -B',
      'import hashlib, json, os, sys',
      'if sys.argv[1:] == ["--version"]:',
      `    print("${name} 1.0.0")`,
      '    raise SystemExit(0)',
      'stdin_data = sys.stdin.read() if not sys.stdin.isatty() else ""',
      `with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as fh:`,
      '    fh.write(json.dumps({',
      `        "cli": ${JSON.stringify(name)},`,
      '        "argv": sys.argv[1:],',
      '        "stdin_len": len(stdin_data.encode("utf-8")),',
      '        "stdin_sha": hashlib.sha256(stdin_data.encode("utf-8")).hexdigest(),',
      '        "stdin_head": stdin_data[:64],',
      '    }) + "\\n")',
      extraLines,
    ].join('\n');
    const p = join(localBin, name);
    await writeFile(p, script, { mode: 0o755 });
    await chmod(p, 0o755);
  };

  await writeMockCli('claude', 'print("mock claude ok")');
  await writeMockCli('gemini', 'print("mock gemini ok")');
  await writeMockCli('cline', [
    'import sqlite3, pathlib, time',
    'cwd_arg = sys.argv[sys.argv.index("--cwd") + 1] if "--cwd" in sys.argv else os.getcwd()',
    'db_dir = pathlib.Path(os.environ["CLINE_DATA_DIR"]) / "db"',
    'db_dir.mkdir(parents=True, exist_ok=True)',
    'with sqlite3.connect(db_dir / "sessions.db") as conn:',
    '    conn.execute("CREATE TABLE IF NOT EXISTS sessions (session_id TEXT, cwd TEXT, pid INTEGER, is_subagent INTEGER, started_at REAL)")',
    '    conn.execute("INSERT INTO sessions VALUES (?, ?, ?, 0, ?)", ("stub-sess-1", cwd_arg, os.getpid(), time.time()))',
    'print(json.dumps({"type": "run_start", "sessionId": "stub-sess-1"}), flush=True)',
    'print(json.dumps({"type": "iteration_start", "conversationId": "stub-sess-1"}), flush=True)',
    'print(json.dumps({"type": "run_result", "sessionId": "stub-sess-1", "finishReason": "completed", "text": "mock cline ok"}), flush=True)',
  ].join('\n'));

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: cfgRoot,
    XDG_STATE_HOME: xdgState,
    PATH: `${localBin}:/usr/bin:/bin`,
    PYTHONDONTWRITEBYTECODE: '1',
  };
  delete env.CLINE_BIN_OVERRIDE;
  delete env.CODEX_BIN_OVERRIDE;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.GEMINI_CLI_HOME;
  delete env.CLINE_DIR;
  delete env.CLINE_DATA_DIR;

  return { home, localBin, proj, xdgState, logFile, env };
}

// =============================================================================
// 1. Windows sandbox="read-only" -> --permission-mode plan / --approval-mode plan
// =============================================================================

test('1. Windows sandbox="read-only" adds --permission-mode plan (Claude) and --approval-mode plan (Gemini)', async t => {
  const base = await makeTempDir(t, 'win-readonly-');
  const { stdout } = await runPython(`
import json, sys, types
from pathlib import Path
from time import monotonic

sys.path.insert(0, sys.argv[1])
import claude_bridge, gemini_bridge, native_profiles, paths, process, worker_bridge

base = Path(sys.argv[2])
home = base / "home"
cwd = base / "proj"
roots = paths.roots(home=home, local=base / "local")
for d in (home / ".claude", home / ".config" / "agent-bridge" / "gemini-profiles" / "acc1", roots.state, cwd):
    d.mkdir(parents=True, exist_ok=True)
captured = {}

def make_runner(tag):
    def fake_run(cmd, cwd=None, env=None, stdin_bytes=None, timeout_s=None, max_stdout=None):
        captured[tag] = {"cmd": list(cmd), "stdin_bytes": stdin_bytes}
        return types.SimpleNamespace(returncode=0, stdout=b"ok\\n", stderr=b"", timed_out=False, truncated_stdout=False, truncated_stderr=False)
    return fake_run

orig_find = native_profiles.find_cli_command
orig_run = process.run_managed
try:
    native_profiles.find_cli_command = lambda kind, home=None, env=None: [f"C:/mock/{kind}.exe"]
    process.run_managed = make_runner("claude")
    res_c = claude_bridge.execute(roots, {"account": "acc1", "cwd": str(cwd), "sandbox": "read-only", "raw": True, "prompt": "audit"}, monotonic() + 30)
    process.run_managed = make_runner("gemini")
    res_g = gemini_bridge.execute(roots, {"account": "acc1", "cwd": str(cwd), "sandbox": "read-only", "raw": True, "prompt": "audit"}, monotonic() + 30)
finally:
    native_profiles.find_cli_command = orig_find
    process.run_managed = orig_run

print(json.dumps({"res_c": res_c["exit_code"], "res_g": res_g["exit_code"],
                  "cmd_c": captured["claude"]["cmd"], "cmd_g": captured["gemini"]["cmd"]}))
`, [WIN_DIR, base]);

  const data = JSON.parse(stdout);
  assert.equal(data.res_c, 0);
  assert.equal(data.res_g, 0);
  const cIdx = data.cmd_c.indexOf('--permission-mode');
  assert.notEqual(cIdx, -1, 'Claude read-only must pass --permission-mode');
  assert.equal(data.cmd_c[cIdx + 1], 'plan');
  const gIdx = data.cmd_g.indexOf('--approval-mode');
  assert.notEqual(gIdx, -1, 'Gemini read-only must pass --approval-mode');
  assert.equal(data.cmd_g[gIdx + 1], 'plan');
});

// =============================================================================
// 2. POSIX & Windows --worktree fails closed for Claude/Gemini & excludes in auto
// =============================================================================

test('2a. POSIX --worktree fails closed for Claude/Gemini and excludes them in --engine auto --worktree', { skip: process.platform === 'win32' }, async t => {
  const { localBin, proj, logFile, env } = await setupPosixSandbox(t);

  for (const [bin, args] of [
    ['claude-bridge', ['--worktree', '--cwd', proj, '--raw', 'hello']],
    ['gemini-bridge', ['--worktree', '--cwd', proj, '--raw', 'hello']],
    ['worker-bridge', ['--engine', 'claude', '--worktree', '--cwd', proj, '--raw', 'hello']],
    ['worker-bridge', ['--engine', 'gemini', '--worktree', '--cwd', proj, '--raw', 'hello']],
  ]) {
    await assert.rejects(
      execFileAsync(join(localBin, bin), args, { env }),
      err => err.code === 1 && /--worktree is not supported/i.test(err.stderr),
      `${bin} ${args.join(' ')} must fail closed with --worktree`,
    );
  }

  // Remove cline binary so only claude1 and gemini1 exist as READY; --engine auto --worktree must exclude both and exit 75
  await rm(join(localBin, 'cline'));
  await assert.rejects(
    execFileAsync(join(localBin, 'worker-bridge'), ['--engine', 'auto', '--worktree', '--cwd', proj, '--raw', 'hello'], { env }),
    err => err.code === 75,
    'worker-bridge --engine auto --worktree must exclude Claude/Gemini and fail 75 when no other engine is ready',
  );
  await assert.rejects(stat(logFile), { code: 'ENOENT' }, 'neither claude nor gemini should have been invoked');
});

test('2b. Windows --worktree fails closed for Claude/Gemini and excludes them in --engine auto --worktree', async t => {
  const base = await makeTempDir(t, 'win-worktree-');
  const { stdout } = await runPython(`
import json, sys, types
from pathlib import Path
from time import monotonic

sys.path.insert(0, sys.argv[1])
import claude_bridge, gemini_bridge, paths, worker_bridge

base = Path(sys.argv[2])
cwd = base / "proj"
cwd.mkdir(parents=True, exist_ok=True)
roots = paths.roots(home=base / "home", local=base / "local")

res_c = claude_bridge.execute(roots, {"worktree": True, "cwd": str(cwd), "prompt": "hi"}, monotonic() + 10)
res_g = gemini_bridge.execute(roots, {"worktree": True, "cwd": str(cwd), "prompt": "hi"}, monotonic() + 10)
rc_c = claude_bridge.main(["--worktree", "--cwd", str(cwd), "hi"])
rc_g = gemini_bridge.main(["--worktree", "--cwd", str(cwd), "hi"])

wb_err = {}
for eng in ("claude", "claude1", "gemini", "gemini1"):
    try:
        worker_bridge._options({"engine": eng, "worktree": True, "cwd": cwd})
    except ValueError as exc:
        wb_err[eng] = str(exc)

# Verify _rank excludes claude/gemini when worktree=True in auto mode
snap = {"rows": [
    {"id": "claude1", "pool": "claude", "engine": "claude", "status": "READY", "capacity": 1, "model": "claude-sonnet-4-6"},
    {"id": "gemini1", "pool": "gemini", "engine": "gemini", "status": "READY", "capacity": 1, "model": "gemini-2.5-pro"},
]}
table = {"entries": [
    {"id": "claude1", "pool": "claude", "engine": "claude", "model": "claude-sonnet-4-6", "caps": {"file_edit": True}},
    {"id": "gemini1", "pool": "gemini", "engine": "gemini", "model": "gemini-2.5-pro", "caps": {"file_edit": True}},
], "routes": {"code": [
    {"id": "claude1", "pool": "claude", "engine": "claude", "model": "claude-sonnet-4-6", "caps": {"file_edit": True}},
    {"id": "gemini1", "pool": "gemini", "engine": "gemini", "model": "gemini-2.5-pro", "caps": {"file_edit": True}},
]}}
opts = worker_bridge._options({"engine": "auto", "worktree": True, "cwd": cwd, "role": "code"})
rank_err = None
try:
    ranked, waiting = worker_bridge._rank(snap, table, opts, None, set(), roots)
except ValueError as exc:
    ranked, waiting, rank_err = [], False, str(exc)

print(json.dumps({
    "res_c": res_c["reason"], "res_g": res_g["reason"],
    "rc_c": rc_c, "rc_g": rc_g, "wb_err": wb_err,
    "ranked": ranked, "waiting": waiting, "rank_err": rank_err,
}))
`, [WIN_DIR, base]);

  const data = JSON.parse(stdout);
  assert.equal(data.res_c, 'WORKTREE_UNSUPPORTED');
  assert.equal(data.res_g, 'WORKTREE_UNSUPPORTED');
  assert.equal(data.rc_c, 1);
  assert.equal(data.rc_g, 1);
  assert.deepEqual(data.wb_err, {
    claude: 'WORKTREE_UNSUPPORTED',
    claude1: 'WORKTREE_UNSUPPORTED',
    gemini: 'WORKTREE_UNSUPPORTED',
    gemini1: 'WORKTREE_UNSUPPORTED',
  });
  assert.deepEqual(data.ranked, []);
  assert.equal(data.waiting, false);
});

// =============================================================================
// 3. Leading-dash prompts & large prompts (>140KB POSIX, >40KB Win)
// =============================================================================

test('3a. POSIX leading-dash and >140KB prompts do not inject flags or exceed argv limit', { skip: process.platform === 'win32' }, async t => {
  const { localBin, proj, logFile, env } = await setupPosixSandbox(t);
  const largePrompt = 'A'.repeat(145 * 1024);
  const largeFile = join(proj, 'large-prompt.txt');
  await writeFile(largeFile, largePrompt, 'utf8');

  // Claude: leading-dash via --file (placed after --) and large >140KB via stdin
  const dashFile = join(proj, 'dash-prompt.txt');
  await writeFile(dashFile, '--dangerously-skip-permissions', 'utf8');
  await execFileAsync(join(localBin, 'claude-bridge'), ['--cwd', proj, '--raw', '--file', dashFile], { env });
  await execFileAsync(join(localBin, 'claude-bridge'), ['--cwd', proj, '--raw', '--file', largeFile], { env });

  // Gemini: leading-dash via stdin (-p "") and large >140KB via stdin (-p "")
  const lotFile = join(proj, 'lot-prompt.txt');
  await writeFile(lotFile, '---LOT---\nhello', 'utf8');
  await execFileAsync(join(localBin, 'gemini-bridge'), ['--cwd', proj, '--raw', '--file', lotFile], { env });
  await execFileAsync(join(localBin, 'gemini-bridge'), ['--cwd', proj, '--raw', '--file', largeFile], { env });

  // Cline: leading-dash placed after -- and large >140KB via stdin
  await execFileAsync(join(localBin, 'cline-bridge'), ['--cwd', proj, '--raw', '--file', dashFile], { env });
  await execFileAsync(join(localBin, 'cline-bridge'), ['--cwd', proj, '--raw', '--file', largeFile], { env });

  const calls = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 6);

  // 1. claude dash prompt: after '--'
  const claudeDash = calls[0];
  assert.equal(claudeDash.cli, 'claude');
  const sepIdx = claudeDash.argv.indexOf('--');
  assert.notEqual(sepIdx, -1, 'claude-bridge must separate positional prompt with --');
  assert.equal(claudeDash.argv[sepIdx + 1], '--dangerously-skip-permissions');

  // 2. claude large prompt: sent over stdin, NOT in argv
  const claudeLarge = calls[1];
  assert.equal(claudeLarge.cli, 'claude');
  assert.equal(claudeLarge.stdin_len, largePrompt.length);
  assert.ok(claudeLarge.argv.join(' ').length < 2048, 'large prompt must not be in claude argv');

  // 3. gemini dash prompt: sent over stdin with -p ""
  const geminiDash = calls[2];
  assert.equal(geminiDash.cli, 'gemini');
  assert.equal(geminiDash.argv[geminiDash.argv.indexOf('-p') + 1], '');
  assert.equal(geminiDash.stdin_head, '---LOT---\nhello');
  assert.equal(geminiDash.argv.includes('---LOT---\nhello'), false);

  // 4. gemini large prompt: sent over stdin with -p ""
  const geminiLarge = calls[3];
  assert.equal(geminiLarge.cli, 'gemini');
  assert.equal(geminiLarge.argv[geminiLarge.argv.indexOf('-p') + 1], '');
  assert.equal(geminiLarge.stdin_len, largePrompt.length);
  assert.ok(geminiLarge.argv.join(' ').length < 2048, 'large prompt must not be in gemini argv');

  // 5. cline dash prompt: after '--'
  const clineDash = calls[4];
  assert.equal(clineDash.cli, 'cline');
  const clineSep = clineDash.argv.indexOf('--');
  assert.notEqual(clineSep, -1, 'cline-bridge must separate positional prompt with --');
  assert.equal(clineDash.argv[clineSep + 1], '--dangerously-skip-permissions');

  // 6. cline large prompt: sent over stdin, NOT in argv
  const clineLarge = calls[5];
  assert.equal(clineLarge.cli, 'cline');
  assert.equal(clineLarge.stdin_len, largePrompt.length);
  assert.ok(clineLarge.argv.join(' ').length < 2048, 'large prompt must not be in cline argv');
});

test('3b. Windows leading-dash and >40KB prompts route via stdin without injecting flags into argv', async t => {
  const base = await makeTempDir(t, 'win-prompt-safe-');
  const { stdout } = await runPython(`
import json, sys, types
from pathlib import Path
from time import monotonic

sys.path.insert(0, sys.argv[1])
import claude_bridge, gemini_bridge, native_profiles, paths, process

base = Path(sys.argv[2])
home = base / "home"
cwd = base / "proj"
roots = paths.roots(home=home, local=base / "local")
for d in (home / ".claude", home / ".config" / "agent-bridge" / "gemini-profiles" / "acc1", roots.state, cwd):
    d.mkdir(parents=True, exist_ok=True)

recorded = []
def fake_run(cmd, cwd=None, env=None, stdin_bytes=None, timeout_s=None, max_stdout=None):
    recorded.append({"cmd": list(cmd), "stdin_len": len(stdin_bytes) if stdin_bytes is not None else 0,
                     "stdin_head": (stdin_bytes or b"")[:40].decode("utf-8", "replace")})
    return types.SimpleNamespace(returncode=0, stdout=b"ok\\n", stderr=b"", timed_out=False, truncated_stdout=False, truncated_stderr=False)

orig_find, orig_run = native_profiles.find_cli_command, process.run_managed
try:
    native_profiles.find_cli_command = lambda kind, home=None, env=None: [f"C:/mock/{kind}.exe"]
    process.run_managed = fake_run
    large = "X" * (45 * 1024)
    for mod in (claude_bridge, gemini_bridge):
        for prompt in ("--dangerously-skip-permissions", "---LOT---\\nbody", large):
            res = mod.execute(roots, {"account": "acc1", "cwd": str(cwd), "raw": True, "prompt": prompt}, monotonic() + 30)
            assert res["exit_code"] == 0
finally:
    native_profiles.find_cli_command, process.run_managed = orig_find, orig_run

print(json.dumps(recorded))
`, [WIN_DIR, base]);

  const calls = JSON.parse(stdout);
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.equal(call.cmd.includes('--dangerously-skip-permissions'), false, 'leading-dash prompt must never enter argv');
    assert.equal(call.cmd.some(a => a.startsWith('---LOT---')), false, '---LOT--- prompt must never enter argv');
    assert.ok(call.cmd.join(' ').length < 2048, 'large prompt must never enter argv');
    assert.ok(call.stdin_len > 0, 'leading-dash and >40KB prompts must be delivered via stdin_bytes');
  }
  assert.equal(calls[2].stdin_len, 45 * 1024);
  assert.equal(calls[5].stdin_len, 45 * 1024);
});

// =============================================================================
// 4. Windows fail-fast 75 on cooldown / capacity=0, codex failover, interactive --login
// =============================================================================

test('4. Windows all-cooldown/capacity=0 fails fast (75, <2s), codex_bridge cooldown + failover to codex2, interactive --login', async t => {
  const base = await makeTempDir(t, 'win-runtime-');
  const start = Date.now();
  const { stdout } = await runPython(`
import json, subprocess, sys, types
from pathlib import Path
from time import monotonic

sys.path.insert(0, sys.argv[1])
import bridge_slots, bridge_state, claude_bridge, codex_bridge, gemini_bridge, native_profiles, paths, process, winfs

base = Path(sys.argv[2])
home = base / "home"
cwd = base / "proj"
roots = paths.roots(home=home, local=base / "local")
state = roots.state
for d in (home / ".codex", home / ".codex-acc2", home / ".claude", home / ".config" / "agent-bridge" / "gemini-profiles" / "acc1",
          roots.base, roots.state, roots.config / "pools.d", cwd):
    d.mkdir(parents=True, exist_ok=True)

# 4a. All-cooldown fails fast with SlotUnavailableError(COOLDOWN, 75) even with 30s deadline
t0 = monotonic()
bridge_slots.cooldown(roots, "codex1", 600, monotonic() + 30)
cd_err = None
try:
    with bridge_slots.acquire(roots, [{"id": "codex1", "pool": "codex", "capacity": 2}], monotonic() + 30):
        pass
except bridge_slots.SlotUnavailableError as exc:
    cd_err = (exc.reason, exc.exit_code, round(monotonic() - t0, 3))

# 4b. capacity=0 fails fast with SlotUnavailableError(UNAVAILABLE, 75)
t1 = monotonic()
cap_err = None
try:
    with bridge_slots.acquire(roots, [{"id": "zero-cap-pool", "pool": "zero-cap-pool", "capacity": 0}], monotonic() + 30):
        pass
except bridge_slots.SlotUnavailableError as exc:
    cap_err = (exc.reason, exc.exit_code, round(monotonic() - t1, 3))

# 4c. codex_bridge.execute records cooldown for codex1 on QUOTA_EXHAUSTED & leaves codex2 ready for failover
bridge_slots.reset(roots, "codex1", monotonic() + 10)
orig_run_codex = codex_bridge.run_codex
try:
    def fake_quota(*a, **kw):
        return dict(status="done", exit_code=75, cli_rc=1, reason="QUOTA_EXHAUSTED",
                    engine="codex", run_cwd=str(cwd), effects="none", safe_retry=True,
                    usage={}, output="", stderr="usage limit reached", session=None)
    codex_bridge.run_codex = fake_quota
    attempt_dir = state / "attempt1"
    attempt_dir.mkdir(parents=True, exist_ok=True)
    ctx = types.SimpleNamespace(
        roots=roots,
        options={"cwd": cwd, "account": "acc1", "role": "code", "raw": True},
        prompt="fix bug",
        pool={"id": "codex1", "pool": "codex", "model": "gpt-6.2-sol"},
        account="acc1",
        attempt=attempt_dir,
        deadline=monotonic() + 30,
    )
    exec_res = codex_bridge.execute(ctx)
finally:
    codex_bridge.run_codex = orig_run_codex

rows_after = {r["id"]: r for r in bridge_slots.status_rows(roots, monotonic() + 10)}
# Verify acquiring with [codex1, codex2] now skips cooling codex1 and succeeds on codex2
with bridge_slots.acquire(roots, [
    {"id": "codex1", "pool": "codex", "capacity": 2},
    {"id": "codex2", "pool": "codex", "capacity": 2},
], monotonic() + 30) as lease:
    failover_ok = lease.pool == "codex"
# And acquiring codex1 alone still fails fast with COOLDOWN/75
codex1_still_cooling = False
try:
    with bridge_slots.acquire(roots, [{"id": "codex1", "pool": "codex", "capacity": 2}], monotonic() + 30):
        pass
except bridge_slots.SlotUnavailableError as exc:
    codex1_still_cooling = (exc.reason == "COOLDOWN" and exc.exit_code == 75)

# 4d. --login uses interactive subprocess.run (NOT process.run_managed) for claude, gemini, and codex
login_calls = []
managed_called = []
orig_sub_run = subprocess.run
orig_managed = process.run_managed
orig_roots = paths.roots
orig_find = native_profiles.find_cli_command
orig_cli = codex_bridge._cli
try:
    subprocess.run = lambda cmd, **kw: (login_calls.append(list(cmd)), types.SimpleNamespace(returncode=0))[1]
    process.run_managed = lambda *a, **kw: (managed_called.append(a), None)[1]
    paths.roots = lambda: roots
    native_profiles.find_cli_command = lambda kind, home=None, env=None: [f"C:/mock/{kind}.exe"]
    codex_bridge._cli = lambda home: ["C:/mock/codex.exe"]
    rc_cl = claude_bridge.main(["--login", "acc1"])
    rc_gm = gemini_bridge.main(["--login", "acc1"])
    rc_cx = codex_bridge.login(roots, "acc1", monotonic() + 30)
finally:
    subprocess.run = orig_sub_run
    process.run_managed = orig_managed
    paths.roots = orig_roots
    native_profiles.find_cli_command = orig_find
    codex_bridge._cli = orig_cli

print(json.dumps({
    "cd_err": cd_err, "cap_err": cap_err,
    "exec_res": {"exit_code": exec_res["exit_code"], "reason": exec_res["reason"], "safe_retry": exec_res["safe_retry"]},
    "codex1_status": rows_after.get("codex1", {}).get("status"),
    "codex1_cd_sec": rows_after.get("codex1", {}).get("cooldown_remaining_seconds", 0),
    "failover_ok": failover_ok,
    "codex1_still_cooling": codex1_still_cooling,
    "login_rcs": [rc_cl, rc_gm, rc_cx],
    "login_calls": login_calls,
    "managed_called": len(managed_called),
}))
`, [WIN_DIR, base]);

  const elapsedMs = Date.now() - start;
  const data = JSON.parse(stdout);
  assert.ok(elapsedMs < 5000, `Windows runtime checks should finish quickly (took ${elapsedMs}ms)`);
  assert.equal(data.cd_err[0], 'COOLDOWN');
  assert.equal(data.cd_err[1], 75);
  assert.ok(data.cd_err[2] < 2.0, `all-cooldown must fail fast (<2s), took ${data.cd_err[2]}s`);
  assert.equal(data.cap_err[0], 'UNAVAILABLE');
  assert.equal(data.cap_err[1], 75);
  assert.ok(data.cap_err[2] < 2.0, `capacity=0 must fail fast (<2s), took ${data.cap_err[2]}s`);
  assert.deepEqual(data.exec_res, { exit_code: 75, reason: 'QUOTA_EXHAUSTED', safe_retry: true });
  assert.equal(data.codex1_status, 'COOLDOWN');
  assert.ok(data.codex1_cd_sec > 0);
  assert.equal(data.failover_ok, true);
  assert.equal(data.codex1_still_cooling, true);
  assert.deepEqual(data.login_rcs, [0, 0, 0]);
  assert.equal(data.login_calls.length, 3);
  assert.equal(data.managed_called, 0, '--login must use interactive subprocess.run, never process.run_managed');
});

// =============================================================================
// 5. POSIX cline-bridge --timeout 0, custom XDG_STATE_HOME --reset-cooldown cline, stray file in slot dir
// =============================================================================

test('5. POSIX cline-bridge --timeout 0 omits --timeout 1; --reset-cooldown cline respects XDG_STATE_HOME; stray slot file does not crash status_rows()', { skip: process.platform === 'win32' }, async t => {
  const { localBin, proj, xdgState, logFile, env } = await setupPosixSandbox(t, { customXdg: true });

  // 5a. cline-bridge --timeout 0 must NOT pass --timeout 1
  await execFileAsync(join(localBin, 'cline-bridge'), ['--cwd', proj, '--timeout', '0', '--raw', 'hello'], { env });
  const calls = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].argv.includes('--timeout'), false, 'cline-bridge --timeout 0 must not pass --timeout 1');

  // 5b. worker-bridge --reset-cooldown cline clears cooldown under custom XDG_STATE_HOME
  const cdDir = join(xdgState, 'agent-bridge', 'cooldowns');
  await mkdir(cdDir, { recursive: true, mode: 0o700 });
  const clineUntil = join(cdDir, 'cline.until');
  await writeFile(clineUntil, `${Math.floor(Date.now() / 1000) + 1800}\n`, { mode: 0o600 });
  await execFileAsync(join(localBin, 'worker-bridge'), ['--reset-cooldown', 'cline'], { env });
  await assert.rejects(stat(clineUntil), { code: 'ENOENT' }, 'cline.until under custom XDG_STATE_HOME must be cleared');

  // 5c. Stray file & subdir in bridge_slots.py slot dir must not crash status_rows()
  const straySlot = join(xdgState, 'agent-bridge', 'slots', 'cline', '0');
  await mkdir(join(straySlot, 'nested'), { recursive: true, mode: 0o700 });
  await writeFile(join(straySlot, 'stray.txt'), 'leftover', { mode: 0o600 });
  await writeFile(join(straySlot, 'nested', 'junk.txt'), 'junk', { mode: 0o600 });

  const { stdout } = await runPython(`
import json, sys
sys.path.insert(0, sys.argv[1])
import bridge_slots
rows = bridge_slots.status_rows()
print(json.dumps({"count": len(rows), "has_cline": any(r["id"] == "cline" for r in rows)}))
`, [localBin], env);

  const slotData = JSON.parse(stdout);
  assert.ok(slotData.count > 0);
  assert.equal(slotData.has_cline, true);
  await assert.rejects(stat(straySlot), { code: 'ENOENT' }, 'abandoned slot dir with stray files must be cleanly reaped');
});
