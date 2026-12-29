import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createWindowsInstaller } from './windows-installer.mjs';
import {
  buildWindowsManifest,
  LEGACY_WINDOWS_ALLOWLIST_V103,
  verifyWindowsManifest,
  WINDOWS_ALLOWLIST,
} from './windows-payload.mjs';

const execFileAsync = promisify(execFile);
const IS_WINDOWS = process.platform === 'win32';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WIN_SRC_DIR = join(REPO_ROOT, 'worker-orchestrator', 'windows');
const PY_FLAGS = ['-I', '-B', '-X', 'utf8'];

function findPythonSync() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (res.status === 0) return cmd;
  }
  throw new Error('Python 3 executable not found');
}

const PYTHON = findPythonSync();

const sha256 = data => createHash('sha256').update(data).digest('hex');

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key]),
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

const V103_WORKER_BRIDGE_PY = [
  '"""Self-contained v1.0.3 worker_bridge fixture without v1.1.0 imports."""',
  'import json',
  'import sys',
  '',
  'def main(argv):',
  '    if "--capabilities" in argv:',
  '        print(json.dumps({',
  '            "version": 1, "order": [], "rows": [],',
  '            "entries": [], "routes": {}, "fingerprint": "v103-fixture",',
  '        }))',
  '        return 0',
  '    if "--status" in argv:',
  '        print(json.dumps({"version": 1, "order": [], "rows": []}))',
  '        return 0',
  '    return 0',
  '',
  'if __name__ == "__main__":',
  '    raise SystemExit(main(sys.argv[1:]))',
  '',
].join('\n');

const V103_STUB_PY = name => `"""Standalone v1.0.3 ${name} fixture."""\ndef main(argv):\n    return 0\n`;

const V103_RULE_MD = [
  '---',
  'trigger: always_on',
  'description: Legacy v1.0.3 Worker Orchestrator rule fixture',
  '---',
  '# Worker Orchestrator v1.0.3',
  'Legacy v1.0.3 managed rule content.',
  '',
].join('\n');

function makeFailPostPublishWorkerBridge(traceFile) {
  return [
    '"""v1.1.0 worker_bridge test double: passes staging probe, fails post-publish probe."""',
    'import json',
    'import pathlib',
    'import sys',
    'import paths',
    '',
    `TRACE = pathlib.Path(${JSON.stringify(traceFile)})`,
    '',
    'def main(argv):',
    '    r = paths.roots()',
    '    current = r.base / "current.json"',
    '    if current.exists():',
    '        digest = json.loads(current.read_text(encoding="utf-8"))["digest"]',
    '        with TRACE.open("a", encoding="utf-8") as fh:',
    '            fh.write(f"post-publish:{digest}\\n")',
    '        return 1',
    '    with TRACE.open("a", encoding="utf-8") as fh:',
    '        fh.write("staging\\n")',
    '    if "--capabilities" in argv:',
    '        print(json.dumps({',
    '            "version": 1, "order": [], "rows": [],',
    '            "entries": [], "routes": {}, "fingerprint": "probe-fail-fixture",',
    '        }))',
    '        return 0',
    '    print(json.dumps({"version": 1, "order": [], "rows": []}))',
    '    return 0',
    '',
    'if __name__ == "__main__":',
    '    raise SystemExit(main(sys.argv[1:]))',
    '',
  ].join('\n');
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function mkdirPrivate(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
}

async function writePrivate(filePath, content) {
  await mkdirPrivate(dirname(filePath));
  await writeFile(filePath, content);
}

async function writeJson(filePath, data) {
  await mkdirPrivate(dirname(filePath));
  const raw = Buffer.from(JSON.stringify(data) + '\n', 'utf8');
  await writeFile(filePath, raw);
  return raw;
}

async function buildV103LaunchPy() {
  const raw = await readFile(join(WIN_SRC_DIR, 'launch.py'), 'utf8');
  const lines = raw.split('\n');
  const filtered = lines.filter(line =>
    !/^\s*"(?:orch|repo-map|claude-bridge|gemini-bridge)":\s*"(?:orch|repo_map|claude_bridge|gemini_bridge)",\s*$/.test(line),
  );
  assert.equal(lines.length - filtered.length, 4, 'Expected launch.py to contain orch, repo-map, claude-bridge, and gemini-bridge commands');
  return filtered.join('\n');
}

async function makeSandbox(t, prefix = 'quota-win-upgrade-') {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const local = join(home, 'AppData', 'Local');
  const base = join(local, 'AgentBridge');
  const active = join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md');
  const disabled = join(home, '.config', 'agent-bridge', 'rule.disabled.md');
  const skillPath = join(home, '.gemini', 'config', 'skills', 'worker-orchestrator-playbook', 'SKILL.md');
  const skillReceiptPath = join(home, '.config', 'agent-bridge', 'skill-receipt.json');
  const legacySkillDir = join(home, '.gemini', 'config', 'skills', 'worker-orchestrator');
  const backupsDir = join(home, '.gemini', 'config', 'backups');
  await mkdirPrivate(local);

  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: local };
  const platform = {
    isWindows: true,
    pathApi: { join },
    agentBridgeRoot: () => base,
    agentBridgeCurrentJson: () => join(base, 'current.json'),
    agentBridgeLaunchPy: () => join(base, 'launch.py'),
    agentBridgeVersionsDir: () => join(base, 'versions'),
    ruleActivePath: () => active,
    ruleDisabledPath: () => disabled,
    safeEnv: () => Object.freeze({ ...env, PATH: process.env.PATH ?? '' }),
  };

  return {
    root,
    home,
    local,
    base,
    active,
    disabled,
    skillPath,
    skillReceiptPath,
    legacySkillDir,
    backupsDir,
    env,
    platform,
  };
}

