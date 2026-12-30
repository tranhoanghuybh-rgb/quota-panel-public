import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  GEMINI_CAPABILITIES,
  buildGeminiLoginCommand,
  discoverGeminiProfiles,
  geminiProfileHome,
  normalizeGeminiStatus,
  parseGeminiProfileId,
} from './gemini-cli.mjs';
import { listAccounts } from './bridge.mjs';
import { buildReadOnlySnapshot } from './quota-view.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'bin');
const WIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'windows');
const GEMINI_BRIDGE = join(BIN_DIR, 'gemini-bridge');
const POSIX_PROFILES = join(BIN_DIR, 'native_profiles.py');
const WIN_PROFILES = join(WIN_DIR, 'native_profiles.py');
const WIN_GEMINI_BRIDGE = join(WIN_DIR, 'gemini_bridge.py');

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

async function seedAntigravitySentinels(home) {
  const rulesDir = join(home, '.gemini', 'config', 'rules');
  const agyDir = join(home, '.gemini', 'antigravity');
  await mkdir(rulesDir, { recursive: true });
  await mkdir(agyDir, { recursive: true });
  const rulePath = join(rulesDir, 'worker-orchestrator.md');
  const agyPath = join(agyDir, 'state.json');
  const ruleBody = '# Antigravity Sentinel Rule — MUST REMAIN UNTOUCHED\n';
  const agyBody = '{"sentinel":"antigravity-intact"}\n';
  await writeFile(rulePath, ruleBody);
  await writeFile(agyPath, agyBody);
  return { rulePath, agyPath, ruleBody, agyBody };
}

async function assertAntigravityUntouched(home, sentinels) {
  assert.equal(await readFile(sentinels.rulePath, 'utf8'), sentinels.ruleBody);
  assert.equal(await readFile(sentinels.agyPath, 'utf8'), sentinels.agyBody);
  const topEntries = (await readdir(join(home, '.gemini'))).sort();
  assert.deepEqual(topEntries, ['antigravity', 'config'], '~/.gemini must stay untouched by Gemini CLI profiles');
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

test('gemini-bridge passes bash -n, executable bit, and Bash 3.2 empty-array safety', { skip: process.platform === 'win32' }, async () => {
  await execFileAsync('bash', ['-n', GEMINI_BRIDGE]);
  const st = await stat(GEMINI_BRIDGE);
  assert.notEqual(st.mode & 0o100, 0, 'gemini-bridge must be executable');

  const content = await readFile(GEMINI_BRIDGE, 'utf8');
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
    assert.equal(rule.re.test(bashOnly), false, `gemini-bridge violates Bash 3.2 rule: ${rule.name}`);
  }
});

test('Gemini Python modules pass py_compile into temp cfile and Python 3.9 AST checks', async t => {
  const pycDir = await makeTempDir(t, 'gemini-pyc-');
  const files = [POSIX_PROFILES, WIN_PROFILES, WIN_GEMINI_BRIDGE];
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
// 2. Pure Node helpers & Antigravity ~/.gemini isolation guarantee
// =============================================================================

test('parseGeminiProfileId and geminiProfileHome isolate strictly under .config/agent-bridge/gemini-profiles', () => {
  assert.deepEqual(parseGeminiProfileId('gemini1'), { id: 'gemini1', kind: 'gemini', number: 1, account: 'acc1' });
  assert.deepEqual(parseGeminiProfileId('gemini7'), { id: 'gemini7', kind: 'gemini', number: 7, account: 'acc7' });
  for (const bad of ['gemini', 'gemini0', 'gemini-1', 'gemini1x', 'claude1', 'codex1', '', null, 7]) {
    assert.equal(parseGeminiProfileId(bad), null, `expected null for ${String(bad)}`);
  }
  const posixHome = geminiProfileHome('/mock-home', 1, 'linux');
  assert.equal(posixHome, '/mock-home/.config/agent-bridge/gemini-profiles/acc1');
  assert.equal(posixHome.includes('/.gemini/'), false, 'must NEVER point inside ~/.gemini/');
  const winHome = geminiProfileHome('C:\\Users\\user', 2, 'win32');
  assert.equal(winHome, 'C:\\Users\\user\\.config\\agent-bridge\\gemini-profiles\\acc2');
  assert.equal(winHome.includes('\\.gemini\\'), false, 'must NEVER point inside ~\\.gemini\\');
});

test('discoverGeminiProfiles discovers gemini1..N, supports nested .gemini markers, refuses symlinks, and never touches ~/.gemini', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'gemini-discover-');
  const outside = await makeTempDir(t, 'gemini-outside-');
  const sentinels = await seedAntigravitySentinels(home);

  const root = join(home, '.config', 'agent-bridge', 'gemini-profiles');
  await mkdir(join(root, 'acc1', '.gemini'), { recursive: true });
  await mkdir(join(root, 'acc10'), { recursive: true });
  await mkdir(join(root, 'acc2'), { recursive: true });
  await symlink(outside, join(root, 'acc3'));

  await writeFile(join(root, 'acc1', '.gemini', 'oauth_creds.json'), '{"token":"test-cred-001"}\n');
  await writeFile(join(root, 'acc10', 'settings.json'), '{"mode":"oauth"}\n');
  await writeFile(join(root, 'acc2', 'oauth_creds.json'), '');

  const found = discoverGeminiProfiles({ home, platform: 'linux' });
  assert.deepEqual(found.map(p => p.id), ['gemini1', 'gemini2', 'gemini10']);
  assert.equal(found[0].hasAuth, true);
  assert.equal(found[1].hasAuth, false);
  assert.equal(found[2].hasAuth, true);
  assert.equal(found[0].envVar, 'GEMINI_CLI_HOME');
  for (const item of found) {
    assert.equal(item.home.startsWith(root), true);
    assert.equal(item.home.includes(join(home, '.gemini')), false);
  }
  await assertAntigravityUntouched(home, sentinels);
});

