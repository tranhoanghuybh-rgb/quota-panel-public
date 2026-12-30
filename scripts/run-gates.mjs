import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function collectTestFiles(rootDir, dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectTestFiles(rootDir, full, out);
    else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      out.push(relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
}

const WIN32_SKIP_LOCKED_TESTS = new Set([
  'src/pools.test.mjs',
  'src/priority.test.mjs',
  'src/installer.test.mjs',
]);

export function listTestFiles(rootDir) {
  const srcDir = resolve(rootDir, 'src');
  if (!existsSync(srcDir)) return [];
  const files = [];
  collectTestFiles(rootDir, srcDir, files);
  return files.sort();
}

export function selectTestFiles(rootDir, platform = process.platform) {
  const all = listTestFiles(rootDir);
  if (platform !== 'win32') return { files: all, skipped: [] };
  const skipped = all.filter(file => WIN32_SKIP_LOCKED_TESTS.has(file));
  const files = all.filter(file => !WIN32_SKIP_LOCKED_TESTS.has(file));
  return { files, skipped };
}

function resolveBuildCommand(rootDir) {
  const pkgPath = resolve(rootDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const buildScript = pkg?.scripts?.build;
      if (typeof buildScript === 'string' && buildScript.startsWith('node ')) {
        const args = buildScript.slice(5).trim().split(/\s+/).filter(Boolean);
        return { cmd: process.execPath, args };
      }
    } catch {
      // Fall through to default build script
    }
  }
  return { cmd: process.execPath, args: ['src/build.mjs'] };
}

export function buildSteps(mode, rootDir, platform = process.platform) {
  const node = process.execPath;
  const { files: testFiles, skipped: skippedTests } = selectTestFiles(rootDir, platform);
  const tests = {
    name: 'tests',
    cmd: node,
    args: ['--test', ...testFiles],
    note: skippedTests.length > 0
      ? `[gate:tests] win32: skipping ${skippedTests.length} POSIX-only locked baseline tests (${skippedTests.join(', ')})`
      : null,
  };
  const build = { name: 'build', ...resolveBuildCommand(rootDir) };
  const baseline = { name: 'baseline', cmd: node, args: ['scripts/check-baseline.mjs'] };
  const hygieneStaged = { name: 'hygiene (staged)', cmd: node, args: ['scripts/check-public-hygiene.mjs', '--staged'] };
  const hygieneAll = { name: 'hygiene', cmd: node, args: ['scripts/check-public-hygiene.mjs'] };
  const i18n = { name: 'i18n-parity', cmd: node, args: ['scripts/check-i18n-parity.mjs'] };
  const fileSize = { name: 'file-size', cmd: node, args: ['scripts/check-file-size.mjs'] };
  const specLinks = { name: 'spec-links', cmd: node, args: ['scripts/check-spec-links.mjs'] };
  const sync = { name: 'sync', cmd: node, args: ['scripts/check-sync.mjs'] };

  if (mode === 'pre-commit') {
    return [hygieneStaged, i18n, fileSize, specLinks];
  }
  if (mode === 'pre-push') {
    return [baseline, sync, tests, build, hygieneAll];
  }
  if (mode === 'all') {
    return [baseline, hygieneAll, i18n, fileSize, specLinks, sync, tests, build];
  }
  throw new Error(`Unknown gate mode: ${mode}`);
}

export function runGates(mode = 'all', opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const silent = Boolean(opts.silent);
  const platform = opts.platform || process.platform;
  const steps = buildSteps(mode, rootDir, platform);
  const results = [];

  for (const step of steps) {
    if (!silent) {
      console.log(`\n==> [gate:${step.name}]`);
      if (step.note) console.log(step.note);
    }
    const proc = spawnSync(step.cmd, step.args, {
      cwd: rootDir,
      stdio: silent ? 'pipe' : 'inherit',
      env: process.env,
    });
    const ok = proc.status === 0 && !proc.error;
    results.push({
      name: step.name,
      ok,
      status: proc.status ?? 1,
      error: proc.error ? proc.error.message : null,
    });
  }

  const ok = results.every(r => r.ok);
  if (!silent) {
    console.log('\n--- Quality Gate Summary ---');
    for (const r of results) {
      console.log(`  [${r.ok ? 'PASS' : 'FAIL'}] ${r.name}`);
    }
  }
  return { ok, mode, results };
}

function parseMode(argv) {
  if (argv.includes('--pre-commit')) return 'pre-commit';
  if (argv.includes('--pre-push')) return 'pre-push';
  return 'all';
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const mode = parseMode(process.argv.slice(2));
  const summary = runGates(mode, { rootDir: process.cwd() });
  process.exit(summary.ok ? 0 : 1);
}
