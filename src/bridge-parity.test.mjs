import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'bin');
const WIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'windows');

const POSIX_SCRIPTS = ['codex-bridge', 'cline-bridge', 'worker-bridge'];
const PY_FILES = [
  join(BIN_DIR, 'bridge_state.py'),
  join(BIN_DIR, 'bridge_platform.py'),
  join(WIN_DIR, 'bridge_events.py'),
  join(WIN_DIR, 'codex_bridge.py'),
  join(WIN_DIR, 'cline_bridge.py'),
  join(WIN_DIR, 'worker_bridge.py'),
  join(WIN_DIR, 'rule.py'),
];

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

async function setupIsolatedPosixHome(t, { withBin = true, safeAncestors = false } = {}) {
  const base = safeAncestors ? await safePosixTempBase() : tmpdir();
  const home = await makeTempDir(t, '.bridge-parity-home-', base);
  const localBin = join(home, '.local', 'bin');
  const proj = join(home, 'proj');
  await mkdir(localBin, { recursive: true });
  await mkdir(proj, { recursive: true });
  if (withBin) {
    const entries = await readdir(BIN_DIR);
    for (const name of entries) {
      if (name === '__pycache__') continue;
      const src = join(BIN_DIR, name);
      const dst = join(localBin, name);
      await copyFile(src, dst);
      await chmod(dst, 0o755);
    }
  }
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PYTHONDONTWRITEBYTECODE: '1',
  };
  return { home, localBin, proj, env };
}

test('POSIX bridges pass bash -n syntax check', { skip: process.platform === 'win32' }, async () => {
  for (const name of POSIX_SCRIPTS) {
    await execFileAsync('bash', ['-n', join(BIN_DIR, name)]);
  }
});

test('all modified Python bridge modules pass py_compile', async t => {
  const pycDir = await makeTempDir(t, 'bridge-parity-pyc-');
  const script = [
    'import os, py_compile, sys',
    'out = sys.argv[1]',
    'for idx, src in enumerate(sys.argv[2:]):',
    '    py_compile.compile(src, cfile=os.path.join(out, f"{idx}.pyc"), doraise=True)',
  ].join('\n');
  await runPython(script, [pycDir, ...PY_FILES]);
});

test('bridge_state.py parent_pid works without /proc via ps fallback', { skip: process.platform === 'win32' }, async () => {
  const script = [
    'import json, os, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_state',
    'expected = os.getppid()',
    'via_default = bridge_state.parent_pid(os.getpid())',
    'via_fallback = bridge_state.parent_pid(os.getpid(), proc_root=Path("/nonexistent/proc"))',
    'err_ok = False',
    'for bad in (999999999, 0, -1, True):',
    '    try:',
    '        bridge_state.parent_pid(bad, proc_root=Path("/nonexistent/proc"))',
    '        err_ok = False',
    '        break',
    '    except ValueError:',
    '        err_ok = True',
    'print(json.dumps({"expected": expected, "default": via_default, "fallback": via_fallback, "err_ok": err_ok}))',
  ].join('\n');
  const { stdout } = await runPython(script, [BIN_DIR]);
  const res = JSON.parse(stdout);
  assert.equal(res.default, res.expected);
  assert.equal(res.fallback, res.expected);
  assert.equal(res.err_ok, true);
});

test('POSIX bridges discover host OS/arch Codex binary, reject foreign arches, and expose --max-tool-tokens & --raw', { skip: process.platform === 'win32' }, async t => {
  const { localBin, env } = await setupIsolatedPosixHome(t);
  const codexHelp = await execFileAsync(join(localBin, 'codex-bridge'), ['--help'], { env });
  assert.match(codexHelp.stdout, /--max-tool-tokens/);
  assert.match(codexHelp.stdout, /--raw/);

  const clineHelp = await execFileAsync(join(localBin, 'cline-bridge'), ['--help'], { env });
  assert.match(clineHelp.stdout, /--max-tool-tokens/);
  assert.match(clineHelp.stdout, /--raw/);

  const hostArch = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64')
    : (process.arch === 'arm64' ? 'linux-arm64' : 'linux-x86_64');
  const foreignArch = hostArch === 'darwin-arm64' ? 'linux-x86_64' : 'darwin-arm64';

  // Host OS+arch binary is discovered
  const matchHome = await makeTempDir(t, `bridge-arch-${hostArch}-`);
  const matchBin = join(matchHome, '.vscode', 'extensions', 'openai.chatgpt-1.0.0', 'bin', hostArch, 'codex');
  await mkdir(dirname(matchBin), { recursive: true });
  await writeFile(matchBin, '#!/bin/sh\nexit 0\n');
  await chmod(matchBin, 0o755);
  const matchOut = await execFileAsync(join(localBin, 'codex-bridge'), ['--status'], {
    env: { ...env, HOME: matchHome, PATH: '/usr/bin:/bin', CODEX_BIN_OVERRIDE: '' },
  });
  assert.ok(matchOut.stdout.includes(matchBin), `expected ${hostArch} codex binary to be discovered, got: ${matchOut.stdout}`);

  // Foreign OS+arch binary MUST NOT be picked on the current host
  const foreignHome = await makeTempDir(t, `bridge-arch-${foreignArch}-`);
  const foreignBin = join(foreignHome, '.vscode', 'extensions', 'openai.chatgpt-1.0.0', 'bin', foreignArch, 'codex');
  await mkdir(dirname(foreignBin), { recursive: true });
  await writeFile(foreignBin, '#!/bin/sh\nexit 0\n');
  await chmod(foreignBin, 0o755);
  const foreignOut = await execFileAsync(join(localBin, 'codex-bridge'), ['--status'], {
    env: { ...env, HOME: foreignHome, PATH: '/usr/bin:/bin', CODEX_BIN_OVERRIDE: '' },
  });
  assert.equal(foreignOut.stdout.includes(foreignBin), false, `foreign ${foreignArch} binary must not be picked on ${hostArch}`);
  assert.match(foreignOut.stdout, /Codex binary: UNAVAILABLE/);

  // Python unit tests for bridge_platform.find_codex_cli across all 4 OS/arch pairs + PATH/Homebrew preference
  const pyHome = await makeTempDir(t, 'bridge-find-codex-unit-');
  const findScript = [
    'import json, os, platform, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_platform as bp',
    'root = Path(sys.argv[2])',
    'ext_base = root / "ext_home"',
    'arches = ("darwin-arm64", "darwin-x64", "linux-arm64", "linux-x86_64")',
    'for arch in arches:',
    '    for ver in ("1.2.0", "1.10.0"):',
    '        p = ext_base / ".vscode" / "extensions" / f"openai.chatgpt-{ver}" / "bin" / arch / "codex"',
    '        p.parent.mkdir(parents=True, exist_ok=True)',
    '        p.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")',
    '        p.chmod(0o755)',
    'orig_plat, orig_mach, orig_aug = sys.platform, platform.machine, bp._aug_path',
    'orig_env = dict(os.environ)',
    'try:',
    '    os.environ.pop("CODEX_BIN_OVERRIDE", None)',
    '    os.environ["PATH"] = ""',
    '    bp._aug_path = lambda h, local_first=False: str((Path(h) / ".local" / "bin"))',
    '    matrix = [',
    '        ("darwin", "arm64", "darwin-arm64"),',
    '        ("darwin", "x86_64", "darwin-x64"),',
    '        ("linux", "aarch64", "linux-arm64"),',
    '        ("linux", "x86_64", "linux-x86_64"),',
    '    ]',
    '    for plat, mach, expected_arch in matrix:',
    '        sys.platform = plat',
    '        platform.machine = (lambda m: (lambda: m))(mach)',
    '        found = bp.find_codex_cli(ext_base)',
    '        expected_path = str(ext_base / ".vscode" / "extensions" / "openai.chatgpt-1.10.0" / "bin" / expected_arch / "codex")',
    '        assert found == expected_path, (plat, mach, found, expected_path)',
    '    # Verify foreign-only directory yields None',
    '    only_darwin = root / "only_darwin"',
    '    p_d = only_darwin / ".vscode" / "extensions" / "openai.chatgpt-2.0.0" / "bin" / "darwin-arm64" / "codex"',
    '    p_d.parent.mkdir(parents=True, exist_ok=True)',
    '    p_d.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")',
    '    p_d.chmod(0o755)',
    '    sys.platform = "linux"',
    '    platform.machine = lambda: "x86_64"',
    '    assert bp.find_codex_cli(only_darwin) is None',
    '    # Verify real _aug_path includes PATH before ~/.local/bin, /opt/homebrew/bin, /usr/local/bin',
    '    bp._aug_path = orig_aug',
    '    brew_bin = root / "homebrew" / "bin"',
    '    brew_bin.mkdir(parents=True, exist_ok=True)',
    '    brew_codex = brew_bin / "codex"',
    '    brew_codex.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")',
    '    brew_codex.chmod(0o755)',
    '    os.environ["PATH"] = str(brew_bin)',
    '    aug_parts = bp._aug_path(ext_base, local_first=False).split(os.pathsep)',
    '    assert aug_parts[0] == str(brew_bin)',
    '    assert "/opt/homebrew/bin" in aug_parts and "/usr/local/bin" in aug_parts',
    '    assert bp.find_codex_cli(ext_base) == str(brew_codex), "PATH/Homebrew must take precedence over extension globs"',
    'finally:',
    '    sys.platform = orig_plat',
    '    platform.machine = orig_mach',
    '    bp._aug_path = orig_aug',
    '    os.environ.clear()',
    '    os.environ.update(orig_env)',
    'print("OK")',
  ].join('\n');
  const findOut = await runPython(findScript, [BIN_DIR, pyHome], env);
  assert.equal(findOut.stdout.trim(), 'OK');

  const localHome = await makeTempDir(t, 'bridge-local-codex-');
  const fallbackCodex = join(localHome, '.local', 'bin', 'codex');
  await mkdir(join(localHome, '.local', 'bin'), { recursive: true });
  await writeFile(fallbackCodex, '#!/bin/sh\nexit 0\n');
  await chmod(fallbackCodex, 0o755);
  const localOut = await execFileAsync(join(localBin, 'codex-bridge'), ['--status'], {
    env: { ...env, HOME: localHome, PATH: '/usr/bin:/bin', CODEX_BIN_OVERRIDE: '' },
  });
  assert.ok(localOut.stdout.includes(fallbackCodex), `expected fallback ~/.local/bin/codex, got: ${localOut.stdout}`);

  await assert.rejects(
    execFileAsync(join(localBin, 'cline-bridge'), ['--max-tool-tokens', '0', 'hi'], { env }),
    err => err.code === 1 && /Invalid --max-tool-tokens/i.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(join(localBin, 'codex-bridge'), ['--max-tool-tokens', 'abc', 'hi'], { env }),
    err => err.code === 1 && /Invalid --max-tool-tokens/i.test(err.stderr),
  );
});