test('buildGeminiLoginCommand and normalizeGeminiStatus keep GEMINI_CLI_HOME isolated and report capabilities', () => {
  const cmd = buildGeminiLoginCommand({
    account: 'gemini2',
    home: '/mock-home',
    env: { GEMINI_BIN_OVERRIDE: '/opt/bin/gemini' },
    platform: 'linux',
  });
  assert.equal(cmd.id, 'gemini2');
  assert.equal(cmd.command, '/opt/bin/gemini');
  assert.equal(cmd.profileHome, '/mock-home/.config/agent-bridge/gemini-profiles/acc2');
  assert.deepEqual(cmd.env, { GEMINI_CLI_HOME: '/mock-home/.config/agent-bridge/gemini-profiles/acc2' });
  assert.throws(() => buildGeminiLoginCommand({ account: 'acc0', home: '/mock-home' }));

  const norm = normalizeGeminiStatus({
    engine: 'gemini',
    binary: '/opt/bin/gemini',
    entries: [
      { id: 'gemini2', status: 'READY', has_auth: true, home: '/mock-home/.config/agent-bridge/gemini-profiles/acc2' },
      { id: 'gemini1', status: 'COOLDOWN', has_auth: true, cooldown_remaining_seconds: 60, home: '/mock-home/.config/agent-bridge/gemini-profiles/acc1' },
    ],
  });
  assert.equal(norm.engine, 'gemini');
  assert.equal(norm.available, true);
  assert.deepEqual(norm.entries.map(e => e.id), ['gemini1', 'gemini2']);
  assert.equal(norm.entries[0].cooldownRemainingSeconds, 60);
  assert.deepEqual(norm.entries[1].caps, GEMINI_CAPABILITIES);
});

// =============================================================================
// 3. POSIX native_profiles.py & gemini-bridge execution, cooldown & isolation
// =============================================================================

test('POSIX native_profiles.py reserves private Gemini profiles without touching ~/.gemini/config/rules/', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'gemini-np-');
  const binDir = await makeTempDir(t, 'gemini-bin-');
  const sentinels = await seedAntigravitySentinels(home);
  const stub = await createStubCli(binDir, 'gemini', 'echo ok');

  const script = [
    'import json, os, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import native_profiles as np',
    'home = sys.argv[2]',
    'assert np.parse_native_cli_id("gemini3") == ("gemini", 3)',
    'assert np.parse_native_cli_id("gemini0") is None',
    'r1 = np.reserve_next_profile(home, "gemini")',
    'r2 = np.reserve_next_profile(home, "gemini")',
    'os.makedirs(os.path.join(r1["home"], ".gemini"), exist_ok=True)',
    'open(os.path.join(r1["home"], ".gemini", "oauth_creds.json"), "w").write("{\\"t\\":\\"test-cred-001\\"}")',
    'open(os.path.join(r2["home"], "settings.json"), "w").write("{}")',
    'entries = np.capability_entries(home, "gemini", cooldown_fn=lambda cid: 45 if cid == "gemini1" else 0, env={"GEMINI_BIN_OVERRIDE": sys.argv[3]})',
    'print(json.dumps({"r1": r1, "r2": r2, "entries": entries}))',
  ].join('\n');
  const { stdout } = await runPython(script, [BIN_DIR, home, stub]);
  const data = JSON.parse(stdout);
  const expectedBase = join(home, '.config', 'agent-bridge', 'gemini-profiles');
  assert.equal(data.r1.home, join(expectedBase, 'acc1'));
  assert.equal(data.r2.home, join(expectedBase, 'acc2'));
  assert.equal((await stat(data.r1.home)).mode & 0o777, 0o700);
  assert.equal(data.entries[0].status, 'COOLDOWN');
  assert.equal(data.entries[1].status, 'READY');
  assert.deepEqual(data.entries[1].caps, GEMINI_CAPABILITIES);
  await assertAntigravityUntouched(home, sentinels);
});

