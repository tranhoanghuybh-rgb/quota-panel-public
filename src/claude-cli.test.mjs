import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  CLAUDE_CAPABILITIES,
  buildClaudeLoginCommand,
  claudeProfileHome,
  discoverClaudeProfiles,
  normalizeClaudeStatus,
  parseClaudeProfileId,
} from './claude-cli.mjs';
import { listAccounts } from './bridge.mjs';
import { purgeNativeProfile } from './profile-purge.mjs';
import { buildReadOnlySnapshot } from './quota-view.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'bin');
const WIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'windows');
const CLAUDE_BRIDGE = join(BIN_DIR, 'claude-bridge');
const POSIX_PROFILES = join(BIN_DIR, 'native_profiles.py');
const WIN_PROFILES = join(WIN_DIR, 'native_profiles.py');
const WIN_CLAUDE_BRIDGE = join(WIN_DIR, 'claude_bridge.py');

async function safePosixTempBase() {
  const uid = process.getuid?.() ?? 0;
  const candidates = [process.env.XDG_RUNTIME_DIR, `/run/user/${uid}`, homedir(), tmpdir()].filter(Boolean);
  for (const raw of candidates) {
    try {
      const dir = await realpath(raw);
      let cur = dir;
      let ok = true;
      for (;;) {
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
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

let cachedPython = null;
async function findPython() {
  if (cachedPython) return cachedPython;
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync(candidate, ['-B', '-c', 'import sys; print(sys.version_info[0])']);
      if (stdout.trim() === '3') {
        cachedPython = candidate;
        return candidate;
      }
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 executable not found');
}

async function runPython(code, args = [], env = process.env) {
  const py = await findPython();
  return execFileAsync(py, ['-B', '-c', code, ...args], {
    env: { ...env, PYTHONDONTWRITEBYTECODE: '1' },
  });
}

async function createStubCli(dir, name, body) {
  const binPath = join(dir, name);
  await writeFile(binPath, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  await chmod(binPath, 0o755);
  return binPath;
}

function stripHeredocs(src) {
  const kept = [];
  let endMarker = null;
  for (const line of src.split('\n')) {
    if (endMarker !== null) {
      if (line.trim() === endMarker) endMarker = null;
      continue;
    }
    const m = /<<-?'([A-Za-z_][A-Za-z0-9_]*)'/.exec(line);
    if (m) endMarker = m[1];
    kept.push(line);
  }
  return kept.join('\n');
}

// =============================================================================
// 1. Portability, syntax, permissions & AST safety checks
// =============================================================================

test('claude-bridge passes bash -n, executable bit, and Bash 3.2 empty-array safety', { skip: process.platform === 'win32' }, async () => {
  await execFileAsync('bash', ['-n', CLAUDE_BRIDGE]);
  const st = await stat(CLAUDE_BRIDGE);
  assert.notEqual(st.mode & 0o100, 0, 'claude-bridge must be executable');
  const npStat = await stat(POSIX_PROFILES);
  assert.notEqual(npStat.mode & 0o100, 0, 'native_profiles.py must be executable');

  const content = await readFile(CLAUDE_BRIDGE, 'utf8');
  const bashOnly = stripHeredocs(content);
  const forbidden = [
    { name: 'Bash 4+ case conversion', re: /\$\{[A-Za-z_][A-Za-z0-9_]*(?:,,|\^\^)\}/ },
    { name: 'Bash 4+ dynamic fd', re: /\bexec\s+\{[A-Za-z_][A-Za-z0-9_]*\}/ },
    { name: 'Bash 4+ declare -A', re: /\bdeclare\s+-[a-zA-Z]*A\b/ },
    { name: 'Bash 4+ mapfile/readarray', re: /\b(?:mapfile|readarray)\b/ },
    { name: 'outer-quoted empty-array guard', re: /"\$\{(?:[A-Za-z_][A-Za-z0-9_]*\[@\]|[@1])\+/ },
    { name: 'unguarded array expansion', re: /(?<!\+)"\$\{(?:EXTRA_ARGS|CANDIDATES|CMD|STATUS_CMD)\[[@*]\]\}"/ },
  ];
  for (const rule of forbidden) {
    assert.equal(rule.re.test(bashOnly), false, `claude-bridge violates Bash 3.2 rule: ${rule.name}`);
  }
});

test('Claude Python modules pass py_compile into temp cfile and Python 3.9 AST checks', async t => {
  const pycDir = await makeTempDir(t, 'claude-pyc-');
  const files = [POSIX_PROFILES, WIN_PROFILES, WIN_CLAUDE_BRIDGE];
  const snapshot = async dir => {
    try {
      return (await readdir(join(dir, '__pycache__'))).sort();
    } catch {
      return null;
    }
  };
  const beforeBin = await snapshot(BIN_DIR);
  const beforeWin = await snapshot(WIN_DIR);

  const script = [
    'import ast, os, py_compile, sys',
    'out = sys.argv[1]',
    'for idx, src in enumerate(sys.argv[2:]):',
    '    py_compile.compile(src, cfile=os.path.join(out, f"{idx}.pyc"), doraise=True)',
    '    tree = ast.parse(open(src, encoding="utf-8").read(), filename=src)',
    '    has_future = any(isinstance(n, ast.ImportFrom) and n.module == "__future__" for n in tree.body[:4])',
    '    assert has_future, f"missing __future__ annotations in {src}"',
    '    for node in ast.walk(tree):',
    '        assert type(node).__name__ != "Match", f"Python 3.10+ match in {src}"',
    '        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "realpath":',
    '            assert not any(kw.arg == "strict" for kw in node.keywords), f"realpath(strict=) in {src}"',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [pycDir, ...files]);
  assert.equal(stdout.trim(), 'OK');
  assert.deepEqual(await snapshot(BIN_DIR), beforeBin);
  assert.deepEqual(await snapshot(WIN_DIR), beforeWin);
});

// =============================================================================
// 2. Pure Node helpers (src/claude-cli.mjs)
// =============================================================================

test('parseClaudeProfileId and claudeProfileHome validate IDs and resolve cross-OS paths', () => {
  assert.deepEqual(parseClaudeProfileId('claude1'), { id: 'claude1', kind: 'claude', number: 1, account: 'acc1' });
  assert.deepEqual(parseClaudeProfileId('claude12'), { id: 'claude12', kind: 'claude', number: 12, account: 'acc12' });
  for (const bad of ['claude', 'claude0', 'claude-1', 'claude1a', 'gemini1', 'codex1', '', null, 42]) {
    assert.equal(parseClaudeProfileId(bad), null, `expected null for ${String(bad)}`);
  }
  assert.equal(claudeProfileHome('/mock-home', 1, 'linux'), '/mock-home/.claude');
  assert.equal(claudeProfileHome('/mock-home', 3, 'linux'), '/mock-home/.claude-acc3');
  assert.equal(claudeProfileHome('C:\\Users\\user', 1, 'win32'), 'C:\\Users\\user\\.claude');
  assert.equal(claudeProfileHome('C:\\Users\\user', 2, 'win32'), 'C:\\Users\\user\\.claude-acc2');
});

test('discoverClaudeProfiles finds claude1..N sorted, checks auth markers, and refuses symlinks', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-discover-');
  const outside = await makeTempDir(t, 'claude-outside-');
  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.claude-acc1'), { recursive: true });
  await mkdir(join(home, '.claude-acc10'), { recursive: true });
  await mkdir(join(home, '.claude-acc2'), { recursive: true });
  await symlink(outside, join(home, '.claude-acc3'));

  await writeFile(join(home, '.claude', '.credentials.json'), '{"token":"test-cred-001"}\n');
  await writeFile(join(home, '.claude-acc10', 'credentials.json'), '{"token":"test-cred-010"}\n');
  await writeFile(join(home, '.claude-acc2', 'credentials.json'), '');

  const found = discoverClaudeProfiles({ home, platform: 'linux' });
  assert.deepEqual(found.map(p => p.id), ['claude1', 'claude2', 'claude10']);
  assert.equal(found[0].hasAuth, true);
  assert.equal(found[1].hasAuth, false);
  assert.equal(found[2].hasAuth, true);
  assert.equal(found[0].envVar, 'CLAUDE_CONFIG_DIR');
  assert.equal(found[0].home, join(home, '.claude'));
  assert.equal(found[1].home, join(home, '.claude-acc2'));
});

test('buildClaudeLoginCommand and normalizeClaudeStatus produce isolated commands and capability rows', () => {
  const cmd = buildClaudeLoginCommand({
    account: 'acc2',
    home: '/mock-home',
    env: { CLAUDE_BIN_OVERRIDE: '/opt/bin/claude' },
    platform: 'linux',
  });
  assert.equal(cmd.id, 'claude2');
  assert.equal(cmd.command, '/opt/bin/claude');
  assert.deepEqual(cmd.args, ['auth', 'login']);
  assert.deepEqual(cmd.env, { CLAUDE_CONFIG_DIR: '/mock-home/.claude-acc2' });
  assert.throws(() => buildClaudeLoginCommand({ account: 'acc0', home: '/mock-home' }));

  const norm = normalizeClaudeStatus({
    engine: 'claude',
    binary: '/opt/bin/claude',
    entries: [
      { id: 'claude2', status: 'COOLDOWN', has_auth: true, cooldown_remaining_seconds: 120, home: '/mock-home/.claude-acc2' },
      { id: 'claude1', status: 'READY', has_auth: true, cooldown_remaining_seconds: 0, home: '/mock-home/.claude' },
      { id: 'invalid', status: 'READY' },
    ],
  });
  assert.equal(norm.engine, 'claude');
  assert.equal(norm.available, true);
  assert.deepEqual(norm.entries.map(e => e.id), ['claude1', 'claude2']);
  assert.equal(norm.entries[1].cooldownRemainingSeconds, 120);
  assert.deepEqual(norm.entries[0].caps, CLAUDE_CAPABILITIES);
});

// =============================================================================
// 3. POSIX native_profiles.py & claude-bridge execution, cooldown & symlinks
// =============================================================================

test('POSIX native_profiles.py reserves private 0o700 profiles and reports capabilities', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-np-');
  const binDir = await makeTempDir(t, 'claude-bin-');
  const stub = await createStubCli(binDir, 'claude', 'echo ok');

  const script = [
    'import json, os, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import native_profiles as np',
    'home = sys.argv[2]',
    'assert np.parse_native_cli_id("claude2") == ("claude", 2)',
    'assert np.parse_native_cli_id("claude0") is None',
    'r1 = np.reserve_next_profile(home, "claude")',
    'r2 = np.reserve_next_profile(home, "claude")',
    'open(os.path.join(r1["home"], ".credentials.json"), "w").write("{\\"k\\":\\"test-cred-001\\"}")',
    'open(os.path.join(r2["home"], "credentials.json"), "w").write("{\\"k\\":\\"test-cred-002\\"}")',
    'entries = np.capability_entries(home, "claude", cooldown_fn=lambda cid: 90 if cid == "claude2" else 0, env={"CLAUDE_BIN_OVERRIDE": sys.argv[3]})',
    'print(json.dumps({"r1": r1, "r2": r2, "entries": entries}))',
  ].join('\n');
  const { stdout } = await runPython(script, [BIN_DIR, home, stub]);
  const data = JSON.parse(stdout);
  assert.equal(data.r1.id, 'claude1');
  assert.equal(data.r1.home, join(home, '.claude'));
  assert.equal(data.r2.id, 'claude2');
  assert.equal(data.r2.home, join(home, '.claude-acc2'));
  assert.equal((await stat(data.r1.home)).mode & 0o777, 0o700);
  assert.equal((await stat(data.r2.home)).mode & 0o777, 0o700);
  assert.equal(data.entries[0].status, 'READY');
  assert.equal(data.entries[1].status, 'COOLDOWN');
  assert.equal(data.entries[1].cooldown_remaining_seconds, 90);
  assert.deepEqual(data.entries[0].caps, CLAUDE_CAPABILITIES);
});

test('POSIX claude-bridge isolates CLAUDE_CONFIG_DIR, handles 429 cooldown failover, and rejects symlinks', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-bridge-home-');
  const work = await makeTempDir(t, 'claude-bridge-cwd-');
  const binDir = await makeTempDir(t, 'claude-bridge-bin-');
  const outside = await makeTempDir(t, 'claude-bridge-sym-');

  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.claude-acc2'), { recursive: true });
  await symlink(outside, join(home, '.claude-acc3'));
  await writeFile(join(home, '.claude', '.credentials.json'), '{"auth":"test-cred-001"}\n');
  await writeFile(join(home, '.claude-acc2', '.credentials.json'), '{"auth":"test-cred-002"}\n');

  const stub = await createStubCli(binDir, 'claude', `
if [[ "\${CLAUDE_CONFIG_DIR:-}" == *".claude" ]]; then
  echo "HTTP 429 rate_limit_exceeded" >&2
  exit 1
fi
printf 'DIR=%s|GEMINI=%s|ARGS=%s\n' "\${CLAUDE_CONFIG_DIR:-}" "\${GEMINI_CLI_HOME:-unset}" "$*"
`);

  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_BIN_OVERRIDE: stub,
    GEMINI_CLI_HOME: '/should-be-unset',
    BRIDGE_COOLDOWN_SEC: '300',
  };

  // Auto failover: acc1 hits 429 -> writes cooldown -> automatically falls back to acc2
  const run = await execFileAsync(CLAUDE_BRIDGE, ['--account', 'auto', '--role', 'fast', '--plan', '--raw', '--cwd', work, 'hello'], { env });
  assert.match(run.stdout, new RegExp(`DIR=${join(home, '.claude-acc2').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(run.stdout, /GEMINI=unset/);
  assert.match(run.stdout, /--model claude-haiku-4-5/);
  assert.match(run.stdout, /--permission-mode plan/);

  // Status --json reflects acc1 COOLDOWN and acc2 READY
  const stRes = await execFileAsync(CLAUDE_BRIDGE, ['--status', '--json'], { env });
  const parsed = JSON.parse(stRes.stdout);
  assert.equal(parsed.engine, 'claude');
  assert.deepEqual(parsed.entries.map(e => [e.id, e.status]), [['claude1', 'COOLDOWN'], ['claude2', 'READY']]);
  assert.ok(parsed.entries[0].cooldown_remaining_seconds > 0);

  // Reset cooldown clears acc1 back to READY
  await execFileAsync(CLAUDE_BRIDGE, ['--reset-cooldown', 'acc1'], { env });
  const stAfter = JSON.parse((await execFileAsync(CLAUDE_BRIDGE, ['--status', '--json'], { env })).stdout);
  assert.equal(stAfter.entries[0].status, 'READY');

  // Symlinked profile acc3 is rejected
  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--account', 'acc3', '--raw', '--cwd', work, 'hello'], { env }),
    err => err.code === 1 && /Unsafe or missing profile/.test(err.stderr),
  );
});

// =============================================================================
// 4. Windows parity adapter (windows/claude_bridge.py)
// =============================================================================

test('Windows claude_bridge.py executes with isolated env, secret redaction, quota cooldown, and safe DACL parent rule', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'win-claude-home-');
  const local = await makeTempDir(t, 'win-claude-local-');
  const work = await makeTempDir(t, 'win-claude-cwd-');
  const binDir = await makeTempDir(t, 'win-claude-bin-');
  const outside = await makeTempDir(t, 'win-claude-sym-');

  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.claude-acc2'), { recursive: true });
  await symlink(outside, join(home, '.claude-acc3'));
  await writeFile(join(home, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');
  await writeFile(join(home, '.claude-acc2', '.credentials.json'), '{"k":"test-cred-002"}\n');

  const stub = await createStubCli(binDir, 'claude', `
if [[ "\${CLAUDE_CONFIG_DIR:-}" == *".claude" ]]; then
  echo "429 quota exceeded Bearer test-cred-001" >&2
  exit 1
fi
echo "OK dir=\${CLAUDE_CONFIG_DIR:-} auth=Bearer test-cred-002"
`);

  const script = [
    'import json, os, sys',
    'from time import monotonic',
    'sys.path.insert(0, sys.argv[1])',
    'import claude_bridge, paths, winfs',
    'home, local, work, stub = sys.argv[2:6]',
    'r = paths.roots(home=home, local=local)',
    'secured = []',
    'orig_ensure = winfs.ensure_private_dir',
    'def spy_ensure(p):',
    '    secured.append(os.path.abspath(str(p)))',
    '    return orig_ensure(p)',
    'winfs.ensure_private_dir = spy_ensure',
    'env = {"PATH": os.environ.get("PATH", ""), "CLAUDE_BIN_OVERRIDE": stub}',
    'res_quota = claude_bridge.execute(r, {"account": "acc1", "prompt": "hi", "raw": True, "cwd": work, "env": env}, monotonic() + 30)',
    'res_ok = claude_bridge.execute(r, {"account": "acc2", "prompt": "hi", "raw": True, "cwd": work, "env": env}, monotonic() + 30)',
    'res_sym = claude_bridge.execute(r, {"account": "acc3", "prompt": "hi", "raw": True, "cwd": work, "env": env}, monotonic() + 30)',
    'st = claude_bridge.status(r, monotonic() + 30, env=env)',
    'assert os.path.abspath(str(r.base.parent)) not in secured, f"ensure_private_dir called on roots.base.parent: {secured}"',
    'print(json.dumps({"quota": res_quota, "ok": res_ok, "sym": res_sym, "status": st}))',
  ].join('\n');

  const { stdout } = await runPython(script, [WIN_DIR, home, local, work, stub]);
  const out = JSON.parse(stdout);
  assert.equal(out.quota.exit_code, 75);
  assert.equal(out.quota.reason, 'QUOTA');
  assert.equal(out.quota.stderr.includes('test-cred-001'), false, 'stderr secret must be redacted');
  assert.equal(out.ok.exit_code, 0);
  assert.match(out.ok.output, /dir=.*\.claude-acc2/);
  assert.equal(out.ok.output.includes('test-cred-002'), false, 'stdout secret must be redacted');
  assert.equal(out.sym.exit_code, 1);
  assert.equal(out.sym.reason, 'INVALID_PROFILE');
  assert.deepEqual(out.status.entries.map(e => [e.id, e.status]), [['claude1', 'COOLDOWN'], ['claude2', 'READY']]);
  assert.deepEqual(out.status.entries[0].caps, CLAUDE_CAPABILITIES);
});

test('POSIX native_profiles.py CLI subcommands (list, home, reserve, find) and claude-bridge --add-account/--file/--timeout', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-cli-sub-');
  const work = await makeTempDir(t, 'claude-cli-cwd-');
  const binDir = await makeTempDir(t, 'claude-cli-bin-');
  const promptFile = join(work, 'prompt.txt');
  await writeFile(promptFile, 'file-prompt-payload');

  const stub = await createStubCli(binDir, 'claude', `
if [[ "\${1:-}" == "auth" && "\${2:-}" == "login" ]]; then
  printf 'LOGIN_DIR=%s\n' "\${CLAUDE_CONFIG_DIR:-}"
  exit 0
fi
if [[ "$*" == *"SLEEP_TRIGGER"* ]]; then
  sleep 5
fi
printf 'OUT=%s|DIR=%s\n' "$*" "\${CLAUDE_CONFIG_DIR:-}"
`);

  const env = { ...process.env, HOME: home, CLAUDE_BIN_OVERRIDE: stub };

  const foundBin = await execFileAsync(POSIX_PROFILES, ['find', 'claude', '--home', home], { env });
  assert.equal(foundBin.stdout.trim(), stub);

  const reserved = await execFileAsync(POSIX_PROFILES, ['reserve', 'claude', '--home', home], { env });
  assert.equal(reserved.stdout.trim(), 'acc1');
  const homePath = await execFileAsync(POSIX_PROFILES, ['home', 'claude', 'acc2', '--home', home], { env });
  assert.equal(homePath.stdout.trim(), join(home, '.claude-acc2'));

  const addRes = await execFileAsync(CLAUDE_BRIDGE, ['--add-account'], { env });
  assert.equal(addRes.stdout.trim(), `LOGIN_DIR=${join(home, '.claude-acc2')}`);

  const listed = JSON.parse((await execFileAsync(POSIX_PROFILES, ['list', 'claude', '--json', '--home', home], { env })).stdout);
  assert.deepEqual(listed.map(p => p.id), ['claude1', 'claude2']);

  const fileRes = await execFileAsync(CLAUDE_BRIDGE, ['--account', 'acc1', '--file', promptFile, '--raw', '--json', '--cwd', work], { env });
  assert.match(fileRes.stdout, /file-prompt-payload/);
  assert.match(fileRes.stdout, /--output-format json/);

  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--account', 'acc1', '--timeout', '1', '--raw', '--cwd', work, 'SLEEP_TRIGGER'], { env }),
    err => err.code === 124,
  );
  const stAfterTimeout = JSON.parse((await execFileAsync(CLAUDE_BRIDGE, ['--status', '--json'], { env })).stdout);
  assert.equal(stAfterTimeout.entries[0].cooldown_remaining_seconds, 0, 'timeout must not falsely trigger quota cooldown');
});

// =============================================================================
// 5. Wave 2A Blocker & Minor Regressions (BatBadBut, Symlinks, Quota, Parity)
// =============================================================================

test('Windows claude discovery refuses .cmd/.bat/.ps1, resolves npm [node, entry.js], and preserves multiline metachar prompts', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'win-claude-npm-home-');
  const local = await makeTempDir(t, 'win-claude-npm-local-');
  const work = await makeTempDir(t, 'win-claude-npm-cwd-');
  const npmDir = await makeTempDir(t, 'win-claude-npm-prefix-');

  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');

  // Create decoy .cmd/.bat/.ps1 shims plus real node + @anthropic-ai/claude-code/cli.js
  const cmdShim = join(npmDir, 'claude.cmd');
  const batShim = join(npmDir, 'claude.bat');
  const ps1Shim = join(npmDir, 'claude.ps1');
  await writeFile(cmdShim, '@echo off\r\necho SHOULD_NEVER_RUN\r\n', { mode: 0o755 });
  await writeFile(batShim, '@echo off\r\necho SHOULD_NEVER_RUN\r\n', { mode: 0o755 });
  await writeFile(ps1Shim, 'Write-Host SHOULD_NEVER_RUN\n', { mode: 0o755 });

  const pkgDir = join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'cli.js' } }));
  const entryJs = join(pkgDir, 'cli.js');
  await writeFile(entryJs, 'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), dir: process.env.CLAUDE_CONFIG_DIR }));\n');
  await symlink(process.execPath, join(npmDir, 'node'));

  const script = [
    'import json, os, sys',
    'from time import monotonic',
    'sys.path.insert(0, sys.argv[1])',
    'import claude_bridge, native_profiles as np, paths, process',
    'home, local, work, npm_dir, cmd_shim, bat_shim, ps1_shim = sys.argv[2:9]',
    'for bad in (cmd_shim, bat_shim, ps1_shim):',
    '    assert np.find_cli_command("claude", home=home, env={"CLAUDE_BIN_OVERRIDE": bad, "PATH": npm_dir}) is None',
    '    assert np.find_cli_binary("claude", home=home, env={"CLAUDE_BIN_OVERRIDE": bad, "PATH": npm_dir}) is None',
    'env = {"PATH": npm_dir, "npm_config_prefix": npm_dir}',
    'resolved = np.find_cli_command("claude", home=home, env=env)',
    'assert resolved is not None and len(resolved) == 2 and resolved[1].endswith("cli.js"), resolved',
    'launcher_cmd = [sys.executable, "-I", "-B", "-c", claude_bridge._ENV_LAUNCHER, "CLAUDE_CONFIG_DIR", home, cmd_shim]',
    'bad_run = process.run_managed(launcher_cmd, cwd=work, env=env, timeout_s=10)',
    'assert bad_run.returncode == 126, bad_run.returncode',
    'r = paths.roots(home=home, local=local)',
    'tricky = "line1 & echo PWNED | %OS%\\nline2 \\"quoted\\" > nope"',
    'res = claude_bridge.execute(r, {"account": "acc1", "prompt": tricky, "raw": False, "cwd": work, "env": env}, monotonic() + 30)',
    'print(json.dumps({"resolved": resolved, "res": res}))',
  ].join('\n');

  const { stdout } = await runPython(script, [WIN_DIR, home, local, work, npmDir, cmdShim, batShim, ps1Shim]);
  const out = JSON.parse(stdout);
  assert.equal(out.res.exit_code, 0, out.res.stderr);
  const payload = JSON.parse(out.res.output);
  const pIdx = payload.argv.indexOf('-p');
  assert.notEqual(pIdx, -1);
  assert.match(payload.argv[pIdx + 1], /line1 & echo PWNED \| %OS%\nline2 "quoted" > nope/);
  assert.match(payload.argv[pIdx + 1], /\n---\n/);
  assert.equal(payload.dir, join(home, '.claude'));
});

test('POSIX claude-bridge blocks symlink COOLDOWN_DIR deletion, honors XDG_STATE_HOME, rejects unknown flags & binaryless --add-account', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-sec-home-');
  const outside = await makeTempDir(t, 'claude-sec-outside-');
  const xdgState = await makeTempDir(t, 'claude-sec-xdg-');
  const work = await makeTempDir(t, 'claude-sec-cwd-');
  const binDir = await makeTempDir(t, 'claude-sec-bin-');

  const sentinel = join(outside, 'claude-acc1.until');
  await writeFile(sentinel, '9999999999\n');
  await mkdir(join(home, '.local', 'state', 'agent-bridge'), { recursive: true });
  await symlink(outside, join(home, '.local', 'state', 'agent-bridge', 'cooldowns'));

  const env = { ...process.env, HOME: home, XDG_STATE_HOME: '' };
  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--reset-cooldown', 'acc1'], { env }),
    err => err.code === 1,
  );
  assert.equal(await readFile(sentinel, 'utf8'), '9999999999\n', 'symlinked cooldowns target must NOT be deleted');

  // Fresh XDG_STATE_HOME: --status must NOT create cooldowns dir at startup
  const xdgEnv = { ...process.env, HOME: home, XDG_STATE_HOME: xdgState };
  await execFileAsync(CLAUDE_BRIDGE, ['--status', '--json'], { env: xdgEnv });
  const xdgCdDir = join(xdgState, 'agent-bridge', 'cooldowns');
  await assert.rejects(stat(xdgCdDir), { code: 'ENOENT' });

  // write_cooldown validates keys and creates 0700 dir + 0600 file; unknown flag rejected
  const checkPy = [
    'import sys; sys.path.insert(0, sys.argv[1]); import native_profiles as np',
    'try:',
    '    np.write_cooldown(sys.argv[2], "../escape", 60)',
    '    raise SystemExit("should have rejected traversal key")',
    'except ValueError:',
    '    pass',
    'np.write_cooldown(sys.argv[2], "claude-acc1", 120)',
    'assert np.read_cooldown(sys.argv[2], "claude-acc1") > 0',
  ].join('\n');
  await runPython(checkPy, [BIN_DIR, xdgCdDir]);
  assert.equal((await stat(xdgCdDir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(xdgCdDir, 'claude-acc1.until'))).mode & 0o777, 0o600);

  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--unknown-flag', 'hi'], { env: xdgEnv }),
    err => err.code === 1 && /Unknown option/.test(err.stderr),
  );

  // --add-account without CLI binary must exit 75 and leave NO orphaned ~/.claude dir
  const noBinEnv = { PATH: '/usr/bin:/bin', HOME: home, XDG_STATE_HOME: xdgState };
  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--add-account'], { env: noBinEnv }),
    err => err.code === 75,
  );
  await assert.rejects(stat(join(home, '.claude')), { code: 'ENOENT' });

  // Windows --add-account without binary & symlinked cooldown ancestor rejection
  const winLocal = await makeTempDir(t, 'win-claude-sec-local-');
  const winScript = [
    'import os, sys; sys.path.insert(0, sys.argv[1]); import claude_bridge, paths',
    'home, local, outside = sys.argv[2:5]',
    'os.environ["USERPROFILE"] = home; os.environ["LOCALAPPDATA"] = local; os.environ["PATH"] = "/nonexistent"',
    'os.environ.pop("CLAUDE_BIN_OVERRIDE", None)',
    'assert claude_bridge.main(["--add-account"]) == 75',
    'assert not os.path.exists(os.path.join(home, ".claude"))',
    'r = paths.roots(home=home, local=local)',
    'os.makedirs(r.base, exist_ok=True)',
    'os.symlink(outside, r.state)',
    'assert claude_bridge.main(["--reset-cooldown", "acc1"]) == 1',
  ].join('\n');
  await runPython(winScript, [WIN_DIR, home, winLocal, outside]);
  assert.equal(await readFile(sentinel, 'utf8'), '9999999999\n');

  // Reset XDG cooldown, then double-dash allows literal prompt starting with '-'
  await execFileAsync(CLAUDE_BRIDGE, ['--reset-cooldown', 'acc1'], { env: xdgEnv });
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');
  const echoStub = await createStubCli(binDir, 'claude', 'printf "ARGS=%s\\n" "$*"');
  const dashRes = await execFileAsync(CLAUDE_BRIDGE, ['--account', 'acc1', '--raw', '--cwd', work, '--', '--literal-prompt'], {
    env: { ...xdgEnv, CLAUDE_BIN_OVERRIDE: echoStub },
  });
  assert.match(dashRes.stdout, /--literal-prompt/);
});

test('POSIX & Windows Claude bridges avoid false quota cooldowns on quota-panel/429 errors and block unsafe mid-run retries', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-q-home-');
  const local = await makeTempDir(t, 'claude-q-local-');
  const work = await makeTempDir(t, 'claude-q-cwd-');
  const binDir = await makeTempDir(t, 'claude-q-bin-');
  const traceFile = join(work, 'trace.log');

  await mkdir(join(home, '.claude'), { recursive: true });
  await mkdir(join(home, '.claude-acc2'), { recursive: true });
  await writeFile(join(home, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');
  await writeFile(join(home, '.claude-acc2', '.credentials.json'), '{"k":"test-cred-002"}\n');

  // Stub 1: ordinary failure mentioning repo name 'quota-panel' and line '429'
  const falseQuotaStub = await createStubCli(binDir, 'claude-false', `
printf 'CALL:%s\\n' "\${CLAUDE_CONFIG_DIR:-}" >> ${JSON.stringify(traceFile)}
echo "FAIL /repo/quota-panel/src/app.mjs:429 assertion failed"
echo "Test error in quota-panel line 429" >&2
exit 2
`);
  const envFalse = { ...process.env, HOME: home, CLAUDE_BIN_OVERRIDE: falseQuotaStub };
  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--account', 'auto', '--raw', '--cwd', work, 'fix bug'], { env: envFalse }),
    err => err.code === 2,
  );
  assert.equal((await readFile(traceFile, 'utf8')).trim().split('\n').length, 1, 'must NOT retry acc2 on non-quota error');
  const stFalse = JSON.parse((await execFileAsync(CLAUDE_BRIDGE, ['--status', '--json'], { env: envFalse })).stdout);
  assert.equal(stFalse.entries[0].status, 'READY', 'must NOT falsely cooldown acc1');

  // Stub 2: work already started on stdout + real 429 on stderr -> cooldown YES, auto-retry NO!
  await writeFile(traceFile, '');
  const midRunStub = await createStubCli(binDir, 'claude-midrun', `
printf 'CALL:%s\\n' "\${CLAUDE_CONFIG_DIR:-}" >> ${JSON.stringify(traceFile)}
echo "Edited src/app.mjs successfully"
echo "HTTP 429 rate_limit_exceeded" >&2
exit 1
`);
  const envMid = { ...process.env, HOME: home, CLAUDE_BIN_OVERRIDE: midRunStub };
  await assert.rejects(
    execFileAsync(CLAUDE_BRIDGE, ['--account', 'auto', '--raw', '--cwd', work, 'edit file'], { env: envMid }),
    err => err.code === 75 && /Edited src\/app\.mjs/.test(err.stdout),
  );
  assert.equal((await readFile(traceFile, 'utf8')).trim().split('\n').length, 1, 'must NOT auto-retry acc2 after stdout work started');
  const stMid = JSON.parse((await execFileAsync(CLAUDE_BRIDGE, ['--status', '--json'], { env: envMid })).stdout);
  assert.equal(stMid.entries[0].status, 'COOLDOWN', 'real 429 should cooldown acc1');

  // Windows parity: non-quota failure & mid-run unsafe quota check
  const winScript = [
    'import json, os, sys; from time import monotonic',
    'sys.path.insert(0, sys.argv[1]); import claude_bridge, paths',
    'home, local, work, false_stub, mid_stub = sys.argv[2:7]',
    'r = paths.roots(home=home, local=local)',
    'r1 = claude_bridge.execute(r, {"account": "auto", "prompt": "hi", "raw": True, "cwd": work, "env": {"PATH": os.environ.get("PATH", ""), "CLAUDE_BIN_OVERRIDE": false_stub}}, monotonic() + 30)',
    'r2 = claude_bridge.execute(r, {"account": "auto", "prompt": "hi", "raw": True, "cwd": work, "env": {"PATH": os.environ.get("PATH", ""), "CLAUDE_BIN_OVERRIDE": mid_stub}}, monotonic() + 30)',
    'print(json.dumps({"r1": r1, "r2": r2}))',
  ].join('\n');
  const { stdout } = await runPython(winScript, [WIN_DIR, home, local, work, falseQuotaStub, midRunStub]);
  const w = JSON.parse(stdout);
  assert.equal(w.r1.exit_code, 2);
  assert.equal(w.r1.reason, 'CLAUDE_FAILED');
  assert.equal(w.r1.safe_retry, false);
  assert.equal(w.r2.exit_code, 75);
  assert.equal(w.r2.reason, 'QUOTA');
  assert.equal(w.r2.safe_retry, false);
  assert.equal(w.r2.effects, 'unknown');
});

test('POSIX worker-bridge honors hidden claude1, flag order --login, scoped --reset-cooldown, --requires, --engine auto, and install.sh .claude* guard', { skip: process.platform === 'win32' }, async t => {
  const safeBase = await safePosixTempBase();
  const home = await makeTempDir(t, '.wb-claude-home-', safeBase);
  const work = await makeTempDir(t, 'wb-claude-cwd-');
  const binDir = await makeTempDir(t, 'wb-claude-bin-');
  const localBin = join(home, '.local', 'bin');
  const stateDir = join(home, '.local', 'state', 'agent-bridge');
  const cdDir = join(stateDir, 'cooldowns');

  await mkdir(localBin, { recursive: true });
  await mkdir(cdDir, { recursive: true });
  await chmod(join(home, '.local', 'state'), 0o700);
  await chmod(stateDir, 0o700);
  await chmod(cdDir, 0o700);
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n');

  // Install symlinked/copied bridge scripts into home/.local/bin so worker-bridge uses isolated home
  for (const name of ['worker-bridge', 'claude-bridge', 'gemini-bridge', 'native_profiles.py', 'bridge_pools.py', 'bridge_slots.py', 'bridge_state.py', 'bridge_platform.py', 'cline_profiles.py']) {
    const content = await readFile(join(BIN_DIR, name));
    const dest = join(localBin, name);
    await writeFile(dest, content, { mode: 0o755 });
    await chmod(dest, 0o755);
  }
  const codexMarker = join(work, 'codex-called.txt');
  await createStubCli(localBin, 'codex-bridge', `echo "CODEX:$*" > ${JSON.stringify(codexMarker)}`);

  const claudeStub = await createStubCli(binDir, 'claude', `
if [[ "\${1:-}" == "auth" && "\${2:-}" == "login" ]]; then
  echo "CLAUDE_LOGIN:\${CLAUDE_CONFIG_DIR:-}"
  exit 0
fi
echo "CLAUDE_OK:\${CLAUDE_CONFIG_DIR:-}"
`);
  const wb = join(localBin, 'worker-bridge');
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: '', CLAUDE_BIN_OVERRIDE: claudeStub, CODEX_BIN_OVERRIDE: '/nonexistent', CLINE_BIN_OVERRIDE: '/nonexistent' };

  // 1. Flag order: --login acc1 --engine claude routes to claude-bridge, NOT codex-bridge
  const loginRes = await execFileAsync(wb, ['--login', 'acc1', '--engine', 'claude'], { env });
  assert.equal(loginRes.stdout.trim(), `CLAUDE_LOGIN:${join(home, '.claude')}`);
  await assert.rejects(stat(codexMarker), { code: 'ENOENT' });

  // 2. Scoped --reset-cooldown: --engine claude --reset-cooldown leaves codex/cline/gemini intact
  const future = `${Math.floor(Date.now() / 1000) + 1800}\n`;
  for (const f of ['claude-acc1.until', 'codex-acc1.until', 'cline.until', 'gemini-acc1.until']) {
    await writeFile(join(cdDir, f), future, { mode: 0o600 });
  }
  await execFileAsync(wb, ['--engine', 'claude', '--reset-cooldown'], { env });
  await assert.rejects(stat(join(cdDir, 'claude-acc1.until')), { code: 'ENOENT' });
  for (const f of ['codex-acc1.until', 'cline.until', 'gemini-acc1.until']) {
    assert.ok((await stat(join(cdDir, f))).isFile(), `${f} must remain intact`);
  }

  // 3. --requires view_image rejects claude with NO_CAPABILITY
  await assert.rejects(
    execFileAsync(wb, ['--engine', 'claude', '--requires', 'view_image', '--cwd', work, '--raw', 'hi'], { env }),
    err => err.code === 1 && /NO_CAPABILITY view_image/.test(err.stderr),
  );

  // 4. --engine auto routes to claude1 when codex/cline unavailable
  const autoRes = await execFileAsync(wb, ['--engine', 'auto', '--role', 'code', '--cwd', work, '--raw', 'hi'], { env });
  assert.equal(autoRes.stdout.trim(), `CLAUDE_OK:${join(home, '.claude')}`);

  // 5. Hidden claude1 in priority.json is suppressed from --status stdout & stderr READY detail
  await writeFile(
    join(stateDir, 'priority.json'),
    JSON.stringify({ version: 2, order: ['codex1', 'cline', 'claude1'], hidden: ['claude1'] }),
    { mode: 0o600 },
  );
  const stHidden = await execFileAsync(wb, ['--status'], { env });
  assert.equal(stHidden.stdout.includes('claude1 =>'), false, `hidden claude1 must not show on stdout: ${stHidden.stdout}`);
  assert.equal(/claude1.*disabled READY/.test(stHidden.stderr), false, `hidden claude1 must not show disabled READY: ${stHidden.stderr}`);
  const capsHidden = JSON.parse((await execFileAsync(wb, ['--capabilities'], { env })).stdout);
  const claudeCap = capsHidden.entries.find(e => e.id === 'claude1');
  assert.equal(claudeCap?.status, 'disabled');
  assert.equal(claudeCap?.runtime, null);

  // 6. Windows worker_bridge --engine claude --reset-cooldown scopes to claude & refuses symlinked cooldowns ancestor
  const winHome = await makeTempDir(t, 'win-wb-cd-home-');
  const winLocal = await makeTempDir(t, 'win-wb-cd-local-');
  const winResetScript = [
    'import os, sys; from time import monotonic',
    'sys.path.insert(0, sys.argv[1]); import native_profiles as np, paths, worker_bridge',
    'home, local = sys.argv[2:4]',
    'r = paths.roots(home=home, local=local)',
    'np.write_cooldown(r, "claude-acc1", 300)',
    'np.write_cooldown(r, "gemini-acc1", 300)',
    'assert worker_bridge._show(r, {"engine": "claude", "account": "auto", "reset_cooldown": True}, monotonic() + 10) == 0',
    'assert np.read_cooldown(r, "claude-acc1") == 0',
    'assert np.read_cooldown(r, "gemini-acc1") > 0',
  ].join('\n');
  await runPython(winResetScript, [WIN_DIR, winHome, winLocal]);

  // 7. bridge_pools.py mode 0755 & install.sh rejects .claude* protected prefix
  assert.equal((await stat(join(BIN_DIR, 'bridge_pools.py'))).mode & 0o777, 0o755);
  await assert.rejects(
    execFileAsync('bash', [join(REPO_ROOT, 'worker-orchestrator', 'install.sh'), '--dry-run', '--prefix', join(home, '.claude-acc2')], { env }),
    err => err.code === 1 && /bảo vệ/.test(err.stderr),
  );
});

test('BLOCKER-2 end-to-end: authenticated claude1..N surface in POSIX & Windows snapshots, worker-bridge --list-engines, and Windows listAccounts', { skip: process.platform === 'win32' }, async t => {
  const safeBase = await safePosixTempBase();
  const home = await makeTempDir(t, '.qp-claude-e2e-', safeBase);
  const localBin = join(home, '.local', 'bin');
  const binDir = await makeTempDir(t, 'qp-claude-e2e-bin-');
  await mkdir(localBin, { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.claude'), { recursive: true, mode: 0o700 });
  await mkdir(join(home, '.claude-acc2'), { recursive: true, mode: 0o700 });
  await writeFile(join(home, '.claude', '.credentials.json'), '{"k":"test-cred-001"}\n', { mode: 0o600 });
  // claude2 has NO auth file -> must NOT surface in snapshot until logged in!
  for (const name of ['worker-bridge', 'claude-bridge', 'gemini-bridge', 'native_profiles.py', 'bridge_pools.py', 'bridge_slots.py', 'bridge_state.py', 'bridge_platform.py', 'cline_profiles.py']) {
    const dest = join(localBin, name);
    await writeFile(dest, await readFile(join(BIN_DIR, name)), { mode: 0o755 });
    await chmod(dest, 0o755);
  }
  const claudeStub = await createStubCli(binDir, 'claude', 'echo ok');

  // 1. POSIX pools.mjs readSnapshot surfaces claude1 with metricKind='unsupported' & allows hide/restore
  const poolsSrc = (await readFile(join(REPO_ROOT, 'src', 'pools.mjs'), 'utf8'))
    .replace('home = Path(pwd.getpwuid(os.getuid()).pw_dir)', `home = Path(${JSON.stringify(home)})`);
  const poolsMod = join(home, 'pools.mjs');
  const prioMod = join(home, 'priority.mjs');
  await writeFile(poolsMod, poolsSrc, 'utf8');
  await writeFile(prioMod, await readFile(join(REPO_ROOT, 'src', 'priority.mjs'), 'utf8'), 'utf8');
  const { deletePool, restoreCard } = await import(pathToFileURL(poolsMod).href);
  const { readSnapshot } = await import(pathToFileURL(prioMod).href);

  const snap = await readSnapshot();
  assert.deepEqual(snap.order, ['claude1']);
  assert.equal(snap.rows[0].engine, 'claude');
  assert.equal(snap.rows[0].metricKind, 'unsupported');
  assert.equal(snap.canWrite, true);

  // 2. POSIX worker-bridge --list-engines --json surfaces claude1 READY (and deduplicates in --status)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: '', CLAUDE_BIN_OVERRIDE: claudeStub };
  const listed = JSON.parse((await execFileAsync(join(localBin, 'worker-bridge'), ['--list-engines', '--json'], { env })).stdout);
  const c1 = listed.find(r => r.id === 'claude1');
  assert.ok(c1);
  assert.equal(c1.pool, 'claude');
  assert.equal(c1.status, 'READY');
  assert.equal(c1.capacity, 2);
  const statusOut = (await execFileAsync(join(localBin, 'worker-bridge'), ['--status'], { env })).stdout;
  assert.equal(statusOut.split('claude1 =>').length - 1, 1, 'claude1 must appear exactly once in --status');

  // Hide and restore claude1 non-destructively
  const hiddenSnap = await deletePool(snap.revision, 'claude1');
  assert.deepEqual(hiddenSnap.order, []);
  assert.deepEqual(hiddenSnap.hidden, ['claude1']);
  assert.ok((await stat(join(home, '.claude', '.credentials.json'))).isFile());
  const restoredSnap = await restoreCard(hiddenSnap.revision, 'claude1');
  assert.deepEqual(restoredSnap.order, ['claude1']);

  // 3. Windows registry.py + rpc.py pools.snapshot/delete/restore + quota-view + listAccounts (zero Codex!)
  const winLocal = await makeTempDir(t, 'qp-claude-win-local-');
  const winScript = [
    'import json, sys; from time import monotonic',
    'sys.path.insert(0, sys.argv[1]); import paths, rpc',
    'r = paths.roots(home=sys.argv[2], local=sys.argv[3])',
    's1 = rpc.dispatch(r, {"id": "1", "version": 1, "action": "pools.snapshot", "args": {}, "timeoutMs": 5000}, monotonic() + 5)',
    's2 = rpc.dispatch(r, {"id": "2", "version": 1, "action": "pools.delete", "args": {"revision": s1["data"]["revision"], "id": "claude1"}, "timeoutMs": 5000}, monotonic() + 5)',
    's3 = rpc.dispatch(r, {"id": "3", "version": 1, "action": "pools.restore", "args": {"revision": s2["data"]["revision"], "id": "claude1"}, "timeoutMs": 5000}, monotonic() + 5)',
    'print(json.dumps({"s1": s1, "s2": s2, "s3": s3}))',
  ].join('\n');
  const winOut = JSON.parse((await runPython(winScript, [WIN_DIR, home, winLocal])).stdout);
  assert.equal(winOut.s1.ok, true);
  assert.deepEqual(winOut.s1.data.order, ['claude1']);
  assert.equal(winOut.s1.data.rows[0].metricKind, 'unsupported');
  assert.deepEqual(winOut.s2.data.hidden, ['claude1']);
  assert.deepEqual(winOut.s3.data.order, ['claude1']);

  const roSnap = buildReadOnlySnapshot({ claudeProfiles: [{ id: 'claude1' }] });
  assert.deepEqual(roSnap.order, ['claude1']);
  assert.equal(roSnap.rows[0].metricKind, 'unsupported');

  const winAccounts = await listAccounts({
    platform: {
      isWindows: true,
      homeDir: () => home,
      codexProfiles: () => [],
      resolveCodexBinary: () => null,
      safeEnv: () => ({}),
      agentBridgeStateDir: () => join(winLocal, 'state'),
    },
  });
  assert.deepEqual(winAccounts.map(a => a.id), ['claude1']);
  assert.equal(winAccounts[0].pool, 'claude');
});

test('P1 regression: settings.json alone is NOT a Claude auth marker (Node, POSIX & Windows), while Gemini keeps settings.json', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'claude-settings-only-');
  const binDir = await makeTempDir(t, 'claude-settings-bin-');
  const stub = await createStubCli(binDir, 'claude', 'echo ok');
  const claudeDir = join(home, '.claude');
  const geminiAcc1 = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc1');
  await mkdir(claudeDir, { recursive: true });
  await mkdir(geminiAcc1, { recursive: true });

  // 1. ~/.claude with ONLY settings.json reports hasAuth: false
  await writeFile(join(claudeDir, 'settings.json'), '{"theme":"dark"}\n');
  await writeFile(join(geminiAcc1, 'settings.json'), '{"mode":"oauth"}\n');
  const onlySettings = discoverClaudeProfiles({ home, platform: 'linux' });
  assert.equal(onlySettings.length, 1);
  assert.equal(onlySettings[0].id, 'claude1');
  assert.equal(onlySettings[0].hasAuth, false);

  // 2. Adding credentials makes hasAuth: true; purging claude1 preserves settings.json and restores hasAuth: false
  await writeFile(join(claudeDir, '.credentials.json'), '{"token":"test-cred-001"}\n');
  await writeFile(join(claudeDir, 'credentials.json'), '{"token":"test-cred-002"}\n');
  await writeFile(join(claudeDir, 'oauth_creds.json'), '{"token":"test-cred-003"}\n');
  assert.equal(discoverClaudeProfiles({ home, platform: 'linux' })[0].hasAuth, true);

  const purged = await purgeNativeProfile('claude1', { home, isWindows: false });
  assert.deepEqual(purged, { ok: true, id: 'claude1', mode: 'cleared_auth' });
  assert.equal(await readFile(join(claudeDir, 'settings.json'), 'utf8'), '{"theme":"dark"}\n');
  assert.equal(discoverClaudeProfiles({ home, platform: 'linux' })[0].hasAuth, false);

  // 3. Both POSIX and Windows native_profiles.py reject settings.json for Claude, keep it for Gemini, and preserve AUTH_MARKERS
  const pyCheck = [
    'import importlib.util, json, sys',
    'def load(mod_dir, name):',
    '    sys.path.insert(0, mod_dir)',
    '    spec = importlib.util.spec_from_file_location(name, f"{mod_dir}/native_profiles.py")',
    '    mod = importlib.util.module_from_spec(spec)',
    '    spec.loader.exec_module(mod)',
    '    sys.path.pop(0)',
    '    return mod',
    'bin_dir, win_dir, home, stub = sys.argv[1:5]',
    'out = {}',
    'for label, d in (("posix", bin_dir), ("win", win_dir)):',
    '    mod = load(d, f"np_{label}")',
    '    assert "settings.json" in mod.AUTH_MARKERS',
    '    c_prof = mod.discover_cli_profiles(home, "claude")',
    '    g_prof = mod.discover_cli_profiles(home, "gemini")',
    '    c_caps = mod.capability_entries(home, "claude", env={"CLAUDE_BIN_OVERRIDE": stub})',
    '    out[label] = {"claude": c_prof, "gemini": g_prof, "claude_status": c_caps[0]["status"]}',
    'print(json.dumps(out))',
  ].join('\n');
  const { stdout } = await runPython(pyCheck, [BIN_DIR, WIN_DIR, home, stub]);
  const res = JSON.parse(stdout);
  for (const label of ['posix', 'win']) {
    assert.equal(res[label].claude.length, 1);
    assert.equal(res[label].claude[0].has_auth, false, `${label}: claude1 with only settings.json must have has_auth=False`);
    assert.equal(res[label].claude_status, 'UNAVAILABLE', `${label}: claude1 with only settings.json must be UNAVAILABLE`);
    assert.equal(res[label].gemini.length, 1);
    assert.equal(res[label].gemini[0].has_auth, true, `${label}: gemini1 with settings.json must keep has_auth=True`);
  }
});