test('POSIX codex-bridge and cline-bridge enforce session binding before exit 78 circuit breaker on over-budget resume', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, proj, env } = await setupIsolatedPosixHome(t);
  const seedScript = [
    'import hashlib, json, os, sys',
    'from pathlib import Path',
    'home, proj = Path(sys.argv[1]), os.path.realpath(sys.argv[2])',
    'h = hashlib.sha256(os.fsencode(proj)).hexdigest()',
    'project_dir = home / ".local/state/agent-bridge/projects" / h',
    'for eng, acc, sid, tok, bind in (',
    '    ("codex", "acc1", "sess-codex-big", 160000, True),',
    '    ("cline", "default", "sess-cline-big", 96000, True),',
    '    ("codex", "acc1", "sess-codex-unbound", 160000, False),',
    '    ("cline", "default", "sess-cline-unbound", 96000, False),',
    '):',
    '    run = project_dir / "runs" / f"run-{sid}"',
    '    run.mkdir(parents=True, exist_ok=True)',
    '    binding = {"id": sid, "engine": eng, "account": acc, "run": run.name}',
    '    (run / "session.json").write_text(json.dumps(binding))',
    '    (run / "result.json").write_text(json.dumps({"engine": eng, "cwd": proj}))',
    '    (run / "usage.json").write_text(json.dumps({"in_tok": tok, "cached_tok": 0, "out_tok": 0}))',
    '    if bind:',
    '        sdir = project_dir / "sessions" / hashlib.sha256(os.fsencode(sid)).hexdigest()',
    '        sdir.mkdir(parents=True, exist_ok=True)',
    '        (sdir / "session.json").write_text(json.dumps(binding))',
  ].join('\n');
  await runPython(seedScript, [home, proj], env);

  // Bound over-budget sessions -> exit 78 circuit breaker
  for (const [bridge, sid] of [['codex-bridge', 'sess-codex-big'], ['cline-bridge', 'sess-cline-big']]) {
    await assert.rejects(
      execFileAsync(join(localBin, bridge), ['--cwd', proj, '--resume', sid, 'continue'], { env }),
      err => err.code === 78 && /budget exceeded/i.test(err.stderr),
    );
  }

  // Unbound over-budget sessions MUST fail binding validation BEFORE exit 78
  for (const [bridge, sid] of [['codex-bridge', 'sess-codex-unbound'], ['cline-bridge', 'sess-cline-unbound']]) {
    await assert.rejects(
      execFileAsync(join(localBin, bridge), ['--cwd', proj, '--resume', sid, 'continue'], { env }),
      err => err.code !== 78 && err.code === 1 && /no binding/i.test(err.stderr),
    );
  }

  // Wrong-account over-budget Codex resume MUST fail binding validation BEFORE exit 78
  await assert.rejects(
    execFileAsync(join(localBin, 'codex-bridge'), ['--cwd', proj, '--account', 'acc2', '--resume', 'sess-codex-big', 'continue'], { env }),
    err => err.code !== 78 && err.code === 1 && /does not match binding/i.test(err.stderr),
  );

  // Wrong-engine over-budget Cline resume MUST fail binding validation BEFORE exit 78
  await assert.rejects(
    execFileAsync(join(localBin, 'cline-bridge'), ['--cwd', proj, '--resume', 'sess-codex-big', 'continue'], { env }),
    err => err.code !== 78 && err.code === 1 && /does not match binding/i.test(err.stderr),
  );

  // Wrong-profile over-budget Cline resume MUST fail before exit 78
  await assert.rejects(
    execFileAsync(join(localBin, 'cline-bridge'), ['--cwd', proj, '--profile', 'cline2', '--resume', 'sess-cline-big', 'continue'], { env }),
    err => err.code !== 78 && /Profile isolation/i.test(err.stderr),
  );
});