async function runPy(args, { env = {}, cwd = REPO_ROOT } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(PYTHON, [...PY_FLAGS, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function runSetup(payloadDir, command, env) {
  const res = await runPy([join(payloadDir, 'setup.py'), command], { env, cwd: payloadDir });
  let data = null;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    // leave null if stdout was not JSON
  }
  return { ...res, data };
}

async function stageV103Payload(dstDir, {
  version = '1.0.3',
  arch = 'x64',
  bundled = false,
  fileNames = LEGACY_WINDOWS_ALLOWLIST_V103,
  overrides = {},
} = {}) {
  await mkdirPrivate(dstDir);
  const v103Launch = await buildV103LaunchPy();
  const builtInContent = {
    'launch.py': v103Launch,
    'worker_bridge.py': V103_WORKER_BRIDGE_PY,
    'cline_bridge.py': V103_STUB_PY('cline_bridge'),
    'codex_bridge.py': V103_STUB_PY('codex_bridge'),
    'setup.py': V103_STUB_PY('setup'),
    'worker-orchestrator.md': V103_RULE_MD,
  };

  const sortedNames = [...fileNames].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const files = [];
  for (const name of sortedNames) {
    const dest = join(dstDir, name);
    let bytes;
    if (Object.hasOwn(overrides, name)) {
      bytes = Buffer.isBuffer(overrides[name]) ? overrides[name] : Buffer.from(overrides[name], 'utf8');
      await writeFile(dest, bytes);
    } else if (Object.hasOwn(builtInContent, name)) {
      bytes = Buffer.from(builtInContent[name], 'utf8');
      await writeFile(dest, bytes);
    } else {
      await copyFile(join(WIN_SRC_DIR, name), dest);
      bytes = await readFile(dest);
    }
    files.push({ path: name, size: bytes.length, sha256: sha256(bytes) });
  }

  let runtime = null;
  if (bundled) {
    await mkdirPrivate(join(dstDir, 'runtime'));
    const assets = {
      'runtime/LICENSE.txt': 'Python embedded runtime license fixture\n',
      'runtime/python.exe': 'fixture python executable\n',
      'runtime/python311._pth': 'python311.zip\n.\n#import site\n',
      'runtime/python311.zip': 'fixture stdlib archive\n',
    };
    for (const [rel, text] of Object.entries(assets)) {
      const bytes = Buffer.from(text, 'utf8');
      await writeFile(join(dstDir, rel), bytes);
      files.push({ path: rel, size: bytes.length, sha256: sha256(bytes) });
    }
    files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    runtime = {
      version: '3.11.9',
      url: 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip',
      sha256: 'a'.repeat(64),
      license: 'runtime/LICENSE.txt',
    };
  }

  const unsigned = { schema: 1, protocol: 1, version, arch, runtime, files };
  const manifest = bundled
    ? unsigned
    : { ...unsigned, digest: sha256(canonicalJson(unsigned)) };
  const manifestBytes = await writeJson(join(dstDir, 'manifest.json'), manifest);
  const digest = sha256(manifestBytes);
  return { dir: dstDir, manifest, manifestBytes, digest, launchBytes: await readFile(join(dstDir, 'launch.py')) };
}

function buildOwnedRecord(staged, { previous = null, ruleHash = null } = {}) {
  const shimHash = sha256(staged.launchBytes);
  const prefix = `versions/${staged.digest}/`;
  const files = [
    ...staged.manifest.files.map(f => ({ path: prefix + f.path, sha256: f.sha256 })),
    { path: prefix + 'manifest.json', sha256: staged.digest },
    { path: 'launch.py', sha256: shimHash },
  ].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return {
    schema: 1,
    protocol: 1,
    version: staged.manifest.version,
    digest: staged.digest,
    previous,
    files,
    ruleHash,
  };
}

async function installFromStaged(sandbox, staged, { ruleHash = null, previous = null, writeCurrent = true, writeShim = true } = {}) {
  const versionDir = join(sandbox.base, 'versions', staged.digest);
  await mkdirPrivate(join(sandbox.base, 'versions'));
  await mkdirPrivate(join(sandbox.base, 'receipts'));
  await cp(staged.dir, versionDir, { recursive: true });

  const shimHash = sha256(staged.launchBytes);
  if (writeShim) {
    await writeFile(join(sandbox.base, 'launch.py'), staged.launchBytes);
  }

  const receipt = buildOwnedRecord(staged, { previous, ruleHash });
  await writeJson(join(sandbox.base, 'receipts', `${staged.digest}.json`), receipt);
  if (writeCurrent) {
    await writeJson(join(sandbox.base, 'current.json'), { schema: 1, digest: staged.digest });
  }
  return { ...staged, versionDir, receipt, shimHash };
}

async function stageV110Payload(dstDir, { version = '1.1.0', arch = 'x64', overrides = {} } = {}) {
  await mkdirPrivate(dstDir);
  for (const name of WINDOWS_ALLOWLIST) {
    const dest = join(dstDir, name);
    if (Object.hasOwn(overrides, name)) {
      const bytes = Buffer.isBuffer(overrides[name]) ? overrides[name] : Buffer.from(overrides[name], 'utf8');
      await writeFile(dest, bytes);
    } else {
      await copyFile(join(WIN_SRC_DIR, name), dest);
    }
  }
  const manifest = buildWindowsManifest(dstDir, { version, arch });
  const manifestBytes = await writeJson(join(dstDir, 'manifest.json'), manifest);
  const digest = sha256(manifestBytes);
  return { dir: dstDir, manifest, manifestBytes, digest, launchBytes: await readFile(join(dstDir, 'launch.py')) };
}

// ---------------------------------------------------------------------------
// 1. Allowlist & Manifest strictness + windows-installer.mjs status/install
// ---------------------------------------------------------------------------

test('Allowlist counts, buildWindowsManifest, verifyWindowsManifest, and windows-installer status/install strictness for 23-file v1.0.3 vs 34-file v1.1+', async t => {
  assert.equal(LEGACY_WINDOWS_ALLOWLIST_V103.length, 23);
  assert.equal(WINDOWS_ALLOWLIST.length, 34);

  const v110Only = [
    'SKILL.md', 'anthropic_adapter.py', 'bridge_budget.py', 'bridge_events.py',
    'claude_bridge.py', 'cline_profiles.py', 'gemini_bridge.py', 'native_profiles.py',
    'orch.py', 'repo_map.py', 'skill_deploy.py',
  ];
  for (const name of v110Only) {
    assert.ok(WINDOWS_ALLOWLIST.includes(name), `WINDOWS_ALLOWLIST must include ${name}`);
    assert.ok(!LEGACY_WINDOWS_ALLOWLIST_V103.includes(name), `LEGACY_WINDOWS_ALLOWLIST_V103 must exclude ${name}`);
  }

  const sandbox = await makeSandbox(t, 'quota-win-allowlist-');
  const v103Flat = await stageV103Payload(join(sandbox.root, 'payload-v103-flat'));
  const v103Bundled = await stageV103Payload(join(sandbox.root, 'payload-v103-bundled'), { bundled: true });
  const v110 = await stageV110Payload(join(sandbox.root, 'payload-v110'));

  // buildWindowsManifest rejects a 23-file v1.0.3 directory
  assert.throws(
    () => buildWindowsManifest(v103Flat.dir, { version: '1.0.3', arch: 'x64' }),
    /ENOENT|no such file/i,
  );

  // verifyWindowsManifest default (allowLegacy: false) rejects 23-file v1.0.3, accepts 31-file v1.1.0
  assert.equal(verifyWindowsManifest(v103Flat.dir, v103Flat.manifest).ok, false);
  assert.equal(verifyWindowsManifest(v103Flat.dir, v103Flat.manifest, { allowLegacy: false }).ok, false);
  assert.equal(verifyWindowsManifest(v110.dir, v110.manifest).ok, true);

  // verifyWindowsManifest({ allowLegacy: true }) accepts exact 23-file v1.0.3 and exact 31-file v1.1.0
  assert.equal(
    verifyWindowsManifest(v103Flat.dir, v103Flat.manifest, {
      expectedDigest: v103Flat.digest,
      expectedArch: 'x64',
      allowLegacy: true,
    }).ok,
    true,
  );
  assert.equal(
    verifyWindowsManifest(v110.dir, v110.manifest, {
      expectedDigest: v110.digest,
      expectedArch: 'x64',
      allowLegacy: true,
    }).ok,
    true,
  );

  // createWindowsInstaller.status() accepts real 23-file v1.0.3 (flat)
  const flatBox = await makeSandbox(t, 'quota-win-v103-flat-');
  const installedFlat = await installFromStaged(flatBox, v103Flat);
  assert.equal(installedFlat.receipt.files.length, 25);
  const flatInstaller = createWindowsInstaller({ platform: flatBox.platform, expectedArch: 'x64' });
  const flatStatus = await flatInstaller.status();
  assert.equal(flatStatus.state, 'ready');
  assert.equal(flatStatus.installed, true);
  assert.equal(flatStatus.version, '1.0.3');
  assert.equal(flatStatus.reason, null);

  // createWindowsInstaller.status() accepts real 23-file v1.0.3 (bundled runtime)
  const bundledBox = await makeSandbox(t, 'quota-win-v103-bundled-');
  await installFromStaged(bundledBox, v103Bundled);
  const bundledInstaller = createWindowsInstaller({ platform: bundledBox.platform, expectedArch: 'x64' });
  const bundledStatus = await bundledInstaller.status();
  assert.equal(bundledStatus.state, 'ready');
  assert.equal(bundledStatus.installed, true);
  assert.equal(bundledStatus.version, '1.0.3');
  assert.equal(bundledStatus.reason, null);

  // createWindowsInstaller.install() rejects 23-file v1.0.3 incoming payloadDir without spawning Python
  for (const candidate of [v103Flat, v103Bundled]) {
    const installBox = await makeSandbox(t, 'quota-win-reject-v103-');
    const pythonStub = join(installBox.root, 'python.exe');
    await writeFile(pythonStub, 'stub');
    let spawnCount = 0;
    const installer = createWindowsInstaller({
      platform: installBox.platform,
      payloadDir: candidate.dir,
      expectedDigest: candidate.digest,
      expectedArch: 'x64',
      pythonExe: pythonStub,
      spawnFn: () => {
        spawnCount += 1;
        throw new Error('spawnFn must not be called for rejected v1.0.3 payload');
      },
    });
    const res = await installer.install();
    assert.equal(res.reason, 'INTEGRITY');
    assert.equal(res.exitCode, null);
    assert.equal(spawnCount, 0);
  }
});

test('Tampered 23-file v1.0.3 and arbitrary subsets/mixes fail windows-installer status() with damaged/INTEGRITY', async t => {
  const baseBox = await makeSandbox(t, 'quota-win-tamper-src-');
  const v103 = await stageV103Payload(join(baseBox.root, 'v103'));

  // Case A: modified file inside version dir
  {
    const box = await makeSandbox(t, 'quota-win-tamper-file-');
    const inst = await installFromStaged(box, v103);
    await writeFile(join(inst.versionDir, 'paths.py'), '# tampered\n');
    const st = await createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' }).status();
    assert.equal(st.state, 'damaged');
    assert.equal(st.reason, 'INTEGRITY');
  }

  // Case B: tampered launch.py shim
  {
    const box = await makeSandbox(t, 'quota-win-tamper-shim-');
    await installFromStaged(box, v103);
    await writeFile(join(box.base, 'launch.py'), '# tampered shim\n');
    const st = await createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' }).status();
    assert.equal(st.state, 'damaged');
    assert.equal(st.reason, 'INTEGRITY');
  }

  // Case C: extra orch.py dropped in version dir
  {
    const box = await makeSandbox(t, 'quota-win-tamper-extra-');
    const inst = await installFromStaged(box, v103);
    await copyFile(join(WIN_SRC_DIR, 'orch.py'), join(inst.versionDir, 'orch.py'));
    const st = await createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' }).status();
    assert.equal(st.state, 'damaged');
    assert.equal(st.reason, 'INTEGRITY');
  }

  // Cases D, E, F: consistent manifest + disk + receipt for illegal subsets/mixes
  const subset22 = LEGACY_WINDOWS_ALLOWLIST_V103.filter(name => name !== 'rpc.py');
  const mix24 = [...LEGACY_WINDOWS_ALLOWLIST_V103, 'orch.py'];
  const mix23 = [...subset22, 'orch.py'];
  assert.equal(subset22.length, 22);
  assert.equal(mix24.length, 24);
  assert.equal(mix23.length, 23);

  for (const [label, fileNames] of [
    ['22-file-subset', subset22],
    ['24-file-mix', mix24],
    ['23-file-mix', mix23],
  ]) {
    const box = await makeSandbox(t, `quota-win-${label}-`);
    const staged = await stageV103Payload(join(box.root, label), { fileNames });
    assert.equal(
      verifyWindowsManifest(staged.dir, staged.manifest, {
        expectedDigest: staged.digest,
        expectedArch: 'x64',
        allowLegacy: true,
      }).ok,
      false,
      `${label} must be rejected by verifyWindowsManifest(allowLegacy=true)`,
    );
    await installFromStaged(box, staged);
    const st = await createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' }).status();
    assert.equal(st.state, 'damaged', `${label} status.state`);
    assert.equal(st.reason, 'INTEGRITY', `${label} status.reason`);
  }
});

// ---------------------------------------------------------------------------
// 2. Real 23-file v1.0.3 -> 34-file v1.1+ upgrade via setup.py install
// ---------------------------------------------------------------------------

test('Real 23-file v1.0.3 -> 34-file v1.1+ upgrade via setup.py install preserves custom rule, retires legacy skill, and propagates backedUp', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-upgrade-23to31-');
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103Inst = await installFromStaged(box, v103Staged);
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });

  const customRule = Buffer.from('# My Custom User Rule\nDo not overwrite this rule!\n', 'utf8');
  await writePrivate(box.active, customRule);
  const legacySkillText = '# Legacy worker-orchestrator skill\nRetired upon upgrade.\n';
  await writePrivate(join(box.legacySkillDir, 'SKILL.md'), legacySkillText);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });

  // Before upgrade checks
  const preStatus = await installer.status();
  assert.equal(preStatus.state, 'ready');
  assert.equal(preStatus.installed, true);
  assert.equal(preStatus.version, '1.0.3');
  assert.equal(preStatus.reason, null);

  const prePyStatus = await runSetup(v110.dir, 'status', box.env);
  assert.equal(prePyStatus.code, 0, prePyStatus.stderr);
  assert.equal(prePyStatus.data?.state, 'ready');
  assert.equal(prePyStatus.data?.installed, true);

  const preDryRun = await runSetup(v110.dir, 'dry-run', box.env);
  assert.equal(preDryRun.code, 0, preDryRun.stderr);
  assert.equal(preDryRun.data?.exitCode, 0);
  assert.equal(preDryRun.data?.status?.state, 'ready');

  const preOrch = await runPy([join(box.base, 'launch.py'), 'orch', 'status', '--json'], { env: box.env });
  assert.equal(preOrch.code, 2, 'v1.0.3 6-command launch.py must reject orch with exit 2');

  // Execute real upgrade v1.0.3 -> v1.1.0
  const upgrade = await runSetup(v110.dir, 'install', box.env);
  assert.equal(upgrade.code, 0, upgrade.stderr || upgrade.stdout);
  assert.equal(upgrade.data?.exitCode, 0);
  assert.equal(upgrade.data?.status?.state, 'ready');
  assert.equal(upgrade.data?.status?.installed, true);
  assert.equal(upgrade.data?.summary?.backedUp, 0);

  // After upgrade checks
  const postStatus = await installer.status();
  assert.equal(postStatus.state, 'ready');
  assert.equal(postStatus.installed, true);
  assert.equal(postStatus.version, '1.1.0');
  assert.equal(postStatus.reason, null);

  const v110Receipt = JSON.parse(await readFile(join(box.base, 'receipts', `${v110.digest}.json`), 'utf8'));
  assert.equal(v110Receipt.previous, v103Inst.digest);
  assert.equal(v110Receipt.version, '1.1.0');

  // launch.py upgraded to v1.1.0: orch status --json & repo-map <dir> --json succeed
  const postOrch = await runPy([join(box.base, 'launch.py'), 'orch', 'status', '--json'], { env: box.env });
  assert.equal(postOrch.code, 0, postOrch.stderr);
  const orchJson = JSON.parse(postOrch.stdout);
  assert.equal(orchJson.ok, true);
  assert.equal(orchJson.state, 'enabled');

  const sampleDir = join(box.root, 'sample-repo');
  await writePrivate(join(sampleDir, 'hello.py'), 'def greet():\n    return "ok"\n');
  const postMap = await runPy([join(box.base, 'launch.py'), 'repo-map', sampleDir, '--json'], { env: box.env });
  assert.equal(postMap.code, 0, postMap.stderr);
  const mapJson = JSON.parse(postMap.stdout);
  assert.equal(mapJson.fileCount, 1);
  assert.equal(mapJson.files[0].path, 'hello.py');
  assert.deepEqual(mapJson.files[0].symbols, ['greet']);

  // Playbook SKILL.md & skill-receipt.json deployed
  const expectedSkillBytes = await readFile(join(v110.dir, 'SKILL.md'));
  assert.equal(Buffer.compare(await readFile(box.skillPath), expectedSkillBytes), 0);
  const skillReceipt = JSON.parse(await readFile(box.skillReceiptPath, 'utf8'));
  assert.equal(skillReceipt.managedSha256, sha256(expectedSkillBytes));

  // Legacy skills/worker-orchestrator retired into .gemini/config/backups/skills-worker-orchestrator-retired-*
  assert.equal(await exists(box.legacySkillDir), false);
  const backupEntries = await readdir(box.backupsDir);
  const retired = backupEntries.filter(name => name.startsWith('skills-worker-orchestrator-retired-'));
  assert.equal(retired.length, 1);
  assert.equal(await readFile(join(box.backupsDir, retired[0], 'SKILL.md'), 'utf8'), legacySkillText);

  // Custom rule preserved byte-for-byte
  assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);

  // backedUp propagation on v1.1.1 upgrade with modified SKILL.md over managed SKILL.md
  const v111Skill = Buffer.concat([expectedSkillBytes, Buffer.from('\n<!-- v1.1.1 skill update -->\n', 'utf8')]);
  const v111 = await stageV110Payload(join(box.root, 'payload-v111'), {
    version: '1.1.1',
    overrides: { 'SKILL.md': v111Skill },
  });
  const upgrade2 = await runSetup(v111.dir, 'install', box.env);
  assert.equal(upgrade2.code, 0, upgrade2.stderr || upgrade2.stdout);
  assert.equal(upgrade2.data?.exitCode, 0);
  assert.equal(upgrade2.data?.status?.state, 'ready');
  assert.equal(upgrade2.data?.summary?.backedUp, 1);

  const skillDirEntries = await readdir(dirname(box.skillPath));
  const skillBackups = skillDirEntries.filter(name => name.startsWith('SKILL.md.bak.'));
  assert.equal(skillBackups.length, 1);
  assert.equal(Buffer.compare(await readFile(join(dirname(box.skillPath), skillBackups[0])), expectedSkillBytes), 0);
  assert.equal(Buffer.compare(await readFile(box.skillPath), v111Skill), 0);

  const v111Status = await installer.status();
  assert.equal(v111Status.state, 'ready');
  assert.equal(v111Status.version, '1.1.1');
  assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);
});