test('POSIX gemini-bridge isolates GEMINI_CLI_HOME, handles 429 cooldown failover, rejects symlinks, and preserves ~/.gemini', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'gemini-bridge-home-');
  const work = await makeTempDir(t, 'gemini-bridge-cwd-');
  const binDir = await makeTempDir(t, 'gemini-bridge-bin-');
  const outside = await makeTempDir(t, 'gemini-bridge-sym-');
  const sentinels = await seedAntigravitySentinels(home);

  const root = join(home, '.config', 'agent-bridge', 'gemini-profiles');
  await mkdir(join(root, 'acc1'), { recursive: true });
  await mkdir(join(root, 'acc2'), { recursive: true });
  await symlink(outside, join(root, 'acc3'));
  await writeFile(join(root, 'acc1', 'oauth_creds.json'), '{"t":"test-cred-001"}\n');
  await writeFile(join(root, 'acc2', 'oauth_creds.json'), '{"t":"test-cred-002"}\n');

  const stub = await createStubCli(binDir, 'gemini', `
if [[ "\${GEMINI_CLI_HOME:-}" == *"/acc1" ]]; then
  echo "HTTP 429 RESOURCE_EXHAUSTED quota limit" >&2
  exit 1
fi
printf 'GHOME=%s|CLAUDE=%s|ARGS=%s\n' "\${GEMINI_CLI_HOME:-}" "\${CLAUDE_CONFIG_DIR:-unset}" "$*"
`);

  const env = {
    ...process.env,
    HOME: home,
    GEMINI_BIN_OVERRIDE: stub,
    CLAUDE_CONFIG_DIR: '/should-be-unset',
    BRIDGE_COOLDOWN_SEC: '300',
  };

  // Auto failover: acc1 hits 429 -> writes cooldown -> runs acc2 with isolated GEMINI_CLI_HOME
  const run = await execFileAsync(GEMINI_BRIDGE, ['--account', 'auto', '--role', 'fast', '--plan', '--raw', '--cwd', work, 'hi'], { env });
  assert.match(run.stdout, new RegExp(`GHOME=${join(root, 'acc2').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(run.stdout, /CLAUDE=unset/);
  assert.match(run.stdout, /--model gemini-2\.5-flash/);
  assert.match(run.stdout, /--approval-mode plan/);

  const stRes = await execFileAsync(GEMINI_BRIDGE, ['--status', '--json'], { env });
  const parsed = JSON.parse(stRes.stdout);
  assert.equal(parsed.engine, 'gemini');
  assert.deepEqual(parsed.entries.map(e => [e.id, e.status]), [['gemini1', 'COOLDOWN'], ['gemini2', 'READY']]);

  await execFileAsync(GEMINI_BRIDGE, ['--reset-cooldown', 'gemini1'], { env });
  const stAfter = JSON.parse((await execFileAsync(GEMINI_BRIDGE, ['--status', '--json'], { env })).stdout);
  assert.equal(stAfter.entries[0].status, 'READY');

  await assert.rejects(
    execFileAsync(GEMINI_BRIDGE, ['--account', 'acc3', '--raw', '--cwd', work, 'hi'], { env }),
    err => err.code === 1 && /Unsafe or missing profile/.test(err.stderr),
  );
  await assertAntigravityUntouched(home, sentinels);
});

// =============================================================================
// 4. Windows parity adapter (windows/gemini_bridge.py)
// =============================================================================

test('Windows gemini_bridge.py isolates GEMINI_CLI_HOME, redacts secrets, sets cooldown safely, and never touches ~/.gemini', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'win-gemini-home-');
  const local = await makeTempDir(t, 'win-gemini-local-');
  const work = await makeTempDir(t, 'win-gemini-cwd-');
  const binDir = await makeTempDir(t, 'win-gemini-bin-');
  const outside = await makeTempDir(t, 'win-gemini-sym-');
  const sentinels = await seedAntigravitySentinels(home);

  const root = join(home, '.config', 'agent-bridge', 'gemini-profiles');
  await mkdir(join(root, 'acc1'), { recursive: true });
  await mkdir(join(root, 'acc2'), { recursive: true });
  await symlink(outside, join(root, 'acc3'));
  await writeFile(join(root, 'acc1', 'oauth_creds.json'), '{"t":"test-cred-001"}\n');
  await writeFile(join(root, 'acc2', 'oauth_creds.json'), '{"t":"test-cred-002"}\n');

  const stub = await createStubCli(binDir, 'gemini', `
if [[ "\${GEMINI_CLI_HOME:-}" == *"/acc1" ]]; then
  echo "429 RESOURCE_EXHAUSTED Bearer test-cred-001" >&2
  exit 1
fi
echo "OK ghome=\${GEMINI_CLI_HOME:-} key=api_key=test-cred-003"
`);

  const script = [
    'import json, os, sys',
    'from time import monotonic',
    'sys.path.insert(0, sys.argv[1])',
    'import gemini_bridge, paths, winfs',
    'home, local, work, stub = sys.argv[2:6]',
    'r = paths.roots(home=home, local=local)',
    'secured = []',
    'orig_ensure = winfs.ensure_private_dir',
    'def spy_ensure(p):',
    '    secured.append(os.path.abspath(str(p)))',
    '    return orig_ensure(p)',
    'winfs.ensure_private_dir = spy_ensure',
    'env = {"PATH": os.environ.get("PATH", ""), "GEMINI_BIN_OVERRIDE": stub}',
    'res_quota = gemini_bridge.execute(r, {"account": "acc1", "prompt": "hi", "raw": True, "cwd": work, "env": env}, monotonic() + 30)',
    'res_ok = gemini_bridge.execute(r, {"account": "acc2", "prompt": "hi", "raw": True, "cwd": work, "env": env}, monotonic() + 30)',
    'res_sym = gemini_bridge.execute(r, {"account": "acc3", "prompt": "hi", "raw": True, "cwd": work, "env": env}, monotonic() + 30)',
    'st = gemini_bridge.status(r, monotonic() + 30, env=env)',
    'assert os.path.abspath(str(r.base.parent)) not in secured, f"ensure_private_dir called on roots.base.parent: {secured}"',
    'print(json.dumps({"quota": res_quota, "ok": res_ok, "sym": res_sym, "status": st}))',
  ].join('\n');

  const { stdout } = await runPython(script, [WIN_DIR, home, local, work, stub]);
  const out = JSON.parse(stdout);
  assert.equal(out.quota.exit_code, 75);
  assert.equal(out.quota.reason, 'QUOTA');
  assert.equal(out.quota.stderr.includes('test-cred-001'), false, 'stderr secret must be redacted');
  assert.equal(out.ok.exit_code, 0);
  assert.match(out.ok.output, /ghome=.*gemini-profiles\/acc2/);
  assert.equal(out.ok.output.includes('test-cred-003'), false, 'stdout secret must be redacted');
  assert.equal(out.sym.exit_code, 1);
  assert.equal(out.sym.reason, 'INVALID_PROFILE');
  assert.deepEqual(out.status.entries.map(e => [e.id, e.status]), [['gemini1', 'COOLDOWN'], ['gemini2', 'READY']]);
  assert.deepEqual(out.status.entries[0].caps, GEMINI_CAPABILITIES);
  await assertAntigravityUntouched(home, sentinels);
});

test('POSIX native_profiles.py CLI subcommands, symlinked gemini-profiles ancestor refusal, and gemini-bridge --add-account/--file', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'gemini-cli-sub-');
  const work = await makeTempDir(t, 'gemini-cli-cwd-');
  const binDir = await makeTempDir(t, 'gemini-cli-bin-');
  const symHome = await makeTempDir(t, 'gemini-sym-home-');
  const outside = await makeTempDir(t, 'gemini-sym-target-');
  const sentinels = await seedAntigravitySentinels(home);
  const promptFile = join(work, 'prompt.txt');
  await writeFile(promptFile, 'gemini-file-prompt');

  const stub = await createStubCli(binDir, 'gemini', `
if [[ $# -eq 0 ]]; then
  printf 'GEMINI_LOGIN=%s\n' "\${GEMINI_CLI_HOME:-}"
  exit 0
fi
printf 'OUT=%s|GHOME=%s\n' "$*" "\${GEMINI_CLI_HOME:-}"
`);

  const env = { ...process.env, HOME: home, GEMINI_BIN_OVERRIDE: stub };

  assert.equal((await execFileAsync(POSIX_PROFILES, ['find', 'gemini', '--home', home], { env })).stdout.trim(), stub);
  assert.equal((await execFileAsync(POSIX_PROFILES, ['reserve', 'gemini', '--home', home], { env })).stdout.trim(), 'acc1');
  assert.equal(
    (await execFileAsync(POSIX_PROFILES, ['home', 'gemini', 'acc2', '--home', home], { env })).stdout.trim(),
    join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc2'),
  );

  const addRes = await execFileAsync(GEMINI_BRIDGE, ['--add-account'], { env });
  assert.equal(addRes.stdout.trim(), `GEMINI_LOGIN=${join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc2')}`);

  const listed = JSON.parse((await execFileAsync(POSIX_PROFILES, ['list', 'gemini', '--json', '--home', home], { env })).stdout);
  assert.deepEqual(listed.map(p => p.id), ['gemini1', 'gemini2']);

  const fileRes = await execFileAsync(GEMINI_BRIDGE, ['--account', 'acc1', '--file', promptFile, '--raw', '--json', '--cwd', work], { env });
  assert.match(fileRes.stdout, /gemini-file-prompt/);
  assert.match(fileRes.stdout, /--output-format json/);

  // Symlinked gemini-profiles parent directory must be refused in both Node and Python
  await mkdir(join(symHome, '.config', 'agent-bridge'), { recursive: true });
  await symlink(outside, join(symHome, '.config', 'agent-bridge', 'gemini-profiles'));
  await mkdir(join(outside, 'acc1'), { recursive: true });
  await writeFile(join(outside, 'acc1', 'oauth_creds.json'), '{"t":"test-cred-001"}\n');
  assert.deepEqual(discoverGeminiProfiles({ home: symHome, platform: 'linux' }), []);
  await assert.rejects(
    execFileAsync(POSIX_PROFILES, ['reserve', 'gemini', '--home', symHome], { env: { ...env, HOME: symHome } }),
    err => err.code === 1 && /Symlink/.test(err.stderr),
  );
  await assertAntigravityUntouched(home, sentinels);
});

// =============================================================================
// 5. Wave 2A Blocker & Minor Regressions (BatBadBut, Symlinks, Perms, Parity)
// =============================================================================

test('Windows gemini discovery refuses .cmd/.bat/.ps1, resolves @google/gemini-cli [node, dist/index.js], and preserves multiline prompts', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'win-gemini-npm-home-');
  const local = await makeTempDir(t, 'win-gemini-npm-local-');
  const work = await makeTempDir(t, 'win-gemini-npm-cwd-');
  const npmDir = await makeTempDir(t, 'win-gemini-npm-prefix-');
  const sentinels = await seedAntigravitySentinels(home);

  const prof = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc1');
  await mkdir(prof, { recursive: true });
  await writeFile(join(prof, 'oauth_creds.json'), '{"t":"test-cred-001"}\n');

  const cmdShim = join(npmDir, 'gemini.cmd');
  await writeFile(cmdShim, '@echo off\r\necho SHOULD_NEVER_RUN\r\n', { mode: 0o755 });

  const pkgDir = join(npmDir, 'node_modules', '@google', 'gemini-cli');
  await mkdir(join(pkgDir, 'dist'), { recursive: true });
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: '@google/gemini-cli', bin: { gemini: 'dist/index.js' } }));
  await writeFile(join(pkgDir, 'dist', 'index.js'), 'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), home: process.env.GEMINI_CLI_HOME }));\n');
  await symlink(process.execPath, join(npmDir, 'node'));

  const script = [
    'import json, os, sys; from time import monotonic',
    'sys.path.insert(0, sys.argv[1]); import gemini_bridge, native_profiles as np, paths',
    'home, local, work, npm_dir, cmd_shim = sys.argv[2:7]',
    'assert np.find_cli_command("gemini", home=home, env={"GEMINI_BIN_OVERRIDE": cmd_shim, "PATH": npm_dir}) is None',
    'env = {"PATH": npm_dir, "npm_config_prefix": npm_dir}',
    'resolved = np.find_cli_command("gemini", home=home, env=env)',
    'assert resolved is not None and len(resolved) == 2 and resolved[1].endswith("index.js"), resolved',
    'r = paths.roots(home=home, local=local)',
    'tricky = "g1 & echo PWN | %PATH%\\ng2 \\"quoted\\""',
    'res = gemini_bridge.execute(r, {"account": "acc1", "prompt": tricky, "raw": False, "cwd": work, "env": env}, monotonic() + 30)',
    'print(json.dumps(res))',
  ].join('\n');

  const { stdout } = await runPython(script, [WIN_DIR, home, local, work, npmDir, cmdShim]);
  const res = JSON.parse(stdout);
  assert.equal(res.exit_code, 0, res.stderr);
  const payload = JSON.parse(res.output);
  const pIdx = payload.argv.indexOf('-p');
  assert.notEqual(pIdx, -1);
  assert.match(payload.argv[pIdx + 1], /g1 & echo PWN \| %PATH%\ng2 "quoted"/);
  assert.equal(payload.home, prof);
  await assertAntigravityUntouched(home, sentinels);
});