test('POSIX worker-bridge supports --status --capabilities, forwards --max-tool-tokens/--raw, and propagates exit 78 without cooldown or failover', { skip: process.platform !== 'linux' }, async t => {
  const { home, localBin, proj, env } = await setupIsolatedPosixHome(t, { safeAncestors: true });

  const statusOut = await execFileAsync(join(localBin, 'worker-bridge'), ['--status', '--capabilities'], { env });
  assert.match(statusOut.stderr, /Capabilities:/);
  const revStatusOut = await execFileAsync(join(localBin, 'worker-bridge'), ['--capabilities', '--status'], { env });
  assert.match(revStatusOut.stderr, /Capabilities:/);
  const capsOnlyOut = await execFileAsync(join(localBin, 'worker-bridge'), ['--capabilities'], { env });
  assert.ok(Array.isArray(JSON.parse(capsOnlyOut.stdout).entries));

  const fakeCodex = join(localBin, 'codex');
  await writeFile(fakeCodex, '#!/bin/sh\necho "codex 1.0.0"\n');
  await chmod(fakeCodex, 0o755);

  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true, mode: 0o700 });
  await chmod(join(home, '.config'), 0o700);
  await chmod(join(home, '.config', 'agent-bridge'), 0o700);
  await chmod(poolsDir, 0o700);
  const clinePool = join(poolsDir, 'cline.json');
  await writeFile(clinePool, JSON.stringify({
    version: 1, id: 'cline', name: 'Cline', engine: 'cline', provider: 'cline',
    model: 'claude-sonnet-4', base_url: null, key_env: null, max_parallel: 2, enabled: true,
  }) + '\n');
  await chmod(clinePool, 0o600);

  for (const acc of ['.codex', '.codex-acc2']) {
    const accDir = join(home, acc);
    await mkdir(accDir, { recursive: true, mode: 0o700 });
    await chmod(accDir, 0o700);
    const authPath = join(accDir, 'auth.json');
    await writeFile(authPath, '{"token":"ok"}\n');
    await chmod(authPath, 0o600);
  }
  const clineData = join(home, '.cline', 'data');
  await mkdir(clineData, { recursive: true, mode: 0o700 });
  await chmod(join(home, '.cline'), 0o700);
  await chmod(clineData, 0o700);
  for (const f of ['globalState.json', 'secrets.json']) {
    const p = join(clineData, f);
    await writeFile(p, '{}\n');
    await chmod(p, 0o600);
  }
  const callsFile = join(home, 'codex-calls.log');
  const stubCodex = [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${callsFile}"`,
    'exit 78',
    '',
  ].join('\n');
  await writeFile(join(localBin, 'codex-bridge'), stubCodex);
  await chmod(join(localBin, 'codex-bridge'), 0o755);

  await assert.rejects(
    execFileAsync(join(localBin, 'worker-bridge'), [
      '--engine', 'codex', '--cwd', proj, '--raw', '--max-tool-tokens', '1800', 'hello',
    ], { env: { ...env, PATH: '/usr/bin:/bin', CODEX_BIN_OVERRIDE: '' } }),
    err => err.code === 78,
  );

  const calls = (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(calls.length, 1, `expected no failover retry on exit 78, saw ${calls.length} call(s)`);
  assert.match(calls[0], /--raw/);
  assert.match(calls[0], /--max-tool-tokens 1800/);

  const cooldownDir = join(home, '.local', 'state', 'agent-bridge', 'cooldowns');
  const cooldownFiles = (await readdir(cooldownDir).catch(() => [])).filter(f => f.endsWith('.until'));
  assert.deepEqual(cooldownFiles, [], 'exit 78 must not write any cooldown files');

  const clineCallsFile = join(home, 'cline-calls.log');
  const fakeClineBin = join(localBin, 'cline');
  await writeFile(fakeClineBin, '#!/bin/sh\nexit 0\n');
  await chmod(fakeClineBin, 0o755);
  const stubCline = [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${clineCallsFile}"`,
    'exit 78',
    '',
  ].join('\n');
  await writeFile(join(localBin, 'cline-bridge'), stubCline);
  await chmod(join(localBin, 'cline-bridge'), 0o755);

  await assert.rejects(
    execFileAsync(join(localBin, 'worker-bridge'), [
      '--engine', 'cline', '--cwd', proj, '--raw', '--max-tool-tokens', '1400', 'hi',
    ], { env }),
    err => err.code === 78,
  );
  const clineCalls = (await readFile(clineCallsFile, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(clineCalls.length, 1);
  assert.match(clineCalls[0], /--raw/);
  assert.match(clineCalls[0], /--max-tool-tokens 1400/);
});

test('Windows worker_bridge.py, codex_bridge.py, and cline_bridge.py handle --max-tool-tokens, --raw, --status --capabilities, and exit 78 without cooldown/retry', async t => {
  const dir = await makeTempDir(t, 'win-bridge-parity-');
  const home = join(dir, 'home');
  const local = join(dir, 'local');
  const proj = join(dir, 'proj');
  await mkdir(home, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(proj, { recursive: true });

  const script = [
    'import io, json, os, sys',
    'from contextlib import redirect_stdout',
    'from pathlib import Path',
    'from time import monotonic',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_pools, bridge_slots, bridge_state, cline_bridge, codex_bridge, lease, paths, worker_bridge',
    'home, local, proj = Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4])',
    'if bridge_slots.get_process_creation_time(os.getpid()) is None:',
    '    bridge_slots.get_process_creation_time = lambda _pid: 12345',
    'if os.name != "nt" and not Path("/proc/sys/kernel/random/boot_id").exists():',
    '    lease._boot_id = bridge_slots._boot_id = lambda: "test-boot-id"',
    'r = paths.roots(home=home, local=local)',
    'd = monotonic() + 30.0',
    '# 1. Parser & option validation/clamping',
    'parsed = vars(worker_bridge._parser().parse_args(["--cwd", str(proj), "--raw", "--max-tool-tokens", "50", "--status", "--capabilities"]))',
    'opts = worker_bridge._options(parsed)',
    'assert opts["raw"] is True and opts["max_tool_tokens"] == 200, opts',
    'for bad in (0, -5, True):',
    '    try:',
    '        worker_bridge._options({"cwd": str(proj), "max_tool_tokens": bad})',
    '        raise AssertionError("expected INVALID_OPTIONS")',
    '    except ValueError as err:',
    '        assert str(err) == "INVALID_OPTIONS"',
    'assert vars(codex_bridge._parser().parse_args(["--raw", "--max-tool-tokens", "3000"]))["max_tool_tokens"] == 3000',
    'assert cline_bridge.run_cline(b"hi", cwd=proj, home=home, max_tool_tokens=0)["exit_code"] == 1',
    'assert cline_bridge.run_cline(b"hi", cwd=proj, home=home, max_tool_tokens=True)["exit_code"] == 1',
    '# 2. --status --capabilities JSON output',
    'buf = io.StringIO()',
    'with redirect_stdout(buf):',
    '    rc = worker_bridge._show(r, opts, d)',
    'assert rc == 0',
    'status_doc = json.loads(buf.getvalue())',
    'assert all(k in status_doc for k in ("rows", "entries", "routes", "fingerprint"))',
    '# 3. Adapter exit 78 propagates with zero failover retry and zero cooldown',
    'calls = []',
    'class FakeAdapter:',
    '    def execute(self, ctx):',
    '        calls.append((ctx.pool["id"], ctx.options.get("raw"), ctx.options.get("max_tool_tokens")))',
    '        return dict(status="done", exit_code=78, cli_rc=78, reason="BUDGET_EXCEEDED", engine="codex", account="acc1", run_cwd=str(proj), effects="none", safe_retry=True)',
    'orig_adapters = dict(worker_bridge._ADAPTERS)',
    'orig_snap = bridge_pools.status_snapshot',
    'orig_caps = bridge_pools.load_capabilities',
    'try:',
    '    worker_bridge._ADAPTERS["codex"] = FakeAdapter()',
    '    fake_rows = [',
    '        dict(id="codex1", pool="codex1", engine="codex", enabled=True, hidden=False, status="READY", max_parallel=2, capacity=2, load=0, cooldown_remaining_seconds=0),',
    '        dict(id="codex2", pool="codex2", engine="codex", enabled=True, hidden=False, status="READY", max_parallel=2, capacity=2, load=0, cooldown_remaining_seconds=0),',
    '    ]',
    '    bridge_pools.status_snapshot = lambda _r, _d: dict(version=1, order=["codex1", "codex2"], rows=fake_rows)',
    '    bridge_pools.load_capabilities = lambda _r, _d: dict(',
    '        entries=[',
    '            dict(id="codex1", pool="codex1", engine="codex", model="gpt-6.2-sol", tier=2, status="configured", caps={"file_edit": True}),',
    '            dict(id="codex2", pool="codex2", engine="codex", model="gpt-6.2-sol", tier=2, status="configured", caps={"file_edit": True}),',
    '        ],',
    '        routes={"code": [("codex1", "gpt-6.2-sol"), ("codex2", "gpt-6.2-sol")]},',
    '        fingerprint="test",',
    '    )',
    '    res = worker_bridge.dispatch(r, {"cwd": str(proj), "role": "code", "engine": "codex", "raw": True, "max_tool_tokens": 3200}, b"hello", d)',
    '    assert res["exit_code"] == 78 and res["reason"] == "BUDGET_EXCEEDED" and res["safe_retry"] is False, res',
    '    assert len(calls) == 1 and calls[0] == ("codex1", True, 3200), calls',
    '    assert all(row["cooldown_remaining_seconds"] == 0 for row in bridge_slots.status_rows(r, d))',
    'finally:',
    '    worker_bridge._ADAPTERS.update(orig_adapters)',
    '    bridge_pools.status_snapshot = orig_snap',
    '    bridge_pools.load_capabilities = orig_caps',
    '# 4. Resume over-budget in codex_bridge & cline_bridge hits exit 78 via bridge_budget',
    'for eng, acc, sid, tok, mod in (("codex", "acc1", "win-codex-over", 155000, codex_bridge), ("cline", "cline", "win-cline-over", 96000, cline_bridge)):',
    '    run = bridge_state.start_run(r, proj, eng, d)',
    '    att = bridge_state.new_attempt(run, 1, acc, proj, d)',
    '    bridge_state.bind_session(run, sid, acc, d)',
    '    bridge_state.finish(att, dict(exit_code=0, cli_rc=0, reason=None, engine=eng, account=acc, run_cwd=str(proj), effects="none", safe_retry=False, usage={"turns": 1, "in_tok": tok, "cached_tok": 0, "out_tok": 0, "reason_tok": 0}), False, d)',
    '    att2 = bridge_state.new_attempt(run, 2, acc, proj, d)',
    '    ctx = type("Ctx", (), dict(roots=r, options={"cwd": str(proj), "resume": sid, "account": acc, "profile": acc, "raw": True, "max_tool_tokens": 1500}, prompt=b"hi", pool={"id": acc, "account": acc}, lease=None, attempt=att2, deadline=d))()',
    '    out = mod.execute(ctx)',
    '    assert out["exit_code"] == 78 and out["reason"] == "BUDGET_EXCEEDED", (eng, out)',
    '# 5. worker_bridge.dispatch early resume budget check honors engine/account filtering',
    'res_match = worker_bridge.dispatch(r, {"cwd": str(proj), "role": "code", "engine": "codex", "resume": "win-codex-over"}, b"hi", d)',
    'assert res_match["exit_code"] == 78 and res_match["reason"] == "BUDGET_EXCEEDED", res_match',
    'res_mismatch = worker_bridge.dispatch(r, {"cwd": str(proj), "role": "code", "engine": "cline", "resume": "win-codex-over"}, b"hi", d)',
    'assert res_mismatch["exit_code"] != 78, res_mismatch',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, local, proj]);
  assert.equal(stdout.trim(), 'OK');
});

test('Windows Cline JSONL usage E2E feeds bridge_state.finish -> exit 78 and enforces profile match before budget check', async t => {
  const dir = await makeTempDir(t, 'win-cline-e2e-');
  const home = join(dir, 'home');
  const local = join(dir, 'local');
  const proj = join(dir, 'proj');
  await mkdir(join(home, '.cline', 'data', 'db'), { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(proj, { recursive: true });

  const script = [
    'import io, json, sqlite3, sys',
    'from contextlib import redirect_stderr',
    'from pathlib import Path',
    'from time import monotonic',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_budget, bridge_state, cline_bridge, discovery, paths, process',
    'home, local, proj = Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4])',
    'r = paths.roots(home=home, local=local)',
    'd = monotonic() + 30.0',
    'sid = "cline-e2e-sess-1"',
    'db_path = home / ".cline" / "data" / "db" / "sessions.db"',
    'with sqlite3.connect(db_path) as db:',
    '    db.execute("CREATE TABLE sessions (session_id TEXT, cwd TEXT, is_subagent INTEGER, pid INTEGER, started_at TEXT)")',
    '    db.execute("INSERT INTO sessions VALUES (?, ?, 0, 1234, ?)", (sid, str(proj), "2026-06-15T00:00:00.000Z"))',
    '    db.commit()',
    'jsonl = "\\n".join([',
    '    json.dumps({"type": "run_start", "sessionId": sid}),',
    '    json.dumps({"type": "agent_event", "event": {"type": "iteration_start", "parentAgentId": None, "conversationId": "conv-1"}}),',
    '    json.dumps({"type": "agent_event", "event": {"type": "iteration_start", "parentAgentId": "sub-1", "conversationId": "conv-sub"}}),',
    '    json.dumps({"type": "usage", "totalInputTokens": 60000, "totalCacheReadTokens": 36000, "totalOutputTokens": 1500, "reasoningTokenCount": 5000}),',
    '    json.dumps({"type": "run_result", "sessionId": sid, "finishReason": "completed", "text": "cline e2e ok"}),',
    ']).encode("utf-8")',
    'managed_calls = []',
    'orig_find = discovery.find_cline_cli',
    'orig_run = process.run_managed',
    'orig_roots = paths.roots',
    'try:',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    def fake_run(argv, **kw):',
    '        managed_calls.append((argv, kw))',
    '        return process.ProcessResult(0, jsonl, b"", False, False, False, 0.05)',
    '    process.run_managed = fake_run',
    '    run = bridge_state.start_run(r, proj, "cline", d)',
    '    att = bridge_state.new_attempt(run, 1, "cline", proj, d)',
    '    res = cline_bridge.run_cline(b"implement feature", cwd=proj, profile="cline", home=home, attempt=att)',
    '    assert res["exit_code"] == 0 and res["session"] == sid and res["final_text"] == "cline e2e ok", res',
    '    u = res["usage"]',
    '    assert (u["turns"], u["in_tok"], u["cached_tok"], u["out_tok"], u["reason_tok"]) == (1, 60000, 36000, 1500, 5000), u',
    '    bridge_state.bind_session(run, sid, "cline", d)',
    '    bridge_state.finish(att, res, False, d)',
    '    for ufile in (att / "usage.json", run / "usage.json"):',
    '        disk = json.loads(ufile.read_text(encoding="utf-8"))',
    '        assert (disk["turns"], disk["in_tok"], disk["cached_tok"], disk["out_tok"], disk["reason_tok"]) == (1, 60000, 36000, 1500, 5000), (ufile, disk)',
    '    budget = bridge_budget.check_run_budget(r.state, proj, "cline", sid)',
    '    assert budget["ok"] is False and budget["exit_code"] == 78 and budget["tokens"] == 97500, budget',
    '    # Subsequent execute() on bound profile hits exit 78 without invoking run_managed again',
    '    calls_before = len(managed_calls)',
    '    att2 = bridge_state.new_attempt(run, 2, "cline", proj, d)',
    '    ctx_ok = type("Ctx", (), dict(roots=r, options={"cwd": str(proj), "resume": sid, "profile": "cline"}, prompt=b"next", pool={"id": "cline", "account": "cline"}, lease=None, attempt=att2, deadline=d))()',
    '    exec_over = cline_bridge.execute(ctx_ok)',
    '    assert exec_over["exit_code"] == 78 and exec_over["reason"] == "BUDGET_EXCEEDED", exec_over',
    '    assert len(managed_calls) == calls_before',
    '    # Wrong-profile --resume in execute() rejects profile mismatch BEFORE exit 78',
    '    att3 = bridge_state.new_attempt(run, 3, "cline2", proj, d)',
    '    ctx_bad = type("Ctx", (), dict(roots=r, options={"cwd": str(proj), "resume": sid, "profile": "cline2"}, prompt=b"next", pool={"id": "cline2", "account": "cline2"}, lease=None, attempt=att3, deadline=d))()',
    '    exec_bad = cline_bridge.execute(ctx_bad)',
    '    assert exec_bad["exit_code"] == 1 and exec_bad["reason"] == "SESSION_ACCOUNT_MISMATCH", exec_bad',
    '    # Wrong-profile --resume in main() rejects profile mismatch BEFORE exit 78; matching profile returns 78',
    '    paths.roots = lambda *a, **kw: r',
    '    err_bad = io.StringIO()',
    '    with redirect_stderr(err_bad):',
    '        rc_bad = cline_bridge.main(["--cwd", str(proj), "--profile", "cline2", "--resume", sid, "next"])',
    '    assert rc_bad == 1 and "SESSION_ACCOUNT_MISMATCH" in err_bad.getvalue(), (rc_bad, err_bad.getvalue())',
    '    err_over = io.StringIO()',
    '    with redirect_stderr(err_over):',
    '        rc_over = cline_bridge.main(["--cwd", str(proj), "--profile", "cline", "--resume", sid, "next"])',
    '    assert rc_over == 78 and "BUDGET_EXCEEDED" in err_over.getvalue(), (rc_over, err_over.getvalue())',
    'finally:',
    '    discovery.find_cline_cli = orig_find',
    '    process.run_managed = orig_run',
    '    paths.roots = orig_roots',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, local, proj]);
  assert.equal(stdout.trim(), 'OK');
});

test('Windows codex_bridge.py --raw semantics and per-engine tool output token limit env clamping', async t => {
  const dir = await makeTempDir(t, 'win-codex-raw-');
  const home = join(dir, 'home');
  const proj = join(dir, 'proj');
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(home, '.cline', 'data', 'db'), { recursive: true });
  await mkdir(proj, { recursive: true });

  const script = [
    'import json, os, sqlite3, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_events, cline_bridge, codex_bridge, discovery, process',
    'home, proj = Path(sys.argv[2]), Path(sys.argv[3])',
    'codex_jsonl = "\\n".join([',
    '    json.dumps({"type": "thread.started", "thread_id": "thr-raw-1"}),',
    '    json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "concise answer"}}),',
    '    json.dumps({"type": "turn.completed", "usage": {"input_tokens": 120, "cached_input_tokens": 40, "output_tokens": 15, "reasoning_output_tokens": 5}}),',
    ']).encode("utf-8")',
    'cline_jsonl = "\\n".join([',
    '    json.dumps({"type": "run_start", "sessionId": "cline-lim-1"}),',
    '    json.dumps({"type": "iteration_start", "conversationId": "c-1"}),',
    '    json.dumps({"type": "run_result", "sessionId": "cline-lim-1", "finishReason": "completed", "text": "ok"}),',
    ']).encode("utf-8")',
    'with sqlite3.connect(home / ".cline" / "data" / "db" / "sessions.db") as db:',
    '    db.execute("CREATE TABLE sessions (session_id TEXT, cwd TEXT, is_subagent INTEGER, pid INTEGER, started_at TEXT)")',
    '    db.execute("INSERT INTO sessions VALUES (?, ?, 0, 1, ?)", ("cline-lim-1", str(proj), "2026-06-15T00:00:00.000Z"))',
    '    db.commit()',
    'captured = []',
    'orig_find_codex, orig_find_cline, orig_run = discovery.find_codex_cli, discovery.find_cline_cli, process.run_managed',
    'orig_env = dict(os.environ)',
    'try:',
    '    discovery.find_codex_cli = lambda home=None: ["fake-codex"]',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    def fake_run(argv, **kw):',
    '        captured.append((argv, kw.get("stdin_bytes")))',
    '        payload = cline_jsonl if "fake-cline" in argv else codex_jsonl',
    '        return process.ProcessResult(0, payload, b"", False, False, False, 0.02)',
    '    process.run_managed = fake_run',
    '    header = bridge_events.TOKEN_SAVER_HEADER.encode("utf-8")',
    '    # 1. raw=True, json_output=False -> concise text, NO token-saver header',
    '    r_raw = codex_bridge.run_codex(b"user task", cwd=proj, profile_home=home / ".codex", raw=True, json_output=False)',
    '    assert r_raw["exit_code"] == 0 and r_raw["output"] == "concise answer", r_raw',
    '    assert captured[-1][1] == b"user task" and header not in captured[-1][1], captured[-1][1]',
    '    # 2. raw=False, json_output=False -> concise text, WITH token-saver header',
    '    r_wrap = codex_bridge.run_codex(b"user task", cwd=proj, profile_home=home / ".codex", raw=False, json_output=False)',
    '    assert r_wrap["exit_code"] == 0 and r_wrap["output"] == "concise answer", r_wrap',
    '    assert captured[-1][1] == header + b"user task", captured[-1][1]',
    '    # 3. raw=False, json_output=True -> raw JSONL stream, WITH token-saver header',
    '    r_json = codex_bridge.run_codex(b"user task", cwd=proj, profile_home=home / ".codex", raw=False, json_output=True)',
    '    assert r_json["exit_code"] == 0',
    '    lines = [json.loads(line) for line in r_json["output"].splitlines() if line.strip()]',
    '    assert [ev["type"] for ev in lines] == ["thread.started", "item.completed", "turn.completed"], lines',
    '    assert captured[-1][1] == header + b"user task"',
    '    # 4. resolve_engine_tool_limit respects & clamps CODEX/CLINE env vars',
    '    assert bridge_events.resolve_engine_tool_limit("codex", None, env={"CODEX_TOOL_OUTPUT_TOKEN_LIMIT": "4200"}) == 4200',
    '    assert bridge_events.resolve_engine_tool_limit("codex", None, env={"CODEX_TOOL_OUTPUT_TOKEN_LIMIT": "50"}) == 200',
    '    assert bridge_events.resolve_engine_tool_limit("codex", None, env={"CODEX_TOOL_OUTPUT_TOKEN_LIMIT": "999999"}) == 100000',
    '    assert bridge_events.resolve_engine_tool_limit("codex", None, env={"CODEX_TOOL_OUTPUT_TOKEN_LIMIT": "3300", "BRIDGE_MAX_TOOL_TOKENS": "5500"}) == 3300',
    '    assert bridge_events.resolve_engine_tool_limit("codex", 1800, env={"CODEX_TOOL_OUTPUT_TOKEN_LIMIT": "3300"}) == 1800',
    '    assert bridge_events.resolve_engine_tool_limit("cline", None, env={"CLINE_TOOL_OUTPUT_TOKEN_LIMIT": "3100"}) == 3100',
    '    assert bridge_events.resolve_engine_tool_limit("cline", None, env={"CLINE_TOOL_OUTPUT_TOKEN_LIMIT": "10"}) == 200',
    '    assert bridge_events.resolve_engine_tool_limit("cline", None, env={"CLINE_TOOL_OUTPUT_TOKEN_LIMIT": "250000"}) == 100000',
    '    assert bridge_events.resolve_engine_tool_limit("cline", None, env={"CLINE_TOOL_OUTPUT_TOKEN_LIMIT": "bad", "BRIDGE_MAX_TOOL_TOKENS": "4100"}) == 4100',
    '    # 5. End-to-end env propagation into run_codex & run_cline',
    '    os.environ["CODEX_TOOL_OUTPUT_TOKEN_LIMIT"] = "4200"',
    '    codex_bridge.run_codex(b"cap check", cwd=proj, profile_home=home / ".codex", raw=True)',
    '    assert "tool_output_token_limit=4200" in captured[-1][0], captured[-1][0]',
    '    cline_bridge.run_cline(b"cap check", cwd=proj, home=home, env={**os.environ, "CLINE_TOOL_OUTPUT_TOKEN_LIMIT": "3100"}, raw=True)',
    '    assert captured[-1][0][6] == "3100", captured[-1][0]',
    'finally:',
    '    discovery.find_codex_cli = orig_find_codex',
    '    discovery.find_cline_cli = orig_find_cline',
    '    process.run_managed = orig_run',
    '    os.environ.clear()',
    '    os.environ.update(orig_env)',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, proj]);
  assert.equal(stdout.trim(), 'OK');
});

