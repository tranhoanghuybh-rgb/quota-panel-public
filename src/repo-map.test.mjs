import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkPublicHygiene } from '../scripts/check-public-hygiene.mjs';
import {
  SKIP_DIRS,
  buildRepoMap,
  extractSymbols,
  formatRepoMap,
  parseArgs,
} from '../worker-orchestrator/bin/repo_map.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_WRAPPER = resolve(REPO_ROOT, 'worker-orchestrator/bin/repo-map');
const BIN_MJS = resolve(REPO_ROOT, 'worker-orchestrator/bin/repo_map.mjs');
const WIN_PY = resolve(REPO_ROOT, 'worker-orchestrator/windows/repo_map.py');
const WIN_LAUNCH = resolve(REPO_ROOT, 'worker-orchestrator/windows/launch.py');

function makeTempFixture() {
  return realpathSync(mkdtempSync(join(tmpdir(), 'repo-map-test-')));
}

function findPythonSync() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (res.status === 0) return cmd;
  }
  throw new Error('Python 3 executable not found');
}

const PYTHON = findPythonSync();

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function runCli(cmd, args, cwd = REPO_ROOT, env = process.env) {
  return spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
}

function buildRichFixture(root) {
  writeTree(root, {
    'Dự án thử nghiệm/tệp mẫu.mjs': [
      'export function greet(name) {',
      '  return `Xin chào ${name}`;',
      '}',
      'export default async function* streamItems() {}',
      'export const VERSION = 1;',
      'const internal = 2;',
      'export { internal as publicAlias, greet };',
      '',
    ].join('\n'),
    'Thư mục khoảng trắng/mô đun.py': [
      'def public_fn(x):',
      '    def nested_fn():',
      '        return x',
      '    return nested_fn()',
      '',
      'async def fetch_items():',
      '    return []',
      '',
      'class WorkerPool:',
      '    def method(self):',
      '        pass',
      '',
      'def _private_helper():',
      '    pass',
      '',
    ].join('\n'),
    'lang/service.go': [
      'package lang',
      'func Run() {}',
      'func (s *Server) Handle(req int) {}',
      'func unexported() {}',
      'type Config struct{}',
      'type hidden struct{}',
      'const MaxRetries = 3',
      'var DefaultPort = 8080',
      '',
    ].join('\n'),
    'lang/lib.rs': [
      'pub fn start() {}',
      'pub(crate) async unsafe fn exec_raw() {}',
      'pub struct Engine {}',
      'pub enum Mode { Fast }',
      'pub trait Runner {}',
      'pub type JobId = u64;',
      'pub const LIMIT: usize = 10;',
      'pub static COUNTER: i32 = 0;',
      'pub mod utils;',
      'fn private_fn() {}',
      '',
    ].join('\n'),
    'lang/types.ts': [
      'export interface JobSpec { id: string }',
      'export type JobStatus = "ok" | "err";',
      'export enum Priority { High, Low }',
      'export class Scheduler {}',
      'export let activeCount = 0;',
      'export var legacyFlag = false;',
      'export { default as Widget, JobSpec as SpecAlias } from "./w.ts";',
      '',
    ].join('\r\n'),
    'assets/blob.bin': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]),
    'assets/empty.txt': '',
    'README.md': '# Demo\nLine 2\n',
  });

  // Populate all 12 noise directories to verify skipping
  for (const noise of SKIP_DIRS) {
    writeTree(root, { [`${noise}/ignored.mjs`]: 'export const IGNORED = true;\n' });
  }
}

