import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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

const CRED_ANTHROPIC = 'test-cred-anthropic-001';
const CRED_DEPLOY = 'test-cred-deploy-002';
const CRED_DEEPSEEK = 'test-cred-deepseek-003';
const CRED_OPENROUTER = 'test-cred-openrouter-004';
const CRED_DISABLED = 'test-cred-disabled-005';
const CRED_ANTHROPIC_SPECIAL = 'test-cred:anth!001@proxy';
const ALL_TEST_CREDS = [CRED_ANTHROPIC, CRED_DEPLOY, CRED_DEEPSEEK, CRED_OPENROUTER, CRED_DISABLED, CRED_ANTHROPIC_SPECIAL];

const POSIX_BASH_FILES = [
  join(BIN_DIR, 'cline-bridge'),
  join(BIN_DIR, 'worker-bridge'),
];

const ALL_PY_FILES = [
  join(BIN_DIR, 'anthropic_adapter.py'),
  join(WIN_DIR, 'anthropic_adapter.py'),
  join(BIN_DIR, 'cline_profiles.py'),
  join(WIN_DIR, 'cline_profiles.py'),
  join(BIN_DIR, 'api-bridge'),
  join(WIN_DIR, 'api_bridge.py'),
  join(WIN_DIR, 'cline_bridge.py'),
  join(WIN_DIR, 'worker_bridge.py'),
];

const NEW_PY_FILES = [
  join(BIN_DIR, 'anthropic_adapter.py'),
  join(WIN_DIR, 'anthropic_adapter.py'),
  join(BIN_DIR, 'cline_profiles.py'),
  join(WIN_DIR, 'cline_profiles.py'),
];