test('Blocker 4: macOS portability static audit, bridge_platform.py unit tests, and worker-bridge upfront validation', { skip: process.platform === 'win32' }, async t => {
  // 1. Static portability check across installers and POSIX bridge scripts
  const scanFiles = [
    'worker-orchestrator/install.sh',
    'resources/worker-orchestrator/install.sh',
    'worker-orchestrator/uninstall.sh',
    'worker-orchestrator/bin/worker-bridge',
    'worker-orchestrator/bin/codex-bridge',
    'worker-orchestrator/bin/cline-bridge',
    'worker-orchestrator/bin/bridge_slots.py',
    'worker-orchestrator/bin/bridge_pools.py',
  ];
  const forbiddenConstructs = [
    { name: 'GNU realpath -m/-ms/-ze', re: /\brealpath\s+-[a-zA-Z]*[mze]/ },
    { name: 'GNU mv -T/-nT', re: /\bmv\s+-[a-zA-Z]*T\b/ },
    { name: 'GNU date +%N or -Iseconds', re: /\bdate\b[^\n]*(?:\+%N|-Iseconds)/ },
    { name: 'Bash 4+ lowercase ${VAR,,}', re: /\$\{[A-Za-z_][A-Za-z0-9_]*,,\}/ },
    { name: 'Bash 4+ exec {FD}', re: /\bexec\s+\{[A-Za-z_][A-Za-z0-9_]*\}/ },
    { name: 'GNU sort -V', re: /\bsort\s+-[a-zA-Z]*V\b/ },
    { name: 'raw os.getxattr outside bridge_platform.py', re: /\bos\.getxattr\b/ },
    { name: 'raw /proc/sys/kernel/random/boot_id outside bridge_platform.py', re: /\/proc\/sys\/kernel\/random\/boot_id/ },
  ];
  for (const rel of scanFiles) {
    const text = await readFile(join(REPO_ROOT, rel), 'utf8');
    for (const rule of forbiddenConstructs) {
      assert.equal(rule.re.test(text), false, `${rel} must not contain ${rule.name}`);
    }
  }
  const resInstall = await readFile(join(REPO_ROOT, 'resources/worker-orchestrator/install.sh'), 'utf8');
  assert.equal(/\bsha256_file\b/.test(resInstall), false, 'resources/worker-orchestrator/install.sh must not define dead sha256_file');

  // 2. Unit tests on worker-orchestrator/bin/bridge_platform.py
  const dir = await makeTempDir(t, 'bridge-platform-unit-');
  const unitScript = [
    'import os, subprocess, sys, types',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_platform as bp',
    'root = Path(sys.argv[2])',
    'sample = root / "sample.txt"',
    'sample.write_text("ok", encoding="utf-8")',
    '# boot_id() fallback when /proc missing -> sysctl then unknown',
    'orig_path, orig_check = bp.Path, subprocess.check_output',
    'class FakeProcMissingPath(type(Path())):',
    '    def is_dir(self):',
    '        return False if str(self) == "/proc" else super().is_dir()',
    '    def read_text(self, *a, **kw):',
    '        if str(self).startswith("/proc/"):',
    '            raise FileNotFoundError(str(self))',
    '        return super().read_text(*a, **kw)',
    'try:',
    '    bp.Path = FakeProcMissingPath',
    '    bp._BOOT_ID = None',
    '    subprocess.check_output = lambda cmd, **kw: "MAC-BOOT-UUID-99\\n" if os.path.basename(cmd[0]) == "sysctl" and cmd[1] == "-n" else orig_check(cmd, **kw)',
    '    assert bp.boot_id() == "MAC-BOOT-UUID-99"',
    '    bp._BOOT_ID = None',
    '    def fail_sysctl(cmd, **kw):',
    '        if os.path.basename(cmd[0]) == "sysctl" and cmd[1] == "-n":',
    '            raise FileNotFoundError("no sysctl")',
    '        return orig_check(cmd, **kw)',
    '    subprocess.check_output = fail_sysctl',
    '    assert bp.boot_id() == "unknown"',
    '    # proc_identity() ps fallback when /proc is missing',
    '    ident = bp.proc_identity(os.getpid())',
    '    assert ident is not None and ident[0] == "unknown" and ident[1] == os.getpid() and len(ident[2]) > 0, ident',
    '    assert bp.proc_identity(0) is None and bp.proc_identity(-1) is None and bp.proc_identity(True) is None',
    'finally:',
    '    bp.Path = orig_path',
    '    subprocess.check_output = orig_check',
    '    bp._BOOT_ID = None',
    '# has_posix_acl_xattr() fallback when os.getxattr is absent',
    'orig_os = bp.os',
    'try:',
    '    no_xattr_os = types.SimpleNamespace(**{k: getattr(os, k) for k in dir(os) if k != "getxattr"})',
    '    assert not hasattr(no_xattr_os, "getxattr")',
    '    bp.os = no_xattr_os',
    '    assert bp.has_posix_acl_xattr(sample) is False',
    'finally:',
    '    bp.os = orig_os',
    '# find_cline_cli discovers cline on PATH',
    'path_bin = root / "custom-path-bin"',
    'path_bin.mkdir(parents=True, exist_ok=True)',
    'cline_exe = path_bin / "cline"',
    'cline_exe.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")',
    'cline_exe.chmod(0o755)',
    'empty_home = root / "empty-home"',
    'empty_home.mkdir(parents=True, exist_ok=True)',
    'orig_env = dict(os.environ)',
    'try:',
    '    os.environ.pop("CLINE_BIN_OVERRIDE", None)',
    '    os.environ["PATH"] = str(path_bin)',
    '    assert bp.find_cline_cli(empty_home) == str(cline_exe)',
    'finally:',
    '    os.environ.clear()',
    '    os.environ.update(orig_env)',
    'print("OK")',
  ].join('\n');
  const unitOut = await runPython(unitScript, [BIN_DIR, dir]);
  assert.equal(unitOut.stdout.trim(), 'OK');

  // run-timeout exits 124 on slow command and 0 on fast command
  const py = await findPython();
  const helper = join(BIN_DIR, 'bridge_platform.py');
  const fastOut = await execFileAsync(py, ['-B', helper, 'run-timeout', '5', '--', py, '-c', 'print("fast-ok")']);
  assert.equal(fastOut.stdout.trim(), 'fast-ok');
  await assert.rejects(
    execFileAsync(py, ['-B', helper, 'run-timeout', '0.2', '--', py, '-c', 'import time; time.sleep(10)']),
    err => err.code === 124,
  );

  // 3. worker-bridge upfront validation: --max-tool-tokens 0 exits 2; --resume LAST exits 1
  const { localBin, env } = await setupIsolatedPosixHome(t);
  await assert.rejects(
    execFileAsync(join(localBin, 'worker-bridge'), ['--max-tool-tokens', '0', 'hi'], { env }),
    err => err.code === 2 && /Invalid --max-tool-tokens/i.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(join(localBin, 'worker-bridge'), ['--resume', 'LAST', 'hi'], { env }),
    err => err.code === 1 && /explicit session ID/i.test(err.stderr),
  );
});