// ---------------------------------------------------------------------------
// 3. Failed upgrade rollback + newShim orphan prevention + receipt.rollback
// ---------------------------------------------------------------------------

test('Failed post-publish upgrade rolls back cleanly to working 23-file v1.0.3', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-rollback-live-');
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103Inst = await installFromStaged(box, v103Staged);

  const customRule = Buffer.from('# User custom rule before failed upgrade\n', 'utf8');
  await writePrivate(box.active, customRule);

  const traceFile = join(box.root, 'probe-trace.log');
  const failingV110 = await stageV110Payload(join(box.root, 'payload-v110-fail'), {
    version: '1.1.0',
    overrides: { 'worker_bridge.py': makeFailPostPublishWorkerBridge(traceFile) },
  });

  const res = await runSetup(failingV110.dir, 'install', box.env);
  assert.equal(res.code, 1);
  assert.equal(res.data?.exitCode, 1);

  // Confirm staging probe passed and failure occurred specifically in the post-publish probe
  const traceLines = (await readFile(traceFile, 'utf8')).trim().split('\n');
  assert.deepEqual(traceLines, ['staging', 'staging', `post-publish:${failingV110.digest}`]);

  // Verify clean rollback state
  const current = JSON.parse(await readFile(join(box.base, 'current.json'), 'utf8'));
  assert.equal(current.digest, v103Inst.digest);
  assert.equal(Buffer.compare(await readFile(join(box.base, 'launch.py')), v103Inst.launchBytes), 0);
  assert.equal(await exists(join(box.base, 'versions', failingV110.digest)), false);
  assert.equal(await exists(join(box.base, 'receipts', `${failingV110.digest}.json`)), false);
  assert.equal(await exists(join(box.base, 'journal.json')), false);
  assert.equal(await exists(box.skillPath), false);
  assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);

  // Verify BOTH windows-installer.mjs status() and setup.py status succeed on restored v1.0.3
  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'ready');
  assert.equal(jsStatus.installed, true);
  assert.equal(jsStatus.version, '1.0.3');
  assert.equal(jsStatus.reason, null);

  const pyStatus = await runSetup(failingV110.dir, 'status', box.env);
  assert.equal(pyStatus.code, 0, pyStatus.stderr);
  assert.equal(pyStatus.data?.state, 'ready');
  assert.equal(pyStatus.data?.installed, true);
});