const EXEC_BIN_FILES = [
  join(BIN_DIR, 'anthropic_adapter.py'),
  join(BIN_DIR, 'cline_profiles.py'),
  join(BIN_DIR, 'api-bridge'),
  join(BIN_DIR, 'cline-bridge'),
  join(BIN_DIR, 'worker-bridge'),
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

function makePool(id, { name, provider, model, base_url, enabled = true, max_parallel = 2 }) {
  return {
    version: 1,
    id,
    name,
    engine: 'openai-compatible',
    provider,
    model,
    base_url,
    key_env: null,
    max_parallel,
    enabled,
  };
}

function defaultTestPools() {
  return [
    makePool('deploy-reseller', {
      name: 'Deploy Reseller',
      provider: 'custom',
      model: 'claude-sonnet-4-5',
      base_url: 'https://api.deploy.com/v1',
    }),
    makePool('anthropic-main', {
      name: 'Anthropic Main',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      base_url: 'https://api.anthropic.com/v1/messages',
    }),
    makePool('deepseek-official', {
      name: 'DeepSeek Official',
      provider: 'deepseek',
      model: 'deepseek-chat',
      base_url: 'https://api.deepseek.com/v1',
    }),
    makePool('openrouter-main', {
      name: 'OpenRouter Main',
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4',
      base_url: 'https://openrouter.ai/api/v1',
    }),
    makePool('disabled-pool', {
      name: 'Disabled Pool',
      provider: 'custom',
      model: 'gpt-4.1',
      base_url: 'https://api.deploy.com/v1',
      enabled: false,
    }),
    makePool('nokey-pool', {
      name: 'No-Key Pool',
      provider: 'custom',
      model: 'gpt-4.1',
      base_url: 'https://api.nokey.example.com/v1',
      enabled: true,
    }),
  ];
}

async function writePrivateJson(filePath, obj) {
  await writeFile(filePath, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(filePath, 0o600);
}

async function setupIsolatedPosixHome(t, { withBin = true, withStubCline = false, withMockApiBridge = false } = {}) {
  const base = await safePosixTempBase();
  const home = await makeTempDir(t, '.anthropic-adapter-home-', base);
  await chmod(home, 0o700);
  const localBin = join(home, '.local', 'bin');
  const proj = join(home, 'proj');
  const cfgRoot = join(home, '.config');
  const abRoot = join(cfgRoot, 'agent-bridge');
  const poolsDir = join(abRoot, 'pools.d');
  const secretsDir = join(abRoot, 'secrets');
  const nativeClineData = join(home, '.cline', 'data');

  for (const dir of [localBin, proj, cfgRoot, abRoot, poolsDir, secretsDir, nativeClineData]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  for (const dir of [cfgRoot, abRoot, poolsDir, secretsDir, join(home, '.cline'), nativeClineData]) {
    await chmod(dir, 0o700);
  }

  // Seed native ~/.cline with sentinel content so tests can prove zero mutation/leakage.
  const nativeState = { sentinel: 'native-cline-untouched', apiProvider: 'native' };
  const nativeSecrets = { sentinelSecret: 'native-secret-untouched' };
  await writePrivateJson(join(nativeClineData, 'globalState.json'), nativeState);
  await writePrivateJson(join(nativeClineData, 'secrets.json'), nativeSecrets);

  // Seed pools.d/*.json and secrets/*.key
  const pools = defaultTestPools();
  const poolBytesBefore = {};
  for (const pool of pools) {
    const p = join(poolsDir, `${pool.id}.json`);
    await writePrivateJson(p, pool);
    poolBytesBefore[pool.id] = await readFile(p, 'utf8');
  }
  const secretPairs = [
    ['deploy-reseller', 'https://api.deploy.com', CRED_DEPLOY],
    ['anthropic-main', 'https://api.anthropic.com', CRED_ANTHROPIC],
    ['deepseek-official', 'https://api.deepseek.com', CRED_DEEPSEEK],
    ['openrouter-main', 'https://openrouter.ai', CRED_OPENROUTER],
    ['disabled-pool', 'https://api.deploy.com', CRED_DISABLED],
  ];
  for (const [id, origin, cred] of secretPairs) {
    const keyPath = join(secretsDir, `${id}.key`);
    await writeFile(keyPath, JSON.stringify([origin, cred]), { mode: 0o600 });
    await chmod(keyPath, 0o600);
  }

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

  const clineLog = join(home, 'stub-cline-invocations.jsonl');
  if (withStubCline) {
    const stubClinePath = join(localBin, 'cline');
    const stubScript = [
      '#!/usr/bin/env -S python3 -B',
      'import json, os, sys',
      'if sys.argv[1:] == ["--version"]:',
      '    print("cline 1.9.0")',
      '    raise SystemExit(0)',
      `log_path = ${JSON.stringify(clineLog)}`,
      'entry = {',
      '    "argv": sys.argv[1:],',
      '    "CLINE_DIR": os.environ.get("CLINE_DIR"),',
      '    "CLINE_DATA_DIR": os.environ.get("CLINE_DATA_DIR"),',
      '    "cwd": os.getcwd(),',
      '}',
      'with open(log_path, "a", encoding="utf-8") as fh:',
      '    fh.write(json.dumps(entry) + "\\n")',
      'print(json.dumps({"type": "run_start", "sessionId": "stub-sess-001"}), flush=True)',
      'print(json.dumps({"type": "iteration_start", "conversationId": "stub-sess-001"}), flush=True)',
      'print(json.dumps({"type": "run_result", "sessionId": "stub-sess-001", "finishReason": "completed", "text": "stub cline coding ok"}), flush=True)',
      '',
    ].join('\n');
    await writeFile(stubClinePath, stubScript, { mode: 0o755 });
    await chmod(stubClinePath, 0o755);
  }

  const apiLog = join(home, 'stub-api-calls.jsonl');
  if (withMockApiBridge) {
    const realCopy = join(localBin, '_real_api_bridge.py');
    await copyFile(join(BIN_DIR, 'api-bridge'), realCopy);
    await chmod(realCopy, 0o644);
    const wrapper = [
      '#!/usr/bin/env -S python3 -B',
      'import importlib.machinery, importlib.util, json, os, sys',
      'from pathlib import Path',
      'here = Path(__file__).resolve().parent',
      'if str(here) not in sys.path:',
      '    sys.path.insert(0, str(here))',
      'real_path = str(here / "_real_api_bridge.py")',
      'loader = importlib.machinery.SourceFileLoader("_real_api_bridge", real_path)',
      'spec = importlib.util.spec_from_loader("_real_api_bridge", loader)',
      'mod = importlib.util.module_from_spec(spec)',
      'loader.exec_module(mod)',
      `log_path = ${JSON.stringify(apiLog)}`,
      'class FakeResponse:',
      '    def __init__(self, status, payload):',
      '        self.status = status',
      '        self._payload = payload',
      '    def read(self, n=-1):',
      '        return self._payload if n < 0 else self._payload[:n]',
      '    def __enter__(self): return self',
      '    def __exit__(self, *a): return False',
      'class FakeHTTPS:',
      '    def __init__(self, host, port=443, timeout=None):',
      '        self.host, self.port = host, port',
      '        self._last = None',
      '    def request(self, method, endpoint, body=None, headers=None):',
      '        rec = {"host": self.host, "port": self.port, "method": method, "endpoint": endpoint, "headers": dict(headers or {}), "body": body}',
      '        self._last = rec',
      '        with open(log_path, "a", encoding="utf-8") as fh:',
      '            fh.write(json.dumps(rec) + "\\n")',
      '    def getresponse(self):',
      '        ep = self._last["endpoint"]',
      '        if ep.endswith("/messages"):',
      '            payload = json.dumps({"content": [{"type": "text", "text": "mock anthropic chat ok"}]}).encode("utf-8")',
      '        else:',
      '            payload = json.dumps({"choices": [{"message": {"content": "mock openai chat ok"}}]}).encode("utf-8")',
      '        return FakeResponse(200, payload)',
      '    def close(self): pass',
      'mod.HTTPSConnection = FakeHTTPS',
      'execute = mod.execute',
      '',
    ].join('\n');
    await writeFile(join(localBin, 'api-bridge'), wrapper, { mode: 0o755 });
    await chmod(join(localBin, 'api-bridge'), 0o755);
  }

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: cfgRoot,
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PATH: `${localBin}:/usr/bin:/bin`,
    PYTHONDONTWRITEBYTECODE: '1',
  };
  delete env.CLINE_BIN_OVERRIDE;
  delete env.CODEX_BIN_OVERRIDE;
  delete env.CLINE_DIR;
  delete env.CLINE_DATA_DIR;

  return { home, localBin, proj, poolsDir, secretsDir, nativeClineData, poolBytesBefore, clineLog, apiLog, env };
}

function assertNoCredLeak(text, label) {
  for (const cred of ALL_TEST_CREDS) {
    assert.equal(text.includes(cred), false, `${label} must never leak credential ${cred}`);
  }
}

// =============================================================================
// 1. Syntax, permissions & Python 3.9 / Bash 3.2 portability
// =============================================================================

test('1a. POSIX bash scripts pass bash -n and Bash 3.2 static portability checks', { skip: process.platform === 'win32' }, async () => {
  const bash4Only = [
    { name: 'Bash 4+ case conversion ${VAR,,}/${VAR^^}', re: /\$\{[A-Za-z_][A-Za-z0-9_]*(?:,,|\^\^)\}/ },
    { name: 'Bash 4+ dynamic fd exec {FD}', re: /\bexec\s+\{[A-Za-z_][A-Za-z0-9_]*\}/ },
    { name: 'Bash 4+ associative array declare -A', re: /\bdeclare\s+-[a-zA-Z]*A\b/ },
    { name: 'Bash 4+ mapfile/readarray', re: /\b(?:mapfile|readarray)\b/ },
  ];
  for (const scriptPath of POSIX_BASH_FILES) {
    await execFileAsync('bash', ['-n', scriptPath]);
    const content = await readFile(scriptPath, 'utf8');
    for (const rule of bash4Only) {
      assert.equal(rule.re.test(content), false, `${scriptPath} must stay Bash 3.2 compatible (found ${rule.name})`);
    }
  }
});

test('1b. All 8 Python bridge/adapter files pass py_compile into temp cfile without adding to __pycache__', async t => {
  const pycDir = await makeTempDir(t, 'anthropic-adapter-pyc-');
  const snapshotPycache = async dir => {
    try {
      return (await readdir(join(dir, '__pycache__'))).sort();
    } catch {
      return null;
    }
  };
  const beforeBin = await snapshotPycache(BIN_DIR);
  const beforeWin = await snapshotPycache(WIN_DIR);

  const script = [
    'import os, py_compile, sys',
    'out = sys.argv[1]',
    'for idx, src in enumerate(sys.argv[2:]):',
    '    py_compile.compile(src, cfile=os.path.join(out, f"{idx}.pyc"), doraise=True)',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [pycDir, ...ALL_PY_FILES]);
  assert.equal(stdout.trim(), 'OK');

  const compiled = (await readdir(pycDir)).filter(name => name.endsWith('.pyc')).sort();
  assert.equal(compiled.length, ALL_PY_FILES.length, 'expected one temp .pyc per compiled file');
  assert.deepEqual(await snapshotPycache(BIN_DIR), beforeBin, 'py_compile must not add bytecode to worker-orchestrator/bin/__pycache__');
  assert.deepEqual(await snapshotPycache(WIN_DIR), beforeWin, 'py_compile must not add bytecode to worker-orchestrator/windows/__pycache__');
});

test('1c. POSIX bin executables have executable bit (0o100) set', { skip: process.platform === 'win32' }, async () => {
  for (const filePath of EXEC_BIN_FILES) {
    const st = await stat(filePath);
    assert.notEqual(st.mode & 0o100, 0, `${filePath} must have owner executable bit (0o100) set`);
  }
});

test('1d. Python 3.9 AST portability audit: no ast.Match, no realpath(strict=...), future annotations present in 4 new files', async () => {
  const script = [
    'import ast, json, sys',
    'new_files = set(json.loads(sys.argv[1]))',
    'all_files = sys.argv[2:]',
    'match_type = getattr(ast, "Match", None)',
    'errors = []',
    'for path in all_files:',
    '    with open(path, "r", encoding="utf-8") as fh:',
    '        tree = ast.parse(fh.read(), filename=path)',
    '    has_future_ann = False',
    '    for node in ast.walk(tree):',
    '        if match_type is not None and isinstance(node, match_type):',
    '            errors.append(f"{path}:{node.lineno}: uses Python 3.10+ match statement")',
    '        if isinstance(node, ast.ImportFrom) and node.module == "__future__":',
    '            if any(alias.name == "annotations" for alias in node.names):',
    '                has_future_ann = True',
    '        if isinstance(node, ast.Call):',
    '            fn = node.func',
    '            fn_name = fn.id if isinstance(fn, ast.Name) else (fn.attr if isinstance(fn, ast.Attribute) else None)',
    '            if fn_name == "realpath" and any(kw.arg == "strict" for kw in node.keywords):',
    '                errors.append(f"{path}:{node.lineno}: uses Python 3.10+ realpath(..., strict=...)")',
    '            if fn_name in ("isinstance", "issubclass") and len(node.args) >= 2:',
    '                if any(isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.BitOr) for sub in ast.walk(node.args[1])):',
    '                    errors.append(f"{path}:{node.lineno}: uses Python 3.10+ runtime union type in {fn_name}()")',
    '    if path in new_files and not has_future_ann:',
    '        errors.append(f"{path}: missing from __future__ import annotations")',
    'assert not errors, "\\n".join(errors)',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [JSON.stringify(NEW_PY_FILES), ...ALL_PY_FILES]);
  assert.equal(stdout.trim(), 'OK');
});

// =============================================================================
// 2. POSIX & Windows anthropic_adapter.py parity
// =============================================================================

test('2. POSIX and Windows anthropic_adapter.py share full behavioral parity', async () => {
  const script = [
    'import importlib.util, json, sys',
    'bin_adapter_path, win_adapter_path, cred_anth, cred_special = sys.argv[1:5]',
    'def load_mod(name, path):',
    '    spec = importlib.util.spec_from_file_location(name, path)',
    '    mod = importlib.util.module_from_spec(spec)',
    '    spec.loader.exec_module(mod)',
    '    return mod',
    'mods = {',
    '    "posix": load_mod("posix_anthropic_adapter", bin_adapter_path),',
    '    "windows": load_mod("win_anthropic_adapter", win_adapter_path),',
    '}',
    'for label, m in mods.items():',
    '    # Constants',
    '    assert m.ANTHROPIC_VERSION == "2023-06-01", (label, m.ANTHROPIC_VERSION)',
    '    assert m.DEFAULT_MAX_TOKENS == 4096, (label, m.DEFAULT_MAX_TOKENS)',
    '',
    '    # is_anthropic_pool: True cases',
    '    for inp in (',
    '        {"provider": "anthropic", "base_url": "https://proxy.example.com"},',
    '        {"provider": "Anthropic", "base_url": "https://proxy.example.com/custom"},',
    '        "https://api.anthropic.com",',
    '        "https://api.anthropic.com/v1",',
    '        {"provider": "custom", "base_url": "https://api.anthropic.com/v1"},',
    '        "https://proxy.example.com/custom/messages",',
    '        "https://proxy.example.com/custom/messages/",',
    '        {"provider": "custom", "base_url": "https://proxy.example.com/custom/messages"},',
    '    ):',
    '        assert m.is_anthropic_pool(inp) is True, (label, inp)',
    '    assert m.is_anthropic_pool("https://proxy.example.com", "anthropic") is True, label',
    '',
    '    # is_anthropic_pool: False cases',
    '    for inp in (',
    '        {"provider": "deepseek", "base_url": "https://api.deepseek.com"},',
    '        {"provider": "openrouter", "base_url": "https://openrouter.ai/api/v1"},',
    '        {"provider": "custom", "base_url": "https://api.deploy.com/v1"},',
    '        "https://api.deepseek.com/v1/chat/completions",',
    '        "https://openrouter.ai/api/v1",',
    '        "https://api.deploy.com/v1",',
    '        "",',
    '        None,',
    '        {},',
    '    ):',
    '        assert m.is_anthropic_pool(inp) is False, (label, inp)',
    '',
    '    # messages_endpoint & messages_path normalization',
    '    endpoint_cases = [',
    '        ("https://api.anthropic.com", "https://api.anthropic.com/v1/messages", "/v1/messages"),',
    '        ("https://api.anthropic.com/", "https://api.anthropic.com/v1/messages", "/v1/messages"),',
    '        ("https://api.anthropic.com/v1", "https://api.anthropic.com/v1/messages", "/v1/messages"),',
    '        ("https://api.anthropic.com/v1/", "https://api.anthropic.com/v1/messages", "/v1/messages"),',
    '        ("https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/messages", "/v1/messages"),',
    '        ("https://api.anthropic.com/v1/messages/", "https://api.anthropic.com/v1/messages", "/v1/messages"),',
    '        ("https://proxy.example.com/v2", "https://proxy.example.com/v2/messages", "/v2/messages"),',
    '        ("https://proxy.example.com/v2/", "https://proxy.example.com/v2/messages", "/v2/messages"),',
    '        ("https://proxy.example.com/anthropic/v1", "https://proxy.example.com/anthropic/v1/messages", "/anthropic/v1/messages"),',
    '        ("https://proxy.example.com/anthropic/v1/", "https://proxy.example.com/anthropic/v1/messages", "/anthropic/v1/messages"),',
    '        ("https://proxy.example.com/anthropic", "https://proxy.example.com/anthropic/v1/messages", "/anthropic/v1/messages"),',
    '        ("https://proxy.example.com/anthropic/", "https://proxy.example.com/anthropic/v1/messages", "/anthropic/v1/messages"),',
    '        ("https://proxy.example.com/custom/messages", "https://proxy.example.com/custom/messages", "/custom/messages"),',
    '        ("https://proxy.example.com//prefix/v1", "https://proxy.example.com//prefix/v1/messages", "//prefix/v1/messages"),',
    '        ("https://proxy.example.com//prefix/v1/", "https://proxy.example.com//prefix/v1/messages", "//prefix/v1/messages"),',
    '    ]',
    '    for raw_url, expected_url, expected_path in endpoint_cases:',
    '        assert m.messages_endpoint(raw_url) == expected_url, (label, raw_url, m.messages_endpoint(raw_url))',
    '        assert m.messages_path(raw_url) == expected_path, (label, raw_url, m.messages_path(raw_url))',
    '    for bad_url in (None, 123):',
    '        try:',
    '            m.messages_endpoint(bad_url)',
    '            raise AssertionError(f"{label}: expected ValueError for {bad_url!r}")',
    '        except ValueError:',
    '            pass',
    '',
    '    # build_request: valid str and bytes key (including printable ASCII :, !, @)',
    '    for key_input, expected_key in ((cred_anth, cred_anth), (cred_anth.encode("ascii"), cred_anth), (cred_special, cred_special), (cred_special.encode("ascii"), cred_special)):',
    '        headers, body_str = m.build_request("claude-sonnet-4-5", "ping", key_input)',
    '        assert headers["x-api-key"] == expected_key, (label, headers)',
    '        assert headers["anthropic-version"] == "2023-06-01", (label, headers)',
    '        assert headers["content-type"] == "application/json", (label, headers)',
    '        assert all(k.lower() != "authorization" for k in headers), (label, headers)',
    '        body = json.loads(body_str)',
    '        assert body == {"model": "claude-sonnet-4-5", "max_tokens": 4096, "messages": [{"role": "user", "content": "ping"}]}, (label, body)',
    '    _, custom_body = m.build_request(" claude-sonnet-4-5 ", "hello", cred_anth, max_tokens=1024)',
    '    assert json.loads(custom_body) == {"model": "claude-sonnet-4-5", "max_tokens": 1024, "messages": [{"role": "user", "content": "hello"}]}',
    '',
    '    # build_request: invalid key error MUST NEVER echo the key',
    '    bad_keys = ["", "bad key secret-val-999", "bad\\nkey-secret-888", "non-ascii-\\u00e9-secret-777", b"\\xff\\xfesecret-666", None]',
    '    for bad_key in bad_keys:',
    '        try:',
    '            m.build_request("claude-sonnet-4-5", "hi", bad_key)',
    '            raise AssertionError(f"{label}: expected ValueError for invalid key {bad_key!r}")',
    '        except ValueError as exc:',
    '            msg = str(exc)',
    '            if isinstance(bad_key, str) and bad_key:',
    '                assert bad_key not in msg, (label, msg)',
    '            assert "secret-" not in msg, (label, msg)',
    '    for bad_args in (("", "hi", cred_anth, 4096), ("   ", "hi", cred_anth, 4096), ("claude", 123, cred_anth, 4096), ("claude", "hi", cred_anth, 0), ("claude", "hi", cred_anth, -5), ("claude", "hi", cred_anth, True)):',
    '        try:',
    '            m.build_request(*bad_args)',
    '            raise AssertionError(f"{label}: expected ValueError for {bad_args!r}")',
    '        except ValueError:',
    '            pass',
    '',
    '    # parse_response: 200 multi-block + thinking ignored + key redaction',
    '    ok_payload = json.dumps({"content": [',
    '        {"type": "thinking", "thinking": "chain of thought"},',
    '        {"type": "text", "text": "Part 1: "},',
    '        {"type": "tool_use", "id": "tool_1", "name": "read"},',
    '        {"type": "text", "text": f"key={cred_anth} done"},',
    '    ]}).encode("utf-8")',
    '    assert m.parse_response(200, ok_payload, cred_anth) == (0, "OK", "Part 1: key=[REDACTED] done"), label',
    '    assert m.parse_response(200, ok_payload, cred_anth.encode("ascii")) == (0, "OK", "Part 1: key=[REDACTED] done"), label',
    '',
    '    # parse_response: auth errors',
    '    assert m.parse_response(401, b"{}", cred_anth) == (1, "AUTH", None), label',
    '    assert m.parse_response(403, b"{}", cred_anth) == (1, "AUTH", None), label',
    '',
    '    # parse_response: 429 quota/rate/overload/credit (including space-separated "Rate limit exceeded") vs invalid_request',
    '    for err_obj in (',
    '        {"error": {"type": "rate_limit_error", "message": "rate limit hit"}},',
    '        {"error": {"type": "api_error", "message": "Rate limit exceeded"}},',
    '        {"error": {"message": "Rate limit exceeded"}},',
    '        {"error": {"type": "overloaded_error", "message": "server busy"}},',
    '        {"error": {"type": "api_error", "message": "Your credit balance is too low"}},',
    '        {"error": {"code": "quota_exceeded", "message": "exceeded"}},',
    '    ):',
    '        assert m.parse_response(429, json.dumps(err_obj).encode("utf-8"), cred_anth) == (75, "QUOTA", None), (label, err_obj)',
    '    invalid_429 = json.dumps({"error": {"type": "invalid_request_error", "message": "bad schema"}}).encode("utf-8")',
    '    assert m.parse_response(429, invalid_429, cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(429, b"not json", cred_anth) == (1, "ERROR", None), label',
    '',
    '    # parse_response: 529 -> QUOTA',
    '    assert m.parse_response(529, b"", cred_anth) == (75, "QUOTA", None), label',
    '',
    '    # parse_response: 500, malformed JSON, empty content, thinking-only, bad UTF-8, invalid status',
    '    assert m.parse_response(500, b"{}", cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(200, b"{malformed", cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(200, b\'{"content": []}\', cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(200, b\'{"content": [{"type": "thinking", "thinking": "only"}]}\', cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(200, b"\\xff\\xfe\\xfd", cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(200, b\'{"content": "not-a-list"}\', cred_anth) == (1, "ERROR", None), label',
    '    assert m.parse_response(True, ok_payload, cred_anth) == (1, "ERROR", None), label',
    '',
    '# Windows run_anthropic_chat boundary checks (invalid endpoint, timeout, oversize body)',
    'w = mods["windows"]',
    'assert w.run_anthropic_chat("http://insecure.example.com", cred_anth, "claude-sonnet-4-5", "hi", 5.0, lambda *a, **kw: None, 1024) == (75, "UNAVAILABLE", None)',
    'def raise_timeout(*a, **kw): raise TimeoutError',
    'assert w.run_anthropic_chat("https://api.anthropic.com", cred_anth, "claude-sonnet-4-5", "hi", 5.0, raise_timeout, 1024) == (124, "TIMEOUT", None)',
    'assert w.run_anthropic_chat("https://api.anthropic.com", cred_anth, "claude-sonnet-4-5", "hi", 5.0, lambda *a, **kw: (200, None, b"x" * 2048), 1024) == (1, "ERROR", None)',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [
    join(BIN_DIR, 'anthropic_adapter.py'),
    join(WIN_DIR, 'anthropic_adapter.py'),
    CRED_ANTHROPIC,
    CRED_ANTHROPIC_SPECIAL,
  ]);
  assert.equal(stdout.trim(), 'OK');
});

// =============================================================================
// 3. POSIX api-bridge & Windows api_bridge.py Anthropic + OpenAI-compatible dispatch
// =============================================================================

test('3a. POSIX api-bridge dispatches Anthropic (/v1/messages, x-api-key) and OpenAI-compatible (/chat/completions, Bearer) with mocked transport', { skip: process.platform === 'win32' }, async () => {
  const script = [
    'import importlib.machinery, importlib.util, json, sys',
    'bin_dir, cred_anth, cred_deploy, cred_ds, cred_special = sys.argv[1:6]',
    'sys.path.insert(0, bin_dir)',
    'api_path = f"{bin_dir}/api-bridge"',
    'loader = importlib.machinery.SourceFileLoader("posix_api_bridge", api_path)',
    'spec = importlib.util.spec_from_loader("posix_api_bridge", loader)',
    'mod = importlib.util.module_from_spec(spec)',
    'loader.exec_module(mod)',
    '',
    'calls = []',
    'queue = []',
    'class FakeResp:',
    '    def __init__(self, status, payload):',
    '        self.status = status',
    '        self._payload = payload',
    '    def read(self, n=-1):',
    '        return self._payload if n < 0 else self._payload[:n]',
    '    def __enter__(self): return self',
    '    def __exit__(self, *a): return False',
    'class FakeHTTPS:',
    '    def __init__(self, host, port=443, timeout=None):',
    '        self.host, self.port, self.timeout = host, port, timeout',
    '    def request(self, method, endpoint, body=None, headers=None):',
    '        calls.append({"host": self.host, "port": self.port, "method": method, "endpoint": endpoint, "body": body, "headers": dict(headers or {})})',
    '    def getresponse(self):',
    '        status, payload = queue.pop(0)',
    '        return FakeResp(status, payload)',
    '    def close(self): pass',
    '',
    'creds = {"anthropic-main": cred_anth, "anthropic-proxy": cred_anth, "anthropic-special": cred_special, "deploy-reseller": cred_deploy, "deepseek-official": cred_ds}',
    'mod.HTTPSConnection = FakeHTTPS',
    'mod.api_credential = lambda pool: creds.get(pool["id"])',
    '',
    'def mkpool(pid, provider, base_url, model):',
    '    return dict(version=1, id=pid, name=pid, engine="openai-compatible", provider=provider, model=model, base_url=base_url, key_env=None, max_parallel=2, enabled=True)',
    '',
    '# Anthropic 200 OK + redaction + exact headers (no Authorization)',
    'anth_pool = mkpool("anthropic-main", "anthropic", "https://api.anthropic.com/v1", "claude-sonnet-4-5")',
    'queue.append((200, json.dumps({"content": [{"type": "thinking", "thinking": "x"}, {"type": "text", "text": f"hello {cred_anth}"}]}).encode()))',
    'assert mod.request(anth_pool, "hi", 10) == (0, "OK", "hello [REDACTED]")',
    'c = calls[-1]',
    'assert c["host"] == "api.anthropic.com" and c["method"] == "POST" and c["endpoint"] == "/v1/messages", c',
    'assert c["headers"]["x-api-key"] == cred_anth and c["headers"]["anthropic-version"] == "2023-06-01", c["headers"]',
    'assert all(k.lower() != "authorization" for k in c["headers"]), c["headers"]',
    '',
    '# Anthropic custom proxy prefix & //prefix/v1 path + printable ASCII key (:, !, @)',
    'proxy_pool = mkpool("anthropic-proxy", "anthropic", "https://proxy.example.com/anthropic", "claude-sonnet-4-5")',
    'queue.append((200, json.dumps({"content": [{"type": "text", "text": "proxy ok"}]}).encode()))',
    'assert mod.request(proxy_pool, "hi", 10) == (0, "OK", "proxy ok")',
    'assert calls[-1]["endpoint"] == "/anthropic/v1/messages", calls[-1]',
    '',
    'dbl_pool = mkpool("anthropic-special", "anthropic", "https://proxy.example.com//prefix/v1", "claude-sonnet-4-5")',
    'queue.append((200, json.dumps({"content": [{"type": "text", "text": f"special {cred_special}"}]}).encode()))',
    'assert mod.request(dbl_pool, "hi", 10) == (0, "OK", "special [REDACTED]")',
    'assert calls[-1]["host"] == "proxy.example.com" and calls[-1]["endpoint"] == "//prefix/v1/messages", calls[-1]',
    'assert calls[-1]["headers"]["x-api-key"] == cred_special, calls[-1]["headers"]',
    '',
    '# Anthropic 401/403 -> AUTH, 529 -> QUOTA, 429 rate_limit / space-separated "Rate limit exceeded" -> QUOTA, 429 invalid_request -> ERROR',
    'queue.append((401, b"{}"))',
    'assert mod.request(anth_pool, "hi", 10) == (1, "AUTH", None)',
    'queue.append((403, b"{}"))',
    'assert mod.request(anth_pool, "hi", 10) == (1, "AUTH", None)',
    'queue.append((529, b"{}"))',
    'assert mod.request(anth_pool, "hi", 10) == (75, "QUOTA", None)',
    'queue.append((429, json.dumps({"error": {"type": "rate_limit_error", "message": "slow down"}}).encode()))',
    'assert mod.request(anth_pool, "hi", 10) == (75, "QUOTA", None)',
    'queue.append((429, json.dumps({"error": {"type": "api_error", "message": "Rate limit exceeded"}}).encode()))',
    'assert mod.request(anth_pool, "hi", 10) == (75, "QUOTA", None)',
    'queue.append((429, json.dumps({"error": {"type": "invalid_request_error", "message": "bad"}}).encode()))',
    'assert mod.request(anth_pool, "hi", 10) == (1, "ERROR", None)',
    '',
    '# OpenAI-compatible deploy.com reseller',
    'deploy_pool = mkpool("deploy-reseller", "custom", "https://api.deploy.com/v1", "gpt-4.1")',
    'queue.append((200, json.dumps({"choices": [{"message": {"content": f"deploy {cred_deploy}"}}]}).encode()))',
    'assert mod.request(deploy_pool, "hello", 10) == (0, "OK", "deploy [REDACTED]")',
    'c = calls[-1]',
    'assert c["host"] == "api.deploy.com" and c["method"] == "POST" and c["endpoint"] == "/v1/chat/completions", c',
    'assert c["headers"].get("Authorization") == f"Bearer {cred_deploy}", c["headers"]',
    'assert "x-api-key" not in c["headers"] and "anthropic-version" not in c["headers"], c["headers"]',
    'queue.append((401, b"{}"))',
    'assert mod.request(deploy_pool, "hello", 10) == (1, "AUTH", None)',
    'queue.append((429, json.dumps({"error": {"code": "insufficient_quota"}}).encode()))',
    'assert mod.request(deploy_pool, "hello", 10) == (75, "QUOTA", None)',
    '',
    '# OpenAI-compatible DeepSeek',
    'ds_pool = mkpool("deepseek-official", "deepseek", "https://api.deepseek.com", "deepseek-chat")',
    'queue.append((200, json.dumps({"choices": [{"message": {"content": f"ds {cred_ds}"}}]}).encode()))',
    'assert mod.request(ds_pool, "hello", 10) == (0, "OK", "ds [REDACTED]")',
    'c = calls[-1]',
    'assert c["host"] == "api.deepseek.com" and c["endpoint"] == "/chat/completions", c',
    'assert c["headers"].get("Authorization") == f"Bearer {cred_ds}", c["headers"]',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [BIN_DIR, CRED_ANTHROPIC, CRED_DEPLOY, CRED_DEEPSEEK, CRED_ANTHROPIC_SPECIAL]);
  assert.equal(stdout.trim(), 'OK');
});

test('3b. Windows api_bridge.py dispatches Anthropic (/v1/messages, x-api-key) and OpenAI-compatible (/chat/completions, Bearer) with mocked transport', async () => {
  const script = [
    'import json, sys',
    'win_dir, cred_anth, cred_deploy, cred_ds, cred_special = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import api_bridge',
    '',
    'calls = []',
    'queue = []',
    'class FakeSock:',
    '    def settimeout(self, t): pass',
    '    def shutdown(self, how): pass',
    'class FakeResp:',
    '    def __init__(self, status, payload):',
    '        self.status = status',
    '        self._payload = payload',
    '    def getheader(self, name): return None',
    '    def read(self, n=-1):',
    '        return self._payload if n < 0 else self._payload[:n]',
    '    def __enter__(self): return self',
    '    def __exit__(self, *a): return False',
    'class FakeHTTPS:',
    '    def __init__(self, host, port=443, timeout=None):',
    '        self.host, self.port, self.sock = host, port, FakeSock()',
    '    def set_debuglevel(self, lvl): pass',
    '    def connect(self): pass',
    '    def request(self, method, path, body=None, headers=None):',
    '        calls.append({"host": self.host, "port": self.port, "method": method, "path": path, "body": body, "headers": dict(headers or {})})',
    '    def getresponse(self):',
    '        status, payload = queue.pop(0)',
    '        return FakeResp(status, payload)',
    '    def close(self): pass',
    '',
    'orig_https = api_bridge.HTTPSConnection',
    'try:',
    '    api_bridge.HTTPSConnection = FakeHTTPS',
    '    # Anthropic 200 OK + redaction + exact headers (no Authorization)',
    '    queue.append((200, json.dumps({"content": [{"type": "text", "text": f"win-anth {cred_anth}"}]}).encode()))',
    '    assert api_bridge.run_chat("https://api.anthropic.com", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (0, "OK", "win-anth [REDACTED]")',
    '    c = calls[-1]',
    '    assert c["host"] == "api.anthropic.com" and c["method"] == "POST" and c["path"] == "/v1/messages", c',
    '    assert c["headers"]["x-api-key"] == cred_anth and c["headers"]["anthropic-version"] == "2023-06-01", c["headers"]',
    '    assert all(k.lower() != "authorization" for k in c["headers"]), c["headers"]',
    '',
    '    # Anthropic proxy prefix & //prefix/v1 path + printable ASCII key (:, !, @)',
    '    queue.append((200, json.dumps({"content": [{"type": "text", "text": "proxy ok"}]}).encode()))',
    '    assert api_bridge.run_chat("https://proxy.example.com/anthropic", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (0, "OK", "proxy ok")',
    '    assert calls[-1]["path"] == "/anthropic/v1/messages", calls[-1]',
    '',
    '    for key_val in (cred_special, cred_special.encode("ascii")):',
    '        queue.append((200, json.dumps({"content": [{"type": "text", "text": f"win-special {cred_special}"}]}).encode()))',
    '        assert api_bridge.run_chat("https://proxy.example.com//prefix/v1", key_val, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (0, "OK", "win-special [REDACTED]")',
    '        c = calls[-1]',
    '        assert c["host"] == "proxy.example.com" and c["path"] == "//prefix/v1/messages", c',
    '        assert c["headers"]["x-api-key"] == cred_special and c["headers"]["anthropic-version"] == "2023-06-01", c["headers"]',
    '        assert all(k.lower() != "authorization" for k in c["headers"]), c["headers"]',
    '',
    '    # Anthropic 401/403 -> AUTH, 529 -> QUOTA, 429 rate_limit / space-separated "Rate limit exceeded" -> QUOTA, 429 invalid_request -> ERROR',
    '    queue.append((401, b"{}"))',
    '    assert api_bridge.run_chat("https://api.anthropic.com/v1", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (1, "AUTH", None)',
    '    queue.append((403, b"{}"))',
    '    assert api_bridge.run_chat("https://api.anthropic.com/v1", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (1, "AUTH", None)',
    '    queue.append((529, b"{}"))',
    '    assert api_bridge.run_chat("https://api.anthropic.com/v1", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (75, "QUOTA", None)',
    '    queue.append((429, json.dumps({"error": {"type": "rate_limit_error", "message": "slow down"}}).encode()))',
    '    assert api_bridge.run_chat("https://api.anthropic.com/v1", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (75, "QUOTA", None)',
    '    queue.append((429, json.dumps({"error": {"type": "api_error", "message": "Rate limit exceeded"}}).encode()))',
    '    assert api_bridge.run_chat("https://api.anthropic.com/v1", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (75, "QUOTA", None)',
    '    queue.append((429, json.dumps({"error": {"type": "invalid_request_error", "message": "bad"}}).encode()))',
    '    assert api_bridge.run_chat("https://api.anthropic.com/v1", cred_anth, "claude-sonnet-4-5", "hi", 10.0, provider="anthropic") == (1, "ERROR", None)',
    '',
    '    # OpenAI-compatible deploy.com reseller',
    '    queue.append((200, json.dumps({"choices": [{"message": {"content": f"win-deploy {cred_deploy}"}}]}).encode()))',
    '    assert api_bridge.run_chat("https://api.deploy.com/v1", cred_deploy, "gpt-4.1", "hi", 10.0, provider="custom") == (0, "OK", "win-deploy [REDACTED]")',
    '    c = calls[-1]',
    '    assert c["host"] == "api.deploy.com" and c["method"] == "POST" and c["path"] == "/v1/chat/completions", c',
    '    assert c["headers"].get("Authorization") == f"Bearer {cred_deploy}", c["headers"]',
    '    assert "x-api-key" not in c["headers"] and "anthropic-version" not in c["headers"], c["headers"]',
    '    queue.append((401, b"{}"))',
    '    assert api_bridge.run_chat("https://api.deploy.com/v1", cred_deploy, "gpt-4.1", "hi", 10.0, provider="custom") == (1, "AUTH", None)',
    '    queue.append((429, json.dumps({"error": {"code": "rate_limit_exceeded"}}).encode()))',
    '    assert api_bridge.run_chat("https://api.deploy.com/v1", cred_deploy, "gpt-4.1", "hi", 10.0, provider="custom") == (75, "QUOTA", None)',
    '',
    '    # OpenAI-compatible DeepSeek',
    '    queue.append((200, json.dumps({"choices": [{"message": {"content": f"win-ds {cred_ds}"}}]}).encode()))',
    '    assert api_bridge.run_chat("https://api.deepseek.com", cred_ds, "deepseek-chat", "hi", 10.0, provider="deepseek") == (0, "OK", "win-ds [REDACTED]")',
    '    c = calls[-1]',
    '    assert c["host"] == "api.deepseek.com" and c["path"] == "/chat/completions", c',
    '    assert c["headers"].get("Authorization") == f"Bearer {cred_ds}", c["headers"]',
    'finally:',
    '    api_bridge.HTTPSConnection = orig_https',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, CRED_ANTHROPIC, CRED_DEPLOY, CRED_DEEPSEEK, CRED_ANTHROPIC_SPECIAL]);
  assert.equal(stdout.trim(), 'OK');
});

test('3c. POSIX api-bridge CLI (__main__) execs worker-bridge with --engine <pool> --role fast --chat (never Cline coding)', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, env } = await setupIsolatedPosixHome(t, { withBin: true });
  const workerLog = join(home, 'stub-worker-bridge-calls.jsonl');
  const stubWorkerPath = join(localBin, 'worker-bridge');
  const stubWorker = [
    '#!/usr/bin/env -S python3 -B',
    'import json, sys',
    `log_path = ${JSON.stringify(workerLog)}`,
    'with open(log_path, "a", encoding="utf-8") as fh:',
    '    fh.write(json.dumps({"argv0": sys.argv[0], "args": sys.argv[1:]}) + "\\n")',
    'print("stub worker-bridge chat ok")',
    '',
  ].join('\n');
  await writeFile(stubWorkerPath, stubWorker, { mode: 0o755 });
  await chmod(stubWorkerPath, 0o755);

  const apiBridgePath = join(localBin, 'api-bridge');
  for (const poolId of ['deploy-reseller', 'anthropic-main']) {
    const res = await execFileAsync(apiBridgePath, [poolId], { env });
    assert.match(res.stdout, /stub worker-bridge chat ok/);
  }

  const calls = (await readFile(workerLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].argv0, stubWorkerPath);
  assert.deepEqual(calls[0].args, ['--engine', 'deploy-reseller', '--role', 'fast', '--chat']);
  assert.equal(calls[1].argv0, stubWorkerPath);
  assert.deepEqual(calls[1].args, ['--engine', 'anthropic-main', '--role', 'fast', '--chat']);

  // Non-API and unknown targets fail with exit 75 and never exec worker-bridge
  for (const badTarget of ['cline', 'unknown-pool']) {
    await assert.rejects(
      execFileAsync(apiBridgePath, [badTarget], { env }),
      err => err.code === 75 && /UNAVAILABLE/.test(err.stderr),
    );
  }
  const callsAfter = (await readFile(workerLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(callsAfter.length, 2, 'unavailable targets must not invoke worker-bridge');
});

// =============================================================================
// 4. POSIX & Windows cline_profiles.py
// =============================================================================

test('4a. POSIX cline_profiles.py prepares isolated Cloud API profiles, enforces permissions & rejects unsafe/invalid targets', { skip: process.platform === 'win32' }, async t => {
  const { home, poolsDir, nativeClineData, poolBytesBefore, env } = await setupIsolatedPosixHome(t, { withBin: false });
  const nativeStateBefore = await readFile(join(nativeClineData, 'globalState.json'), 'utf8');
  const nativeSecretsBefore = await readFile(join(nativeClineData, 'secrets.json'), 'utf8');

  // 1. Positive API cases (native, deploy.com, anthropic, deepseek, openrouter)
  const apiScript = [
    'import json, os, stat, sys',
    'from pathlib import Path',
    'bin_dir, home_str, c_anth, c_dep, c_ds, c_or = sys.argv[1:7]',
    'sys.path.insert(0, bin_dir)',
    'import cline_profiles as cp',
    'home = Path(home_str)',
    '',
    '# Native cline',
    'nat = cp.resolve_cline_profile("cline", home=home)',
    'assert nat == {"profile_dir": home / ".cline", "mode": "native"}, nat',
    '',
    '# Reseller deploy.com',
    'dep = cp.resolve_cline_profile("deploy-reseller", home=home)',
    'dep_dir = home / ".config/agent-bridge/cline-profiles/deploy-reseller"',
    'assert dep == {"profile_dir": dep_dir, "mode": "cloud-api", "pool_id": "deploy-reseller", "provider": "openai", "model": "claude-sonnet-4-5"}, dep',
    'for d in (home / ".config/agent-bridge", home / ".config/agent-bridge/cline-profiles", dep_dir, dep_dir / "data"):',
    '    assert stat.S_IMODE(d.stat().st_mode) == 0o700, (d, oct(d.stat().st_mode))',
    'for f in (dep_dir / "data/globalState.json", dep_dir / "data/secrets.json"):',
    '    assert stat.S_IMODE(f.stat().st_mode) == 0o600, (f, oct(f.stat().st_mode))',
    'dep_state_raw = (dep_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_dep not in dep_state_raw, "API key leaked into globalState.json"',
    'dep_state = json.loads(dep_state_raw)',
    'assert dep_state["apiProvider"] == "openai" and dep_state["openAiBaseUrl"] == "https://api.deploy.com/v1" and dep_state["openAiModelId"] == "claude-sonnet-4-5", dep_state',
    'assert json.loads((dep_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"openAiApiKey": c_dep}',
    '',
    '# Anthropic pool (/v1/messages -> stripped to origin so @anthropic-ai/sdk never hits /v1/v1/messages)',
    'anth = cp.resolve_cline_profile("anthropic-main", home=home)',
    'anth_dir = home / ".config/agent-bridge/cline-profiles/anthropic-main"',
    'assert anth["provider"] == "anthropic" and anth["mode"] == "cloud-api" and anth["profile_dir"] == anth_dir, anth',
    'anth_state_raw = (anth_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_anth not in anth_state_raw',
    'anth_state = json.loads(anth_state_raw)',
    'assert anth_state["apiProvider"] == "anthropic" and anth_state["anthropicBaseUrl"] == "https://api.anthropic.com" and anth_state["apiModelId"] == "claude-sonnet-4-5", anth_state',
    'assert json.loads((anth_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"apiKey": c_anth}',
    '',
    '# Anthropic /v1 and proxy /anthropic/v1 suffix stripping',
    'for raw_u, expected_u in (',
    '    ("https://api.anthropic.com/v1", "https://api.anthropic.com"),',
    '    ("https://api.anthropic.com/v1/messages", "https://api.anthropic.com"),',
    '    ("https://proxy.example.com/anthropic/v1", "https://proxy.example.com/anthropic"),',
    '    ("https://proxy.example.com/anthropic/v1/messages", "https://proxy.example.com/anthropic"),',
    '):',
    '    prov, st, sec = cp._provider_config({"provider": "anthropic", "base_url": raw_u, "model": "claude-sonnet-4-5"}, c_anth)',
    '    assert prov == "anthropic" and st["anthropicBaseUrl"] == expected_u and sec == {"apiKey": c_anth}, (raw_u, st)',
    '',
    '# DeepSeek pool',
    'ds = cp.resolve_cline_profile("deepseek-official", home=home)',
    'ds_dir = home / ".config/agent-bridge/cline-profiles/deepseek-official"',
    'assert ds["provider"] == "openai" and ds["mode"] == "cloud-api" and ds["profile_dir"] == ds_dir, ds',
    'ds_state_raw = (ds_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_ds not in ds_state_raw',
    'ds_state = json.loads(ds_state_raw)',
    'assert ds_state["apiProvider"] == "openai" and ds_state["openAiBaseUrl"] == "https://api.deepseek.com/v1" and ds_state["openAiModelId"] == "deepseek-chat", ds_state',
    'assert json.loads((ds_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"openAiApiKey": c_ds}',
    '',
    '# OpenRouter pool',
    'or_res = cp.resolve_cline_profile("openrouter-main", home=home)',
    'or_dir = home / ".config/agent-bridge/cline-profiles/openrouter-main"',
    'assert or_res["provider"] == "openrouter" and or_res["mode"] == "cloud-api" and or_res["profile_dir"] == or_dir, or_res',
    'or_state_raw = (or_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_or not in or_state_raw',
    'or_state = json.loads(or_state_raw)',
    'assert or_state["apiProvider"] == "openrouter" and or_state["openRouterModelId"] == "anthropic/claude-sonnet-4", or_state',
    'assert json.loads((or_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"openRouterApiKey": c_or}',
    '',
    '# Rejections via Python API',
    'reject_cases = [',
    '    ("disabled-pool", None),',
    '    ("unknown-pool", None),',
    '    ("nokey-pool", None),',
    '    ("cline2", "Profile isolation"),',
    '    ("../escape", None),',
    '    ("a/b", None),',
    '    ("auto", None),',
    ']',
    'for bad_id, expected_substr in reject_cases:',
    '    try:',
    '        cp.resolve_cline_profile(bad_id, home=home)',
    '        raise AssertionError(f"Expected ProfileUnavailableError for {bad_id!r}")',
    '    except cp.ProfileUnavailableError as exc:',
    '        msg = str(exc)',
    '        if expected_substr:',
    '            assert expected_substr in msg, (bad_id, msg)',
    '        for secret in (c_anth, c_dep, c_ds, c_or):',
    '            assert secret not in msg, (bad_id, msg)',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(apiScript, [BIN_DIR, home, CRED_ANTHROPIC, CRED_DEPLOY, CRED_DEEPSEEK, CRED_OPENROUTER], env);
  assert.equal(stdout.trim(), 'OK');

  // 2. Rejections via POSIX CLI `cline_profiles.py prepare <id>` -> exit 75, zero key leak in stderr
  const py = await findPython();
  const profileCli = join(BIN_DIR, 'cline_profiles.py');
  for (const [badId, pattern] of [
    ['disabled-pool', /unavailable/i],
    ['unknown-pool', /unavailable/i],
    ['nokey-pool', /credential/i],
    ['cline2', /Profile isolation/i],
    ['../escape', /Invalid profile ID/i],
  ]) {
    await assert.rejects(
      execFileAsync(py, ['-B', profileCli, 'prepare', badId], { env }),
      err => {
        assert.equal(err.code, 75, `expected exit 75 for ${badId}, got ${err.code}: ${err.stderr}`);
        assert.match(err.stderr, pattern);
        assertNoCredLeak(err.stderr, `cline_profiles.py stderr (${badId})`);
        return true;
      },
    );
  }

  // 3. Symlink ancestor & symlink target file rejections (both Python API & CLI exit 75)
  const symlinkHome = join(dirname(home), `.sym-home-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  await symlink(home, symlinkHome);
  t.after(() => rm(symlinkHome, { force: true }));

  await assert.rejects(
    execFileAsync(py, ['-B', profileCli, 'prepare', 'deploy-reseller'], { env: { ...env, HOME: symlinkHome } }),
    err => {
      assert.equal(err.code, 75);
      assert.match(err.stderr, /symlink/i);
      assertNoCredLeak(err.stderr, 'symlink-home stderr');
      return true;
    },
  );

  // Symlink target files inside profile data (secrets.json & globalState.json) -> refused & decoy untouched
  const decoyFile = join(home, 'decoy-secret-target.txt');
  await writeFile(decoyFile, 'DECOY-UNTOUCHED\n', { mode: 0o600 });
  const targetSecrets = join(home, '.config', 'agent-bridge', 'cline-profiles', 'deploy-reseller', 'data', 'secrets.json');
  await rm(targetSecrets, { force: true });
  await symlink(decoyFile, targetSecrets);

  await assert.rejects(
    execFileAsync(py, ['-B', profileCli, 'prepare', 'deploy-reseller'], { env }),
    err => {
      assert.equal(err.code, 75);
      assert.match(err.stderr, /symlink/i);
      assertNoCredLeak(err.stderr, 'symlink-target stderr');
      return true;
    },
  );
  assert.equal(await readFile(decoyFile, 'utf8'), 'DECOY-UNTOUCHED\n', 'symlink decoy must never be overwritten');

  const targetState = join(home, '.config', 'agent-bridge', 'cline-profiles', 'anthropic-main', 'data', 'globalState.json');
  await rm(targetState, { force: true });
  await symlink(decoyFile, targetState);
  await assert.rejects(
    execFileAsync(py, ['-B', profileCli, 'prepare', 'anthropic-main'], { env }),
    err => err.code === 75 && /symlink/i.test(err.stderr),
  );
  assert.equal(await readFile(decoyFile, 'utf8'), 'DECOY-UNTOUCHED\n');

  // Symlink ancestor directory inside profile path (cline-profiles -> decoy dir)
  const symParentEnv = await setupIsolatedPosixHome(t, { withBin: false });
  const decoyDir = join(symParentEnv.home, 'decoy-profiles-dir');
  await mkdir(decoyDir, { mode: 0o700 });
  await symlink(decoyDir, join(symParentEnv.home, '.config', 'agent-bridge', 'cline-profiles'));

  const symCheckScript = [
    'import sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import cline_profiles as cp',
    'for target_home in (Path(sys.argv[2]), Path(sys.argv[3])):',
    '    try:',
    '        cp.resolve_cline_profile("deploy-reseller", home=target_home)',
    '        raise AssertionError(f"Expected symlink rejection for {target_home}")',
    '    except cp.ProfileUnavailableError:',
    '        pass',
    'print("OK")',
  ].join('\n');
  const symApiOut = await runPython(symCheckScript, [BIN_DIR, symlinkHome, symParentEnv.home], env);
  assert.equal(symApiOut.stdout.trim(), 'OK');

  await assert.rejects(
    execFileAsync(py, ['-B', profileCli, 'prepare', 'deploy-reseller'], { env: symParentEnv.env }),
    err => err.code === 75 && /symlink/i.test(err.stderr),
  );

  // 4. Zero leakage & non-mutation of ~/.cline and pools.d/*.json
  assert.equal(await readFile(join(nativeClineData, 'globalState.json'), 'utf8'), nativeStateBefore);
  assert.equal(await readFile(join(nativeClineData, 'secrets.json'), 'utf8'), nativeSecretsBefore);
  for (const [id, beforeText] of Object.entries(poolBytesBefore)) {
    const afterText = await readFile(join(poolsDir, `${id}.json`), 'utf8');
    assert.equal(afterText, beforeText, `pools.d/${id}.json must remain untouched`);
    assertNoCredLeak(afterText, `pools.d/${id}.json`);
  }
});

test('4b. Windows cline_profiles.py prepares isolated Cloud API profiles, enforces permissions & rejects unsafe/invalid targets', async t => {
  const base = await makeTempDir(t, 'win-cline-profiles-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  const nativeClineData = join(home, '.cline', 'data');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(nativeClineData, { recursive: true });

  await writePrivateJson(join(nativeClineData, 'globalState.json'), { sentinel: 'win-native-untouched' });
  await writePrivateJson(join(nativeClineData, 'secrets.json'), { sentinelSecret: 'win-secret-untouched' });
  const nativeStateBefore = await readFile(join(nativeClineData, 'globalState.json'), 'utf8');
  const nativeSecretsBefore = await readFile(join(nativeClineData, 'secrets.json'), 'utf8');

  const poolBytesBefore = {};
  for (const pool of defaultTestPools()) {
    const p = join(poolsDir, `${pool.id}.json`);
    await writePrivateJson(p, pool);
    poolBytesBefore[pool.id] = await readFile(p, 'utf8');
  }

  const script = [
    'import json, os, stat, sys',
    'from pathlib import Path',
    'win_dir, home_s, local_s, c_anth, c_dep, c_ds, c_or, c_dis = sys.argv[1:9]',
    'sys.path.insert(0, win_dir)',
    'import cline_profiles as cp, credentials, paths',
    'home, local = Path(home_s), Path(local_s)',
    'r = paths.roots(home=home, local=local)',
    'store = credentials.MemoryCredStore()',
    'store.write("deploy-reseller", "https://api.deploy.com", c_dep)',
    'store.write("anthropic-main", "https://api.anthropic.com", c_anth)',
    'store.write("deepseek-official", "https://api.deepseek.com", c_ds)',
    'store.write("openrouter-main", "https://openrouter.ai", c_or)',
    'store.write("disabled-pool", "https://api.deploy.com", c_dis)',
    'def resolver(_roots, pid, origin, _d):',
    '    val = store.read(pid, origin)',
    '    if val is None:',
    '        raise credentials.CredentialError("CREDENTIAL_MISSING", "Credential is missing.")',
    '    return val',
    '',
    '# Native cline',
    'nat = cp.resolve_cline_profile("cline", home=home, roots=r, secret_resolver=resolver)',
    'assert nat == {"profile_dir": home.resolve() / ".cline", "mode": "native"}, nat',
    '',
    '# deploy.com reseller',
    'dep = cp.resolve_cline_profile("deploy-reseller", home=home, roots=r, secret_resolver=resolver)',
    'dep_dir = home.resolve() / ".config/agent-bridge/cline-profiles/deploy-reseller"',
    'assert dep == {"profile_dir": dep_dir, "mode": "cloud-api", "pool_id": "deploy-reseller", "provider": "openai", "model": "claude-sonnet-4-5"}, dep',
    'if os.name != "nt":',
    '    for d in (home / ".config/agent-bridge/cline-profiles", dep_dir, dep_dir / "data"):',
    '        assert stat.S_IMODE(d.stat().st_mode) == 0o700, (d, oct(d.stat().st_mode))',
    '    for f in (dep_dir / "data/globalState.json", dep_dir / "data/secrets.json"):',
    '        assert stat.S_IMODE(f.stat().st_mode) == 0o600, (f, oct(f.stat().st_mode))',
    'dep_state_raw = (dep_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_dep not in dep_state_raw',
    'dep_state = json.loads(dep_state_raw)',
    'assert dep_state["apiProvider"] == "openai" and dep_state["openAiBaseUrl"] == "https://api.deploy.com/v1" and dep_state["openAiModelId"] == "claude-sonnet-4-5", dep_state',
    'assert json.loads((dep_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"openAiApiKey": c_dep}',
    '',
    '# Anthropic pool (/v1/messages -> stripped to origin so @anthropic-ai/sdk never hits /v1/v1/messages)',
    'anth = cp.resolve_cline_profile("anthropic-main", home=home, roots=r, secret_resolver=resolver)',
    'anth_dir = home.resolve() / ".config/agent-bridge/cline-profiles/anthropic-main"',
    'assert anth["provider"] == "anthropic" and anth["mode"] == "cloud-api" and anth["profile_dir"] == anth_dir, anth',
    'anth_state_raw = (anth_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_anth not in anth_state_raw',
    'anth_state = json.loads(anth_state_raw)',
    'assert anth_state["apiProvider"] == "anthropic" and anth_state["anthropicBaseUrl"] == "https://api.anthropic.com" and anth_state["apiModelId"] == "claude-sonnet-4-5", anth_state',
    'assert json.loads((anth_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"apiKey": c_anth}',
    '',
    '# Anthropic /v1 and proxy /anthropic/v1 suffix stripping',
    'for raw_u, expected_u in (',
    '    ("https://api.anthropic.com/v1", "https://api.anthropic.com"),',
    '    ("https://api.anthropic.com/v1/messages", "https://api.anthropic.com"),',
    '    ("https://proxy.example.com/anthropic/v1", "https://proxy.example.com/anthropic"),',
    '    ("https://proxy.example.com/anthropic/v1/messages", "https://proxy.example.com/anthropic"),',
    '):',
    '    prov, st, sec = cp._provider_config({"provider": "anthropic", "base_url": raw_u, "model": "claude-sonnet-4-5"}, c_anth)',
    '    assert prov == "anthropic" and st["anthropicBaseUrl"] == expected_u and sec == {"apiKey": c_anth}, (raw_u, st)',
    '',
    '# DeepSeek pool',
    'ds = cp.resolve_cline_profile("deepseek-official", home=home, roots=r, secret_resolver=resolver)',
    'ds_dir = home.resolve() / ".config/agent-bridge/cline-profiles/deepseek-official"',
    'assert ds["provider"] == "openai" and ds["mode"] == "cloud-api" and ds["profile_dir"] == ds_dir, ds',
    'ds_state_raw = (ds_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_ds not in ds_state_raw',
    'ds_state = json.loads(ds_state_raw)',
    'assert ds_state["apiProvider"] == "openai" and ds_state["openAiBaseUrl"] == "https://api.deepseek.com/v1" and ds_state["openAiModelId"] == "deepseek-chat", ds_state',
    'assert json.loads((ds_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"openAiApiKey": c_ds}',
    '',
    '# OpenRouter pool',
    'or_res = cp.resolve_cline_profile("openrouter-main", home=home, roots=r, secret_resolver=resolver)',
    'or_dir = home.resolve() / ".config/agent-bridge/cline-profiles/openrouter-main"',
    'assert or_res["provider"] == "openrouter" and or_res["mode"] == "cloud-api" and or_res["profile_dir"] == or_dir, or_res',
    'or_state_raw = (or_dir / "data/globalState.json").read_text(encoding="utf-8")',
    'assert c_or not in or_state_raw',
    'or_state = json.loads(or_state_raw)',
    'assert or_state["apiProvider"] == "openrouter" and or_state["openRouterModelId"] == "anthropic/claude-sonnet-4", or_state',
    'assert json.loads((or_dir / "data/secrets.json").read_text(encoding="utf-8")) == {"openRouterApiKey": c_or}',
    '',
    '# Rejections: disabled, unknown, missing cred, native cline2, traversal ID',
    'for bad_id in ("disabled-pool", "unknown-pool", "nokey-pool", "cline2", "../escape", "a/b", "auto"):',
    '    try:',
    '        cp.resolve_cline_profile(bad_id, home=home, roots=r, secret_resolver=resolver)',
    '        raise AssertionError(f"Expected ProfileUnavailableError for {bad_id!r}")',
    '    except cp.ProfileUnavailableError as exc:',
    '        for secret in (c_anth, c_dep, c_ds, c_or, c_dis):',
    '            assert secret not in str(exc)',
    '',
    '# Symlink ancestor & symlink target file rejections (POSIX)',
    'if os.name != "nt":',
    '    sym_home = home.parent / "home-symlink"',
    '    sym_home.symlink_to(home)',
    '    try:',
    '        cp.resolve_cline_profile("deploy-reseller", home=sym_home, roots=r, secret_resolver=resolver)',
    '        raise AssertionError("Expected symlink home rejection")',
    '    except cp.ProfileUnavailableError:',
    '        pass',
    '    decoy = home / "win-decoy.txt"',
    '    decoy.write_text("UNTOUCHED\\n", encoding="utf-8")',
    '    sec_path = dep_dir / "data/secrets.json"',
    '    sec_path.unlink()',
    '    sec_path.symlink_to(decoy)',
    '    try:',
    '        cp.resolve_cline_profile("deploy-reseller", home=home, roots=r, secret_resolver=resolver)',
    '        raise AssertionError("Expected symlink target file rejection")',
    '    except cp.ProfileUnavailableError:',
    '        pass',
    '    assert decoy.read_text(encoding="utf-8") == "UNTOUCHED\\n"',
    '    # Symlinked globalState.json target file',
    '    gs_path = anth_dir / "data/globalState.json"',
    '    gs_path.unlink()',
    '    gs_path.symlink_to(decoy)',
    '    try:',
    '        cp.resolve_cline_profile("anthropic-main", home=home, roots=r, secret_resolver=resolver)',
    '        raise AssertionError("Expected symlink globalState.json rejection")',
    '    except cp.ProfileUnavailableError:',
    '        pass',
    '    assert decoy.read_text(encoding="utf-8") == "UNTOUCHED\\n"',
    '    # Symlinked cline-profiles ancestor directory',
    '    sym_base = home.parent / "home-sym-parent"',
    '    (sym_base / ".config/agent-bridge/pools.d").mkdir(parents=True)',
    '    (sym_base / ".config/agent-bridge/pools.d/deploy-reseller.json").write_text((home / ".config/agent-bridge/pools.d/deploy-reseller.json").read_text(encoding="utf-8"), encoding="utf-8")',
    '    decoy_dir = home.parent / "decoy-profiles"',
    '    decoy_dir.mkdir()',
    '    (sym_base / ".config/agent-bridge/cline-profiles").symlink_to(decoy_dir)',
    '    r_sym = paths.roots(home=sym_base, local=home.parent / "local-sym")',
    '    try:',
    '        cp.resolve_cline_profile("deploy-reseller", home=sym_base, roots=r_sym, secret_resolver=resolver)',
    '        raise AssertionError("Expected symlink cline-profiles ancestor rejection")',
    '    except cp.ProfileUnavailableError:',
    '        pass',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [
    WIN_DIR, home, local, CRED_ANTHROPIC, CRED_DEPLOY, CRED_DEEPSEEK, CRED_OPENROUTER, CRED_DISABLED,
  ]);
  assert.equal(stdout.trim(), 'OK');

  assert.equal(await readFile(join(nativeClineData, 'globalState.json'), 'utf8'), nativeStateBefore);
  assert.equal(await readFile(join(nativeClineData, 'secrets.json'), 'utf8'), nativeSecretsBefore);
  for (const [id, beforeText] of Object.entries(poolBytesBefore)) {
    const afterText = await readFile(join(poolsDir, `${id}.json`), 'utf8');
    assert.equal(afterText, beforeText, `pools.d/${id}.json must remain untouched`);
    assertNoCredLeak(afterText, `pools.d/${id}.json`);
  }
});

// =============================================================================
// 5. Isolated Bridge E2E Routing
// =============================================================================

test('5a. POSIX cline-bridge --profile deploy-reseller invokes stub cline with isolated --config/CLINE_DIR and exits 75 on unavailable profiles', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, proj, nativeClineData, clineLog, env } = await setupIsolatedPosixHome(t, {
    withBin: true,
    withStubCline: true,
  });
  const nativeStateBefore = await readFile(join(nativeClineData, 'globalState.json'), 'utf8');
  const nativeSecretsBefore = await readFile(join(nativeClineData, 'secrets.json'), 'utf8');

  const res = await execFileAsync(join(localBin, 'cline-bridge'), [
    '--profile', 'deploy-reseller', '--cwd', proj, '--raw', 'implement helper',
  ], { env });
  assert.match(res.stdout, /stub cline coding ok/);

  const calls = (await readFile(clineLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 1);
  const expectedProfileDir = join(home, '.config', 'agent-bridge', 'cline-profiles', 'deploy-reseller');
  const nativeDir = join(home, '.cline');
  const cfgIdx = calls[0].argv.indexOf('--config');
  assert.notEqual(cfgIdx, -1, 'stub cline must receive --config');
  assert.equal(calls[0].argv[cfgIdx + 1], expectedProfileDir);
  assert.notEqual(calls[0].argv[cfgIdx + 1], nativeDir);
  assert.equal(calls[0].CLINE_DIR, expectedProfileDir);
  assert.equal(calls[0].CLINE_DATA_DIR, join(expectedProfileDir, 'data'));

  // Unavailable profiles exit 75 without invoking stub cline and without leaking secrets
  for (const badProfile of ['unknown-pool', 'disabled-pool', 'nokey-pool', 'cline2']) {
    await assert.rejects(
      execFileAsync(join(localBin, 'cline-bridge'), [
        '--profile', badProfile, '--cwd', proj, '--raw', 'should fail',
      ], { env }),
      err => {
        assert.equal(err.code, 75, `expected exit 75 for ${badProfile}, got ${err.code}: ${err.stderr}`);
        assertNoCredLeak(err.stderr, `cline-bridge stderr (${badProfile})`);
        return true;
      },
    );
  }
  const callsAfter = (await readFile(clineLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(callsAfter.length, 1, 'failed profiles must not invoke stub cline');
  assert.equal(await readFile(join(nativeClineData, 'globalState.json'), 'utf8'), nativeStateBefore);
  assert.equal(await readFile(join(nativeClineData, 'secrets.json'), 'utf8'), nativeSecretsBefore);
});

test('5b. POSIX worker-bridge routes coding tasks on Cloud API pools via cline-bridge and keeps --chat --role fast on api-bridge', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, proj, clineLog, apiLog, env } = await setupIsolatedPosixHome(t, {
    withBin: true,
    withStubCline: true,
    withMockApiBridge: true,
  });

  // 1. Coding task (non---chat) on deploy-reseller -> executes via cline-bridge --profile deploy-reseller
  const codingRes = await execFileAsync(join(localBin, 'worker-bridge'), [
    '--engine', 'deploy-reseller', '--cwd', proj, '--raw', 'refactor module',
  ], { env });
  assert.match(codingRes.stdout, /stub cline coding ok/);

  const clineCalls1 = (await readFile(clineLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(clineCalls1.length, 1);
  const expectedDeployDir = join(home, '.config', 'agent-bridge', 'cline-profiles', 'deploy-reseller');
  assert.equal(clineCalls1[0].CLINE_DIR, expectedDeployDir);
  assert.equal(clineCalls1[0].argv[clineCalls1[0].argv.indexOf('--config') + 1], expectedDeployDir);
  await assert.rejects(stat(apiLog), { code: 'ENOENT' });

  // 2. Coding task on anthropic-main -> executes via cline-bridge --profile anthropic-main
  const anthCodingRes = await execFileAsync(join(localBin, 'worker-bridge'), [
    '--engine', 'anthropic-main', '--cwd', proj, '--raw', 'add unit tests',
  ], { env });
  assert.match(anthCodingRes.stdout, /stub cline coding ok/);

  const clineCalls2 = (await readFile(clineLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(clineCalls2.length, 2);
  const expectedAnthDir = join(home, '.config', 'agent-bridge', 'cline-profiles', 'anthropic-main');
  assert.equal(clineCalls2[1].CLINE_DIR, expectedAnthDir);
  await assert.rejects(stat(apiLog), { code: 'ENOENT' });

  // 3. --chat --role fast on deploy-reseller -> executes via stateless api-bridge (NOT cline-bridge)
  const chatRes = await execFileAsync(join(localBin, 'worker-bridge'), [
    '--engine', 'deploy-reseller', '--chat', '--role', 'fast', '--cwd', proj, 'quick question',
  ], { env });
  assert.match(chatRes.stdout, /mock openai chat ok/);

  const clineCallsAfterChat = (await readFile(clineLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(clineCallsAfterChat.length, 2, '--chat --role fast must NOT invoke cline-bridge');
  const apiCalls1 = (await readFile(apiLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(apiCalls1.length, 1);
  assert.equal(apiCalls1[0].host, 'api.deploy.com');
  assert.equal(apiCalls1[0].endpoint, '/v1/chat/completions');
  assert.equal(apiCalls1[0].headers.Authorization, `Bearer ${CRED_DEPLOY}`);

  // 4. --chat --role fast on anthropic-main -> stateless api-bridge to /v1/messages with x-api-key (NOT cline-bridge)
  const anthChatRes = await execFileAsync(join(localBin, 'worker-bridge'), [
    '--engine', 'anthropic-main', '--chat', '--role', 'fast', '--cwd', proj, 'quick anthropic question',
  ], { env });
  assert.match(anthChatRes.stdout, /mock anthropic chat ok/);

  const clineCallsFinal = (await readFile(clineLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(clineCallsFinal.length, 2, 'anthropic --chat --role fast must NOT invoke cline-bridge');
  const apiCalls2 = (await readFile(apiLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(apiCalls2.length, 2);
  assert.equal(apiCalls2[1].host, 'api.anthropic.com');
  assert.equal(apiCalls2[1].endpoint, '/v1/messages');
  assert.equal(apiCalls2[1].headers['x-api-key'], CRED_ANTHROPIC);
  assert.equal(apiCalls2[1].headers['anthropic-version'], '2023-06-01');
  assert.equal(Object.keys(apiCalls2[1].headers).some(k => k.toLowerCase() === 'authorization'), false);
});

test('5c. Windows cline_bridge.py and worker_bridge.py route Cloud API coding via isolated cline_bridge, keep --chat on api_bridge, and fail 75/unavailable on bad profiles', async t => {
  const base = await makeTempDir(t, 'win-cloud-routing-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const projChat = join(base, 'proj-chat');
  const projRepo = join(base, 'proj-repo');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(projChat, { recursive: true });
  await mkdir(join(projRepo, '.git'), { recursive: true });

  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const script = [
    'import io, json, os, sys',
    'from contextlib import redirect_stderr, redirect_stdout',
    'from pathlib import Path',
    'from time import monotonic',
    'win_dir, home_s, local_s, proj_chat_s, proj_repo_s, c_anth, c_dep, c_ds, c_or, c_dis = sys.argv[1:11]',
    'sys.path.insert(0, win_dir)',
    'import bridge_pools, bridge_slots, bridge_state, cline_bridge, cline_profiles, credentials, discovery, lease, paths, routing, worker_bridge',
    'home, local, proj_chat, proj_repo = map(Path, (home_s, local_s, proj_chat_s, proj_repo_s))',
    'if bridge_slots.get_process_creation_time(os.getpid()) is None:',
    '    bridge_slots.get_process_creation_time = lambda _pid: 12345',
    'if os.name != "nt" and not Path("/proc/sys/kernel/random/boot_id").exists():',
    '    lease._boot_id = bridge_slots._boot_id = lambda: "test-boot-id"',
    'r = paths.roots(home=home, local=local)',
    'd = monotonic() + 30.0',
    'mem = credentials.MemoryCredStore()',
    'mem.write("deploy-reseller", "https://api.deploy.com", c_dep)',
    'mem.write("anthropic-main", "https://api.anthropic.com", c_anth)',
    'mem.write("deepseek-official", "https://api.deepseek.com", c_ds)',
    'mem.write("openrouter-main", "https://openrouter.ai", c_or)',
    'mem.write("disabled-pool", "https://api.deploy.com", c_dis)',
    '',
    'orig_cred, orig_find_cline, orig_find_codex, orig_roots = credentials.WinCredStore, discovery.find_cline_cli, discovery.find_codex_cli, paths.roots',
    'orig_adapters = dict(worker_bridge._ADAPTERS)',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    discovery.find_codex_cli = lambda home=None: None',
    '    paths.roots = lambda *a, **kw: r',
    '',
    '    # 1. Minor #7: check_cline_status (write=False) MUST NOT materialize secrets.json or profile dir',
    '    exp_dep = (home / ".config/agent-bridge/cline-profiles/deploy-reseller").resolve()',
    '    exp_anth = (home / ".config/agent-bridge/cline-profiles/anthropic-main").resolve()',
    '    assert not exp_dep.exists() and not exp_anth.exists()',
    '    assert cline_bridge.check_cline_status("deploy-reseller", home=home, roots=r) == {"status": "ready", "engine": "cline", "account": "deploy-reseller"}',
    '    assert cline_bridge.check_cline_status("anthropic-main", home=home, roots=r) == {"status": "ready", "engine": "cline", "account": "anthropic-main"}',
    '    assert not (exp_dep / "data/secrets.json").exists(), "check_cline_status must not create deploy-reseller secrets.json"',
    '    assert not (exp_dep / "data/globalState.json").exists(), "check_cline_status must not create deploy-reseller globalState.json"',
    '    assert not exp_dep.exists(), "check_cline_status must not create deploy-reseller profile dir"',
    '    assert not (exp_anth / "data/secrets.json").exists(), "check_cline_status must not create anthropic-main secrets.json"',
    '',
    '    # 2. cline_bridge._resolve_profile (write=True) & unavailable status/exit 75',
    '    sel_dep, env_dep = cline_bridge._resolve_profile("deploy-reseller", home, {}, None, roots=r, deadline=d)',
    '    assert sel_dep == exp_dep and env_dep["CLINE_DIR"] == str(exp_dep), (sel_dep, env_dep)',
    '    assert json.loads((exp_dep / "data/globalState.json").read_text(encoding="utf-8"))["openAiBaseUrl"] == "https://api.deploy.com/v1"',
    '    assert json.loads((exp_dep / "data/secrets.json").read_text(encoding="utf-8")) == {"openAiApiKey": c_dep}',
    '',
    '    sel_anth, env_anth = cline_bridge._resolve_profile("anthropic-main", home, {}, None, roots=r, deadline=d)',
    '    assert sel_anth == exp_anth and env_anth["CLINE_DIR"] == str(exp_anth)',
    '    anth_gs = json.loads((exp_anth / "data/globalState.json").read_text(encoding="utf-8"))',
    '    assert anth_gs["apiProvider"] == "anthropic" and anth_gs["anthropicBaseUrl"] == "https://api.anthropic.com", anth_gs',
    '    assert json.loads((exp_anth / "data/secrets.json").read_text(encoding="utf-8")) == {"apiKey": c_anth}',
    '',
    '    # CLINE_DIR override must be rejected for Cloud API profiles',
    '    try:',
    '        cline_bridge._resolve_profile("deploy-reseller", home, {}, home / ".cline", roots=r, deadline=d)',
    '        raise AssertionError("Expected CLINE_DIR override rejection")',
    '    except ValueError:',
    '        pass',
    '',
    '    for bad in ("disabled-pool", "nokey-pool", "unknown-pool"):',
    '        assert cline_bridge.check_cline_status(bad, home=home, roots=r) == {"status": "unavailable", "engine": "cline"}, bad',
    '        res_bad = cline_bridge.run_cline(b"hi", cwd=proj_repo, profile=bad, home=home, roots=r)',
    '        assert res_bad["exit_code"] == 75 and res_bad["reason"] == "UNAVAILABLE", (bad, res_bad)',
    '        out_buf, err_buf = io.StringIO(), io.StringIO()',
    '        with redirect_stdout(out_buf), redirect_stderr(err_buf):',
    '            rc_bad = cline_bridge.main(["--status", "--profile", bad])',
    '        assert rc_bad == 75, (bad, rc_bad)',
    '        assert json.loads(out_buf.getvalue())["status"] == "unavailable"',
    '',
    '    # 3. Minor #8: cline_bridge.execute must NOT call bind_session for Cloud API profiles (while native cline does)',
    '    bind_calls = []',
    '    orig_run_cline, orig_bind_session = cline_bridge.run_cline, bridge_state.bind_session',
    '    try:',
    '        bridge_state.bind_session = lambda *args, **kw: bind_calls.append(args)',
    '        def fake_run_cline(prompt, **kw):',
    '            return dict(status="done", exit_code=0, cli_rc=0, reason=None, engine="cline", account=kw["profile"], run_cwd=str(kw["cwd"]), effects="unknown", safe_retry=False, session=f"sess-{kw[\'profile\']}", final_text=f"ok-{kw[\'profile\']}")',
    '        cline_bridge.run_cline = fake_run_cline',
    '        cloud_run = bridge_state.start_run(r, proj_repo, "cline", d)',
    '        cloud_att = bridge_state.new_attempt(cloud_run, 1, "deploy-reseller", proj_repo, d)',
    '        cloud_ctx = routing.Context(r, {"cwd": str(proj_repo), "profile": "deploy-reseller"}, b"edit file", {"id": "deploy-reseller"}, None, cloud_att, d)',
    '        cloud_exec = cline_bridge.execute(cloud_ctx)',
    '        assert cloud_exec["exit_code"] == 0 and cloud_exec["final_text"] == "ok-deploy-reseller", cloud_exec',
    '        assert bind_calls == [], f"bind_session must NOT be called for Cloud API profiles: {bind_calls}"',
    '        native_run = bridge_state.start_run(r, proj_repo, "cline", d)',
    '        native_att = bridge_state.new_attempt(native_run, 1, "cline", proj_repo, d)',
    '        native_ctx = routing.Context(r, {"cwd": str(proj_repo), "profile": "cline"}, b"edit file", {"id": "cline"}, None, native_att, d)',
    '        native_exec = cline_bridge.execute(native_ctx)',
    '        assert native_exec["exit_code"] == 0 and native_exec["final_text"] == "ok-cline", native_exec',
    '        assert len(bind_calls) == 1 and bind_calls[0][1] == "sess-cline" and bind_calls[0][2] == "cline", bind_calls',
    '    finally:',
    '        cline_bridge.run_cline = orig_run_cline',
    '        bridge_state.bind_session = orig_bind_session',
    '',
    '    # 4. Major #4: prepare_worker_rows & worker_bridge routing (inside and outside .git)',
    '    assert not any((p / ".git").exists() for p in (proj_chat, *proj_chat.parents)), f"proj_chat must be outside .git: {proj_chat}"',
    '    snapshot = bridge_pools.status_snapshot(r, d)',
    '    table = bridge_pools.load_capabilities(r, d)',
    '    spy_calls = []',
    '    class SpyAdapter:',
    '        def __init__(self, name): self.name = name',
    '        def execute(self, ctx):',
    '            spy_calls.append({"adapter": self.name, "pool_id": ctx.pool["id"], "profile": ctx.options.get("profile"), "chat": ctx.options.get("chat")})',
    '            return dict(status="done", exit_code=0, cli_rc=0, reason="OK", engine=self.name, account=ctx.options.get("profile") or "default", run_cwd=ctx.options["cwd"], effects="none", safe_retry=False, final_text=f"{self.name}-ok")',
    '    worker_bridge._ADAPTERS["cline"] = SpyAdapter("cline")',
    '    worker_bridge._ADAPTERS["openai-compatible"] = SpyAdapter("api")',
    '',
    '    # Outside .git with Cline CLI available: --engine deploy-reseller (no --chat) & --requires file_edit route to cline_bridge',
    '    for label_case, raw_opts in (',
    '        ("outside-git-no-chat", {"cwd": str(proj_chat), "engine": "deploy-reseller"}),',
    '        ("outside-git-requires-file-edit", {"cwd": str(proj_chat), "engine": "deploy-reseller", "requires": "file_edit"}),',
    '    ):',
    '        opts_nogit = worker_bridge._options(raw_opts)',
    '        prep_rows, prep_chat_only = cline_profiles.prepare_worker_rows(snapshot, table, opts_nogit, None, r)',
    '        assert prep_chat_only is False and len(prep_rows) == 1, (label_case, prep_rows, prep_chat_only)',
    '        assert prep_rows[0]["id"] == "deploy-reseller" and prep_rows[0]["runner"] == "cline" and prep_rows[0]["engine"] == "cline", (label_case, prep_rows[0])',
    '        assert prep_rows[0]["caps"]["file_edit"] is True and prep_rows[0]["caps"]["chat_only"] is False, (label_case, prep_rows[0]["caps"])',
    '        ranked_ng, waiting_ng = worker_bridge._rank(snapshot, table, opts_nogit, None, set(), r)',
    '        assert waiting_ng is False and len(ranked_ng) == 1 and ranked_ng[0]["runner"] == "cline", (label_case, ranked_ng)',
    '        run_ng = bridge_state.start_run(r, proj_chat, "deploy-reseller", d)',
    '        _, exec_ng = worker_bridge._execute(r, opts_nogit, b"edit outside git", ranked_ng[0], None, run_ng, 1, d, d)',
    '        assert exec_ng["exit_code"] == 0 and exec_ng["final_text"] == "cline-ok", (label_case, exec_ng)',
    '        assert spy_calls[-1] == {"adapter": "cline", "pool_id": "deploy-reseller", "profile": "deploy-reseller", "chat": None}, (label_case, spy_calls[-1])',
    '',
    '    # Outside .git with --chat stays on api_bridge',
    '    opts_nogit_chat = worker_bridge._options({"cwd": str(proj_chat), "engine": "deploy-reseller", "chat": True})',
    '    prep_chat_rows, prep_is_chat = cline_profiles.prepare_worker_rows(snapshot, table, opts_nogit_chat, None, r)',
    '    assert prep_is_chat is True and len(prep_chat_rows) == 1 and prep_chat_rows[0].get("runner") is None and prep_chat_rows[0]["engine"] == "openai-compatible", (prep_chat_rows, prep_is_chat)',
    '',
    '    # Read-only sandbox and --role ui exclude Cloud API coding in prepare_worker_rows',
    '    for blocked_opts in (',
    '        {"cwd": str(proj_repo), "role": "code", "engine": "deploy-reseller", "sandbox": "read-only"},',
    '        {"cwd": str(proj_repo), "role": "ui", "engine": "deploy-reseller"},',
    '    ):',
    '        b_rows, _ = cline_profiles.prepare_worker_rows(snapshot, table, worker_bridge._options(blocked_opts), None, r)',
    '        assert b_rows == [], (blocked_opts, b_rows)',
    '',
    '    # Coding tasks for deploy-reseller and anthropic-main -> rank as runner=cline and execute via cline_bridge',
    '    for pid in ("deploy-reseller", "anthropic-main"):',
    '        opts_code = worker_bridge._options({"cwd": str(proj_repo), "role": "code", "engine": pid})',
    '        ranked, waiting = worker_bridge._rank(snapshot, table, opts_code, None, set(), r)',
    '        assert waiting is False and len(ranked) == 1, (pid, ranked, waiting)',
    '        row = ranked[0]',
    '        assert row["id"] == pid and row["runner"] == "cline" and row["engine"] == "cline" and row["orig_engine"] == "openai-compatible", row',
    '        assert row["caps"]["file_edit"] is True and row["caps"]["chat_only"] is False, row["caps"]',
    '        run = bridge_state.start_run(r, proj_repo, pid, d)',
    '        _, exec_res = worker_bridge._execute(r, opts_code, b"fix bug", row, None, run, 1, d, d)',
    '        assert exec_res["exit_code"] == 0 and exec_res["final_text"] == "cline-ok", exec_res',
    '        assert spy_calls[-1] == {"adapter": "cline", "pool_id": pid, "profile": pid, "chat": None}, spy_calls[-1]',
    '',
    '    # --chat tasks for deploy-reseller and anthropic-main -> rank as openai-compatible and execute via api_bridge',
    '    for pid in ("deploy-reseller", "anthropic-main"):',
    '        opts_chat = worker_bridge._options({"cwd": str(proj_chat), "role": "fast", "engine": pid, "chat": True})',
    '        ranked, waiting = worker_bridge._rank(snapshot, table, opts_chat, None, set(), r)',
    '        assert waiting is False and len(ranked) == 1, (pid, ranked, waiting)',
    '        row = ranked[0]',
    '        assert row["id"] == pid and row.get("runner") is None and row["engine"] == "openai-compatible" and row["caps"]["chat_only"] is True, row',
    '        run = bridge_state.start_run(r, proj_chat, pid, d)',
    '        _, exec_res = worker_bridge._execute(r, opts_chat, b"quick question", row, None, run, 1, d, d)',
    '        assert exec_res["exit_code"] == 0 and exec_res["final_text"] == "api-ok", exec_res',
    '        assert spy_calls[-1] == {"adapter": "api", "pool_id": pid, "profile": None, "chat": True}, spy_calls[-1]',
    '',
    '    # Disabled / missing-key / unknown profiles -> unavailable / exit 75 in worker_bridge',
    '    for bad in ("disabled-pool", "nokey-pool", "unknown-pool"):',
    '        opts_bad = worker_bridge._options({"cwd": str(proj_repo), "role": "code", "engine": bad})',
    '        assert worker_bridge._rank(snapshot, table, opts_bad, None, set(), r) == ([], False), bad',
    '        disp_bad = worker_bridge.dispatch(r, {"cwd": str(proj_repo), "role": "code", "engine": bad}, b"hi", d)',
    '        assert disp_bad["exit_code"] == 75 and disp_bad["reason"] == "UNAVAILABLE", (bad, disp_bad)',
    '',
    '    # When Cline CLI is absent, Cloud API coding is unavailable while --chat still ranks api_bridge',
    '    discovery.find_cline_cli = lambda home=None: None',
    '    opts_code_nocli = worker_bridge._options({"cwd": str(proj_repo), "role": "code", "engine": "deploy-reseller"})',
    '    assert worker_bridge._rank(snapshot, table, opts_code_nocli, None, set(), r) == ([], False)',
    '    opts_chat_nocli = worker_bridge._options({"cwd": str(proj_chat), "role": "fast", "engine": "deploy-reseller", "chat": True})',
    '    ranked_nocli, _ = worker_bridge._rank(snapshot, table, opts_chat_nocli, None, set(), r)',
    '    assert len(ranked_nocli) == 1 and ranked_nocli[0]["engine"] == "openai-compatible"',
    'finally:',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find_cline',
    '    discovery.find_codex_cli = orig_find_codex',
    '    paths.roots = orig_roots',
    '    worker_bridge._ADAPTERS.update(orig_adapters)',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [
    WIN_DIR, home, local, projChat, projRepo,
    CRED_ANTHROPIC, CRED_DEPLOY, CRED_DEEPSEEK, CRED_OPENROUTER, CRED_DISABLED,
  ]);
  assert.equal(stdout.trim(), 'OK');
});

test('5d. POSIX cline-bridge Cloud API writes cli.pid via run-pid, passes sessions.db PID check when conversationId != session_id, records wrapped agent_event usage, and --last avoids materializing secrets.json', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, proj, clineLog, env } = await setupIsolatedPosixHome(t, { withBin: true, withStubCline: false });
  const stubClinePath = join(localBin, 'cline');
  const stubScript = [
    '#!/usr/bin/env -S python3 -B',
    'import json, os, sqlite3, sys, time',
    'from pathlib import Path',
    'if sys.argv[1:] == ["--version"]:',
    '    print("cline 1.9.0")',
    '    raise SystemExit(0)',
    'argv = sys.argv[1:]',
    'cwd_arg = argv[argv.index("--cwd") + 1] if "--cwd" in argv else os.getcwd()',
    'data_dir = Path(os.environ["CLINE_DATA_DIR"])',
    'db_dir = data_dir / "db"',
    'db_dir.mkdir(parents=True, exist_ok=True)',
    'now_ts = int(time.time())',
    'conn = sqlite3.connect(str(db_dir / "sessions.db"))',
    'conn.execute("CREATE TABLE IF NOT EXISTS sessions (session_id TEXT, pid INTEGER, cwd TEXT, is_subagent INTEGER, started_at INTEGER)")',
    'conn.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", ("subagent-sess-000", os.getpid(), str(Path(cwd_arg).parent / "subagent-cwd"), 1, now_ts + 1))',
    'conn.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", ("db-real-sess-9001", os.getpid(), cwd_arg, 0, now_ts))',
    'conn.commit()',
    'conn.close()',
    `log_path = ${JSON.stringify(clineLog)}`,
    'with open(log_path, "a", encoding="utf-8") as fh:',
    '    fh.write(json.dumps({"pid": os.getpid(), "argv": argv, "CLINE_DIR": os.environ.get("CLINE_DIR"), "CLINE_DATA_DIR": str(data_dir), "cwd": cwd_arg}) + "\\n")',
    'print(json.dumps({"type": "agent_event", "event": {"parentAgentId": None, "type": "iteration_start", "conversationId": "conv-different-4242"}}), flush=True)',
    'print(json.dumps({"type": "agent_event", "event": {"parentAgentId": "sub-1", "type": "iteration_start", "conversationId": "sub-conv"}}), flush=True)',
    'print(json.dumps({"type": "agent_event", "event": {"parentAgentId": "sub-1", "type": "usage", "totalInputTokens": 99999, "totalCacheReadTokens": 99999, "totalOutputTokens": 99999, "reasoningTokenCount": 99999}}), flush=True)',
    'print(json.dumps({"type": "agent_event", "event": {"parentAgentId": None, "type": "usage", "totalInputTokens": 1234, "totalCacheReadTokens": 560, "totalOutputTokens": 321, "reasoningTokenCount": 89}}), flush=True)',
    'print(json.dumps({"type": "agent_event", "event": {"parentAgentId": None, "type": "iteration_start", "conversationId": "conv-different-4242"}}), flush=True)',
    'print(json.dumps({"type": "run_result", "finishReason": "completed", "text": "pid-verified cloud coding ok"}), flush=True)',
    '',
  ].join('\n');
  await writeFile(stubClinePath, stubScript, { mode: 0o755 });
  await chmod(stubClinePath, 0o755);

  const runRes = await execFileAsync(join(localBin, 'cline-bridge'), [
    '--profile', 'deploy-reseller', '--cwd', proj, '--raw', 'implement feature',
  ], { env });
  assert.match(runRes.stdout, /pid-verified cloud coding ok/);
  assertNoCredLeak(runRes.stdout + runRes.stderr, 'cline-bridge output');

  const matchRun = runRes.stderr.match(/BRIDGE_RUN=(.+)/);
  assert.ok(matchRun, `expected BRIDGE_RUN in stderr, got: ${runRes.stderr}`);
  const runDir = matchRun[1].trim();
  const attemptDir = join(runDir, 'attempts', '1');

  // 1. Verify cli.pid matches stub cline PID (written by run-pid before execvp)
  const stubCalls = (await readFile(clineLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(stubCalls.length, 1);
  const cliPidRaw = (await readFile(join(attemptDir, 'cli.pid'), 'utf8')).trim();
  assert.equal(Number(cliPidRaw), stubCalls[0].pid, 'attempt/cli.pid must match executed CLI PID');

  // 2. Verify wrapped agent_event usage was recorded accurately (ignoring subagent events)
  const attemptUsage = JSON.parse(await readFile(join(attemptDir, 'usage.json'), 'utf8'));
  assert.equal(attemptUsage.turns, 2);
  assert.equal(attemptUsage.in_tok, 1234);
  assert.equal(attemptUsage.cached_tok, 560);
  assert.equal(attemptUsage.out_tok, 321);
  assert.equal(attemptUsage.reason_tok, 89);
  assert.equal(attemptUsage.account, 'openai-compatible:deploy-reseller');

  const runUsage = JSON.parse(await readFile(join(runDir, 'usage.json'), 'utf8'));
  assert.deepEqual(runUsage, { turns: 2, in_tok: 1234, cached_tok: 560, out_tok: 321, reason_tok: 89 });

  // 3. Prove verify-session required WHERE pid = ? (deleting cli.pid breaks verification when conversationId != session_id)
  const py = await findPython();
  const profileDir = join(home, '.config', 'agent-bridge', 'cline-profiles', 'deploy-reseller');
  await execFileAsync(py, ['-B', join(localBin, 'cline_profiles.py'), 'verify-session', 'deploy-reseller', profileDir, attemptDir, proj, '', ''], { env });
  await rm(join(attemptDir, 'cli.pid'), { force: true });
  await assert.rejects(
    execFileAsync(py, ['-B', join(localBin, 'cline_profiles.py'), 'verify-session', 'deploy-reseller', profileDir, attemptDir, proj, '', ''], { env }),
    err => err.code === 1 && /verify/i.test(err.stderr),
  );

  // 4. Verify `cline-bridge --profile deploy-reseller --last` works WITHOUT materializing secrets.json
  await rm(profileDir, { recursive: true, force: true });
  const secretsPath = join(profileDir, 'data', 'secrets.json');
  await assert.rejects(stat(secretsPath), { code: 'ENOENT' });

  const lastRes = await execFileAsync(join(localBin, 'cline-bridge'), [
    '--profile', 'deploy-reseller', '--cwd', proj, '--last',
  ], { env });
  assert.match(lastRes.stdout, /Latest log:/);
  assert.match(lastRes.stdout, /pid-verified cloud coding ok/);
  assertNoCredLeak(lastRes.stdout + lastRes.stderr, 'cline-bridge --last output');
  await assert.rejects(stat(secretsPath), { code: 'ENOENT' }, '--last must NOT materialize secrets.json');
  await assert.rejects(stat(profileDir), { code: 'ENOENT' }, '--last must NOT recreate profile dir');

  // Invalid profile IDs with --last are still rejected cleanly
  for (const badId of ['cline2', '../escape', 'auto']) {
    await assert.rejects(
      execFileAsync(join(localBin, 'cline-bridge'), ['--profile', badId, '--cwd', proj, '--last'], { env }),
      err => err.code === 1 && /Invalid profile ID/i.test(err.stderr),
    );
  }
});

test('5e. POSIX worker-bridge enforces --sandbox read-only, excludes Cloud API from --role ui, and respects priority.json card order', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, proj, clineLog, env } = await setupIsolatedPosixHome(t, {
    withBin: true,
    withStubCline: true,
    withMockApiBridge: true,
  });

  // 1. --sandbox read-only on Cloud API pool must NOT launch writable Cline act mode
  for (const extraArgs of [
    ['--engine', 'deploy-reseller', '--sandbox', 'read-only'],
    ['--engine', 'deploy-reseller', '--role', 'code', '--sandbox', 'read-only'],
  ]) {
    await assert.rejects(
      execFileAsync(join(localBin, 'worker-bridge'), [...extraArgs, '--cwd', proj, '--raw', 'read-only inspect'], { env }),
      err => err.code === 75 && /UNAVAILABLE/.test(err.stderr),
    );
  }
  await assert.rejects(stat(clineLog), { code: 'ENOENT' }, '--sandbox read-only must never invoke stub cline');

  // 2. --role ui excludes Cloud API pools (which lack view_image)
  await assert.rejects(
    execFileAsync(join(localBin, 'worker-bridge'), [
      '--engine', 'deploy-reseller', '--role', 'ui', '--cwd', proj, '--raw', 'inspect ui',
    ], { env }),
    err => err.code === 75 && /UNAVAILABLE/.test(err.stderr),
  );
  await assert.rejects(stat(clineLog), { code: 'ENOENT' }, '--role ui must never invoke Cloud API stub cline');

  // 3. augment_cloud_routes & worker-bridge --engine auto respect priority.json card order
  const stateDir = join(home, '.local', 'state', 'agent-bridge');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  for (const dir of [join(home, '.local'), join(home, '.local', 'state'), stateDir]) {
    await chmod(dir, 0o700);
  }
  const priorityPath = join(stateDir, 'priority.json');

  const checkOrderScript = [
    'import json, sys',
    'from pathlib import Path',
    'bin_dir, home_s = sys.argv[1:3]',
    'sys.path.insert(0, bin_dir)',
    'import bridge_pools, cline_profiles',
    'home = Path(home_s)',
    'snap = bridge_pools.load_snapshot(home)',
    'assert snap["priority_status"] == "ok", snap["priority_status"]',
    'table = bridge_pools.load_capabilities(home)',
    'ui_routed = cline_profiles.augment_cloud_routes(table, "ui", "auto", False, True)',
    'assert all(e["engine"] != "openai-compatible" for e in ui_routed), ui_routed',
    'code_routed = cline_profiles.augment_cloud_routes(table, "code", "auto", False, True)',
    'print(json.dumps([e["id"] for e in code_routed]))',
  ].join('\n');

  const orderA = ['openrouter-main', 'anthropic-main', 'deploy-reseller', 'deepseek-official'];
  await writePrivateJson(priorityPath, { version: 2, order: [...orderA, 'codex1', 'cline'], hidden: [] });
  const outA = await runPython(checkOrderScript, [localBin, home], env);
  assert.deepEqual(JSON.parse(outA.stdout.trim()), orderA);

  const autoResA = await execFileAsync(join(localBin, 'worker-bridge'), [
    '--engine', 'auto', '--role', 'code', '--cwd', proj, '--raw', 'priority check A',
  ], { env });
  assert.match(autoResA.stdout, /stub cline coding ok/);

  const orderB = ['deepseek-official', 'deploy-reseller', 'anthropic-main', 'openrouter-main'];
  await writePrivateJson(priorityPath, { version: 2, order: [...orderB, 'codex1', 'cline'], hidden: [] });
  const outB = await runPython(checkOrderScript, [localBin, home], env);
  assert.deepEqual(JSON.parse(outB.stdout.trim()), orderB);

  const autoResB = await execFileAsync(join(localBin, 'worker-bridge'), [
    '--engine', 'auto', '--role', 'code', '--cwd', proj, '--raw', 'priority check B',
  ], { env });
  assert.match(autoResB.stdout, /stub cline coding ok/);

  const clineCalls = (await readFile(clineLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(clineCalls.length, 2);
  assert.equal(clineCalls[0].CLINE_DIR, join(home, '.config', 'agent-bridge', 'cline-profiles', 'openrouter-main'));
  assert.equal(clineCalls[1].CLINE_DIR, join(home, '.config', 'agent-bridge', 'cline-profiles', 'deepseek-official'));

  // Direct interleaved native + cloud priority order check in augment_cloud_routes
  const interleavedScript = [
    'import sys',
    'sys.path.insert(0, sys.argv[1])',
    'import cline_profiles',
    'caps_native = {"file_read": True, "file_edit": True, "shell": True, "view_image": False, "gen_image": False, "chat_only": False}',
    'caps_chat = {"file_read": False, "file_edit": False, "shell": False, "view_image": False, "gen_image": False, "chat_only": True}',
    'table = {',
    '    "entries": [',
    '        {"id": "anthropic-main", "pool": "anthropic-main", "engine": "openai-compatible", "model": "claude-sonnet-4-5", "tier": 1, "caps": caps_chat, "status": "configured"},',
    '        {"id": "cline", "pool": "cline", "engine": "cline", "model": "native-model", "tier": 2, "caps": caps_native, "status": "configured"},',
    '        {"id": "deploy-reseller", "pool": "deploy-reseller", "engine": "openai-compatible", "model": "claude-sonnet-4-5", "tier": 1, "caps": caps_chat, "status": "configured"},',
    '    ],',
    '    "routes": {"code": [["cline", "native-model"]], "ui": []},',
    '}',
    'routed_code = cline_profiles.augment_cloud_routes(table, "code", "auto", False, True)',
    'assert [e["id"] for e in routed_code] == ["anthropic-main", "cline", "deploy-reseller"], routed_code',
    'routed_ui = cline_profiles.augment_cloud_routes(table, "ui", "auto", False, True)',
    'assert routed_ui == [], routed_ui',
    'print("OK")',
  ].join('\n');
  const interleavedOut = await runPython(interleavedScript, [localBin], env);
  assert.equal(interleavedOut.stdout.trim(), 'OK');
});

// =============================================================================
// 6. Regression Tests: MINOR-1..4 (Charset, Windows Chat/Routing, Hardening, Quota Failover)
// =============================================================================

test('6a. MINOR-1: unmocked POSIX bridge_pools.api_credential and Windows api_bridge._bearer accept printable non-whitespace ASCII credentials', async t => {
  if (process.platform !== 'win32') {
    const { home, secretsDir, poolsDir, env } = await setupIsolatedPosixHome(t, { withBin: false });
    const specialPool = makePool('special-cred-pool', {
      name: 'Special Cred Pool',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      base_url: 'https://proxy.example.com/v1',
    });
    await writePrivateJson(join(poolsDir, 'special-cred-pool.json'), specialPool);
    const keyPath = join(secretsDir, 'special-cred-pool.key');
    await writeFile(keyPath, JSON.stringify(['https://proxy.example.com', CRED_ANTHROPIC_SPECIAL]), { mode: 0o600 });
    await chmod(keyPath, 0o600);

    const posixScript = [
      'import json, sys',
      'from pathlib import Path',
      'bin_dir, cred_special = sys.argv[1:3]',
      'sys.path.insert(0, bin_dir)',
      'import bridge_pools, cline_profiles',
      'snap = bridge_pools.load_snapshot()',
      'pool = snap["pools"]["special-cred-pool"]',
      '# Real unmocked bridge_pools.api_credential reads from ~/.config/agent-bridge/secrets/',
      'assert bridge_pools.api_credential(pool) == cred_special',
      'assert not bridge_pools._valid_credential("bad key with space")',
      'assert not bridge_pools._valid_credential("bad\\nkey")',
      'assert not bridge_pools._valid_credential("non-ascii-\\u00e9")',
      'prof = cline_profiles.resolve_cline_profile("special-cred-pool")',
      'sec = json.loads((prof["profile_dir"] / "data/secrets.json").read_text(encoding="utf-8"))',
      'assert sec == {"apiKey": cred_special}, sec',
      'print("OK")',
    ].join('\n');
    const res = await runPython(posixScript, [BIN_DIR, CRED_ANTHROPIC_SPECIAL], env);
    assert.equal(res.stdout.trim(), 'OK');
  }

  // Windows api_bridge._bearer & OpenAI-compatible run_chat with printable ASCII special chars
  const winScript = [
    'import json, sys',
    'win_dir, cred_special = sys.argv[1:3]',
    'sys.path.insert(0, win_dir)',
    'import api_bridge',
    'assert api_bridge._bearer(cred_special) == cred_special',
    'assert api_bridge._bearer(cred_special.encode("ascii")) == cred_special',
    'for bad in ("", "has space", "has\\nnewline", "non-ascii-\\u00e9"):',
    '    try:',
    '        api_bridge._bearer(bad)',
    '        raise AssertionError(f"Expected ValueError for {bad!r}")',
    '    except ValueError:',
    '        pass',
    'calls = []',
    'class FakeSock:',
    '    def settimeout(self, t): pass',
    '    def shutdown(self, how): pass',
    'class FakeResp:',
    '    def __init__(self, status, payload): self.status, self._payload = status, payload',
    '    def getheader(self, name): return None',
    '    def read(self, n=-1): return self._payload if n < 0 else self._payload[:n]',
    '    def __enter__(self): return self',
    '    def __exit__(self, *a): return False',
    'class FakeHTTPS:',
    '    def __init__(self, host, port=443, timeout=None): self.host, self.port, self.sock = host, port, FakeSock()',
    '    def set_debuglevel(self, lvl): pass',
    '    def connect(self): pass',
    '    def request(self, method, path, body=None, headers=None): calls.append(dict(headers or {}))',
    '    def getresponse(self): return FakeResp(200, json.dumps({"choices": [{"message": {"content": f"ok {cred_special}"}}]}).encode())',
    '    def close(self): pass',
    'orig = api_bridge.HTTPSConnection',
    'try:',
    '    api_bridge.HTTPSConnection = FakeHTTPS',
    '    assert api_bridge.run_chat("https://api.deploy.com/v1", cred_special, "gpt-4.1", "hi", 5.0, provider="custom") == (0, "OK", "ok [REDACTED]")',
    '    assert calls[-1]["Authorization"] == f"Bearer {cred_special}"',
    'finally:',
    '    api_bridge.HTTPSConnection = orig',
    'print("OK")',
  ].join('\n');
  const winRes = await runPython(winScript, [WIN_DIR, CRED_ANTHROPIC_SPECIAL]);
  assert.equal(winRes.stdout.trim(), 'OK');
});

test('6b. MINOR-2: Windows prepare_worker_rows & api_bridge allow explicit --chat inside .git repos and windows/routing.py preserves Cloud API pool named "api"', async t => {
  const base = await makeTempDir(t, 'win-minor2-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const projRepo = join(base, 'proj-repo');
  const projNoGit = join(base, 'proj-nogit');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(join(projRepo, '.git'), { recursive: true });
  await mkdir(projNoGit, { recursive: true });

  const pools = [
    ...defaultTestPools(),
    makePool('api', {
      name: 'Pool Named API',
      provider: 'custom',
      model: 'claude-sonnet-4-5',
      base_url: 'https://api.deploy.com/v1',
    }),
  ];
  for (const pool of pools) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const script = [
    'import io, os, sys',
    'from pathlib import Path',
    'from time import monotonic',
    'win_dir, home_s, local_s, repo_s, nogit_s, c_dep = sys.argv[1:7]',
    'sys.path.insert(0, win_dir)',
    'import api_bridge, bridge_pools, bridge_slots, cline_profiles, credentials, discovery, lease, paths, routing, worker_bridge',
    'home, local, repo, nogit = map(Path, (home_s, local_s, repo_s, nogit_s))',
    'if bridge_slots.get_process_creation_time(os.getpid()) is None:',
    '    bridge_slots.get_process_creation_time = lambda _pid: 12345',
    'if os.name != "nt" and not Path("/proc/sys/kernel/random/boot_id").exists():',
    '    lease._boot_id = bridge_slots._boot_id = lambda: "test-boot-id"',
    'r = paths.roots(home=home, local=local)',
    'd = monotonic() + 30.0',
    'mem = credentials.MemoryCredStore()',
    'mem.write("deploy-reseller", "https://api.deploy.com", c_dep)',
    'mem.write("api", "https://api.deploy.com", c_dep)',
    'orig_cred, orig_cline, orig_codex, orig_roots = credentials.WinCredStore, discovery.find_cline_cli, discovery.find_codex_cli, paths.roots',
    'orig_wb_main = worker_bridge.main',
    'orig_cwd = os.getcwd()',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    discovery.find_codex_cli = lambda home=None: None',
    '    paths.roots = lambda *a, **kw: r',
    '    snap = bridge_pools.status_snapshot(r, d)',
    '    table = bridge_pools.load_capabilities(r, d)',
    '',
    '    # 1. Explicit --chat inside .git repo succeeds on api_bridge',
    '    opts_repo_chat = worker_bridge._options({"cwd": str(repo), "role": "fast", "engine": "deploy-reseller", "chat": True})',
    '    rows_rc, chat_only_rc = cline_profiles.prepare_worker_rows(snap, table, opts_repo_chat, None, r)',
    '    assert chat_only_rc is True and len(rows_rc) == 1 and rows_rc[0]["engine"] == "openai-compatible", (rows_rc, chat_only_rc)',
    '    ranked_rc, waiting_rc = worker_bridge._rank(snap, table, opts_repo_chat, None, set(), r)',
    '    assert waiting_rc is False and len(ranked_rc) == 1 and ranked_rc[0]["id"] == "deploy-reseller", ranked_rc',
    '',
    '    # 2. Implicit chat (without --chat, no Cline CLI) still blocked inside .git, allowed outside .git',
    '    discovery.find_cline_cli = lambda home=None: None',
    '    opts_repo_imp = worker_bridge._options({"cwd": str(repo), "role": "fast", "engine": "deploy-reseller"})',
    '    rows_ri, chat_only_ri = cline_profiles.prepare_worker_rows(snap, table, opts_repo_imp, None, r)',
    '    assert chat_only_ri is False and rows_ri == [], (rows_ri, chat_only_ri)',
    '    opts_ng_imp = worker_bridge._options({"cwd": str(nogit), "role": "fast", "engine": "deploy-reseller"})',
    '    rows_ni, chat_only_ni = cline_profiles.prepare_worker_rows(snap, table, opts_ng_imp, None, r)',
    '    assert chat_only_ni is True and len(rows_ni) == 1, (rows_ni, chat_only_ni)',
    '',
    '    # 3. api_bridge.main(["deploy-reseller"]) inside .git repo forwards --chat and ranks cleanly',
    '    os.chdir(repo)',
    '    wb_calls = []',
    '    def spy_wb(argv):',
    '        wb_calls.append(argv)',
    '        o = worker_bridge._options(vars(worker_bridge._parser().parse_args(argv)))',
    '        rk, _ = worker_bridge._rank(snap, table, o, None, set(), r)',
    '        assert len(rk) == 1 and rk[0]["id"] == "deploy-reseller" and rk[0]["engine"] == "openai-compatible", rk',
    '        return 0',
    '    worker_bridge.main = spy_wb',
    '    assert api_bridge.main(["deploy-reseller"]) == 0',
    '    assert wb_calls == [["--engine", "deploy-reseller", "--role", "fast", "--chat"]], wb_calls',
    '',
    '    # 4. Pool named "api" promoted to engine="cline" is NOT dropped by windows/routing.py',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    opts_api_code = worker_bridge._options({"cwd": str(repo), "role": "code", "engine": "api"})',
    '    ranked_api, waiting_api = worker_bridge._rank(snap, table, opts_api_code, None, set(), r)',
    '    assert waiting_api is False and len(ranked_api) == 1, (ranked_api, waiting_api)',
    '    assert ranked_api[0]["id"] == "api" and ranked_api[0]["engine"] == "cline" and ranked_api[0]["runner"] == "cline", ranked_api[0]',
    '    assert routing._is_api(ranked_api[0]) is False',
    '    assert routing._is_api({"id": "custom", "pool": "custom", "engine": "openai-compatible"}) is True',
    'finally:',
    '    os.chdir(orig_cwd)',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_cline',
    '    discovery.find_codex_cli = orig_codex',
    '    paths.roots = orig_roots',
    '    worker_bridge.main = orig_wb_main',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, local, projRepo, projNoGit, CRED_DEPLOY]);
  assert.equal(stdout.trim(), 'OK');
});

test('6c. MINOR-3: POSIX cline-bridge/worker-bridge/cline_profiles & Windows cline_profiles/cline_bridge edge hardening', async t => {
  if (process.platform !== 'win32') {
    const { home, localBin, proj, secretsDir, poolsDir, env } = await setupIsolatedPosixHome(t, { withBin: true, withStubCline: false });
    const customSecret = 'custom-proxy-val-998877';
    const specialPool = makePool('custom-redact', {
      name: 'Custom Redact',
      provider: 'custom',
      model: 'claude-sonnet-4-5',
      base_url: 'https://api.deploy.com/v1',
    });
    await writePrivateJson(join(poolsDir, 'custom-redact.json'), specialPool);
    await writeFile(join(secretsDir, 'custom-redact.key'), JSON.stringify(['https://api.deploy.com', customSecret]), { mode: 0o600 });
    await chmod(join(secretsDir, 'custom-redact.key'), 0o600);

    const stubClinePath = join(localBin, 'cline');
    const stubArgLog = join(home, 'stub-minor3-args.jsonl');
    const stubScript = [
      '#!/usr/bin/env -S python3 -B',
      'import json, sys',
      'if sys.argv[1:] == ["--version"]:',
      '    print("cline 1.9.0")',
      '    raise SystemExit(0)',
      `with open(${JSON.stringify(stubArgLog)}, "a", encoding="utf-8") as fh:`,
      '    fh.write(json.dumps(sys.argv[1:]) + "\\n")',
      `print(f"stderr-leak={${JSON.stringify(customSecret)}}", file=sys.stderr, flush=True)`,
      'print(json.dumps({"type": "run_start", "sessionId": "m3-sess-1"}), flush=True)',
      'print(json.dumps({"type": "iteration_start", "conversationId": "m3-sess-1"}), flush=True)',
      `print(json.dumps({"type": "run_result", "sessionId": "m3-sess-1", "finishReason": "completed", "text": f"out-leak={${JSON.stringify(customSecret)}} ok"}), flush=True)`,
      '',
    ].join('\n');
    await writeFile(stubClinePath, stubScript, { mode: 0o755 });
    await chmod(stubClinePath, 0o755);

    const clineBridge = join(localBin, 'cline-bridge');
    const workerBridge = join(localBin, 'worker-bridge');

    // 1. Missing values for flags must exit 1 cleanly (never bash unbound variable)
    for (const flag of ['--thinking', '--cwd', '--file', '--timeout', '--profile']) {
      await assert.rejects(
        execFileAsync(clineBridge, [flag], { env }),
        err => err.code === 1 && /Missing value/i.test(err.stderr) && !/unbound variable/i.test(err.stderr),
      );
    }

    // 2. Invalid --thinking value rejected; bare --profile codex rejected on --last (exit 1) & prepare (exit 75)
    await assert.rejects(
      execFileAsync(clineBridge, ['--thinking', 'ultra', '--raw', 'hi'], { env }),
      err => err.code === 1 && /Invalid --thinking/i.test(err.stderr),
    );
    await assert.rejects(
      execFileAsync(clineBridge, ['--profile', 'codex', '--cwd', proj, '--last'], { env }),
      err => err.code === 1 && /Invalid profile ID/i.test(err.stderr),
    );
    await assert.rejects(
      execFileAsync(clineBridge, ['--profile', 'codex', '--cwd', proj, '--raw', 'hi'], { env }),
      err => err.code === 75 && /Invalid profile ID/i.test(err.stderr),
    );

    // 3. Dash-prefixed prompt passed after `--` and Cloud API secret redacted across stdout, stderr, logs, and answer.json
    const runRes = await execFileAsync(clineBridge, [
      '--profile', 'custom-redact', '--thinking', 'high', '--cwd', proj, '--raw', '--', '--version',
    ], { env });
    assert.match(runRes.stdout, /out-leak=\[REDACTED\] ok/);
    assert.match(runRes.stderr, /stderr-leak=\[REDACTED\]/);
    assert.equal(runRes.stdout.includes(customSecret), false);
    assert.equal(runRes.stderr.includes(customSecret), false);

    const argvRecorded = JSON.parse((await readFile(stubArgLog, 'utf8')).trim().split('\n')[0]);
    const sepIdx = argvRecorded.indexOf('--');
    assert.notEqual(sepIdx, -1, 'cline-bridge must pass -- before prompt');
    assert.equal(argvRecorded[sepIdx + 1], '--version');

    const runDir = runRes.stderr.match(/BRIDGE_RUN=(.+)/)[1].trim();
    const attDir = join(runDir, 'attempts', '1');
    for (const rel of [join(attDir, 'events.jsonl'), join(attDir, 'worker.log'), join(attDir, 'stderr.log'), join(attDir, 'answer.json'), join(runDir, 'run.log')]) {
      const content = await readFile(rel, 'utf8');
      assert.equal(content.includes(customSecret), false, `${rel} must not contain raw Cloud API secret`);
      assert.match(content, /\[REDACTED\]/);
    }

    // 4. worker-bridge --engine <cloud-pool> --last routes to cline-bridge --profile <pool> --last without materializing secrets.json
    const profileDir = join(home, '.config', 'agent-bridge', 'cline-profiles', 'custom-redact');
    await rm(profileDir, { recursive: true, force: true });
    const wbLast = await execFileAsync(workerBridge, ['--engine', 'custom-redact', '--cwd', proj, '--last'], { env });
    assert.match(wbLast.stdout, /Latest log:/);
    assert.match(wbLast.stdout, /out-leak=\[REDACTED\] ok/);
    assert.equal(wbLast.stdout.includes(customSecret), false);
    await assert.rejects(stat(join(profileDir, 'data', 'secrets.json')), { code: 'ENOENT' });

    // 5. POSIX cline_profiles: double-slash /v1//messages + query/fragment stripping + verify_session hardening
    const cpScript = [
      'import json, os, sqlite3, sys',
      'from pathlib import Path',
      'bin_dir, home_s, proj_s = sys.argv[1:4]',
      'sys.path.insert(0, bin_dir)',
      'import cline_profiles as cp',
      'home, proj = Path(home_s), Path(proj_s)',
      '# Double-slash & query/fragment URL normalization',
      'for raw_u, exp_u in (',
      '    ("https://api.anthropic.com/v1//messages", "https://api.anthropic.com"),',
      '    ("https://proxy.example.com/anthropic/v1//messages?foo=1#frag", "https://proxy.example.com/anthropic"),',
      '    ("https://api.anthropic.com/v1/?x=1#y", "https://api.anthropic.com"),',
      '):',
      '    prov, st, _ = cp._provider_config({"provider": "anthropic", "base_url": raw_u, "model": "claude-sonnet-4-5"}, "k1")',
      '    assert prov == "anthropic" and st["anthropicBaseUrl"] == exp_u, (raw_u, st)',
      '',
      '# verify_session hardening: symlink db, missing db without cli.pid or sids, stale started_at, worktree boundary',
      'pdir = home / "vprof"',
      '(pdir / "data/db").mkdir(parents=True)',
      'att = home / "vatt"',
      'att.mkdir()',
      '(att / "events.jsonl").write_text(json.dumps({"type": "run_result", "sessionId": "s1", "finishReason": "completed", "text": "ok"}) + "\\n", encoding="utf-8")',
      '# Absent sessions.db + missing cli.pid -> MUST fail',
      'for bad_case in ("missing_pid", "empty_sids"):',
      '    if bad_case == "empty_sids":',
      '        (att / "cli.pid").write_text("12345\\n", encoding="utf-8")',
      '        (att / "events.jsonl").write_text(json.dumps({"type": "run_result", "finishReason": "completed", "text": "ok"}) + "\\n", encoding="utf-8")',
      '    try:',
      '        cp.verify_session("deploy-reseller", pdir, att, proj, "", "")',
      '        raise AssertionError(f"Expected failure for {bad_case}")',
      '    except ValueError:',
      '        pass',
      '# Restore valid events + create real db + test symlink db rejection',
      '(att / "events.jsonl").write_text(json.dumps({"type": "run_result", "sessionId": "s1", "finishReason": "completed", "text": "ok"}) + "\\n", encoding="utf-8")',
      'real_db = home / "real-sessions.db"',
      'with sqlite3.connect(real_db) as conn:',
      '    conn.execute("CREATE TABLE sessions (session_id TEXT, pid INTEGER, cwd TEXT, is_subagent INTEGER, started_at INTEGER)")',
      '    conn.execute("INSERT INTO sessions VALUES (?, ?, ?, 0, ?)", ("s1", 12345, str(proj), 1700000001))',
      '    conn.commit()',
      'sym_db = pdir / "data/db/sessions.db"',
      'sym_db.symlink_to(real_db)',
      'try:',
      '    cp.verify_session("deploy-reseller", pdir, att, proj, "", "")',
      '    raise AssertionError("Expected symlink sessions.db rejection")',
      'except ValueError:',
      '    pass',
      'sym_db.unlink()',
      '# Real db: passes with valid started_at, fails on stale started_at, fails on worktree outside profile/worktrees',
      'real_db.replace(sym_db)',
      'cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000000)',
      'try:',
      '    cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000099)',
      '    raise AssertionError("Expected stale started_at rejection")',
      'except ValueError:',
      '    pass',
      'try:',
      '    cp.verify_session("deploy-reseller", pdir, att, proj, "", "--worktree")',
      '    raise AssertionError("Expected worktree boundary rejection")',
      'except ValueError:',
      '    pass',
      'print("OK")',
    ].join('\n');
    const cpOut = await runPython(cpScript, [BIN_DIR, home, proj], env);
    assert.equal(cpOut.stdout.trim(), 'OK');
  }

  // 6. Windows cline_profiles OSError -> ProfileUnavailableError + dir hardening + cline_bridge custom secret redaction
  const winBase = await makeTempDir(t, 'win-minor3-');
  const winHome = join(winBase, 'home');
  const winLocal = join(winBase, 'local');
  const winProj = join(winBase, 'proj');
  const winPools = join(winHome, '.config', 'agent-bridge', 'pools.d');
  await mkdir(winPools, { recursive: true });
  await mkdir(winLocal, { recursive: true });
  await mkdir(winProj, { recursive: true });
  const customWinSecret = 'custom-win-proxy-key-776655';
  await writePrivateJson(join(winPools, 'deploy-reseller.json'), defaultTestPools()[0]);
  if (process.platform !== 'win32') {
    await chmod(join(winHome, '.config', 'agent-bridge'), 0o755);
    await chmod(winLocal, 0o755);
  }

  const winHardeningScript = [
    'import json, os, sqlite3, stat, sys',
    'from pathlib import Path',
    'from time import monotonic',
    'win_dir, home_s, local_s, proj_s, secret_val = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import cline_bridge, cline_profiles, credentials, discovery, paths, process',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'r = paths.roots(home=home, local=local)',
    'mem = credentials.MemoryCredStore()',
    'mem.write("deploy-reseller", "https://api.deploy.com", secret_val)',
    'orig_cred, orig_find, orig_run = credentials.WinCredStore, discovery.find_cline_cli, process.run_managed',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    # Pre-existing .config/agent-bridge hardened to 0o700; roots.base.parent (%LOCALAPPDATA%) NEVER passed to ensure_private_dir',
    '    private_calls = []',
    '    orig_priv = cline_profiles.winfs.ensure_private_dir',
    '    def spy_priv(p):',
    '        private_calls.append(Path(p))',
    '        return orig_priv(p)',
    '    cline_profiles.winfs.ensure_private_dir = spy_priv',
    '    try:',
    '        res = cline_profiles.resolve_cline_profile("deploy-reseller", home=home, roots=r)',
    '    finally:',
    '        cline_profiles.winfs.ensure_private_dir = orig_priv',
    '    assert r.base.parent not in private_calls and not any(p in r.base.parent.parents for p in private_calls), private_calls',
    '    local_calls = [p for p in private_calls if p == r.base.parent or p.is_relative_to(r.base.parent)]',
    '    assert r.base in local_calls and all(p == r.base or p.is_relative_to(r.base) for p in local_calls), local_calls',
    '    if os.name != "nt":',
    '        assert stat.S_IMODE((home / ".config/agent-bridge").stat().st_mode) == 0o700',
    '        assert stat.S_IMODE(r.base.parent.stat().st_mode) == 0o755',
    '        assert stat.S_IMODE(r.base.stat().st_mode) == 0o700',
    '    # OSError in home_path / roots.base.parent raises ProfileUnavailableError -> run_cline exit 75',
    '    orig_rep = cline_profiles.winfs.is_reparse_point',
    '    try:',
    '        def boom(_p): raise PermissionError("blocked")',
    '        cline_profiles.winfs.is_reparse_point = boom',
    '        try:',
    '            cline_profiles.resolve_cline_profile("deploy-reseller", home=home, roots=r)',
    '            raise AssertionError("Expected ProfileUnavailableError on home OSError")',
    '        except cline_profiles.ProfileUnavailableError:',
    '            pass',
    '        def boom_roots(p):',
    '            if Path(p) == r.base.parent:',
    '                raise PermissionError("blocked")',
    '            return orig_rep(p)',
    '        cline_profiles.winfs.is_reparse_point = boom_roots',
    '        bad_res = cline_bridge.run_cline(b"hi", cwd=proj, profile="deploy-reseller", home=home, roots=r)',
    '        assert bad_res["exit_code"] == 75 and bad_res["reason"] == "UNAVAILABLE", bad_res',
    '    finally:',
    '        cline_profiles.winfs.is_reparse_point = orig_rep',
    '    # Windows cline_bridge redacts active arbitrary custom Cloud API secret in final_text',
    '    pdir = res["profile_dir"]',
    '    (pdir / "data/db").mkdir(parents=True, exist_ok=True)',
    '    with sqlite3.connect(pdir / "data/db/sessions.db") as db:',
    '        db.execute("CREATE TABLE sessions (session_id TEXT, cwd TEXT, is_subagent INTEGER, pid INTEGER, started_at TEXT)")',
    '        db.execute("INSERT INTO sessions VALUES (?, ?, 0, 1, ?)", ("win-red-1", str(proj), "2026-06-15T00:00:00.000Z"))',
    '        db.commit()',
    '    jsonl = "\\n".join([',
    '        json.dumps({"type": "run_start", "sessionId": "win-red-1"}),',
    '        json.dumps({"type": "iteration_start", "conversationId": "win-red-1"}),',
    '        json.dumps({"type": "run_result", "sessionId": "win-red-1", "finishReason": "completed", "text": f"echo {secret_val} done"}),',
    '    ]).encode("utf-8")',
    '    process.run_managed = lambda *a, **kw: process.ProcessResult(0, jsonl, b"", False, False, False, 0.01)',
    '    ok = cline_bridge.run_cline(b"work", cwd=proj, profile="deploy-reseller", home=home, roots=r)',
    '    assert ok["exit_code"] == 0 and ok["final_text"] == "echo [REDACTED] done", ok',
    'finally:',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find',
    '    process.run_managed = orig_run',
    'print("OK")',
  ].join('\n');
  const winHardOut = await runPython(winHardeningScript, [WIN_DIR, winHome, winLocal, winProj, customWinSecret]);
  assert.equal(winHardOut.stdout.trim(), 'OK');
});

test('6d. MINOR-4: Anthropic 429/529 & OpenAI 429 quota failover detection in POSIX worker-bridge and Windows cline_bridge/worker_bridge', async t => {
  if (process.platform !== 'win32') {
    const { home, localBin, proj, env } = await setupIsolatedPosixHome(t, { withBin: true, withStubCline: false });
    const stateDir = join(home, '.local', 'state', 'agent-bridge');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    for (const d of [join(home, '.local'), join(home, '.local', 'state'), stateDir]) {
      await chmod(d, 0o700);
    }
    await writePrivateJson(join(stateDir, 'priority.json'), {
      version: 2,
      order: ['anthropic-main', 'deploy-reseller', 'deepseek-official', 'openrouter-main', 'codex1', 'cline'],
      hidden: [],
    });

    const callLog = join(home, 'failover-calls.jsonl');
    const modeFile = join(home, 'failover-mode.txt');
    const stubCline = [
      '#!/usr/bin/env -S python3 -B',
      'import json, os, sys',
      'from pathlib import Path',
      'if sys.argv[1:] == ["--version"]:',
      '    print("cline 1.9.0")',
      '    raise SystemExit(0)',
      'prof = Path(os.environ.get("CLINE_DIR", "")).name',
      `with open(${JSON.stringify(callLog)}, "a", encoding="utf-8") as fh:`,
      '    fh.write(json.dumps({"profile": prof}) + "\\n")',
      `mode = Path(${JSON.stringify(modeFile)}).read_text(encoding="utf-8").strip()`,
      'if prof == "anthropic-main":',
      '    print(json.dumps({"type": "run_start", "sessionId": "fail-1"}), flush=True)',
      '    if mode == "429":',
      '        print(json.dumps({"type": "agent_event", "event": {"parentAgentId": None, "type": "error", "status": 429, "error": {"type": "rate_limit_error", "message": "Rate limit exceeded"}}}), flush=True)',
      '    elif mode == "529":',
      '        print(json.dumps({"type": "run_result", "success": False, "error": {"status": 529, "type": "overloaded_error", "message": "Overloaded"}}), flush=True)',
      '    else:',
      '        print(json.dumps({"type": "error", "status": 429, "error": {"type": "invalid_request_error", "message": "bad schema"}}), flush=True)',
      '    raise SystemExit(1)',
      'print(json.dumps({"type": "run_start", "sessionId": "ok-2"}), flush=True)',
      'print(json.dumps({"type": "iteration_start", "conversationId": "ok-2"}), flush=True)',
      'print(json.dumps({"type": "run_result", "sessionId": "ok-2", "finishReason": "completed", "text": "failover deploy ok"}), flush=True)',
      '',
    ].join('\n');
    await writeFile(join(localBin, 'cline'), stubCline, { mode: 0o755 });
    await chmod(join(localBin, 'cline'), 0o755);

    const wb = join(localBin, 'worker-bridge');
    const cooldownPath = join(stateDir, 'cooldowns', 'api-anthropic-main.until');

    // 1. Anthropic 429 (wrapped in agent_event) triggers cooldown + failover to deploy-reseller
    await writeFile(modeFile, '429\n');
    const res429 = await execFileAsync(wb, ['--engine', 'auto', '--role', 'code', '--cwd', proj, '--raw', 'task 429'], { env });
    assert.match(res429.stdout, /failover deploy ok/);
    assert.match(res429.stderr, /Confirmed quota rejection for anthropic-main/);
    assert.ok((await stat(cooldownPath)).isFile(), '429 must write api-anthropic-main.until cooldown');

    // 2. Clear cooldown, test Anthropic 529 overloaded_error triggers cooldown + failover
    await rm(cooldownPath, { force: true });
    await writeFile(modeFile, '529\n');
    const res529 = await execFileAsync(wb, ['--engine', 'auto', '--role', 'code', '--cwd', proj, '--raw', 'task 529'], { env });
    assert.match(res529.stdout, /failover deploy ok/);
    assert.match(res529.stderr, /Confirmed quota rejection for anthropic-main/);
    assert.ok((await stat(cooldownPath)).isFile(), '529 must write api-anthropic-main.until cooldown');

    // 3. Non-quota 429 (invalid_request_error) must NOT trigger cooldown or failover
    await rm(cooldownPath, { force: true });
    await writeFile(modeFile, 'invalid429\n');
    await assert.rejects(
      execFileAsync(wb, ['--engine', 'auto', '--role', 'code', '--cwd', proj, '--raw', 'task bad429'], { env }),
      err => err.code === 1 && !/Confirmed quota rejection/.test(err.stderr),
    );
    await assert.rejects(stat(cooldownPath), { code: 'ENOENT' });

    const calls = (await readFile(callLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l).profile);
    assert.deepEqual(calls, ['anthropic-main', 'deploy-reseller', 'anthropic-main', 'deploy-reseller', 'anthropic-main']);
  }

  // 4. Windows cline_bridge.py & worker_bridge.py quota failover & cooldown
  const base = await makeTempDir(t, 'win-minor4-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const proj = join(base, 'proj');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(join(proj, '.git'), { recursive: true });
  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const winQuotaScript = [
    'import json, os, sqlite3, sys',
    'from pathlib import Path',
    'from time import monotonic',
    'win_dir, home_s, local_s, proj_s, c_anth, c_dep = sys.argv[1:7]',
    'sys.path.insert(0, win_dir)',
    'import bridge_pools, bridge_slots, cline_bridge, cline_profiles, credentials, discovery, lease, paths, process, worker_bridge',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'if bridge_slots.get_process_creation_time(os.getpid()) is None:',
    '    bridge_slots.get_process_creation_time = lambda _pid: 12345',
    'if os.name != "nt" and not Path("/proc/sys/kernel/random/boot_id").exists():',
    '    lease._boot_id = bridge_slots._boot_id = lambda: "test-boot-id"',
    'r = paths.roots(home=home, local=local)',
    'd = monotonic() + 30.0',
    'r.state.mkdir(parents=True, exist_ok=True)',
    'r.priority.write_text(json.dumps({"version": 2, "order": ["anthropic-main", "deploy-reseller", "deepseek-official", "openrouter-main", "codex1", "cline"], "hidden": []}), encoding="utf-8")',
    'mem = credentials.MemoryCredStore()',
    'mem.write("anthropic-main", "https://api.anthropic.com", c_anth)',
    'mem.write("deploy-reseller", "https://api.deploy.com", c_dep)',
    'orig_cred, orig_cline, orig_codex, orig_run = credentials.WinCredStore, discovery.find_cline_cli, discovery.find_codex_cli, process.run_managed',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    discovery.find_codex_cli = lambda home=None: None',
    '    # Direct run_cline quota vs non-quota classification',
    '    for label, payload, stderr_b, exp_rc, exp_reason, exp_retry in (',
    '        ("anth-429", json.dumps({"type": "agent_event", "event": {"parentAgentId": None, "type": "error", "status": 429, "error": {"type": "rate_limit_error"}}}).encode(), b"", 75, "QUOTA", True),',
    '        ("anth-529", json.dumps({"type": "run_result", "success": False, "error": {"status": 529, "type": "overloaded_error"}}).encode(), b"", 75, "QUOTA", True),',
    '        ("openai-429", json.dumps({"type": "error", "status": 429, "code": "insufficient_quota"}).encode(), b"", 75, "QUOTA", True),',
    '        ("stderr-529", b"", b"Error: 529 overloaded_error", 75, "QUOTA", True),',
    '        ("invalid-429", json.dumps({"type": "error", "status": 429, "error": {"type": "invalid_request_error", "message": "bad"}}).encode(), b"", 1, "ERROR", False),',
    '        ("auth-401", json.dumps({"type": "error", "status": 401, "error": {"type": "authentication_error"}}).encode(), b"", 1, "ERROR", False),',
    '    ):',
    '        process.run_managed = lambda *a, _p=payload, _e=stderr_b, **kw: process.ProcessResult(1, _p, _e, False, False, False, 0.01)',
    '        res = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '        assert (res["exit_code"], res["reason"], res["safe_retry"]) == (exp_rc, exp_reason, exp_retry), (label, res)',
    '        if exp_retry:',
    '            assert res["effects"] == "none", (label, res)',
    '',
    '    # End-to-end worker_bridge.dispatch failover from anthropic-main (529) -> deploy-reseller (OK) + cooldown',
    '    dep_db = home / ".config/agent-bridge/cline-profiles/deploy-reseller/data/db/sessions.db"',
    '    dep_db.parent.mkdir(parents=True, exist_ok=True)',
    '    with sqlite3.connect(dep_db) as db:',
    '        db.execute("CREATE TABLE sessions (session_id TEXT, cwd TEXT, is_subagent INTEGER, pid INTEGER, started_at TEXT)")',
    '        db.execute("INSERT INTO sessions VALUES (?, ?, 0, 1, ?)", ("win-fo-1", str(proj), "2026-06-15T00:00:00.000Z"))',
    '        db.commit()',
    '    seen_profiles = []',
    '    def failover_run(argv, **kw):',
    '        prof = Path(kw["env"]["CLINE_DIR"]).name',
    '        seen_profiles.append(prof)',
    '        if prof == "anthropic-main":',
    '            err = json.dumps({"type": "run_result", "success": False, "error": {"status": 529, "type": "overloaded_error"}}).encode()',
    '            return process.ProcessResult(1, err, b"", False, False, False, 0.01)',
    '        ok = "\\n".join([',
    '            json.dumps({"type": "run_start", "sessionId": "win-fo-1"}),',
    '            json.dumps({"type": "iteration_start", "conversationId": "win-fo-1"}),',
    '            json.dumps({"type": "run_result", "sessionId": "win-fo-1", "finishReason": "completed", "text": "win failover ok"}),',
    '        ]).encode()',
    '        return process.ProcessResult(0, ok, b"", False, False, False, 0.01)',
    '    process.run_managed = failover_run',
    '    disp = worker_bridge.dispatch(r, {"cwd": str(proj), "role": "code", "engine": "auto"}, b"fix code", d)',
    '    assert disp["exit_code"] == 0 and disp["final_text"] == "win failover ok", disp',
    '    assert seen_profiles == ["anthropic-main", "deploy-reseller"], seen_profiles',
    '    rows = {row["id"]: row for row in bridge_slots.status_rows(r, d)}',
    '    assert rows["anthropic-main"]["status"] == "COOLDOWN" and rows["anthropic-main"]["cooldown_remaining_seconds"] > 0, rows["anthropic-main"]',
    'finally:',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_cline',
    '    discovery.find_codex_cli = orig_codex',
    '    process.run_managed = orig_run',
    'print("OK")',
  ].join('\n');
  const winQuotaOut = await runPython(winQuotaScript, [WIN_DIR, home, local, proj, CRED_ANTHROPIC, CRED_DEPLOY]);
  assert.equal(winQuotaOut.stdout.trim(), 'OK');
});

// =============================================================================
// 7. Wave 2 Bridge Bug Regression Tests (Bugs 1..4)
// =============================================================================

test('7a. Bug 1: POSIX cline-bridge & cline_profiles perform JSON-aware secret redaction (quote-ending, \\/-escaped, \\uXXXX) and fail-closed stderr redaction', { skip: process.platform === 'win32' }, async t => {
  const credQuote = 'test-cred-quote"';
  const credSlash = 'test-cred/slash-001';
  const credFailStderr = 'test-cred-stderr-fail-009';

  // 1. Direct unit check of redact_event_line
  const unitScript = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import cline_profiles as cp',
    'cq, cs = sys.argv[2], sys.argv[3]',
    '# Credential ending in quote must not eat closing JSON quote or corrupt JSON',
    'raw_q = json.dumps({"type": "run_result", "note": "test-cred-quote", "text": f"v={cq} ok"}) + "\\n"',
    'ev_q, line_q = cp.redact_event_line(raw_q, (cq,))',
    'assert ev_q == {"type": "run_result", "note": "test-cred-quote", "text": "v=[REDACTED] ok"}, ev_q',
    'assert json.loads(line_q) == ev_q, line_q',
    'assert json.dumps(cq)[1:-1] not in line_q',
    'ev_q2, line_q2 = cp.redact_event_line(json.dumps({"type": "run_result", "text": f"v={cq} ok"}) + "\\n", (cq,))',
    'assert ev_q2 == {"type": "run_result", "text": "v=[REDACTED] ok"} and cq not in line_q2 and json.dumps(cq)[1:-1] not in line_q2',
    '# JSON-escaped \\/ and \\u002f secrets are unescaped and redacted',
    'raw_s = \'{"type":"run_result","text":"a=test-cred\\\\/slash-001 b=test-cred\\\\u002fslash-001","nested":[{"test-cred\\\\/slash-001":"ok"}]}\\n\'',
    'ev_s, line_s = cp.redact_event_line(raw_s, (cs,))',
    'assert ev_s == {"type": "run_result", "text": "a=[REDACTED] b=[REDACTED]", "nested": [{"[REDACTED]": "ok"}]}, ev_s',
    'assert json.loads(line_s) == ev_s',
    'assert cs not in line_s and "test-cred\\\\/slash-001" not in line_s',
    '# Plain text fallback redacts raw and \\/-escaped forms',
    'ev_p, line_p = cp.redact_event_line("plain test-cred\\\\/slash-001 end\\n", (cs,))',
    'assert ev_p is None and line_p == "plain [REDACTED] end\\n", (ev_p, line_p)',
    'print("OK")',
  ].join('\n');
  const unitOut = await runPython(unitScript, [BIN_DIR, credQuote, credSlash]);
  assert.equal(unitOut.stdout.trim(), 'OK');

  // 2. E2E cline-bridge with quote-ending secret, \\/-escaped secret, and fail-closed stderr redaction
  const { home, localBin, proj, secretsDir, poolsDir, env } = await setupIsolatedPosixHome(t, { withBin: true, withStubCline: false });
  for (const [id, secret] of [
    ['quote-pool', credQuote],
    ['slash-pool', credSlash],
    ['stderr-fail-pool', credFailStderr],
  ]) {
    await writePrivateJson(join(poolsDir, `${id}.json`), makePool(id, {
      name: id,
      provider: 'custom',
      model: 'claude-sonnet-4-5',
      base_url: 'https://api.deploy.com/v1',
    }));
    await writeFile(join(secretsDir, `${id}.key`), JSON.stringify(['https://api.deploy.com', secret]), { mode: 0o600 });
    await chmod(join(secretsDir, `${id}.key`), 0o600);
  }

  const stubCline = [
    '#!/usr/bin/env -S python3 -B',
    'import json, os, sys',
    'from pathlib import Path',
    'if sys.argv[1:] == ["--version"]:',
    '    print("cline 1.9.0")',
    '    raise SystemExit(0)',
    'prof = Path(os.environ.get("CLINE_DIR", "")).name',
    'print(json.dumps({"type": "run_start", "sessionId": f"s-{prof}"}), flush=True)',
    'print(json.dumps({"type": "iteration_start", "conversationId": f"s-{prof}"}), flush=True)',
    'if prof == "quote-pool":',
    `    cq = ${JSON.stringify(credQuote)}`,
    '    print(f"stderr-q={cq}", file=sys.stderr, flush=True)',
    '    print(json.dumps({"type": "run_result", "sessionId": "s-quote-pool", "finishReason": "completed", "note": "test-cred-quote", "text": f"prefix=test-cred-quote val={cq} ok"}), flush=True)',
    'elif prof == "slash-pool":',
    '    print(\'stderr-s={"k":"test-cred\\\\/slash-001"}\', file=sys.stderr, flush=True)',
    '    sys.stdout.write(\'{"type":"run_result","sessionId":"s-slash-pool","finishReason":"completed","text":"a=test-cred\\\\/slash-001 b=test-cred\\\\u002fslash-001 ok"}\\n\')',
    '    sys.stdout.flush()',
    'elif prof == "stderr-fail-pool":',
    `    print(f"raw-stderr-secret={${JSON.stringify(credFailStderr)}}", file=sys.stderr, flush=True)`,
    '    (Path(os.environ["CLINE_DATA_DIR"]) / "secrets.json").unlink()',
    '    print(json.dumps({"type": "run_result", "sessionId": "s-stderr-fail-pool", "finishReason": "completed", "text": "ok"}), flush=True)',
    '',
  ].join('\n');
  await writeFile(join(localBin, 'cline'), stubCline, { mode: 0o755 });
  await chmod(join(localBin, 'cline'), 0o755);

  const clineBridge = join(localBin, 'cline-bridge');

  // 2a. Quote-ending credential does NOT corrupt events.jsonl and is redacted everywhere
  const qRes = await execFileAsync(clineBridge, ['--profile', 'quote-pool', '--cwd', proj, '--raw', 'test quote'], { env });
  assert.match(qRes.stdout, /prefix=test-cred-quote val=\[REDACTED\] ok/);
  assert.equal(qRes.stdout.includes(credQuote), false);
  assert.equal(qRes.stderr.includes(credQuote), false);
  assert.match(qRes.stderr, /stderr-q=\[REDACTED\]/);
  const qRunDir = qRes.stderr.match(/BRIDGE_RUN=(.+)/)[1].trim();
  const qAtt = join(qRunDir, 'attempts', '1');
  const qEvents = (await readFile(join(qAtt, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const qFinalEv = qEvents.find(e => e.type === 'run_result');
  assert.equal(qFinalEv.note, 'test-cred-quote');
  assert.equal(qFinalEv.text, 'prefix=test-cred-quote val=[REDACTED] ok');
  assert.equal(JSON.parse(await readFile(join(qAtt, 'answer.json'), 'utf8')).final_text, 'prefix=test-cred-quote val=[REDACTED] ok');
  for (const evObj of qEvents) {
    for (const v of Object.values(evObj)) {
      if (typeof v === 'string') assert.equal(v.includes(credQuote), false, `events.jsonl value leaked quote secret: ${v}`);
    }
  }
  assert.equal((await readFile(join(qAtt, 'events.jsonl'), 'utf8')).includes('test-cred-quote\\"'), false);
  for (const filePath of [join(qAtt, 'worker.log'), join(qAtt, 'stderr.log'), join(qAtt, 'last-message.txt'), join(qAtt, 'answer.json'), join(qRunDir, 'run.log')]) {
    const txt = await readFile(filePath, 'utf8');
    assert.equal(txt.includes(credQuote), false, `${filePath} must not contain quote secret`);
  }

  // 2b. Slash credential emitted as \\/ and \\u002f is redacted in events.jsonl, stdout, answer.json, logs
  const sRes = await execFileAsync(clineBridge, ['--profile', 'slash-pool', '--cwd', proj, '--raw', 'test slash'], { env });
  assert.match(sRes.stdout, /a=\[REDACTED\] b=\[REDACTED\] ok/);
  assert.equal(sRes.stdout.includes(credSlash), false);
  assert.equal(sRes.stdout.includes('test-cred\\/slash-001'), false);
  assert.equal(sRes.stderr.includes(credSlash), false);
  assert.equal(sRes.stderr.includes('test-cred\\/slash-001'), false);
  const sRunDir = sRes.stderr.match(/BRIDGE_RUN=(.+)/)[1].trim();
  const sAtt = join(sRunDir, 'attempts', '1');
  const sEvents = (await readFile(join(sAtt, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(sEvents.find(e => e.type === 'run_result').text, 'a=[REDACTED] b=[REDACTED] ok');
  assert.equal(JSON.parse(await readFile(join(sAtt, 'answer.json'), 'utf8')).final_text, 'a=[REDACTED] b=[REDACTED] ok');
  for (const filePath of [join(sAtt, 'events.jsonl'), join(sAtt, 'worker.log'), join(sAtt, 'stderr.log'), join(sAtt, 'last-message.txt'), join(sAtt, 'answer.json'), join(sRunDir, 'run.log')]) {
    const txt = await readFile(filePath, 'utf8');
    assert.equal(txt.includes(credSlash), false, `${filePath} must not contain raw slash secret`);
    assert.equal(txt.includes('test-cred\\/slash-001'), false, `${filePath} must not contain escaped slash secret`);
  }

  // 2c. Fail-closed stderr redaction: if redaction fails, raw stderr is NOT dumped or kept
  let failErr = null;
  try {
    await execFileAsync(clineBridge, ['--profile', 'stderr-fail-pool', '--cwd', proj, '--raw', 'test fail stderr'], { env });
  } catch (err) {
    failErr = err;
  }
  assert.ok(failErr, 'expected non-zero exit when stderr redaction fails');
  assert.equal(failErr.code, 1);
  assert.match(failErr.stderr, /Failed to redact stderr; suppressed/);
  assert.equal(failErr.stderr.includes(credFailStderr), false, 'raw stderr secret must never be printed when redaction fails');
  const fRunDir = failErr.stderr.match(/BRIDGE_RUN=(.+)/)[1].trim();
  assert.equal((await readFile(join(fRunDir, 'attempts', '1', 'stderr.log'), 'utf8')).includes(credFailStderr), false);
  assert.equal((await readFile(join(fRunDir, 'run.log'), 'utf8')).includes(credFailStderr), false);
});

test('7b. Bug 2: Multi-event Cline quota stream returns QUOTA/True on Windows run_cline and POSIX is_quota_error_log while rejecting 401/500', async t => {
  // 1. POSIX is_quota_error_log
  if (process.platform !== 'win32') {
    const tmp = await makeTempDir(t, 'posix-quota-log-');
    const posixQuotaScript = [
      'import json, sys',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'import cline_profiles as cp',
      'tmp = Path(sys.argv[2])',
      'def write_ev(name, evs):',
      '    p = tmp / name',
      '    p.write_text("\\n".join(json.dumps(e) for e in evs) + "\\n", encoding="utf-8")',
      '    return p',
      '# Repro (a): run_start -> error(429, rate_limit_error) -> trailing run_result(success=False, finishReason="error")',
      'p_a = write_ev("a.jsonl", [',
      '    {"type": "run_start", "sessionId": "s1"},',
      '    {"type": "error", "status": 429, "error": {"type": "rate_limit_error", "message": "Rate limit exceeded"}},',
      '    {"type": "run_result", "success": False, "finishReason": "error"},',
      '])',
      'assert cp.is_quota_error_log(p_a) is True',
      '# Wrapped agent_event 429 + trailing generic run_result',
      'p_a2 = write_ev("a2.jsonl", [',
      '    {"type": "run_start", "sessionId": "s1"},',
      '    {"type": "agent_event", "event": {"parentAgentId": None, "type": "error", "status": 429, "error": {"type": "rate_limit_error"}}},',
      '    {"type": "run_result", "success": False, "finishReason": "error"},',
      '])',
      'assert cp.is_quota_error_log(p_a2) is True',
      '# Repro (b): run_start -> generic run_result(success=False, finishReason="error") + stderr 529 overloaded_error',
      'p_b = write_ev("b.jsonl", [',
      '    {"type": "run_start", "sessionId": "s2"},',
      '    {"type": "run_result", "success": False, "finishReason": "error"},',
      '])',
      'stderr_f = tmp / "b.stderr"',
      'stderr_f.write_text("Error: 529 overloaded_error\\n", encoding="utf-8")',
      'assert cp.is_quota_error_log(p_b, b"Error: 529 overloaded_error\\n") is True',
      'assert cp.is_quota_error_log(p_b, stderr_f) is True',
      'assert cp.is_quota_error_log(p_b, "") is False',
      'assert cp.is_quota_error_log(p_b, "Error: generic crash\\n") is False',
      '# Non-quota errors (401 / 500 / run_result with non-quota error payload) MUST return False even with 529 stderr',
      'for name, evs in (',
      '    ("e401.jsonl", [{"type": "run_start"}, {"type": "error", "status": 401, "error": {"type": "authentication_error"}}, {"type": "run_result", "success": False, "finishReason": "error"}]),',
      '    ("e500.jsonl", [{"type": "run_start"}, {"type": "error", "status": 500, "error": {"type": "api_error", "message": "boom"}}, {"type": "run_result", "success": False, "finishReason": "error"}]),',
      '    ("rr500.jsonl", [{"type": "run_start"}, {"type": "run_result", "success": False, "finishReason": "error", "error": {"status": 500, "message": "boom"}}]),',
      '):',
      '    assert cp.is_quota_error_log(write_ev(name, evs), "Error: 529 overloaded_error\\n") is False, name',
      'print("OK")',
    ].join('\n');
    const pOut = await runPython(posixQuotaScript, [BIN_DIR, tmp]);
    assert.equal(pOut.stdout.trim(), 'OK');
  }

  // 2. Windows is_cline_quota_error & run_cline
  const base = await makeTempDir(t, 'win-bug2-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const proj = join(base, 'proj');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(proj, { recursive: true });
  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const winBug2Script = [
    'import json, sys',
    'from pathlib import Path',
    'win_dir, home_s, local_s, proj_s, c_anth = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import cline_bridge, cline_profiles, credentials, discovery, paths, process',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'r = paths.roots(home=home, local=local)',
    'mem = credentials.MemoryCredStore()',
    'mem.write("anthropic-main", "https://api.anthropic.com", c_anth)',
    'def mk_stream(evs):',
    '    return ("\\n".join(json.dumps(e) for e in evs) + "\\n").encode("utf-8")',
    'repro_a = mk_stream([',
    '    {"type": "run_start", "sessionId": "s-a"},',
    '    {"type": "error", "status": 429, "error": {"type": "rate_limit_error", "message": "Rate limit exceeded"}},',
    '    {"type": "run_result", "success": False, "finishReason": "error"},',
    '])',
    'repro_b = mk_stream([',
    '    {"type": "run_start", "sessionId": "s-b"},',
    '    {"type": "run_result", "success": False, "finishReason": "error"},',
    '])',
    'err_401 = mk_stream([',
    '    {"type": "run_start", "sessionId": "s-401"},',
    '    {"type": "error", "status": 401, "error": {"type": "authentication_error", "message": "invalid key"}},',
    '    {"type": "run_result", "success": False, "finishReason": "error"},',
    '])',
    'err_500 = mk_stream([',
    '    {"type": "run_start", "sessionId": "s-500"},',
    '    {"type": "run_result", "success": False, "finishReason": "error", "error": {"status": 500, "message": "internal"}},',
    '])',
    'assert cline_profiles.is_cline_quota_error(repro_a, b"") is True',
    'assert cline_profiles.is_cline_quota_error(repro_b, b"Error: 529 overloaded_error\\n") is True',
    'assert cline_profiles.is_cline_quota_error(repro_b, b"generic failure\\n") is False',
    'assert cline_profiles.is_cline_quota_error(err_401, b"Error: 529 overloaded_error\\n") is False',
    'assert cline_profiles.is_cline_quota_error(err_500, b"Error: 529 overloaded_error\\n") is False',
    'orig_cred, orig_find, orig_run = credentials.WinCredStore, discovery.find_cline_cli, process.run_managed',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    for label, out_b, err_b, exp in (',
    '        ("repro-a", repro_a, b"", (75, "QUOTA", True, "none")),',
    '        ("repro-b", repro_b, b"Error: 529 overloaded_error\\n", (75, "QUOTA", True, "none")),',
    '        ("err-401", err_401, b"Error: 529 overloaded_error\\n", (1, "ERROR", False, "unknown")),',
    '        ("err-500", err_500, b"Error: 529 overloaded_error\\n", (1, "ERROR", False, "unknown")),',
    '        ("generic-err", repro_b, b"generic failure\\n", (1, "ERROR", False, "unknown")),',
    '    ):',
    '        process.run_managed = lambda *a, _o=out_b, _e=err_b, **kw: process.ProcessResult(1, _o, _e, False, False, False, 0.01)',
    '        res = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '        got = (res["exit_code"], res["reason"], res["safe_retry"], res["effects"])',
    '        assert got == exp, (label, got, exp, res)',
    'finally:',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find',
    '    process.run_managed = orig_run',
    'print("OK")',
  ].join('\n');
  const wOut = await runPython(winBug2Script, [WIN_DIR, home, local, proj, CRED_ANTHROPIC]);
  assert.equal(wOut.stdout.trim(), 'OK');
});

test('7c. Bug 3: POSIX cline-bridge passes STARTED_AT to verify-session and verify_session rejects NaN/inf, symlinked ancestors/worktrees/WAL/SHM, and negative PIDs', { skip: process.platform === 'win32' }, async t => {
  const { home, localBin, proj, env } = await setupIsolatedPosixHome(t, { withBin: true, withStubCline: false });

  // 1. E2E cline-bridge passes STARTED_AT: stale row fails (exit 1), fresh epoch-ms row passes (exit 0)
  const modeFile = join(home, 'ts-mode.txt');
  const stubCline = [
    '#!/usr/bin/env -S python3 -B',
    'import json, os, sqlite3, sys, time',
    'from pathlib import Path',
    'if sys.argv[1:] == ["--version"]:',
    '    print("cline 1.9.0")',
    '    raise SystemExit(0)',
    'argv = sys.argv[1:]',
    'cwd_arg = argv[argv.index("--cwd") + 1] if "--cwd" in argv else os.getcwd()',
    `mode = Path(${JSON.stringify(modeFile)}).read_text(encoding="utf-8").strip()`,
    'db_dir = Path(os.environ["CLINE_DATA_DIR"]) / "db"',
    'db_dir.mkdir(parents=True, exist_ok=True)',
    'db_path = db_dir / "sessions.db"',
    'if db_path.exists(): db_path.unlink()',
    'ts_val = 1700000001 if mode == "stale" else int(time.time() * 1000)',
    'with sqlite3.connect(str(db_path)) as conn:',
    '    conn.execute("CREATE TABLE sessions (session_id TEXT, pid INTEGER, cwd TEXT, is_subagent INTEGER, started_at INTEGER)")',
    '    conn.execute("INSERT INTO sessions VALUES (?, ?, ?, 0, ?)", ("sess-ts-1", os.getpid(), cwd_arg, ts_val))',
    '    conn.commit()',
    'print(json.dumps({"type": "run_start", "sessionId": "sess-ts-1"}), flush=True)',
    'print(json.dumps({"type": "iteration_start", "conversationId": "sess-ts-1"}), flush=True)',
    'print(json.dumps({"type": "run_result", "sessionId": "sess-ts-1", "finishReason": "completed", "text": "ts-ok"}), flush=True)',
    '',
  ].join('\n');
  await writeFile(join(localBin, 'cline'), stubCline, { mode: 0o755 });
  await chmod(join(localBin, 'cline'), 0o755);

  await writeFile(modeFile, 'stale\n');
  await assert.rejects(
    execFileAsync(join(localBin, 'cline-bridge'), ['--profile', 'deploy-reseller', '--cwd', proj, '--raw', 'stale ts'], { env }),
    err => err.code === 1 && /Could not verify the Cline session/.test(err.stderr),
  );

  await writeFile(modeFile, 'fresh-ms\n');
  const freshRes = await execFileAsync(join(localBin, 'cline-bridge'), ['--profile', 'deploy-reseller', '--cwd', proj, '--raw', 'fresh ms ts'], { env });
  assert.match(freshRes.stdout, /ts-ok/);

  // 2. Unit hardening checks on bin/cline_profiles.py:verify_session
  const unitScript = [
    'import json, sqlite3, sys',
    'from pathlib import Path',
    'sys.path.insert(0, sys.argv[1])',
    'import cline_profiles as cp',
    'home, proj = Path(sys.argv[2]), Path(sys.argv[3])',
    'def expect_fail(label, fn):',
    '    try:',
    '        fn()',
    '    except ValueError:',
    '        return',
    '    raise AssertionError(f"Expected ValueError for {label}")',
    'pdir = home / "v3-prof"',
    '(pdir / "data/db").mkdir(parents=True)',
    'att = home / "v3-att"',
    'att.mkdir()',
    '(att / "events.jsonl").write_text(json.dumps({"type": "run_result", "sessionId": "s1", "finishReason": "completed", "text": "ok"}) + "\\n", encoding="utf-8")',
    '(att / "cli.pid").write_text("4242\\n", encoding="utf-8")',
    'db = pdir / "data/db/sessions.db"',
    'def set_row(sid, pid, cwd_val, ts_val):',
    '    if db.exists(): db.unlink()',
    '    with sqlite3.connect(db) as c:',
    '        c.execute("CREATE TABLE sessions (session_id TEXT, pid INTEGER, cwd TEXT, is_subagent INTEGER, started_at)")',
    '        c.execute("INSERT INTO sessions VALUES (?, ?, ?, 0, ?)", (sid, pid, str(cwd_val), ts_val))',
    '        c.commit()',
    '# Non-finite timestamps (NaN, inf, -inf) must be rejected as row ts and started_at',
    'for bad_ts in ("NaN", "inf", "-inf", float("nan"), float("inf"), float("-inf")):',
    '    assert cp._parse_ts(bad_ts) is None, bad_ts',
    '    set_row("s1", 4242, proj, bad_ts)',
    '    expect_fail(f"row-ts-{bad_ts}", lambda: cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000000))',
    'set_row("s1", 4242, proj, 1700000001)',
    'for bad_min in ("NaN", "inf", "-inf"):',
    '    expect_fail(f"min-ts-{bad_min}", lambda b=bad_min: cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=b))',
    '# Millisecond normalization: fresh ms passes, stale ms fails',
    'set_row("s1", 4242, proj, 1700000001500)',
    'cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000001)',
    'expect_fail("stale-ms", lambda: cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000002))',
    '# Symlinked ancestor of profile_home rejected',
    'set_row("s1", 4242, proj, 1700000005)',
    'sym_anc = home / "sym-ancestor"',
    'sym_anc.symlink_to(home)',
    'expect_fail("symlink-ancestor", lambda: cp.verify_session("deploy-reseller", sym_anc / "v3-prof", att, proj, "", "", started_at=1700000000))',
    '# Symlinked worktrees directory rejected BEFORE resolve()',
    'outside_wt = home / "outside-wt"',
    'outside_wt.mkdir()',
    'wt_child = outside_wt / "sub"',
    'wt_child.mkdir()',
    '(pdir / "worktrees").symlink_to(outside_wt)',
    'set_row("s1", 4242, wt_child, 1700000005)',
    'expect_fail("symlink-worktrees", lambda: cp.verify_session("deploy-reseller", pdir, att, proj, "", "--worktree", started_at=1700000000))',
    '(pdir / "worktrees").unlink()',
    '# Symlinked sessions.db-wal and sessions.db-shm rejected',
    'set_row("s1", 4242, proj, 1700000005)',
    'decoy = home / "decoy-wal"',
    'decoy.write_bytes(b"")',
    'for sidecar in ("sessions.db-wal", "sessions.db-shm"):',
    '    sc = pdir / "data/db" / sidecar',
    '    sc.symlink_to(decoy)',
    '    expect_fail(f"symlink-{sidecar}", lambda: cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000000))',
    '    sc.unlink()',
    '# Negative PID (-1) and zero PID (0) rejected even when row has pid=-1 or matching session_id',
    'set_row("s1", -1, proj, 1700000005)',
    'for bad_pid in ("-1", "0"):',
    '    (att / "cli.pid").write_text(bad_pid + "\\n", encoding="utf-8")',
    '    expect_fail(f"bad-pid-{bad_pid}", lambda: cp.verify_session("deploy-reseller", pdir, att, proj, "", "", started_at=1700000000))',
    'print("OK")',
  ].join('\n');
  const uOut = await runPython(unitScript, [BIN_DIR, home, proj], env);
  assert.equal(uOut.stdout.trim(), 'OK');
});

test('7d. Bug 4: Windows cline_bridge.py calls bridge_slots.cooldown exactly once on QUOTA', async t => {
  const base = await makeTempDir(t, 'win-bug4-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const proj = join(base, 'proj');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(proj, { recursive: true });
  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const script = [
    'import io, json, os, sys',
    'from contextlib import redirect_stderr, redirect_stdout',
    'from pathlib import Path',
    'win_dir, home_s, local_s, proj_s, c_anth = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import bridge_slots, cline_bridge, credentials, discovery, lease, paths, process',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'if bridge_slots.get_process_creation_time(os.getpid()) is None:',
    '    bridge_slots.get_process_creation_time = lambda _pid: 12345',
    'if os.name != "nt" and not Path("/proc/sys/kernel/random/boot_id").exists():',
    '    lease._boot_id = bridge_slots._boot_id = lambda: "test-boot-id"',
    'r = paths.roots(home=home, local=local)',
    'mem = credentials.MemoryCredStore()',
    'mem.write("anthropic-main", "https://api.anthropic.com", c_anth)',
    'cooldown_calls = []',
    'orig_cd = bridge_slots.cooldown',
    'orig_cred, orig_find, orig_roots, orig_run = credentials.WinCredStore, discovery.find_cline_cli, paths.roots, process.run_managed',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    paths.roots = lambda *a, **kw: r',
    '    def spy_cooldown(roots_arg, pool_arg, seconds_arg, deadline_arg):',
    '        cooldown_calls.append((pool_arg, seconds_arg))',
    '        if len(cooldown_calls) > 1:',
    '            raise TimeoutError("duplicate cooldown must not be called")',
    '        return orig_cd(roots_arg, pool_arg, seconds_arg, deadline_arg)',
    '    bridge_slots.cooldown = spy_cooldown',
    '    err_out = "\\n".join([',
    '        json.dumps({"type": "run_start", "sessionId": "q1"}),',
    '        json.dumps({"type": "error", "status": 429, "error": {"type": "rate_limit_error"}}),',
    '        json.dumps({"type": "run_result", "success": False, "finishReason": "error"}),',
    '    ]).encode("utf-8")',
    '    process.run_managed = lambda *a, **kw: process.ProcessResult(1, err_out, b"", False, False, False, 0.01)',
    '    out_buf, err_buf = io.StringIO(), io.StringIO()',
    '    with redirect_stdout(out_buf), redirect_stderr(err_buf):',
    '        rc = cline_bridge.main(["--profile", "anthropic-main", "--cwd", str(proj), "--raw", "do work"])',
    '    assert rc == 75, (rc, err_buf.getvalue())',
    '    assert "QUOTA" in err_buf.getvalue(), err_buf.getvalue()',
    '    assert cooldown_calls == [("anthropic-main", 1800)], cooldown_calls',
    'finally:',
    '    bridge_slots.cooldown = orig_cd',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find',
    '    paths.roots = orig_roots',
    '    process.run_managed = orig_run',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, local, proj, CRED_ANTHROPIC]);
  assert.equal(stdout.trim(), 'OK');
});

// =============================================================================
// 8. Wave 1C Round-2 Windows Cline Blocker #1, #2, #3 Regression Tests
// =============================================================================

test('8a. Round-2 Blocker #1: Windows cline_profiles never DACLs %LOCALAPPDATA%, strips /+chat/+completions$, and preserves TimeoutError', async t => {
  const base = await makeTempDir(t, 'win-r2-b1-');
  const home = join(base, 'home');
  const missingLocal = join(base, 'nested', 'AppData', 'Local');
  const proj = join(base, 'proj');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(proj, { recursive: true });
  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const script = [
    'import os, stat, sys',
    'from pathlib import Path',
    'from time import monotonic',
    'win_dir, home_s, local_s, proj_s, c_dep = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import cline_bridge, cline_profiles, credentials, discovery, paths, winfs',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'r = paths.roots(home=home, local=local)',
    'mem = credentials.MemoryCredStore()',
    'mem.write("deploy-reseller", "https://api.deploy.com", c_dep)',
    '# 1. Missing roots.base.parent created via mkdir, NEVER passed to winfs.ensure_private_dir',
    'priv_calls = []',
    'orig_priv = winfs.ensure_private_dir',
    'orig_cred, orig_find = credentials.WinCredStore, discovery.find_cline_cli',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    def spy_priv(p):',
    '        priv_calls.append(Path(p))',
    '        return orig_priv(p)',
    '    winfs.ensure_private_dir = spy_priv',
    '    info = cline_profiles.resolve_cline_profile("deploy-reseller", home=home, roots=r)',
    '    assert info["mode"] == "cloud-api"',
    '    assert r.base.parent.is_dir() and r.base.is_dir()',
    '    assert r.base.parent not in priv_calls and not any(p in r.base.parent.parents for p in priv_calls), priv_calls',
    '    local_calls = [p for p in priv_calls if p == r.base.parent or p.is_relative_to(r.base.parent)]',
    '    assert r.base in local_calls and all(p == r.base or p.is_relative_to(r.base) for p in local_calls), local_calls',
    '    if os.name != "nt":',
    '        assert stat.S_IMODE(r.base.stat().st_mode) == 0o700',
    '    # 2. Regex /+chat/+completions$ stripping (multi-slash, trailing slash, query/fragment)',
    '    for raw_u, exp_u in (',
    '        ("https://api.deploy.com/v1/chat/completions", "https://api.deploy.com/v1"),',
    '        ("https://api.deploy.com/v1//chat//completions/", "https://api.deploy.com/v1"),',
    '        ("https://api.deploy.com/v1/chat/completions?foo=1#frag", "https://api.deploy.com/v1"),',
    '        ("https://api.deepseek.com/chat/completions", "https://api.deepseek.com"),',
    '        ("https://api.deploy.com/v1/not-chat/completions", "https://api.deploy.com/v1/not-chat/completions"),',
    '    ):',
    '        prov, st, _ = cline_profiles._provider_config({"provider": "custom", "base_url": raw_u, "model": "m1"}, "k1")',
    '        assert prov == "openai" and st["openAiBaseUrl"] == exp_u, (raw_u, st)',
    '    # 3. Credential TIMEOUT raises TimeoutError -> run_cline exit 124 (NOT exit 75 UNAVAILABLE)',
    '    def timeout_resolver(_r, _pid, _orig, _d):',
    '        raise credentials.CredentialError("TIMEOUT", "Credential request timed out.")',
    '    try:',
    '        cline_profiles.resolve_cline_profile("deploy-reseller", home=home, roots=r, secret_resolver=timeout_resolver)',
    '        raise AssertionError("Expected TimeoutError on credential timeout")',
    '    except TimeoutError:',
    '        pass',
    '    orig_open = credentials.open_secret',
    '    try:',
    '        credentials.open_secret = timeout_resolver',
    '        res = cline_bridge.run_cline(b"hi", cwd=proj, profile="deploy-reseller", home=home, roots=r)',
    '        assert res["exit_code"] == 124 and res["reason"] == "TIMEOUT", res',
    '    finally:',
    '        credentials.open_secret = orig_open',
    'finally:',
    '    winfs.ensure_private_dir = orig_priv',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, missingLocal, proj, CRED_DEPLOY]);
  assert.equal(stdout.trim(), 'OK');
});

test('8b. Round-2 Blocker #2: Windows cline_bridge/cline_profiles use fail-closed allowlist for quota safe_retry and reject corrupt stdout, truncated stderr, and reserved rcs', async t => {
  const base = await makeTempDir(t, 'win-r2-b2-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const proj = join(base, 'proj');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(proj, { recursive: true });
  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const script = [
    'import json, sys',
    'from pathlib import Path',
    'win_dir, home_s, local_s, proj_s, c_anth = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import cline_bridge, cline_profiles, credentials, discovery, paths, process',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'r = paths.roots(home=home, local=local)',
    'mem = credentials.MemoryCredStore()',
    'mem.write("anthropic-main", "https://api.anthropic.com", c_anth)',
    'def mk(evs):',
    '    return ("\\n".join(json.dumps(e) for e in evs) + "\\n").encode("utf-8")',
    'q_err = {"type": "error", "status": 429, "error": {"type": "rate_limit_error", "message": "Rate limit exceeded"}}',
    'orig_cred, orig_find, orig_run = credentials.WinCredStore, discovery.find_cline_cli, process.run_managed',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    # 1. Tool/command/say/assistant/iteration events with out_tok == 0 MUST produce safe_retry == False',
    '    unsafe_events = [',
    '        ("type-tool", {"type": "tool", "name": "bash"}),',
    '        ("type-toolCall", {"type": "toolCall", "name": "write"}),',
    '        ("type-toolUse", {"type": "toolUse", "name": "edit"}),',
    '        ("type-command", {"type": "command", "cmd": "ls"}),',
    '        ("type-assistant", {"type": "assistant", "text": "hi"}),',
    '        ("type-say-tool", {"type": "say", "say": "tool", "text": "run"}),',
    '        ("say-on-allowed", {"type": "run_start", "say": "tool"}),',
    '        ("iteration-start", {"type": "iteration_start", "conversationId": "c1"}),',
    '        ("wrapped-tool", {"type": "agent_event", "event": {"parentAgentId": None, "type": "tool", "name": "sh"}}),',
    '        ("subagent-ev", {"type": "agent_event", "event": {"parentAgentId": "sub1", "type": "run_start"}}),',
    '    ]',
    '    for label, ev in unsafe_events:',
    '        out_b = mk([{"type": "run_start", "sessionId": "s1"}, ev, q_err])',
    '        process.run_managed = lambda *a, _o=out_b, **kw: process.ProcessResult(1, _o, b"", False, False, False, 0.01)',
    '        res = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '        assert res["safe_retry"] is False and res["effects"] == "unknown", (label, res)',
    '    # 2. out_tok > 0 on run_result quota error MUST produce safe_retry == False',
    '    out_tok_stream = mk([{"type": "run_start"}, {"type": "run_result", "success": False, "finishReason": "error", "error": {"status": 429, "type": "rate_limit_error"}, "usage": {"totalOutputTokens": 4}}])',
    '    process.run_managed = lambda *a, **kw: process.ProcessResult(1, out_tok_stream, b"", False, False, False, 0.01)',
    '    res_tok = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '    assert res_tok["safe_retry"] is False and res_tok["effects"] == "unknown", res_tok',
    '    # 3. Non-JSON or malformed stdout + stderr rate_limit_error -> NEVER QUOTA / NEVER safe_retry == True',
    '    for label, bad_out in (',
    '        ("plain-text", b"partial output before crash\\n"),',
    '        ("json-array", b"[1, 2, 3]\\n"),',
    '        ("missing-type", json.dumps({"say": "tool"}).encode() + b"\\n"),',
    '        ("non-str-type", json.dumps({"type": 42}).encode() + b"\\n"),',
    '        ("bad-agent-event", json.dumps({"type": "agent_event", "event": "bad"}).encode() + b"\\n"),',
    '    ):',
    '        process.run_managed = lambda *a, _o=bad_out, **kw: process.ProcessResult(1, _o, b"rate_limit_error\\n", False, False, False, 0.01)',
    '        res = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '        assert res["safe_retry"] is False and res["reason"] != "QUOTA", (label, res)',
    '    # 4. Truncated stderr or truncated stdout -> NEVER QUOTA / NEVER safe_retry == True',
    '    clean_q = mk([{"type": "run_start"}, q_err, {"type": "run_result", "success": False, "finishReason": "error"}])',
    '    for label, t_out, t_err in (("trunc-stderr", False, True), ("trunc-stdout", True, False)):',
    '        process.run_managed = lambda *a, _to=t_out, _te=t_err, **kw: process.ProcessResult(1, clean_q, b"rate_limit_error", False, _to, _te, 0.01)',
    '        res = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '        assert res["reason"] != "QUOTA" and res["safe_retry"] is False, (label, res)',
    '    # 5. Reserved exit codes (0, 78, 125, 126, 127, 137, 143) -> NEVER QUOTA / NEVER safe_retry == True',
    '    for rc in (0, 78, 125, 126, 127, 137, 143):',
    '        process.run_managed = lambda *a, _rc=rc, **kw: process.ProcessResult(_rc, clean_q, b"rate_limit_error", False, False, False, 0.01)',
    '        res = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '        assert res["reason"] != "QUOTA" and res["safe_retry"] is False, (rc, res)',
    '    # 6. Clean allowlisted quota stream with rc=1 and out_tok==0 -> QUOTA + safe_retry == True',
    '    process.run_managed = lambda *a, **kw: process.ProcessResult(1, clean_q, b"", False, False, False, 0.01)',
    '    res_ok = cline_bridge.run_cline(b"task", cwd=proj, profile="anthropic-main", home=home, roots=r)',
    '    assert (res_ok["exit_code"], res_ok["reason"], res_ok["safe_retry"], res_ok["effects"]) == (75, "QUOTA", True, "none"), res_ok',
    'finally:',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find',
    '    process.run_managed = orig_run',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, local, proj, CRED_ANTHROPIC]);
  assert.equal(stdout.trim(), 'OK');
});

test('8c. Round-2 Blocker #3: Windows cline_bridge pre-captures secrets, fails closed if missing, and redacts JSON-escaped tokens and camelCase API key fields', async t => {
  const base = await makeTempDir(t, 'win-r2-b3-');
  const home = join(base, 'home');
  const local = join(base, 'local');
  const proj = join(base, 'proj');
  const poolsDir = join(home, '.config', 'agent-bridge', 'pools.d');
  await mkdir(poolsDir, { recursive: true });
  await mkdir(local, { recursive: true });
  await mkdir(proj, { recursive: true });
  for (const pool of defaultTestPools()) {
    await writePrivateJson(join(poolsDir, `${pool.id}.json`), pool);
  }

  const trickyToken = 'reseller-tok"quote\\back/slash';
  const script = [
    'import json, sqlite3, sys',
    'from pathlib import Path',
    'win_dir, home_s, local_s, proj_s, tok = sys.argv[1:6]',
    'sys.path.insert(0, win_dir)',
    'import cline_bridge, cline_profiles, credentials, discovery, paths, process',
    'home, local, proj = Path(home_s), Path(local_s), Path(proj_s)',
    'r = paths.roots(home=home, local=local)',
    'mem = credentials.MemoryCredStore()',
    'mem.write("deploy-reseller", "https://api.deploy.com", tok)',
    '# 1. Direct _redact checks: raw, JSON-escaped " and \\\\, \\\\/-escaped, and JSON-escaped \\\\/ variants',
    'esc = json.dumps(tok)[1:-1]',
    'raw_slash = tok.replace("/", r"\\/")',
    'esc_slash = esc.replace("/", r"\\/")',
    'sample = f"a={tok} b={esc} c={raw_slash} d={esc_slash}"',
    'redacted = cline_bridge._redact(sample, "prompt", (tok,))',
    'assert redacted == "a=[REDACTED] b=[REDACTED] c=[REDACTED] d=[REDACTED]", redacted',
    'for variant in (tok, esc, raw_slash, esc_slash):',
    '    assert variant not in redacted, (variant, redacted)',
    '# 2. _SECRET regex catches camelCase openAiApiKey, openRouterApiKey, apiKey, anthropicApiKey without secrets list',
    'camel_json = json.dumps({"openAiApiKey": "oa-val-111", "openRouterApiKey": "or-val-222", "apiKey": "ak-val-333", "anthropicApiKey": "an-val-444", "model": "claude-sonnet-4-5"})',
    'camel_red = cline_bridge._redact(camel_json, "prompt", ())',
    'for leaked in ("oa-val-111", "or-val-222", "ak-val-333", "an-val-444"):',
    '    assert leaked not in camel_red, (leaked, camel_red)',
    'assert "claude-sonnet-4-5" in camel_red, camel_red',
    '# 3. Deleting secrets.json mid-run still redacts pre-captured secret (including JSON-escaped & \\\\/ forms)',
    'orig_cred, orig_find, orig_run, orig_sec = credentials.WinCredStore, discovery.find_cline_cli, process.run_managed, cline_profiles.profile_secrets',
    'try:',
    '    credentials.WinCredStore = lambda: mem',
    '    discovery.find_cline_cli = lambda home=None: ["fake-cline"]',
    '    prof_info = cline_profiles.resolve_cline_profile("deploy-reseller", home=home, roots=r)',
    '    pdir = prof_info["profile_dir"]',
    '    (pdir / "data/db").mkdir(parents=True, exist_ok=True)',
    '    with sqlite3.connect(pdir / "data/db/sessions.db") as db:',
    '        db.execute("CREATE TABLE sessions (session_id TEXT, cwd TEXT, is_subagent INTEGER, pid INTEGER, started_at TEXT)")',
    '        db.execute("INSERT INTO sessions VALUES (?, ?, 0, 1, ?)", ("mid-del-1", str(proj), "2026-06-15T00:00:00.000Z"))',
    '        db.commit()',
    '    def delete_secrets_mid_run(argv, **kw):',
    '        (pdir / "data/secrets.json").unlink()',
    '        jsonl = "\\n".join([',
    '            json.dumps({"type": "run_start", "sessionId": "mid-del-1"}),',
    '            json.dumps({"type": "iteration_start", "conversationId": "mid-del-1"}),',
    '            json.dumps({"type": "run_result", "sessionId": "mid-del-1", "finishReason": "completed", "text": f"raw={tok} esc={esc_slash}"}),',
    '        ]).encode("utf-8")',
    '        return process.ProcessResult(0, jsonl, b"", False, False, False, 0.01)',
    '    process.run_managed = delete_secrets_mid_run',
    '    ok = cline_bridge.run_cline(b"work", cwd=proj, profile="deploy-reseller", home=home, roots=r)',
    '    assert ok["exit_code"] == 0 and ok["final_text"] == "raw=[REDACTED] esc=[REDACTED]", ok',
    '    assert not (pdir / "data/secrets.json").exists()',
    '    # 4. Fail CLOSED if cloud profile has no secrets before spawning Cline (run_managed NEVER called)',
    '    spawned = []',
    '    process.run_managed = lambda *a, **kw: (spawned.append(a), process.ProcessResult(0, b"", b"", False, False, False, 0.01))[1]',
    '    cline_profiles.profile_secrets = lambda _p: ()',
    '    fail_closed = cline_bridge.run_cline(b"work", cwd=proj, profile="deploy-reseller", home=home, roots=r)',
    '    assert fail_closed["exit_code"] == 1 and fail_closed["reason"] == "ERROR" and fail_closed["safe_retry"] is False, fail_closed',
    '    assert spawned == [], f"Cline must not spawn when cloud secrets are empty: {spawned}"',
    'finally:',
    '    credentials.WinCredStore = orig_cred',
    '    discovery.find_cline_cli = orig_find',
    '    process.run_managed = orig_run',
    '    cline_profiles.profile_secrets = orig_sec',
    'print("OK")',
  ].join('\n');
  const { stdout } = await runPython(script, [WIN_DIR, home, local, proj, trickyToken]);
  assert.equal(stdout.trim(), 'OK');
});