test('windows/rule.py writes timestamped .bak.<YYYYMMDD-HHMM> backups without same-minute collisions and supports non-renameat2 fallback + rollback', async t => {
  const dir = await makeTempDir(t, 'win-rule-parity-');
  const active = join(dir, 'worker-orchestrator.md');
  const disabled = join(dir, 'rule.disabled.md');
  const lock = join(dir, 'rule.lock');

  const script = [
    'import ctypes, datetime, json, os, re, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import rule',
    'active, disabled, lock = Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4])',
    's0 = rule.read_rule(active, disabled, lock)',
    's1 = rule.save_rule(active, disabled, lock, "# Rule v1\\n", s0["revision"])',
    's2 = rule.save_rule(active, disabled, lock, "# Rule v2\\n", s1["revision"])',
    'bak_plain = active.with_name(active.name + ".bak")',
    'assert bak_plain.is_file() and bak_plain.read_text(encoding="utf-8") == "# Rule v1\\n"',
    'stamped = [p for p in active.parent.iterdir() if re.fullmatch(r"worker-orchestrator\\.md\\.bak\\.\\d{8}-\\d{4}", p.name)]',
    'assert len(stamped) == 1 and stamped[0].read_text(encoding="utf-8") == "# Rule v1\\n", stamped',
    '# Same-minute backup collision check (pinned minute): creates .bak.<stamp> and .bak.<stamp>-1 without clobbering',
    'orig_dt = rule.datetime',
    'class FixedDatetime:',
    '    @classmethod',
    '    def now(cls):',
    '        return datetime.datetime(2026, 6, 15, 12, 34, 0)',
    'rule.datetime = FixedDatetime',
    'try:',
    '    s2b = rule.save_rule(active, disabled, lock, "# Rule v3\\n", s2["revision"])',
    '    s2c = rule.set_rule_enabled(active, disabled, lock, False, s2b["revision"])',
    '    s2d = rule.set_rule_enabled(active, disabled, lock, True, s2c["revision"])',
    '    s2 = s2d',
    'finally:',
    '    rule.datetime = orig_dt',
    'bak0 = active.with_name("worker-orchestrator.md.bak.20260615-1234")',
    'bak1 = active.with_name("worker-orchestrator.md.bak.20260615-1234-1")',
    'assert bak0.is_file() and bak0.read_text(encoding="utf-8") == "# Rule v2\\n", bak0',
    'assert bak1.is_file() and bak1.read_text(encoding="utf-8") == "# Rule v3\\n", bak1',
    'fallback_ok = True',
    'if os.name != "nt":',
    '    import errno',
    '    orig_cdll = ctypes.CDLL',
    '    orig_unlink = os.unlink',
    '    class NoRenameAt2: pass',
    '    ctypes.CDLL = lambda *a, **kw: NoRenameAt2()',
    '    try:',
    '        s3 = rule.set_rule_enabled(active, disabled, lock, False, s2["revision"])',
    '        assert s3["state"] == "disabled" and disabled.is_file() and not active.exists()',
    '        s4 = rule.set_rule_enabled(active, disabled, lock, True, s3["revision"])',
    '        assert s4["state"] == "enabled" and active.is_file() and not disabled.exists()',
    '        # Verify FileExistsError under fallback raises RuleConflictError when target exists',
    '        disabled.write_text("existing", encoding="utf-8")',
    '        try:',
    '            rule._rename_exclusive(active, disabled, 0)',
    '            raise AssertionError("expected FileExistsError")',
    '        except FileExistsError:',
    '            pass',
    '        disabled.unlink()',
    '        # Verify ENOSYS, EINVAL, and EOPNOTSUPP all fall back cleanly to os.link',
    '        cur_rev = s4["revision"]',
    '        next_enabled = False',
    '        for err_code in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):',
    '            class ErrnoRename:',
    '                def __init__(self, code): self._code = code',
    '                def renameat2(self, *a):',
    '                    ctypes.set_errno(self._code)',
    '                    return -1',
    '            ctypes.CDLL = (lambda c: (lambda *a, **kw: ErrnoRename(c)))(err_code)',
    '            st = rule.set_rule_enabled(active, disabled, lock, next_enabled, cur_rev)',
    '            expected_state = "enabled" if next_enabled else "disabled"',
    '            assert st["state"] == expected_state, (err_code, st)',
    '            cur_rev = st["revision"]',
    '            next_enabled = not next_enabled',
    '        # Ensure active exists for rollback test',
    '        if not active.exists():',
    '            rule.set_rule_enabled(active, disabled, lock, True, cur_rev)',
    '        # Rollback test: if os.unlink(source) raises after os.link, target is unlinked',
    '        ctypes.CDLL = lambda *a, **kw: NoRenameAt2()',
    '        unlinked_targets = []',
    '        def failing_unlink(p, *a, **kw):',
    '            if Path(p) == active:',
    '                raise PermissionError("simulated unlink(source) failure")',
    '            unlinked_targets.append(Path(p))',
    '            return orig_unlink(p, *a, **kw)',
    '        os.unlink = failing_unlink',
    '        try:',
    '            rule._rename_exclusive(active, disabled, 0)',
    '            raise AssertionError("expected PermissionError")',
    '        except PermissionError:',
    '            pass',
    '        finally:',
    '            os.unlink = orig_unlink',
    '        assert active.is_file() and not disabled.exists() and disabled in unlinked_targets',
    '    finally:',
    '        ctypes.CDLL = orig_cdll',
    '        os.unlink = orig_unlink',
    'print(json.dumps({"stamped": stamped[0].name, "fallback_ok": fallback_ok}))',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, active, disabled, lock]);
  const res = JSON.parse(stdout);
  assert.match(res.stamped, /^worker-orchestrator\.md\.bak\.\d{8}-\d{4}$/);
  assert.equal(res.fallback_ok, true);
});