test('newShim fix prevents orphaned launch.py when old is None and record is not None', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-newshim-');
  const traceFile = join(box.root, 'probe-trace.log');
  const failingV110 = await stageV110Payload(join(box.root, 'payload-v110-fail'), {
    version: '1.1.0',
    overrides: { 'worker_bridge.py': makeFailPostPublishWorkerBridge(traceFile) },
  });

  // Pre-seed versions/<digest> and receipts/<digest>.json with NO current.json and NO launch.py
  await installFromStaged(box, failingV110, { writeCurrent: false, writeShim: false });
  assert.equal(await exists(join(box.base, 'current.json')), false);
  assert.equal(await exists(join(box.base, 'launch.py')), false);

  const res = await runSetup(failingV110.dir, 'install', box.env);
  assert.equal(res.code, 1);
  assert.equal(res.data?.exitCode, 1);

  // Confirm post-publish probe ran (meaning launch.py and current.json were created before rollback)
  const traceLines = (await readFile(traceFile, 'utf8')).trim().split('\n');
  assert.deepEqual(traceLines, ['staging', 'staging', `post-publish:${failingV110.digest}`]);

  // Newly created launch.py MUST be removed by rollback; current.json and journal.json absent
  assert.equal(await exists(join(box.base, 'launch.py')), false, 'launch.py must not be left orphaned');
  assert.equal(await exists(join(box.base, 'current.json')), false);
  assert.equal(await exists(join(box.base, 'journal.json')), false);

  // Both windows-installer.mjs status() and setup.py status must report absent (NOT damaged/INTEGRITY)
  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'absent');
  assert.equal(jsStatus.installed, false);
  assert.notEqual(jsStatus.reason, 'INTEGRITY');

  const pyStatus = await runSetup(failingV110.dir, 'status', box.env);
  assert.equal(pyStatus.code, 0, pyStatus.stderr);
  assert.equal(pyStatus.data?.state, 'absent');
  assert.equal(pyStatus.data?.installed, false);
  assert.equal(pyStatus.data?.reason, null);
});