test('extractSymbols handles JS/TS, Python, Go, Rust, deduplication, and 20-symbol cap', () => {
  const jsSrc = [
    'export function alpha() {}',
    'export async function* beta() {}',
    'export default class Gamma {}',
    'export const delta = 1;',
    'export let epsilon = 2;',
    'export var zeta = 3;',
    'export interface Eta {}',
    'export type Theta = number;',
    'export enum Iota { A }',
    'export { alpha, localOne as kappa, bad-ident, valid_two as $dollar };',
  ].join('\n');
  assert.deepEqual(extractSymbols(jsSrc, 'src/demo.ts'), [
    'alpha', 'beta', 'Gamma', 'delta', 'epsilon', 'zeta', 'Eta', 'Theta', 'Iota', 'kappa', '$dollar',
  ]);

  const manyExports = Array.from({ length: 25 }, (_, i) => `export const sym${i} = ${i};`).join('\n');
  const capped = extractSymbols(manyExports, 'many.mjs');
  assert.equal(capped.length, 20);
  assert.equal(capped[0], 'sym0');
  assert.equal(capped[19], 'sym19');

  const pySrc = 'def pub():\n    def inner(): pass\nasync def run(): pass\nclass Api: pass\ndef _priv(): pass\n';
  assert.deepEqual(extractSymbols(pySrc, 'mod.py'), ['pub', 'run', 'Api']);

  const goSrc = 'func Exported() {}\nfunc (s *S) Serve() {}\nfunc priv() {}\ntype Conf struct{}\nconst Max = 1\nvar Ver = 2\n';
  assert.deepEqual(extractSymbols(goSrc, 'main.go'), ['Exported', 'Serve', 'Conf', 'Max', 'Ver']);

  const rsSrc = 'pub fn go() {}\npub(super) async unsafe fn raw() {}\npub struct A;\npub mod sub;\nfn hide() {}\n';
  assert.deepEqual(extractSymbols(rsSrc, 'lib.rs'), ['go', 'raw', 'A', 'sub']);

  assert.deepEqual(extractSymbols('export const X = 1;', 'notes.txt'), []);
});