test('Wave 1B Blocker #3: check_no_symlinks walks raw prefixes before .. and enforces darwin SIP allowlist (bridge_platform.py + uninstall.sh fallback)', { skip: process.platform === 'win32' }, async t => {
  const dir = await makeTempDir(t, 'wave1b-symlinks-');
  const safeDir = join(dir, 'safe');
  const otherDir = join(dir, 'other');
  await mkdir(safeDir, { recursive: true });
  await mkdir(otherDir, { recursive: true });
  await writeFile(join(safeDir, 'target.md'), '# ok\n');
  await symlink(otherDir, join(safeDir, 'evil-link'));

  const pyScript = [
    'import os, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_platform as bp',
    'root = sys.argv[2]',
    'orig_cwd = os.getcwd()',
    'os.chdir(root)',
    'try:',
    '    assert bp.check_no_symlinks("safe/evil-link/../target.md") is False',
    '    assert bp.check_no_symlinks(os.path.join(root, "safe/evil-link/../target.md")) is False',
    '    assert bp.check_no_symlinks("safe/evil-link") is False',
    '    assert bp.check_no_symlinks("safe/target.md") is True',
    '    assert bp.check_no_symlinks("safe/../safe/target.md") is True',
    '    assert bp.check_no_symlinks("") is False',
    'finally:',
    '    os.chdir(orig_cwd)',
    '# macOS SIP allowlist: only exact /var, /tmp, /etc -> private/{var,tmp,etc} on darwin',
    'orig_plat, orig_islink, orig_readlink, orig_realpath = sys.platform, os.path.islink, os.readlink, os.path.realpath',
    'try:',
    '    sip_links = {"/var": "private/var", "/tmp": "private/tmp", "/etc": "private/etc", "/opt": "private/opt"}',
    '    os.path.islink = lambda p: p in sip_links',
    '    os.readlink = lambda p: sip_links[p]',
    '    os.path.realpath = lambda p: "/private" + p if p in ("/var", "/tmp", "/etc", "/opt") else p',
    '    sys.platform = "darwin"',
    '    for allowed in ("/var/folders/a/b", "/tmp/work/file.txt", "/etc/hosts"):',
    '        assert bp.check_no_symlinks(allowed) is True, allowed',
    '    assert bp.check_no_symlinks("/opt/tool/bin") is False',
    '    # Tampered /var -> /evil must be rejected even on darwin',
    '    sip_links["/var"] = "/evil/var"',
    '    assert bp.check_no_symlinks("/var/folders/a/b") is False',
    '    sip_links["/var"] = "private/var"',
    '    # Non-darwin must reject /var symlink',
    '    sys.platform = "linux"',
    '    assert bp.check_no_symlinks("/var/folders/a/b") is False',
    'finally:',
    '    sys.platform, os.path.islink, os.readlink, os.path.realpath = orig_plat, orig_islink, orig_readlink, orig_realpath',
    'print("OK")',
  ].join('\n');
  const pyRes = await runPython(pyScript, [BIN_DIR, dir]);
  assert.equal(pyRes.stdout.trim(), 'OK');

  // Verify uninstall.sh inline fallback (without bridge_platform.py present) mirrors raw-prefix + darwin SIP rule
  const uninstallSrc = await readFile(join(REPO_ROOT, 'worker-orchestrator', 'uninstall.sh'), 'utf8');
  const pyMatch = uninstallSrc.match(/<<'PY'\n([\s\S]*?)\nPY/);
  assert.ok(pyMatch, 'uninstall.sh must contain inline Python fallback');
  const fallbackScript = [
    pyMatch[1].replace(/\nop, target = sys\.argv\[1\], sys\.argv\[2\][\s\S]*$/, ''),
    'orig_cwd = os.getcwd()',
    'os.chdir(sys.argv[1])',
    'try:',
    '    assert check_path("safe/evil-link/../target.md") is False',
    '    assert check_path("safe/target.md") is True',
    'finally:',
    '    os.chdir(orig_cwd)',
    'orig_plat, orig_islink, orig_readlink, orig_realpath = sys.platform, os.path.islink, os.readlink, os.path.realpath',
    'try:',
    '    os.path.islink = lambda p: p in ("/var", "/opt")',
    '    os.readlink = lambda p: "private/var" if p == "/var" else "private/opt"',
    '    os.path.realpath = lambda p: "/private" + p if p in ("/var", "/opt") else p',
    '    sys.platform = "darwin"',
    '    assert check_path("/var/folders/x") is True',
    '    assert check_path("/opt/x") is False',
    '    sys.platform = "linux"',
    '    assert check_path("/var/folders/x") is False',
    'finally:',
    '    sys.platform, os.path.islink, os.readlink, os.path.realpath = orig_plat, orig_islink, orig_readlink, orig_realpath',
    'print("OK")',
  ].join('\n');
  const fbRes = await runPython(fallbackScript, [dir]);
  assert.equal(fbRes.stdout.trim(), 'OK');
});

test('Wave 1B Blocker #5: realpath_e and bridge_state.resolve_project avoid Python 3.10 os.path.realpath(strict=True) and map symlink loops to ELOOP', { skip: process.platform === 'win32' }, async t => {
  for (const rel of ['worker-orchestrator/bin/bridge_platform.py', 'worker-orchestrator/bin/bridge_state.py']) {
    const src = await readFile(join(REPO_ROOT, rel), 'utf8');
    assert.equal(/os\.path\.realpath\([^)]*strict\s*=/.test(src), false, `${rel} must not call os.path.realpath(..., strict=...)`);
  }
  const dir = await makeTempDir(t, 'wave1b-eloop-');
  const loopA = join(dir, 'loop-a');
  const loopB = join(dir, 'loop-b');
  await symlink(loopB, loopA);
  await symlink(loopA, loopB);

  const script = [
    'import errno, os, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_platform as bp, bridge_state as bs',
    'root, loop_a = sys.argv[2], sys.argv[3]',
    'expected = os.path.realpath(root)',
    'assert bp.realpath_e(root) == expected',
    '_, resolved = bs.resolve_project(root)',
    'assert resolved == expected',
    'for fn in (bp.realpath_e, bs.resolve_project):',
    '    try:',
    '        fn(loop_a)',
    '        raise AssertionError("expected ELOOP")',
    '    except OSError as exc:',
    '        assert exc.errno == errno.ELOOP, (fn.__name__, exc)',
    '# Also simulate Python 3.9 RuntimeError("Symlink loop") -> OSError(ELOOP)',
    'orig_bp_path, orig_bs_path = bp.Path, bs.Path',
    'class LoopPath(type(Path())):',
    '    def resolve(self, strict=False):',
    '        raise RuntimeError("Symlink loop from " + str(self))',
    'try:',
    '    bp.Path = bs.Path = LoopPath',
    '    for fn in (bp.realpath_e, bs.resolve_project):',
    '        try:',
    '            fn(root)',
    '            raise AssertionError("expected ELOOP from RuntimeError")',
    '        except OSError as exc:',
    '            assert exc.errno == errno.ELOOP, (fn.__name__, exc)',
    'finally:',
    '    bp.Path, bs.Path = orig_bp_path, orig_bs_path',
    'print("OK")',
  ].join('\n');
  const res = await runPython(script, [BIN_DIR, dir, loopA]);
  assert.equal(res.stdout.trim(), 'OK');
});

test('Wave 1B Blocker #6: run_timeout kills grandchild holding stdout open (exit 124 promptly) and forwards SIGTERM (exit 143)', { skip: process.platform === 'win32' }, async () => {
  const py = await findPython();
  const helper = join(BIN_DIR, 'bridge_platform.py');

  // 1. Grandchild holds stdout pipe open while sleeping 30s -> must exit 124 promptly without hanging
  const childWithGrandchild = [
    'import subprocess, sys, time',
    'subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])',
    'print("spawned", flush=True)',
    'time.sleep(30)',
  ].join('; ');
  const t0 = Date.now();
  await assert.rejects(
    execFileAsync(py, ['-B', helper, 'run-timeout', '0.3', '--', py, '-c', childWithGrandchild], { timeout: 8000 }),
    err => err.code === 124,
  );
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 4000, `run_timeout hung waiting on grandchild pipe (${elapsedMs}ms)`);

  // 2. Forwarded SIGTERM kills child + grandchild process group and exits 143
  const proc = spawn(py, ['-B', helper, 'run-timeout', '30', '--', py, '-c', childWithGrandchild], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = '';
  const code = await new Promise((resolveExit, rejectExit) => {
    const guard = setTimeout(() => {
      proc.kill('SIGKILL');
      rejectExit(new Error('run_timeout SIGTERM test timed out'));
    }, 8000);
    proc.stdout.on('data', chunk => {
      ready += chunk.toString('utf8');
      if (ready.includes('spawned')) {
        proc.kill('SIGTERM');
      }
    });
    proc.on('error', err => { clearTimeout(guard); rejectExit(err); });
    proc.on('close', exitCode => { clearTimeout(guard); resolveExit(exitCode); });
  });
  assert.equal(code, 143, `expected exit 143 on forwarded SIGTERM, got ${code}`);
});