test('receipt.rollback restores active shim on current.json write failure and cleanly rolls back v1.1.0 to v1.0.3', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-receipt-rollback-');
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103Inst = await installFromStaged(box, v103Staged);
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });

  const upgrade = await runSetup(v110.dir, 'install', box.env);
  assert.equal(upgrade.code, 0, upgrade.stderr || upgrade.stdout);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  assert.equal((await installer.status()).version, '1.1.0');

  // 1) Mid-rollback failure: monkeypatch receipt._write to raise OSError
  const failScript = [
    'import hashlib, pathlib, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import receipt',
    'base = pathlib.Path(sys.argv[2])',
    'expected_prev_shim = sys.argv[3]',
    'def fail_write(*args, **kwargs):',
    '    current_shim = hashlib.sha256((base / "launch.py").read_bytes()).hexdigest()',
    '    assert current_shim == expected_prev_shim, "Expected v1.0.3 shim staged before current.json write"',
    '    raise OSError("simulated current.json write failure")',
    'receipt._write = fail_write',
    'try:',
    '    receipt.rollback(base)',
    'except OSError as err:',
    '    assert "simulated current.json write failure" in str(err)',
    'else:',
    '    raise AssertionError("Expected OSError from receipt.rollback")',
  ].join('\n');
  const failRun = await runPy(['-c', failScript, WIN_SRC_DIR, box.base, v103Inst.shimHash], { env: box.env });
  assert.equal(failRun.code, 0, failRun.stderr);

  // Active v1.1.0 launch.py and current.json must remain intact and ready
  assert.equal(JSON.parse(await readFile(join(box.base, 'current.json'), 'utf8')).digest, v110.digest);
  assert.equal(Buffer.compare(await readFile(join(box.base, 'launch.py')), v110.launchBytes), 0);
  const stillV110 = await installer.status();
  assert.equal(stillV110.state, 'ready');
  assert.equal(stillV110.version, '1.1.0');
  const stillV110Py = await runSetup(v110.dir, 'status', box.env);
  assert.equal(stillV110Py.code, 0, stillV110Py.stderr);
  assert.equal(stillV110Py.data?.state, 'ready');

  // 2) Clean receipt.rollback(base): restores v1.0.3 launch.py and current.json
  const rollbackScript = [
    'import pathlib, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import receipt',
    'receipt.rollback(pathlib.Path(sys.argv[2]))',
  ].join('\n');
  const okRun = await runPy(['-c', rollbackScript, WIN_SRC_DIR, box.base], { env: box.env });
  assert.equal(okRun.code, 0, okRun.stderr);

  assert.equal(JSON.parse(await readFile(join(box.base, 'current.json'), 'utf8')).digest, v103Inst.digest);
  assert.equal(Buffer.compare(await readFile(join(box.base, 'launch.py')), v103Inst.launchBytes), 0);

  const rolledBack = await installer.status();
  assert.equal(rolledBack.state, 'ready');
  assert.equal(rolledBack.installed, true);
  assert.equal(rolledBack.version, '1.0.3');
  assert.equal(rolledBack.reason, null);

  const rolledBackPy = await runSetup(v110.dir, 'status', box.env);
  assert.equal(rolledBackPy.code, 0, rolledBackPy.stderr);
  assert.equal(rolledBackPy.data?.state, 'ready');
});

// ---------------------------------------------------------------------------
// 4. Clean setup.py uninstall of 23-file v1.0.3, 31-file v1.1.0, and 23->31
// ---------------------------------------------------------------------------

test('setup.py uninstall cleanly removes standalone 23-file v1.0.3 including unmodified rule', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-uninstall-v103-');
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103RuleBytes = await readFile(join(v103Staged.dir, 'worker-orchestrator.md'));
  const v103Inst = await installFromStaged(box, v103Staged, { ruleHash: sha256(v103RuleBytes) });
  await writePrivate(box.active, v103RuleBytes);

  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });
  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  assert.equal((await installer.status()).version, '1.0.3');

  const uninst = await runSetup(v110.dir, 'uninstall', box.env);
  assert.equal(uninst.code, 0, uninst.stderr || uninst.stdout);
  assert.equal(uninst.data?.exitCode, 0);
  assert.equal(uninst.data?.status?.state, 'absent');
  assert.equal(uninst.data?.summary?.skipped, 0);

  assert.equal(await exists(join(box.base, 'current.json')), false);
  assert.equal(await exists(join(box.base, 'launch.py')), false);
  assert.equal(await exists(join(box.base, 'versions', v103Inst.digest)), false);
  assert.equal(await exists(join(box.base, 'receipts', `${v103Inst.digest}.json`)), false);
  assert.equal(await exists(box.active), false);

  const afterStatus = await installer.status();
  assert.equal(afterStatus.state, 'absent');
  assert.equal(afterStatus.installed, false);
});

test('setup.py uninstall cleanly removes fresh 34-file v1.1+ including SKILL.md and skill-receipt.json', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-uninstall-v110-');
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });

  const inst = await runSetup(v110.dir, 'install', box.env);
  assert.equal(inst.code, 0, inst.stderr || inst.stdout);
  assert.equal(await exists(box.active), true);
  assert.equal(await exists(box.skillPath), true);
  assert.equal(await exists(box.skillReceiptPath), true);

  const uninst = await runSetup(v110.dir, 'uninstall', box.env);
  assert.equal(uninst.code, 0, uninst.stderr || uninst.stdout);
  assert.equal(uninst.data?.exitCode, 0);
  assert.equal(uninst.data?.status?.state, 'absent');
  assert.equal(uninst.data?.summary?.skipped, 0);

  assert.equal(await exists(join(box.base, 'current.json')), false);
  assert.equal(await exists(join(box.base, 'launch.py')), false);
  assert.equal(await exists(join(box.base, 'versions', v110.digest)), false);
  assert.equal(await exists(join(box.base, 'receipts', `${v110.digest}.json`)), false);
  assert.equal(await exists(box.active), false);
  assert.equal(await exists(box.skillPath), false);
  assert.equal(await exists(box.skillReceiptPath), false);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  assert.equal((await installer.status()).state, 'absent');
});

test('setup.py uninstall cleanly removes upgraded 23-file v1.0.3 -> 34-file v1.1+ while preserving custom rule', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-uninstall-23to31-');
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103RuleBytes = await readFile(join(v103Staged.dir, 'worker-orchestrator.md'));
  const v103Inst = await installFromStaged(box, v103Staged, { ruleHash: sha256(v103RuleBytes) });

  const customRule = Buffer.from('# Custom user rule kept across upgrade and uninstall\n', 'utf8');
  await writePrivate(box.active, customRule);

  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });
  const upgrade = await runSetup(v110.dir, 'install', box.env);
  assert.equal(upgrade.code, 0, upgrade.stderr || upgrade.stdout);
  assert.equal(await exists(box.skillPath), true);
  assert.equal(await exists(box.skillReceiptPath), true);

  const uninst = await runSetup(v110.dir, 'uninstall', box.env);
  assert.equal(uninst.code, 0, uninst.stderr || uninst.stdout);
  assert.equal(uninst.data?.exitCode, 0);
  assert.equal(uninst.data?.status?.state, 'absent');
  assert.equal(uninst.data?.summary?.skipped, 0);

  assert.equal(await exists(join(box.base, 'current.json')), false);
  assert.equal(await exists(join(box.base, 'launch.py')), false);
  assert.equal(await exists(join(box.base, 'versions', v103Inst.digest)), false);
  assert.equal(await exists(join(box.base, 'versions', v110.digest)), false);
  assert.equal(await exists(join(box.base, 'receipts', `${v103Inst.digest}.json`)), false);
  assert.equal(await exists(join(box.base, 'receipts', `${v110.digest}.json`)), false);
  assert.equal(await exists(box.skillPath), false);
  assert.equal(await exists(box.skillReceiptPath), false);
  assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  assert.equal((await installer.status()).state, 'absent');
});

// ---------------------------------------------------------------------------
// 5. Windows Minors: skill_deploy validation before retirement & repo_map bounded read
// ---------------------------------------------------------------------------