test('POSIX gemini-bridge hardens --login 0700 parent dirs, blocks symlink COOLDOWN_DIR, rejects unknown flags & binaryless --add-account', { skip: process.platform === 'win32' }, async t => {
  const home = await makeTempDir(t, 'gemini-sec-home-');
  const outside = await makeTempDir(t, 'gemini-sec-outside-');
  const binDir = await makeTempDir(t, 'gemini-sec-bin-');
  const sentinels = await seedAntigravitySentinels(home);

  // Symlinked cooldowns dir must NOT delete outside file
  const sentinel = join(outside, 'gemini-acc1.until');
  await writeFile(sentinel, '9999999999\n');
  await mkdir(join(home, '.local', 'state', 'agent-bridge'), { recursive: true });
  await symlink(outside, join(home, '.local', 'state', 'agent-bridge', 'cooldowns'));
  await assert.rejects(
    execFileAsync(GEMINI_BRIDGE, ['--reset-cooldown', 'acc1'], { env: { ...process.env, HOME: home, XDG_STATE_HOME: '' } }),
    err => err.code === 1,
  );
  assert.equal(await readFile(sentinel, 'utf8'), '9999999999\n');

  // --add-account without binary leaves NO orphaned gemini-profiles/acc1
  await assert.rejects(
    execFileAsync(GEMINI_BRIDGE, ['--add-account'], { env: { PATH: '/usr/bin:/bin', HOME: home } }),
    err => err.code === 75,
  );
  await assert.rejects(stat(join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc1')), { code: 'ENOENT' });

  // --login acc2 creates 0700 ancestors (.config/agent-bridge & gemini-profiles) and acc2
  const loginStub = await createStubCli(binDir, 'gemini', 'echo "LOGIN:$GEMINI_CLI_HOME"');
  const loginRes = await execFileAsync(GEMINI_BRIDGE, ['--login', 'acc2'], { env: { ...process.env, HOME: home, GEMINI_BIN_OVERRIDE: loginStub } });
  const expectedAcc2 = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc2');
  assert.equal(loginRes.stdout.trim(), `LOGIN:${expectedAcc2}`);
  assert.equal((await stat(join(home, '.config', 'agent-bridge'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(home, '.config', 'agent-bridge', 'gemini-profiles'))).mode & 0o777, 0o700);
  assert.equal((await stat(expectedAcc2)).mode & 0o777, 0o700);

  // Unknown option rejected
  await assert.rejects(
    execFileAsync(GEMINI_BRIDGE, ['--bogus-opt', 'hi'], { env: { ...process.env, HOME: home } }),
    err => err.code === 1 && /Unknown option/.test(err.stderr),
  );
  await assertAntigravityUntouched(home, sentinels);
});

test('POSIX worker-bridge & gemini-bridge enforce strict quota retry safety, hidden status, --requires, and --engine auto', { skip: process.platform === 'win32' }, async t => {
  const safeBase = await safePosixTempBase();
  const home = await makeTempDir(t, '.wb-gemini-home-', safeBase);
  const work = await makeTempDir(t, 'wb-gemini-cwd-');
  const binDir = await makeTempDir(t, 'wb-gemini-bin-');
  const localBin = join(home, '.local', 'bin');
  const stateDir = join(home, '.local', 'state', 'agent-bridge');
  const cdDir = join(stateDir, 'cooldowns');
  const sentinels = await seedAntigravitySentinels(home);

  await mkdir(localBin, { recursive: true });
  await mkdir(cdDir, { recursive: true });
  await chmod(join(home, '.local', 'state'), 0o700);
  await chmod(stateDir, 0o700);
  await chmod(cdDir, 0o700);
  const g1 = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc1');
  const g2 = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc2');
  await mkdir(g1, { recursive: true });
  await mkdir(g2, { recursive: true });
  await writeFile(join(g1, 'oauth_creds.json'), '{"t":"test-cred-001"}\n');
  await writeFile(join(g2, 'oauth_creds.json'), '{"t":"test-cred-002"}\n');

  for (const name of ['worker-bridge', 'claude-bridge', 'gemini-bridge', 'native_profiles.py', 'bridge_pools.py', 'bridge_slots.py', 'bridge_state.py', 'bridge_platform.py', 'cline_profiles.py']) {
    const dest = join(localBin, name);
    await writeFile(dest, await readFile(join(BIN_DIR, name)), { mode: 0o755 });
    await chmod(dest, 0o755);
  }
  await createStubCli(localBin, 'codex-bridge', 'echo CODEX_UNEXPECTED; exit 99');

  const geminiStub = await createStubCli(binDir, 'gemini', `
if [[ $# -eq 0 ]]; then
  echo "GEMINI_LOGIN:\${GEMINI_CLI_HOME:-}"
  exit 0
fi
if [[ "$*" == *"FALSE_QUOTA"* ]]; then
  echo "quota-panel test failure at line 429" >&2
  exit 3
fi
echo "GEMINI_OK:\${GEMINI_CLI_HOME:-}"
`);
  const wb = join(localBin, 'worker-bridge');
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: '', GEMINI_BIN_OVERRIDE: geminiStub, CODEX_BIN_OVERRIDE: '/nonexistent', CLINE_BIN_OVERRIDE: '/nonexistent', CLAUDE_BIN_OVERRIDE: '/nonexistent' };

  // False quota string does not trigger cooldown
  await assert.rejects(
    execFileAsync(GEMINI_BRIDGE, ['--account', 'auto', '--raw', '--cwd', work, 'FALSE_QUOTA'], { env }),
    err => err.code === 3,
  );
  const st = JSON.parse((await execFileAsync(GEMINI_BRIDGE, ['--status', '--json'], { env })).stdout);
  assert.equal(st.entries[0].status, 'READY');

  // Flag-order --login acc1 --engine gemini
  const loginRes = await execFileAsync(wb, ['--login', 'acc1', '--engine', 'gemini'], { env });
  assert.equal(loginRes.stdout.trim(), `GEMINI_LOGIN:${g1}`);

  // Scoped --engine gemini --reset-cooldown preserves claude/codex cooldowns
  const future = `${Math.floor(Date.now() / 1000) + 1800}\n`;
  await writeFile(join(cdDir, 'gemini-acc1.until'), future, { mode: 0o600 });
  await writeFile(join(cdDir, 'claude-acc1.until'), future, { mode: 0o600 });
  await execFileAsync(wb, ['--engine', 'gemini', '--reset-cooldown'], { env });
  await assert.rejects(stat(join(cdDir, 'gemini-acc1.until')), { code: 'ENOENT' });
  assert.ok((await stat(join(cdDir, 'claude-acc1.until'))).isFile());

  // --requires view_image rejected; --engine auto routes to gemini1
  await assert.rejects(
    execFileAsync(wb, ['--engine', 'gemini', '--requires', 'view_image', '--cwd', work, '--raw', 'hi'], { env }),
    err => err.code === 1 && /NO_CAPABILITY view_image/.test(err.stderr),
  );
  const autoRes = await execFileAsync(wb, ['--engine', 'auto', '--role', 'code', '--cwd', work, '--raw', 'hi'], { env });
  assert.equal(autoRes.stdout.trim(), `GEMINI_OK:${g1}`);

  // Hidden gemini1 suppressed from --status
  await writeFile(
    join(stateDir, 'priority.json'),
    JSON.stringify({ version: 2, order: ['gemini1', 'gemini2'], hidden: ['gemini1'] }),
    { mode: 0o600 },
  );
  const stHidden = await execFileAsync(wb, ['--status'], { env });
  assert.equal(stHidden.stdout.includes('gemini1 =>'), false);
  assert.equal(stHidden.stdout.includes('gemini2 =>'), true);
  assert.equal(/gemini1.*disabled READY/.test(stHidden.stderr), false);
  await assertAntigravityUntouched(home, sentinels);
});

test('BLOCKER-2 end-to-end: gemini1 surfaces in POSIX & Windows snapshots, coexists with Gemini API pool, and preserves ~/.gemini', { skip: process.platform === 'win32' }, async t => {
  const safeBase = await safePosixTempBase();
  const home = await makeTempDir(t, '.qp-gemini-e2e-', safeBase);
  const binDir = await makeTempDir(t, 'qp-gemini-e2e-bin-');
  const sentinels = await seedAntigravitySentinels(home);
  const localBin = join(home, '.local', 'bin');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  const g1 = join(home, '.config', 'agent-bridge', 'gemini-profiles', 'acc1', '.gemini');
  await mkdir(localBin, { recursive: true, mode: 0o700 });
  await mkdir(poolsDir, { recursive: true, mode: 0o700 });
  await mkdir(g1, { recursive: true, mode: 0o700 });
  await writeFile(join(g1, 'oauth_creds.json'), '{"t":"test-cred-001"}\n', { mode: 0o600 });
  // Coexisting Gemini API key pool (id='gemini', engine='openai-compatible') must NOT collide with native gemini1!
  await writeFile(join(poolsDir, 'gemini.json'), JSON.stringify({
    version: 1, id: 'gemini', name: 'Gemini API', engine: 'openai-compatible', provider: 'gemini',
    model: 'gemini-2.5-flash', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    key_env: null, max_parallel: 4, enabled: true,
  }), { mode: 0o600 });

  for (const name of ['worker-bridge', 'claude-bridge', 'gemini-bridge', 'native_profiles.py', 'bridge_pools.py', 'bridge_slots.py', 'bridge_state.py', 'bridge_platform.py', 'cline_profiles.py']) {
    const dest = join(localBin, name);
    await writeFile(dest, await readFile(join(BIN_DIR, name)), { mode: 0o755 });
    await chmod(dest, 0o755);
  }
  const geminiStub = await createStubCli(binDir, 'gemini', 'echo ok');

  const poolsSrc = (await readFile(join(REPO_ROOT, 'src', 'pools.mjs'), 'utf8'))
    .replace('home = Path(pwd.getpwuid(os.getuid()).pw_dir)', `home = Path(${JSON.stringify(home)})`);
  const poolsMod = join(home, 'pools.mjs');
  const prioMod = join(home, 'priority.mjs');
  await writeFile(poolsMod, poolsSrc, 'utf8');
  await writeFile(prioMod, await readFile(join(REPO_ROOT, 'src', 'priority.mjs'), 'utf8'), 'utf8');
  const { readSnapshot, savePriority } = await import(pathToFileURL(prioMod).href);

  const snap = await readSnapshot();
  assert.deepEqual(snap.order.slice().sort(), ['gemini', 'gemini1']);
  assert.equal(snap.rows.find(r => r.id === 'gemini1').engine, 'gemini');
  assert.equal(snap.rows.find(r => r.id === 'gemini').engine, 'openai-compatible');
  const reordered = await savePriority(snap.revision, ['gemini1', 'gemini']);
  assert.deepEqual(reordered.order, ['gemini1', 'gemini']);

  const env = { ...process.env, HOME: home, XDG_STATE_HOME: '', GEMINI_BIN_OVERRIDE: geminiStub };
  const listed = JSON.parse((await execFileAsync(join(localBin, 'worker-bridge'), ['--list-engines', '--json'], { env })).stdout);
  assert.equal(listed.find(r => r.id === 'gemini1')?.status, 'READY');

  // Windows registry.py + rpc.py + bridge_pools.py coexistence check
  const winLocal = await makeTempDir(t, 'qp-gemini-win-local-');
  const winScript = [
    'import json, sys; from time import monotonic',
    'sys.path.insert(0, sys.argv[1]); import bridge_pools, paths, rpc',
    'r = paths.roots(home=sys.argv[2], local=sys.argv[3])',
    's = rpc.dispatch(r, {"id": "1", "version": 1, "action": "pools.snapshot", "args": {}, "timeoutMs": 5000}, monotonic() + 5)',
    'bp = bridge_pools.public_snapshot(bridge_pools.load_snapshot(r, monotonic() + 5))',
    'print(json.dumps({"rpc": s["data"], "bp": bp}))',
  ].join('\n');
  const winOut = JSON.parse((await runPython(winScript, [WIN_DIR, home, winLocal])).stdout);
  assert.deepEqual(winOut.rpc.order.slice().sort(), ['gemini', 'gemini1']);
  assert.equal(winOut.rpc.rows.find(r => r.id === 'gemini1').engine, 'gemini');
  assert.equal(winOut.rpc.rows.find(r => r.id === 'gemini').engine, 'openai-compatible');
  assert.equal(winOut.bp.rows.find(r => r.id === 'gemini1').engine, 'gemini');

  const roSnap = buildReadOnlySnapshot({ geminiProfiles: [{ id: 'gemini1' }] });
  assert.deepEqual(roSnap.order, ['gemini1']);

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
  assert.deepEqual(winAccounts.map(a => a.id), ['gemini1']);
  await assertAntigravityUntouched(home, sentinels);
});