test('Wave 1B Blocker #7 & platform minors: boot_id /usr/sbin/sysctl fallback, PATH ordering, ACL fail-closed, GNU timeout probe, move_noreplace, and find_codex_cli aliases', { skip: process.platform === 'win32' }, async t => {
  const dir = await makeTempDir(t, 'wave1b-platform-minors-');
  const script = [
    'import errno, os, platform, shutil, subprocess, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_platform as bp',
    'root = Path(sys.argv[2])',
    '# 1. boot_id resolves /usr/sbin/sysctl when PATH=/usr/bin:/bin',
    'orig_path, orig_which, orig_is_exec, orig_check = bp.Path, shutil.which, bp._is_exec, subprocess.check_output',
    'orig_env = dict(os.environ)',
    'class MissingProc(type(Path())):',
    '    def is_dir(self): return False if str(self) == "/proc" else super().is_dir()',
    '    def read_text(self, *a, **kw):',
    '        if str(self).startswith("/proc/"): raise FileNotFoundError(str(self))',
    '        return super().read_text(*a, **kw)',
    'seen_cmds = []',
    'try:',
    '    os.environ["PATH"] = "/usr/bin:/bin"',
    '    bp.Path = MissingProc',
    '    bp._BOOT_ID = None',
    '    shutil.which = lambda name, **kw: None if name == "sysctl" else orig_which(name, **kw)',
    '    bp._is_exec = lambda p: p == "/usr/sbin/sysctl"',
    '    def fake_check(cmd, **kw):',
    '        seen_cmds.append((cmd, kw.get("env")))',
    '        if cmd[0] == "/usr/sbin/sysctl": return "DARWIN-BOOT-UUID-42\\n"',
    '        if cmd[0] == "ps": return "S Mon Jan  1 00:00:00 2026\\n"',
    '        return orig_check(cmd, **kw)',
    '    subprocess.check_output = fake_check',
    '    assert bp.boot_id() == "DARWIN-BOOT-UUID-42"',
    '    assert seen_cmds[0][0] == ["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"]',
    '    # proc_identity sets TZ=UTC',
    '    ident = bp.proc_identity(os.getpid())',
    '    assert ident == ("DARWIN-BOOT-UUID-42", os.getpid(), "Mon Jan  1 00:00:00 2026"), ident',
    '    assert seen_cmds[-1][1].get("TZ") == "UTC" and seen_cmds[-1][1].get("LC_ALL") == "C"',
    'finally:',
    '    bp.Path, shutil.which, bp._is_exec, subprocess.check_output = orig_path, orig_which, orig_is_exec, orig_check',
    '    bp._BOOT_ID = None',
    '    os.environ.clear(); os.environ.update(orig_env)',
    '# 2. _aug_path keeps user PATH ahead of /opt/homebrew/bin & /usr/local/bin in both modes',
    'custom_bin = str(root / "custom-nvm-bin")',
    'os.environ["PATH"] = custom_bin',
    'try:',
    '    for lf in (False, True):',
    '        parts = bp._aug_path(root, local_first=lf).split(os.pathsep)',
    '        assert parts.index(custom_bin) < parts.index("/opt/homebrew/bin"), (lf, parts)',
    '        assert parts.index(custom_bin) < parts.index("/usr/local/bin"), (lf, parts)',
    'finally:',
    '    os.environ.clear(); os.environ.update(orig_env)',
    '# 3. has_posix_acl_xattr fails closed on EACCES and EPERM',
    'if hasattr(os, "getxattr"):',
    '    orig_gx = os.getxattr',
    '    try:',
    '        for code in (errno.EACCES, errno.EPERM):',
    '            os.getxattr = (lambda c: (lambda *a, **kw: (_ for _ in ()).throw(PermissionError(c, "denied"))))(code)',
    '            assert bp.has_posix_acl_xattr(root) is True, code',
    '        os.getxattr = lambda *a, **kw: (_ for _ in ()).throw(OSError(errno.ENODATA, "none"))',
    '        assert bp.has_posix_acl_xattr(root) is False',
    '    finally:',
    '        os.getxattr = orig_gx',
    '# 4. _is_gnu_timeout probes --version even on Linux (rejects BusyBox)',
    'orig_plat = sys.platform',
    'try:',
    '    sys.platform = "linux"',
    '    subprocess.check_output = lambda cmd, **kw: b"BusyBox v1.36.1 multi-call binary\\n"',
    '    assert bp._is_gnu_timeout("/bin/timeout") is False',
    '    subprocess.check_output = lambda cmd, **kw: b"timeout (GNU coreutils) 9.4\\n"',
    '    assert bp._is_gnu_timeout("/usr/bin/timeout") is True',
    'finally:',
    '    sys.platform, subprocess.check_output = orig_plat, orig_check',
    '# 5. move_noreplace file TOCTOU protection & rollback on unlink failure',
    'src_f, dst_f = root / "src.txt", root / "dst.txt"',
    'src_f.write_text("hello", encoding="utf-8")',
    'dst_f.write_text("existing", encoding="utf-8")',
    'try:',
    '    bp.move_noreplace(src_f, dst_f)',
    '    raise AssertionError("expected FileExistsError")',
    'except FileExistsError:',
    '    pass',
    'dst_f.unlink()',
    'orig_unlink = os.unlink',
    'def fail_src_unlink(p, *a, **kw):',
    '    if Path(p) == src_f: raise PermissionError("blocked")',
    '    return orig_unlink(p, *a, **kw)',
    'os.unlink = fail_src_unlink',
    'try:',
    '    try:',
    '        bp.move_noreplace(src_f, dst_f)',
    '        raise AssertionError("expected PermissionError")',
    '    except PermissionError:',
    '        pass',
    '    assert src_f.is_file() and not dst_f.exists()',
    'finally:',
    '    os.unlink = orig_unlink',
    'bp.move_noreplace(src_f, dst_f)',
    'assert not src_f.exists() and dst_f.read_text(encoding="utf-8") == "hello"',
    '# 6. find_codex_cli discovers .antigravity-ide and macos-aarch64/macos-x86_64/darwin-aarch64/linux-aarch64',
    'orig_mach, orig_aug = platform.machine, bp._aug_path',
    'try:',
    '    os.environ.pop("CODEX_BIN_OVERRIDE", None)',
    '    bp._aug_path = lambda h=None, local_first=False: ""',
    '    for idx, (plat, mach, ed, arch) in enumerate([',
    '        ("darwin", "arm64", ".antigravity-ide", "macos-aarch64"),',
    '        ("darwin", "arm64", ".vscode", "darwin-aarch64"),',
    '        ("darwin", "x86_64", ".antigravity-ide", "macos-x86_64"),',
    '        ("linux", "aarch64", ".antigravity-ide", "linux-aarch64"),',
    '    ]):',
    '        h = root / f"codex-alias-{idx}"',
    '        exe = h / ed / "extensions" / "openai.chatgpt-1.5.0" / "bin" / arch / "codex"',
    '        exe.parent.mkdir(parents=True, exist_ok=True)',
    '        exe.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")',
    '        exe.chmod(0o755)',
    '        sys.platform = plat',
    '        platform.machine = (lambda m: (lambda: m))(mach)',
    '        assert bp.find_codex_cli(h) == str(exe), (plat, mach, ed, arch)',
    'finally:',
    '    sys.platform, platform.machine, bp._aug_path = orig_plat, orig_mach, orig_aug',
    '    os.environ.clear(); os.environ.update(orig_env)',
    'print("OK")',
  ].join('\n');
  const res = await runPython(script, [BIN_DIR, dir]);
  assert.equal(res.stdout.trim(), 'OK');
});