test('skill_deploy.deploy_skill rejects symlinked target or receipt before retiring legacy skill directory', { skip: IS_WINDOWS }, async t => {
  const pyScript = [
    'import errno, pathlib, sys',
    'win_dir, case_name, home_str, local_str, decoy_str = sys.argv[1:]',
    'sys.path.insert(0, win_dir)',
    'import paths, skill_deploy, sync, winfs',
    'home, local, decoy = pathlib.Path(home_str), pathlib.Path(local_str), pathlib.Path(decoy_str)',
    'r = paths.roots(home=home, local=local)',
    'skill_bytes = (pathlib.Path(win_dir) / "SKILL.md").read_bytes()',
    'skill_hash = sync._sha256(skill_bytes)',
    'legacy = skill_deploy.legacy_skill_dir(r)',
    'legacy.mkdir(parents=True, exist_ok=True)',
    '(legacy / "SKILL.md").write_text("# legacy intact\\n", encoding="utf-8")',
    'if case_name == "target_file_symlink":',
    '    target = skill_deploy.skill_path(r)',
    '    target.parent.mkdir(parents=True, exist_ok=True)',
    '    decoy.write_text("decoy", encoding="utf-8")',
    '    target.symlink_to(decoy)',
    '    expect_winfs_only = False',
    'elif case_name == "receipt_file_symlink":',
    '    receipt = skill_deploy.receipt_path(r)',
    '    receipt.parent.mkdir(parents=True, exist_ok=True)',
    '    decoy.write_text("decoy", encoding="utf-8")',
    '    receipt.symlink_to(decoy)',
    '    expect_winfs_only = False',
    'elif case_name == "target_dir_symlink":',
    '    target_dir = skill_deploy.skill_path(r).parent',
    '    target_dir.parent.mkdir(parents=True, exist_ok=True)',
    '    decoy.mkdir(parents=True, exist_ok=True)',
    '    target_dir.symlink_to(decoy)',
    '    expect_winfs_only = True',
    'elif case_name == "receipt_dir_symlink":',
    '    receipt_dir = skill_deploy.receipt_path(r).parent',
    '    receipt_dir.parent.mkdir(parents=True, exist_ok=True)',
    '    decoy.mkdir(parents=True, exist_ok=True)',
    '    receipt_dir.symlink_to(decoy)',
    '    expect_winfs_only = True',
    'else:',
    '    raise AssertionError(f"Unknown case {case_name}")',
    'try:',
    '    skill_deploy.deploy_skill(r, win_dir, skill_hash)',
    'except winfs.WinFsError:',
    '    pass',
    'except OSError as err:',
    '    if expect_winfs_only or err.errno not in (errno.ELOOP, errno.EMLINK):',
    '        raise',
    'else:',
    '    raise AssertionError(f"deploy_skill unexpectedly succeeded for {case_name}")',
    'assert (legacy / "SKILL.md").read_text(encoding="utf-8") == "# legacy intact\\n"',
    'backups = r.home / ".gemini" / "config" / "backups"',
    'assert not backups.exists() or not any(backups.iterdir()), "Legacy dir must not be retired on failure"',
    'if case_name.startswith("receipt_"):',
    '    assert not skill_deploy.skill_path(r).exists(), "SKILL.md must not be written when receipt validation fails"',
  ].join('\n');

  for (const caseName of [
    'target_file_symlink',
    'receipt_file_symlink',
    'target_dir_symlink',
    'receipt_dir_symlink',
  ]) {
    const box = await makeSandbox(t, `quota-win-skill-sym-${caseName}-`);
    const decoy = join(box.root, 'decoy');
    const res = await runPy(['-c', pyScript, WIN_SRC_DIR, caseName, box.home, box.local, decoy], { env: box.env });
    assert.equal(res.code, 0, `${caseName} failed: ${res.stderr}`);
  }
});

test('repo_map._inspect_file enforces bounded read even when os.lstat reports a small st_size', async t => {
  const box = await makeSandbox(t, 'quota-win-repomap-bound-');
  const maxBytes = 512 * 1024;
  const bigFile = join(box.root, 'oversized.py');
  const exactFile = join(box.root, 'exact.py');

  const header = 'def hidden_symbol():\n    return 1\n';
  const bigBody = header + '# ' + 'x'.repeat(maxBytes - header.length + 64);
  assert.ok(Buffer.byteLength(bigBody, 'utf8') > maxBytes);
  await writeFile(bigFile, bigBody, 'utf8');

  const exactHeader = 'def boundary_symbol():\n    return 2\n';
  const exactBody = exactHeader + '# ' + 'y'.repeat(maxBytes - exactHeader.length - 2);
  assert.equal(Buffer.byteLength(exactBody, 'utf8'), maxBytes);
  await writeFile(exactFile, exactBody, 'utf8');

  const pyScript = [
    'import json, os, sys, types',
    'win_dir, big_path, exact_path = sys.argv[1:]',
    'sys.path.insert(0, win_dir)',
    'import repo_map',
    'real_lstat = os.lstat',
    'spoofed_calls = 0',
    'def fake_lstat(path, *args, **kwargs):',
    '    global spoofed_calls',
    '    st = real_lstat(path, *args, **kwargs)',
    '    if os.path.abspath(os.fspath(path)) == os.path.abspath(big_path):',
    '        spoofed_calls += 1',
    '        return types.SimpleNamespace(',
    '            st_mode=st.st_mode,',
    '            st_size=16,',
    '            st_file_attributes=getattr(st, "st_file_attributes", 0),',
    '        )',
    '    return st',
    'os.lstat = fake_lstat',
    'try:',
    '    oversized = repo_map._inspect_file(big_path, "oversized.py")',
    '    exact = repo_map._inspect_file(exact_path, "exact.py")',
    'finally:',
    '    os.lstat = real_lstat',
    'print(json.dumps({"oversized": oversized, "exact": exact, "spoofed_calls": spoofed_calls}))',
  ].join('\n');

  const res = await runPy(['-c', pyScript, WIN_SRC_DIR, bigFile, exactFile], { env: box.env });
  assert.equal(res.code, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.ok(out.spoofed_calls >= 1, 'Expected monkeypatched os.lstat to be invoked');
  assert.deepEqual(out.oversized, { path: 'oversized.py', lines: 0, symbols: [] });
  assert.equal(out.exact.path, 'exact.py');
  assert.equal(out.exact.lines, 3);
  assert.deepEqual(out.exact.symbols, ['boundary_symbol']);
});

// ---------------------------------------------------------------------------
// 6. Interrupted-upgrade crash recovery & skill_deploy atomic rollback
// ---------------------------------------------------------------------------

async function seedInterruptedUpgrade(box, v103Inst, v110, phase) {
  const record = buildOwnedRecord(v110, { previous: v103Inst.digest, ruleHash: null });
  const stagingName = '.stage-interrupted';
  const stagingDir = join(box.base, 'versions', stagingName);

  if (phase === 'pre-rename') {
    await cp(v110.dir, stagingDir, { recursive: true });
  } else if (phase === 'post-shim') {
    await cp(v110.dir, join(box.base, 'versions', v110.digest), { recursive: true });
    await writeFile(join(box.base, 'launch.py'), v110.launchBytes);
  } else if (phase === 'post-publish') {
    await installFromStaged(box, v110, { previous: v103Inst.digest, ruleHash: null });
  } else {
    throw new Error(`Unknown interrupted upgrade phase: ${phase}`);
  }

  const journal = {
    record,
    oldReceipt: null,
    oldCurrent: v103Inst.digest,
    newShim: false,
    newVersion: true,
    staging: stagingName,
    rulePending: false,
  };
  await writeJson(join(box.base, 'journal.json'), journal);
  return { record, journal, stagingDir };
}

async function prepareInterruptedBox(t, prefix, phase) {
  const box = await makeSandbox(t, prefix);
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103Inst = await installFromStaged(box, v103Staged);
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });
  const customRule = Buffer.from(`# Custom rule preserved across ${phase} recovery\n`, 'utf8');
  await writePrivate(box.active, customRule);
  const seeded = await seedInterruptedUpgrade(box, v103Inst, v110, phase);
  return { box, v103Inst, v110, customRule, ...seeded };
}

async function assertInterruptedStatus(box, v110) {
  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'installing');
  assert.equal(jsStatus.installed, false);
  assert.equal(jsStatus.reason, 'INTERRUPTED_INSTALL');

  const pyStatus = await runSetup(v110.dir, 'status', box.env);
  assert.equal(pyStatus.code, 0, pyStatus.stderr);
  assert.equal(pyStatus.data?.state, 'installing');
  assert.equal(pyStatus.data?.installed, false);
}