test('buildRepoMap handles Unicode/spaced paths, noise skipping, binary/large files, and symlinks', () => {
  const root = makeTempFixture();
  try {
    buildRichFixture(root);
    writeTree(root, {
      'assets/oversized.mjs': `export const HUGE = true;\n${'a'.repeat(512 * 1024)}`,
      'assets/nul-4095.mjs': Buffer.concat([Buffer.alloc(4095, 0x20), Buffer.from([0x00]), Buffer.from('\nexport const NOPE = 1;\n')]),
      'assets/nul-4096.mjs': Buffer.concat([Buffer.from('export const OK = 1;\n'), Buffer.alloc(4096, 0x20), Buffer.from([0x00])]),
    });
    try {
      symlinkSync(join(root, 'README.md'), join(root, 'link-readme.md'));
      symlinkSync(root, join(root, 'loop-dir'));
    } catch {
      // Symlink creation may require elevated privileges on some environments
    }

    const map = buildRepoMap(root);
    assert.equal(map.root, resolve(root));
    assert.equal(map.truncated, false);

    const byPath = new Map(map.files.map(f => [f.path, f]));
    assert.equal(byPath.has('Dự án thử nghiệm/tệp mẫu.mjs'), true);
    assert.equal(byPath.has('Thư mục khoảng trắng/mô đun.py'), true);
    assert.deepEqual(byPath.get('Dự án thử nghiệm/tệp mẫu.mjs'), {
      path: 'Dự án thử nghiệm/tệp mẫu.mjs',
      lines: 7,
      symbols: ['greet', 'streamItems', 'VERSION', 'publicAlias'],
    });
    assert.deepEqual(byPath.get('Thư mục khoảng trắng/mô đun.py'), {
      path: 'Thư mục khoảng trắng/mô đun.py',
      lines: 14,
      symbols: ['public_fn', 'fetch_items', 'WorkerPool'],
    });
    assert.deepEqual(byPath.get('lang/service.go').symbols, ['Run', 'Handle', 'Config', 'MaxRetries', 'DefaultPort']);
    assert.deepEqual(byPath.get('lang/lib.rs').symbols, ['start', 'exec_raw', 'Engine', 'Mode', 'Runner', 'JobId', 'LIMIT', 'COUNTER', 'utils']);
    assert.deepEqual(byPath.get('lang/types.ts'), {
      path: 'lang/types.ts',
      lines: 7,
      symbols: ['JobSpec', 'JobStatus', 'Priority', 'Scheduler', 'activeCount', 'legacyFlag', 'Widget', 'SpecAlias'],
    });
    assert.deepEqual(byPath.get('assets/blob.bin'), { path: 'assets/blob.bin', lines: 0, symbols: [] });
    assert.deepEqual(byPath.get('assets/empty.txt'), { path: 'assets/empty.txt', lines: 0, symbols: [] });
    assert.deepEqual(byPath.get('assets/oversized.mjs'), { path: 'assets/oversized.mjs', lines: 0, symbols: [] });
    assert.deepEqual(byPath.get('assets/nul-4095.mjs'), { path: 'assets/nul-4095.mjs', lines: 0, symbols: [] });
    assert.deepEqual(byPath.get('assets/nul-4096.mjs'), { path: 'assets/nul-4096.mjs', lines: 2, symbols: ['OK'] });
    assert.equal(byPath.has('link-readme.md'), false);
    assert.equal(byPath.has('loop-dir'), false);

    for (const noise of SKIP_DIRS) {
      assert.equal(byPath.has(`${noise}/ignored.mjs`), false, `Noise dir ${noise} must be skipped`);
    }
    for (const f of map.files) {
      assert.equal(f.path.includes('\\'), false, `Path must use POSIX forward slashes: ${f.path}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('maxDepth and maxFiles truncation semantics and compact formatting', () => {
  const root = makeTempFixture();
  try {
    writeTree(root, {
      'root.mjs': 'export const R = 0;\n',
      'd1/one.mjs': 'export const D1 = 1;\n',
      'd1/d2/two.mjs': 'export const D2 = 2;\n',
      'd1/d2/d3/three.mjs': 'export const D3 = 3;\n',
    });

    const depth0 = buildRepoMap(root, { maxDepth: 0 });
    assert.deepEqual(depth0.files.map(f => f.path), ['root.mjs']);
    assert.equal(depth0.truncated, false);

    const depth1 = buildRepoMap(root, { maxDepth: 1 });
    assert.deepEqual(depth1.files.map(f => f.path), ['d1/one.mjs', 'root.mjs']);
    assert.equal(depth1.truncated, false);

    const exactCap = buildRepoMap(root, { maxDepth: 4, maxFiles: 4 });
    assert.equal(exactCap.fileCount, 4);
    assert.equal(exactCap.truncated, false);

    const truncated = buildRepoMap(root, { maxDepth: 4, maxFiles: 2 });
    assert.equal(truncated.fileCount, 2);
    assert.equal(truncated.truncated, true);
    const text = formatRepoMap(truncated);
    assert.ok(
      text.startsWith(`# repo-map: ${basename(root)} (2 files, 2 lines, truncated at 2)\n`),
      `Unexpected truncated header:\n${text}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseArgs handles defaults, inline/separate flags, -- separator, and rejects invalid args', () => {
  assert.deepEqual(parseArgs([]), { dir: '.', maxDepth: 4, maxFiles: 200, json: false, help: false });
  assert.deepEqual(parseArgs(['my dir', '--max-depth=0', '--max-files', '15', '--json']), {
    dir: 'my dir', maxDepth: 0, maxFiles: 15, json: true, help: false,
  });
  assert.deepEqual(parseArgs(['--max-depth', '2', '--', '-dash-dir']), {
    dir: '-dash-dir', maxDepth: 2, maxFiles: 200, json: false, help: false,
  });
  assert.equal(parseArgs(['-h']).help, true);
  assert.equal(parseArgs(['--help']).help, true);

  for (const bad of [
    ['--unknown'],
    ['dirA', 'dirB'],
    ['--max-depth', '-1'],
    ['--max-depth=abc'],
    ['--max-depth'],
    ['--max-files', '0'],
    ['--max-files=1.5'],
    ['--max-files='],
  ]) {
    assert.throws(() => parseArgs(bad), err => err.exitCode === 2, `Expected exitCode 2 for ${JSON.stringify(bad)}`);
  }
});

test('CLI parity: repo-map wrapper, repo_map.mjs, and windows/repo_map.py emit identical JSON and text', () => {
  const base = makeTempFixture();
  const root = join(base, 'Dự án có khoảng trắng');
  const dashDir = join(base, '-dash dir');
  try {
    mkdirSync(root, { recursive: true });
    buildRichFixture(root);
    writeTree(dashDir, { 'entry.mjs': 'export const DASH = 1;\n' });

    const asciiPyEnv = { ...process.env, PYTHONIOENCODING: 'ascii' };
    for (const extraArgs of [
      ['--json'],
      [],
      ['--max-depth=1', '--max-files=3', '--json'],
      ['--max-depth', '1', '--max-files', '3'],
    ]) {
      const mjsRes = runCli(process.execPath, [BIN_MJS, root, ...extraArgs]);
      const pyRes = runCli(PYTHON, ['-B', WIN_PY, root, ...extraArgs], REPO_ROOT, asciiPyEnv);

      assert.equal(mjsRes.status, 0, `repo_map.mjs failed: ${mjsRes.stderr}`);
      assert.equal(pyRes.status, 0, `repo_map.py failed: ${pyRes.stderr}`);
      assert.equal(pyRes.stdout, mjsRes.stdout, `py vs mjs mismatch for ${extraArgs.join(' ')}`);

      if (process.platform !== 'win32') {
        const wrapRes = runCli(BIN_WRAPPER, [root, ...extraArgs]);
        assert.equal(wrapRes.status, 0, `wrapper failed: ${wrapRes.stderr}`);
        assert.equal(wrapRes.stdout, mjsRes.stdout, `wrapper vs mjs mismatch for ${extraArgs.join(' ')}`);
      }

      if (extraArgs.includes('--json')) {
        const parsed = JSON.parse(pyRes.stdout);
        assert.equal(parsed.root, resolve(root));
        assert.ok(parsed.files.some(f => f.path === 'Dự án thử nghiệm/tệp mẫu.mjs'));
      } else {
        assert.match(pyRes.stdout, /^# repo-map: Dự án có khoảng trắng \(/);
      }
    }

    // Default dir (.) via cwd and `--` separator for dash-prefixed dir
    const cwdMjs = runCli(process.execPath, [BIN_MJS, '--json'], root);
    const cwdPy = runCli(PYTHON, ['-B', WIN_PY, '--json'], root, asciiPyEnv);
    assert.equal(cwdMjs.status, 0);
    assert.equal(cwdPy.status, 0);
    assert.equal(cwdPy.stdout, cwdMjs.stdout);

    const dashMjs = runCli(process.execPath, [BIN_MJS, '--json', '--', '-dash dir'], base);
    const dashPy = runCli(PYTHON, ['-B', WIN_PY, '--json', '--', '-dash dir'], base);
    assert.equal(dashMjs.status, 0);
    assert.equal(dashPy.status, 0);
    assert.equal(dashPy.stdout, dashMjs.stdout);
    if (process.platform !== 'win32') {
      const dashWrap = runCli(BIN_WRAPPER, ['--json', '--', '-dash dir'], base);
      assert.equal(dashWrap.status, 0);
      assert.equal(dashWrap.stdout, dashMjs.stdout);
    }

    // Verify Python module exports required public API symbols
    const pyApi = runCli(PYTHON, [
      '-B', '-c',
      `import sys; sys.path.insert(0, ${JSON.stringify(dirname(WIN_PY))}); import repo_map; `
      + 'assert all(hasattr(repo_map, k) for k in ("SKIP_DIRS","extract_symbols","build_repo_map","format_repo_map","parse_args","main"))',
    ]);
    assert.equal(pyApi.status, 0, `Python API check failed: ${pyApi.stderr}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('CLI error handling and --help exit codes match across JS and Python', () => {
  const root = makeTempFixture();
  try {
    const missing = join(root, 'does-not-exist');
    const filePath = join(root, 'plain.txt');
    writeFileSync(filePath, 'hello\n');

    const runners = [
      ...(process.platform === 'win32' ? [] : [['wrapper', BIN_WRAPPER, []]]),
      ['mjs', process.execPath, [BIN_MJS]],
      ['py', PYTHON, ['-B', WIN_PY]],
    ];

    for (const [label, cmd, base] of runners) {
      const helpRes = runCli(cmd, [...base, '--help']);
      assert.equal(helpRes.status, 0, `${label} --help should exit 0`);
      assert.match(helpRes.stdout, /Usage: repo-map/);

      const badFlag = runCli(cmd, [...base, '--no-such-flag']);
      assert.equal(badFlag.status, 2, `${label} invalid flag should exit 2`);
      assert.ok(badFlag.stderr.trim().length > 0);

      const badNum = runCli(cmd, [...base, '--max-files=0']);
      assert.equal(badNum.status, 2, `${label} invalid --max-files should exit 2`);

      const extraPos = runCli(cmd, [...base, root, root]);
      assert.equal(extraPos.status, 2, `${label} extra positional arg should exit 2`);

      const notFound = runCli(cmd, [...base, missing]);
      assert.equal(notFound.status, 1, `${label} nonexistent dir should exit 1`);
      assert.ok(notFound.stderr.trim().length > 0);

      const notDir = runCli(cmd, [...base, filePath]);
      assert.equal(notDir.status, 1, `${label} file target should exit 1`);
      assert.ok(notDir.stderr.trim().length > 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Blocker 1: python -I -B windows/launch.py repo-map matches bin/repo-map and windows/repo_map.py', () => {
  const base = makeTempFixture();
  const root = join(base, 'Dự án launch parity');
  try {
    mkdirSync(root, { recursive: true });
    buildRichFixture(root);

    for (const extraArgs of [[], ['--json'], ['--max-depth=1', '--max-files=3', '--json']]) {
      const launchRes = runCli(PYTHON, ['-I', '-B', WIN_LAUNCH, 'repo-map', ...extraArgs, root]);
      const pyRes = runCli(PYTHON, ['-B', WIN_PY, ...extraArgs, root]);
      assert.equal(launchRes.status, 0, `launch.py repo-map failed: ${launchRes.stderr}`);
      assert.equal(pyRes.status, 0, `repo_map.py failed: ${pyRes.stderr}`);
      assert.equal(launchRes.stdout, pyRes.stdout, `launch.py vs repo_map.py mismatch for ${extraArgs.join(' ')}`);

      if (process.platform !== 'win32') {
        const wrapRes = runCli(BIN_WRAPPER, [...extraArgs, root]);
        assert.equal(wrapRes.status, 0, `bin/repo-map failed: ${wrapRes.stderr}`);
        assert.equal(launchRes.stdout, wrapRes.stdout, `launch.py vs bin/repo-map mismatch for ${extraArgs.join(' ')}`);
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('windows/repo_map.py _is_link_or_reparse detects NTFS junctions and reparse points and skips them cleanly', () => {
  const root = makeTempFixture();
  try {
    writeTree(root, {
      'ok.mjs': 'export const OK = 1;\n',
      'junc-attr/secret.mjs': 'export const LEAK_ATTR = 1;\n',
      'junc-fn/secret.mjs': 'export const LEAK_FN = 1;\n',
    });

    const script = [
      'import os, sys, types',
      'from contextlib import contextmanager',
      'sys.path.insert(0, sys.argv[1])',
      'import repo_map',
      'root = sys.argv[2]',
      'ok_file = os.path.join(root, "ok.mjs")',
      'j_attr = os.path.join(root, "junc-attr")',
      'j_fn = os.path.join(root, "junc-fn")',
      '# 1. Direct path checks via mocked os.lstat (st_file_attributes=0x400) and os.path.isjunction',
      'orig_os = repo_map.os',
      'class FakeStat:',
      '    def __init__(self, attrs): self.st_file_attributes = attrs',
      'class FakeEntry:',
      '    def __init__(self, real_entry, *, attrs=0, junction=False):',
      '        self._e = real_entry',
      '        self.name = real_entry.name',
      '        self.path = real_entry.path',
      '        self._attrs = attrs',
      '        self._junction = junction',
      '    def is_symlink(self): return False',
      '    def is_junction(self): return self._junction',
      '    def is_dir(self, follow_symlinks=False): return self._e.is_dir(follow_symlinks=follow_symlinks)',
      '    def is_file(self, follow_symlinks=False): return self._e.is_file(follow_symlinks=follow_symlinks)',
      '    def stat(self, follow_symlinks=False): return FakeStat(self._attrs)',
      'fake_path = types.SimpleNamespace(',
      '    **{k: getattr(os.path, k) for k in dir(os.path)},',
      ')',
      'fake_path.islink = lambda p: False',
      'fake_path.isjunction = lambda p: os.path.basename(p) == "junc-fn"',
      'def fake_lstat(p):',
      '    if os.path.basename(p) == "junc-attr":',
      '        return FakeStat(0x400)',
      '    if os.path.basename(p) == "junc-fn":',
      '        return FakeStat(0)',
      '    return FakeStat(0x20)',
      '@contextmanager',
      'def fake_scandir(d):',
      '    with os.scandir(d) as it:',
      '        wrapped = []',
      '        for e in it:',
      '            if e.name == "junc-attr":',
      '                wrapped.append(FakeEntry(e, attrs=0x400, junction=False))',
      '            elif e.name == "junc-fn":',
      '                wrapped.append(FakeEntry(e, attrs=0, junction=True))',
      '            else:',
      '                wrapped.append(FakeEntry(e, attrs=0x20, junction=False))',
      '        yield wrapped',
      'proxy_os = types.SimpleNamespace(**{k: getattr(os, k) for k in dir(os)})',
      'proxy_os.path = fake_path',
      'proxy_os.lstat = fake_lstat',
      'proxy_os.DirEntry = FakeEntry',
      'proxy_os.scandir = fake_scandir',
      'try:',
      '    repo_map.os = proxy_os',
      '    # Path-mode checks',
      '    assert repo_map._is_link_or_reparse(j_attr) is True',
      '    assert repo_map._is_link_or_reparse(j_fn) is True',
      '    assert repo_map._is_link_or_reparse(ok_file) is False',
      '    # DirEntry-mode checks + full build_repo_map skip verification',
      '    with proxy_os.scandir(root) as entries:',
      '        by_name = {e.name: e for e in entries}',
      '    assert repo_map._is_link_or_reparse(by_name["junc-attr"]) is True',
      '    assert repo_map._is_link_or_reparse(by_name["junc-fn"]) is True',
      '    assert repo_map._is_link_or_reparse(by_name["ok.mjs"]) is False',
      '    # Restore real lstat for _inspect_file size check while keeping reparse detection on scandir',
      '    proxy_os.lstat = os.lstat',
      '    result = repo_map.build_repo_map(root)',
      '    paths = [f["path"] for f in result["files"]]',
      '    assert paths == ["ok.mjs"], paths',
      'finally:',
      '    repo_map.os = orig_os',
      'print("OK")',
    ].join('\n');

    const res = runCli(PYTHON, ['-B', '-c', script, dirname(WIN_PY), root]);
    assert.equal(res.status, 0, `NTFS junction test failed: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('repo-map owned files pass public hygiene scan', () => {
  const files = [
    'worker-orchestrator/bin/repo_map.mjs',
    'worker-orchestrator/bin/repo-map',
    'worker-orchestrator/windows/repo_map.py',
    'src/repo-map.test.mjs',
  ].map(rel => ({ path: `virtual/${rel}`, content: readFileSync(resolve(REPO_ROOT, rel), 'utf8') }));

  const scan = checkPublicHygiene({ rootDir: REPO_ROOT, files });
  assert.equal(scan.ok, true, `Public hygiene violations:\n${scan.errors.join('\n')}`);
});