test('Wave 1B Blocker #4 & #8: zero unguarded empty-array expansions in bridges, bash -n on all scripts, install.sh build.mjs parity & NVM prerelease/octal safety', { skip: process.platform === 'win32' }, async t => {
  // 1. bash -n syntax check on ALL POSIX scripts
  const allShellScripts = [
    'worker-orchestrator/bin/worker-bridge',
    'worker-orchestrator/bin/codex-bridge',
    'worker-orchestrator/bin/cline-bridge',
    'worker-orchestrator/bin/repo-map',
    'worker-orchestrator/install.sh',
    'worker-orchestrator/uninstall.sh',
    'worker-orchestrator/sync-from-global.sh',
  ];
  for (const rel of allShellScripts) {
    await execFileAsync('bash', ['-n', join(REPO_ROOT, rel)]);
  }

  // 2. Static audit: zero unguarded "${ARR[@]}", "${ARR[*]}", "${ARR[@]/...}", outer-quoted "${ARR[@]+...}", or unguarded "$@" in set -u bridges
  const wbSrc = await readFile(join(BIN_DIR, 'worker-bridge'), 'utf8');
  const cbSrc = await readFile(join(BIN_DIR, 'codex-bridge'), 'utf8');
  const clSrc = await readFile(join(BIN_DIR, 'cline-bridge'), 'utf8');
  const rmSrc = await readFile(join(BIN_DIR, 'repo-map'), 'utf8');
  const stripHeredocs = src => {
    const lines = src.split('\n');
    const kept = [];
    let endMarker = null;
    for (const line of lines) {
      if (endMarker !== null) {
        if (line.trim() === endMarker) endMarker = null;
        continue;
      }
      const m = /<<-?'([A-Za-z_][A-Za-z0-9_]*)'/.exec(line);
      if (m) endMarker = m[1];
      kept.push(line);
    }
    return kept.join('\n');
  };
  const unguardedArray = (src, names) => {
    const bashOnly = stripHeredocs(src);
    const re = new RegExp(`(?<!\\+)"\\$\\{(?:${names.join('|')})\\[[@*]\\](?:/[^}]*)?\\}"`);
    return re.exec(bashOnly);
  };
  const outerQuotedGuard = src => /"\$\{(?:[A-Za-z_][A-Za-z0-9_]*\[@\]|[@1])\+/.exec(stripHeredocs(src));
  const unguardedPositionalAt = src => {
    const bashOnly = stripHeredocs(src);
    if (!/\bset\s+-[a-zA-Z]*u/.test(bashOnly)) return null;
    for (const rawLine of bashOnly.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.replace(/\$\{(?:@|1)\+"\$(?:@|\{@\})"\}/g, '');
      if (!/"\$(?:@|\{@\})"/.test(cleaned)) continue;
      if (/\bif\s+\(\(\s*\$#(?:\s*>\s*0)?\s*\)\)\s*;\s*then\b/.test(cleaned)) continue;
      if (/\[\[\s*\$#\s*-gt\s*0\s*\]\]/.test(cleaned)) continue;
      return line;
    }
    return null;
  };
  // Self-check static detector against synthetic unguarded "$@" in a set -u script
  assert.notEqual(unguardedPositionalAt('set -euo pipefail\nEXTRA_ARGS+=("$@")\n'), null);
  assert.equal(unguardedPositionalAt('set -euo pipefail\nif (( $# )); then EXTRA_ARGS+=("$@"); fi\n'), null);
  assert.equal(unguardedPositionalAt('set -euo pipefail\nexec foo ${@+"$@"}\n'), null);

  assert.equal(
    unguardedArray(wbSrc, ['CODEX_ARGS', 'CLINE_ARGS', 'PROMPT_ARGS']),
    null,
    'worker-bridge must guard empty array expansions with ${ARR[@]+"${ARR[@]}"}',
  );
  assert.equal(outerQuotedGuard(wbSrc), null, 'worker-bridge must not outer-quote ${ARR[@]+"${ARR[@]}"}');
  assert.equal(unguardedPositionalAt(wbSrc), null, 'worker-bridge must not have unguarded "$@" under set -u');
  assert.equal(
    unguardedArray(cbSrc, ['IMAGES', 'EXTRA_ARGS', 'REMAINING_RESOURCES', 'SLOT_RESOURCES', 'PIPE_CODES', 'CANDIDATES']),
    null,
    'codex-bridge must guard empty array expansions with ${ARR[@]+"${ARR[@]}"}',
  );
  assert.equal(outerQuotedGuard(cbSrc), null, 'codex-bridge must not outer-quote ${ARR[@]+"${ARR[@]}"}');
  assert.equal(unguardedPositionalAt(cbSrc), null, 'codex-bridge must not have unguarded "$@" under set -u');
  assert.equal(
    unguardedArray(clSrc, ['EXTRA_ARGS', 'CMD', 'PIPE_CODES']),
    null,
    'cline-bridge must guard empty array expansions with ${ARR[@]+"${ARR[@]}"}',
  );
  assert.equal(outerQuotedGuard(clSrc), null, 'cline-bridge must not outer-quote ${ARR[@]+"${ARR[@]}"}');
  assert.equal(unguardedPositionalAt(clSrc), null, 'cline-bridge must not have unguarded "$@" under set -u');
  assert.equal(outerQuotedGuard(rmSrc), null, 'repo-map must not outer-quote ${1+"$@"}');
  assert.equal(unguardedPositionalAt(rmSrc), null, 'repo-map must not have unguarded "$@" under set -u');

  // 2b. Behavioral check: cline-bridge -- (no trailing args) must not fail with unbound variable
  const clineDdHome = await setupIsolatedPosixHome(t);
  await writeFile(join(clineDdHome.localBin, 'cline'), '#!/bin/sh\nexit 0\n');
  await chmod(join(clineDdHome.localBin, 'cline'), 0o755);
  await assert.rejects(
    execFileAsync('bash', ['-c', '"$1" -- </dev/null', '_', join(clineDdHome.localBin, 'cline-bridge')], {
      env: clineDdHome.env,
    }),
    err => err.code === 1 && /Prompt is empty/i.test(err.stderr) && !/unbound variable/i.test(err.stderr),
  );

  // 3. bin/repo-map handles prerelease (v22.0.0-rc.1) and leading-zero/octal (v22.08.0) NVM folders without aborting
  const fakeHome = await makeTempDir(t, 'wave1b-nvm-repomap-');
  const projDir = join(fakeHome, 'sample-proj');
  await mkdir(projDir, { recursive: true });
  await writeFile(join(projDir, 'index.mjs'), 'export function hello() {}\n');
  const nvmTags = ['v22.0.0-rc.1', 'v22.08.0', 'bad-folder'];
  for (const tag of nvmTags) {
    const binPath = join(fakeHome, '.nvm', 'versions', 'node', tag, 'bin');
    await mkdir(binPath, { recursive: true });
    if (tag !== 'bad-folder') {
      const stubNode = join(binPath, 'node');
      await writeFile(stubNode, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
      await chmod(stubNode, 0o755);
    }
  }
  const repoMapRes = await execFileAsync(join(BIN_DIR, 'repo-map'), ['--json', projDir], {
    env: { HOME: fakeHome, PATH: '/usr/bin:/bin' },
  });
  const parsedMap = JSON.parse(repoMapRes.stdout);
  assert.equal(parsedMap.files[0].path, 'index.mjs');

  // Verify prerelease-only NVM dir also works cleanly without aborting
  const preHome = await makeTempDir(t, 'wave1b-nvm-preonly-');
  const preBin = join(preHome, '.nvm', 'versions', 'node', 'v22.0.0-rc.1', 'bin');
  await mkdir(preBin, { recursive: true });
  await writeFile(join(preBin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  await chmod(join(preBin, 'node'), 0o755);
  const preRes = await execFileAsync(join(BIN_DIR, 'repo-map'), ['--json', projDir], {
    env: { HOME: preHome, PATH: '/usr/bin:/bin' },
  });
  assert.equal(JSON.parse(preRes.stdout).files[0].path, 'index.mjs');

  // 4. install.sh: augments PATH before tool check (works with NVM prerelease/octal tags + minimal PATH) and matches all build.mjs removal regexes
  const installSrc = await readFile(join(REPO_ROOT, 'worker-orchestrator', 'install.sh'), 'utf8');
  assert.ok(installSrc.indexOf('/opt/homebrew/bin') < installSrc.indexOf('for tool in bash python3 node'),
    'install.sh must augment PATH before checking bash/python3/node');
  const buildSrc = await readFile(join(REPO_ROOT, 'src', 'build.mjs'), 'utf8');
  const remBlock = buildSrc.match(/const removals = \[([\s\S]*?)\n  \];/);
  assert.ok(remBlock, 'could not locate removals array in src/build.mjs');
  const regexLiterals = [...remBlock[1].matchAll(/^\s*(\/.+\/[gimsuy]*),$/gm)].map(m => m[1]);
  assert.ok(regexLiterals.length >= 14, `expected >= 14 removal regexes, found ${regexLiterals.length}`);
  let transformed = installSrc;
  for (const lit of regexLiterals) {
    const lastSlash = lit.lastIndexOf('/');
    const re = new RegExp(lit.slice(1, lastSlash), lit.slice(lastSlash + 1));
    assert.equal(re.test(transformed), true, `install.sh broke build.mjs removal regex: ${lit}`);
    transformed = transformed.replace(re, '');
  }
  assert.equal(transformed.includes('--no-global) global=0 ;;'), true, 'install.sh must keep --no-global replacement target');
  assert.equal(/\bsha256_file\b/.test(transformed), false, 'embedded install.sh must not contain sha256_file');

  // 4b. Behavioral embedded installer test: passes bash -n and succeeds on cmp -s re-install even with receipt=1 in env
  const embPkg = join(fakeHome, 'emb-pkg');
  await mkdir(join(embPkg, 'bin'), { recursive: true });
  for (const name of await readdir(BIN_DIR)) {
    if (name === '__pycache__') continue;
    const dst = join(embPkg, 'bin', name);
    await copyFile(join(BIN_DIR, name), dst);
    await chmod(dst, 0o755);
  }
  const embInstaller = join(embPkg, 'install.sh');
  await writeFile(embInstaller, transformed.replace('--no-global) global=0 ;;', '--no-global) ;;'));
  await chmod(embInstaller, 0o755);
  await execFileAsync('bash', ['-n', embInstaller]);
  const embPrefix = join(fakeHome, 'emb-prefix');
  await mkdir(embPrefix, { recursive: true });
  await execFileAsync('bash', [embInstaller, '--prefix', embPrefix], {
    env: { HOME: fakeHome, PATH: '/usr/bin:/bin', receipt: '1' },
  });
  await execFileAsync('bash', [embInstaller, '--prefix', embPrefix], {
    env: { HOME: fakeHome, PATH: '/usr/bin:/bin', receipt: '1' },
  });

  // 4c. Standalone install.sh refreshes both stale and missing receipts on cmp -s match
  const safeBase = await safePosixTempBase();
  const stHome = await makeTempDir(t, '.wave1b-receipt-', safeBase);
  const stBin = join(stHome, '.nvm', 'versions', 'node', 'v22.08.0', 'bin');
  await mkdir(stBin, { recursive: true });
  await writeFile(join(stBin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  await chmod(join(stBin, 'node'), 0o755);
  const stPrefix = join(stHome, 'prefix');
  await mkdir(stPrefix, { recursive: true });
  const installArgs = [join(REPO_ROOT, 'worker-orchestrator', 'install.sh'), '--no-global', '--prefix', stPrefix];
  const stEnv = { HOME: stHome, PATH: '/usr/bin:/bin' };
  await execFileAsync('bash', installArgs, { env: stEnv });
  const receiptFile = join(stPrefix, '.local', 'share', 'agent-bridge', 'installed', '.local', 'bin', 'repo-map');
  const origReceipt = (await readFile(receiptFile, 'utf8')).trim();
  assert.match(origReceipt, /^[0-9a-f]{64}$/);
  await writeFile(receiptFile, '0000000000000000000000000000000000000000000000000000000000000000\n');
  await execFileAsync('bash', installArgs, { env: stEnv });
  assert.equal((await readFile(receiptFile, 'utf8')).trim(), origReceipt, 'stale receipt must be refreshed on cmp -s match');
  await rm(receiptFile);
  await execFileAsync('bash', installArgs, { env: stEnv });
  assert.equal((await readFile(receiptFile, 'utf8')).trim(), origReceipt, 'missing receipt must be recreated on cmp -s match');

  // 5. Behavioral bridge_pools._capability_programs test: resolves --version using augmented PATH (NVM runtime outside os.defpath)
  const poolHome = await makeTempDir(t, 'wave1b-pools-path-');
  const nvmBin = join(poolHome, '.nvm', 'versions', 'node', 'v22.08.0', 'bin');
  const localBin = join(poolHome, '.local', 'bin');
  await mkdir(nvmBin, { recursive: true });
  await mkdir(localBin, { recursive: true });
  const rtName = 'wave1b_fake_node_rt';
  const rtExe = join(nvmBin, rtName);
  await writeFile(rtExe, '#!/bin/sh\necho "codex 2.3.4"\n');
  await chmod(rtExe, 0o755);
  const fakeCodex = join(localBin, 'codex');
  await writeFile(fakeCodex, `#!/usr/bin/env ${rtName}\n`);
  await chmod(fakeCodex, 0o755);
  const poolPy = [
    'import json, os, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge_pools',
    'progs = bridge_pools._capability_programs(Path(sys.argv[2]))',
    'print(json.dumps(progs.get("codex")))',
  ].join('\n');
  const poolRes = await runPython(poolPy, [BIN_DIR, poolHome], {
    HOME: poolHome,
    PATH: '/usr/bin:/bin',
    CODEX_BIN_OVERRIDE: '',
  });
  const codexProg = JSON.parse(poolRes.stdout);
  assert.ok(Array.isArray(codexProg) && codexProg[codexProg.length - 1] === '2.3.4', `expected version 2.3.4 via augmented PATH, got ${poolRes.stdout}`);

  // Run install.sh --dry-run with restricted GUI PATH=/usr/bin:/bin and NVM prerelease + octal dirs
  const dryPrefix = join(fakeHome, 'install-prefix');
  await mkdir(dryPrefix, { recursive: true });
  const dryRes = await execFileAsync('bash', [
    join(REPO_ROOT, 'worker-orchestrator', 'install.sh'), '--dry-run', '--no-global', '--prefix', dryPrefix,
  ], {
    env: { HOME: fakeHome, PATH: '/usr/bin:/bin' },
  });
  assert.match(dryRes.stdout, /Dự kiến cài/);
});