async function assertRecoveredV110(box, v110, customRule, { stagingDir = null } = {}) {
  if (stagingDir) assert.equal(await exists(stagingDir), false);
  assert.equal(await exists(join(box.base, 'journal.json')), false);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'ready');
  assert.equal(jsStatus.installed, true);
  assert.equal(jsStatus.version, '1.1.0');
  assert.equal(jsStatus.reason, null);

  const pyStatus = await runSetup(v110.dir, 'status', box.env);
  assert.equal(pyStatus.code, 0, pyStatus.stderr);
  assert.equal(pyStatus.data?.state, 'ready');
  assert.equal(pyStatus.data?.installed, true);

  const expectedSkillBytes = await readFile(join(v110.dir, 'SKILL.md'));
  assert.equal(Buffer.compare(await readFile(box.skillPath), expectedSkillBytes), 0);
  assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);
}

async function stageCustomPayload(dstDir, fileNames, { version = '1.1.0', arch = 'x64' } = {}) {
  await mkdirPrivate(dstDir);
  const sorted = [...fileNames].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const files = [];
  for (const name of sorted) {
    const dest = join(dstDir, name);
    await copyFile(join(WIN_SRC_DIR, name), dest);
    const bytes = await readFile(dest);
    files.push({ path: name, size: bytes.length, sha256: sha256(bytes) });
  }
  const unsigned = { schema: 1, protocol: 1, version, arch, runtime: null, files };
  const manifest = { ...unsigned, digest: sha256(canonicalJson(unsigned)) };
  const manifestBytes = await writeJson(join(dstDir, 'manifest.json'), manifest);
  return { dir: dstDir, manifest, manifestBytes, digest: sha256(manifestBytes) };
}

async function assertDirectInstallRejected(box, payloadDir) {
  const res = await runSetup(payloadDir, 'install', box.env);
  assert.equal(res.code, 1, res.stderr || res.stdout);
  assert.equal(res.data?.exitCode, 1);
  assert.equal(res.data?.reason, 'INTEGRITY');
  assert.equal(res.data?.status?.state, 'damaged');

  assert.equal(await exists(join(box.base, 'current.json')), false);
  assert.equal(await exists(join(box.base, 'launch.py')), false);
  assert.equal(await exists(join(box.base, 'versions')), false);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'absent');
  assert.equal(jsStatus.installed, false);
}

test('Interrupted pre-rename .stage-* upgrade is detected and recovers cleanly via install or repair', { skip: IS_WINDOWS }, async t => {
  for (const command of ['install', 'repair']) {
    const { box, v110, customRule, stagingDir } = await prepareInterruptedBox(
      t,
      `quota-win-crash-prerename-${command}-`,
      'pre-rename',
    );
    assert.equal(await exists(stagingDir), true);
    assert.equal(await exists(join(box.base, 'journal.json')), true);
    await assertInterruptedStatus(box, v110);

    const res = await runSetup(v110.dir, command, box.env);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    assert.equal(res.data?.exitCode, 0);
    await assertRecoveredV110(box, v110, customRule, { stagingDir });
  }
});

test('Interrupted post-shim pre-publish upgrade is detected and recovers cleanly via install or repair', { skip: IS_WINDOWS }, async t => {
  for (const command of ['install', 'repair']) {
    const { box, v103Inst, v110, customRule } = await prepareInterruptedBox(
      t,
      `quota-win-crash-postshim-${command}-`,
      'post-shim',
    );
    assert.equal(JSON.parse(await readFile(join(box.base, 'current.json'), 'utf8')).digest, v103Inst.digest);
    assert.equal(await exists(join(box.base, 'receipts', `${v110.digest}.json`)), false);
    assert.equal(Buffer.compare(await readFile(join(box.base, 'launch.py')), v110.launchBytes), 0);
    await assertInterruptedStatus(box, v110);

    const res = await runSetup(v110.dir, command, box.env);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    assert.equal(res.data?.exitCode, 0);
    await assertRecoveredV110(box, v110, customRule);
  }
});

test('Interrupted post-publish pre-journal-delete upgrade is detected, recovers via install or uninstall, and rejects symlinked journal.json', { skip: IS_WINDOWS }, async t => {
  // Sandbox 1: install recovers cleanly to ready v1.1.0
  {
    const { box, v110, customRule } = await prepareInterruptedBox(
      t,
      'quota-win-crash-postpub-install-',
      'post-publish',
    );
    assert.equal(JSON.parse(await readFile(join(box.base, 'current.json'), 'utf8')).digest, v110.digest);
    assert.equal(await exists(join(box.base, 'receipts', `${v110.digest}.json`)), true);
    assert.equal(await exists(join(box.base, 'journal.json')), true);
    await assertInterruptedStatus(box, v110);

    const res = await runSetup(v110.dir, 'install', box.env);
    assert.equal(res.code, 0, res.stderr || res.stdout);
    assert.equal(res.data?.exitCode, 0);
    await assertRecoveredV110(box, v110, customRule);
  }

  // Sandbox 2: uninstall recovers and removes both versions/receipts while preserving custom rule
  {
    const { box, v103Inst, v110, customRule } = await prepareInterruptedBox(
      t,
      'quota-win-crash-postpub-uninstall-',
      'post-publish',
    );
    await assertInterruptedStatus(box, v110);

    const uninst = await runSetup(v110.dir, 'uninstall', box.env);
    assert.equal(uninst.code, 0, uninst.stderr || uninst.stdout);
    assert.equal(uninst.data?.exitCode, 0);
    assert.equal(uninst.data?.status?.state, 'absent');
    assert.equal(uninst.data?.summary?.skipped, 0);

    for (const rel of [
      'journal.json',
      'current.json',
      'launch.py',
      join('versions', v103Inst.digest),
      join('versions', v110.digest),
      join('receipts', `${v103Inst.digest}.json`),
      join('receipts', `${v110.digest}.json`),
    ]) {
      assert.equal(await exists(join(box.base, rel)), false, `${rel} must be removed`);
    }
    assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);

    const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
    const afterStatus = await installer.status();
    assert.equal(afterStatus.state, 'absent');
    assert.equal(afterStatus.installed, false);
  }

  // Sandbox 3: symlinked journal.json over a published install reports damaged/UNSAFE_PATH
  {
    const box = await makeSandbox(t, 'quota-win-journal-symlink-');
    const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });
    await installFromStaged(box, v110);
    const decoyJournal = join(box.root, 'decoy-journal.json');
    await writeJson(decoyJournal, { fake: true });
    await symlink(decoyJournal, join(box.base, 'journal.json'));

    const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
    const st = await installer.status();
    assert.equal(st.state, 'damaged');
    assert.equal(st.installed, false);
    assert.equal(st.reason, 'UNSAFE_PATH');
  }
});

test('Failing skill_deploy during setup.py install rolls back atomically on upgrade (v1.0.3 -> v1.1.0)', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-skill-rollback-upg-');
  const v103Staged = await stageV103Payload(join(box.root, 'payload-v103'));
  const v103Inst = await installFromStaged(box, v103Staged);
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });
  const customRule = Buffer.from('# Custom rule preserved when skill_deploy fails\n', 'utf8');
  await writePrivate(box.active, customRule);

  const decoyDir = join(box.root, 'decoy-skills');
  const skillsLink = join(box.home, '.gemini', 'config', 'skills');
  await mkdirPrivate(decoyDir);
  await mkdirPrivate(dirname(skillsLink));
  await symlink(decoyDir, skillsLink);

  const res = await runSetup(v110.dir, 'install', box.env);
  assert.equal(res.code, 1, res.stderr || res.stdout);
  assert.equal(res.data?.exitCode, 1);
  assert.equal(res.data?.reason, 'UNSAFE_PATH');

  assert.equal(JSON.parse(await readFile(join(box.base, 'current.json'), 'utf8')).digest, v103Inst.digest);
  assert.equal(Buffer.compare(await readFile(join(box.base, 'launch.py')), v103Inst.launchBytes), 0);
  assert.equal(await exists(join(box.base, 'versions', v110.digest)), false);
  assert.equal(await exists(join(box.base, 'receipts', `${v110.digest}.json`)), false);
  assert.equal(await exists(join(box.base, 'journal.json')), false);
  assert.equal(Buffer.compare(await readFile(box.active), customRule), 0);
  assert.deepEqual(await readdir(decoyDir), []);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'ready');
  assert.equal(jsStatus.installed, true);
  assert.equal(jsStatus.version, '1.0.3');

  const pyStatus = await runSetup(v110.dir, 'status', box.env);
  assert.equal(pyStatus.code, 0, pyStatus.stderr);
  assert.equal(pyStatus.data?.state, 'ready');
  assert.equal(pyStatus.data?.installed, true);
});

test('Failing skill_deploy during fresh setup.py install rolls back atomically including newly created rule', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-skill-rollback-fresh-');
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });

  const decoyDir = join(box.root, 'decoy-skills');
  const skillsLink = join(box.home, '.gemini', 'config', 'skills');
  await mkdirPrivate(decoyDir);
  await mkdirPrivate(dirname(skillsLink));
  await symlink(decoyDir, skillsLink);
  assert.equal(await exists(box.active), false);

  const res = await runSetup(v110.dir, 'install', box.env);
  assert.equal(res.code, 1, res.stderr || res.stdout);
  assert.equal(res.data?.exitCode, 1);
  assert.equal(res.data?.reason, 'UNSAFE_PATH');

  for (const targetPath of [
    join(box.base, 'current.json'),
    join(box.base, 'launch.py'),
    join(box.base, 'versions', v110.digest),
    join(box.base, 'receipts', `${v110.digest}.json`),
    join(box.base, 'journal.json'),
    box.active,
  ]) {
    assert.equal(await exists(targetPath), false, `${targetPath} must be absent after fresh rollback`);
  }
  assert.deepEqual(await readdir(decoyDir), []);

  const installer = createWindowsInstaller({ platform: box.platform, expectedArch: 'x64' });
  const jsStatus = await installer.status();
  assert.equal(jsStatus.state, 'absent');
  assert.equal(jsStatus.installed, false);

  const pyStatus = await runSetup(v110.dir, 'status', box.env);
  assert.equal(pyStatus.code, 0, pyStatus.stderr);
  assert.equal(pyStatus.data?.state, 'absent');
  assert.equal(pyStatus.data?.installed, false);
});

// ---------------------------------------------------------------------------
// 7. Direct Python-side setup.py install payload validation
// ---------------------------------------------------------------------------

test('setup.py install directly rejects 23-file v1.0.3 incoming payload when allow_legacy is false', { skip: IS_WINDOWS }, async t => {
  const box = await makeSandbox(t, 'quota-win-py-reject-v103-');
  const realSetupBytes = await readFile(join(WIN_SRC_DIR, 'setup.py'));
  const v103Payload = await stageV103Payload(join(box.root, 'payload-v103'), {
    overrides: { 'setup.py': realSetupBytes },
  });
  assert.equal(v103Payload.manifest.files.length, 23);
  assert.equal(
    verifyWindowsManifest(v103Payload.dir, v103Payload.manifest, {
      expectedDigest: v103Payload.digest,
      expectedArch: 'x64',
      allowLegacy: true,
    }).ok,
    true,
  );
  await assertDirectInstallRejected(box, v103Payload.dir);
});

test('setup.py install directly rejects 33-file incomplete incoming payloads', { skip: IS_WINDOWS }, async t => {
  for (const omitted of ['SKILL.md', 'skill_deploy.py', 'anthropic_adapter.py', 'cline_profiles.py', 'claude_bridge.py', 'gemini_bridge.py', 'native_profiles.py']) {
    const box = await makeSandbox(t, `quota-win-py-reject-33-${omitted}-`);
    const fileNames = WINDOWS_ALLOWLIST.filter(name => name !== omitted);
    assert.equal(fileNames.length, 33);
    const incomplete = await stageCustomPayload(join(box.root, `payload-no-${omitted}`), fileNames);
    await assertDirectInstallRejected(box, incomplete.dir);
  }
});

test('setup.py install directly rejects tampered 34-file v1.1+ payload', { skip: IS_WINDOWS }, async t => {
  for (const target of ['orch.py', 'SKILL.md']) {
    const box = await makeSandbox(t, `quota-win-py-reject-tamper-${target}-`);
    const tampered = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });
    const mutated = Buffer.from(await readFile(join(tampered.dir, target)));
    mutated[0] = mutated[0] === 0x23 ? 0x20 : 0x23;
    await writeFile(join(tampered.dir, target), mutated);
    await assertDirectInstallRejected(box, tampered.dir);
  }
});

test('verifyWindowsManifest preserves exact errors and return shape across decomposed validation stages', async t => {
  const box = await makeSandbox(t, 'quota-win-verify-helpers-');
  const v110 = await stageV110Payload(join(box.root, 'payload-v110'), { version: '1.1.0' });

  const invalidObj = verifyWindowsManifest(v110.dir, null);
  assert.deepEqual(invalidObj, { ok: false, errors: ['Invalid manifest'], digest: null, files: [] });

  const badMeta = verifyWindowsManifest(v110.dir, { ...v110.manifest, extraField: true });
  assert.deepEqual(badMeta, { ok: false, errors: ['Invalid manifest metadata'], digest: null, files: [] });

  const badArch = verifyWindowsManifest(v110.dir, v110.manifest, { expectedArch: 'arm64' });
  assert.equal(badArch.ok, false);
  assert.ok(badArch.errors.includes('Unexpected manifest architecture'));
  assert.equal(badArch.digest, v110.manifest.digest);
  assert.equal(badArch.files.length, WINDOWS_ALLOWLIST.length);

  const badDigest = verifyWindowsManifest(v110.dir, { ...v110.manifest, digest: '0'.repeat(64) });
  assert.equal(badDigest.ok, false);
  assert.ok(badDigest.errors.includes('Manifest digest mismatch'));
  assert.ok(badDigest.errors.includes('On-disk manifest content mismatch'));

  const unsortedEntries = [...v110.manifest.files];
  [unsortedEntries[0], unsortedEntries[1]] = [unsortedEntries[1], unsortedEntries[0]];
  const unsorted = verifyWindowsManifest(v110.dir, { ...v110.manifest, files: unsortedEntries });
  assert.equal(unsorted.ok, false);
  assert.ok(unsorted.errors.some(e => e.startsWith('Unexpected, duplicate or unsorted manifest path:')));

  const badEntryMeta = v110.manifest.files.map((f, i) => (i === 0 ? { ...f, sha256: 'not-a-hash' } : f));
  const invalidEntry = verifyWindowsManifest(v110.dir, { ...v110.manifest, files: badEntryMeta });
  assert.equal(invalidEntry.ok, false);
  assert.ok(invalidEntry.errors.some(e => e.startsWith('Invalid manifest file metadata:')));

  const missingDir = verifyWindowsManifest(join(box.root, 'no-such-dir'), v110.manifest);
  assert.equal(missingDir.ok, false);
  assert.ok(missingDir.errors.includes('Cannot read payload directory or manifest.json'));

  const noManifestDir = join(box.root, 'payload-no-manifest');
  await cp(v110.dir, noManifestDir, { recursive: true });
  await rm(join(noManifestDir, 'manifest.json'));
  const missingManifest = verifyWindowsManifest(noManifestDir, v110.manifest, { expectedDigest: v110.digest });
  assert.equal(missingManifest.ok, false);
  assert.ok(missingManifest.errors.includes('Missing manifest.json'));
});
