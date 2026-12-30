import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkBaseline } from '../scripts/check-baseline.mjs';
import { validateCommitMessage } from '../scripts/check-commit-message.mjs';
import { checkFileSize } from '../scripts/check-file-size.mjs';
import { checkI18nParity } from '../scripts/check-i18n-parity.mjs';
import { checkPublicHygiene } from '../scripts/check-public-hygiene.mjs';
import { checkSpecLinks } from '../scripts/check-spec-links.mjs';
import { checkSync } from '../scripts/check-sync.mjs';
import { installHooks } from '../scripts/install-hooks.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `quota-gates-${prefix}-`));
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function initTempGit(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'CI Test'], { cwd: dir, stdio: 'pipe' });
}

test('checkBaseline passes when hashes match and fails on alteration or missing file', () => {
  const dir = makeTempDir('baseline');
  try {
    const content = 'import test from "node:test";\n';
    writeRel(dir, 'src/a.test.mjs', content);
    writeRel(dir, 'docs/specs/baseline-v1.0.3.json', JSON.stringify({
      version: '1.0.3',
      baseCommit: 'abc123',
      testCount: 1,
      files: { 'src/a.test.mjs': sha256(content) },
    }));

    assert.equal(checkBaseline(dir).ok, true);

    writeRel(dir, 'src/a.test.mjs', `${content}// tampered\n`);
    const altered = checkBaseline(dir);
    assert.equal(altered.ok, false);
    assert.match(altered.errors[0], /Altered baseline test file/);

    rmSync(join(dir, 'src/a.test.mjs'));
    const missing = checkBaseline(dir);
    assert.equal(missing.ok, false);
    assert.match(missing.errors[0], /Missing baseline test file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkPublicHygiene blocks secrets, personal paths, personal traces, and staged dist/', () => {
  const dir = makeTempDir('hygiene');
  try {
    initTempGit(dir);
    writeRel(dir, 'src/clean.mjs', 'export const home = "/home/user/app";\nexport const win = "C:\\\\Users\\\\Test User\\\\cfg";\n');
    execFileSync('git', ['add', 'src/clean.mjs'], { cwd: dir, stdio: 'pipe' });

    const cleanStaged = checkPublicHygiene({ rootDir: dir, staged: true });
    assert.equal(cleanStaged.ok, true, cleanStaged.errors.join('\n'));

    const fakeSecret = ['sk', 'ant', 'A'.repeat(24)].join('-');
    const fakeGh = `${'gh'}p_${'9'.repeat(24)}`;
    const fakeGcp = `${'AI'}za${'B'.repeat(24)}`;
    const fakeKey = `${'-----'}BEGIN RSA PRIVATE KEY${'-----'}`;
    const fakeHome = `/${'ho'}me/realperson/project`;
    const fakeWin = `C:\\${'Us'}ers\\RealPerson\\secrets`;
    const fakePort = `${'127.0.0.1'}:4174`;
    const fakeDonor = `${'_don'}ors/ref`;
    const fakeRef = `${'Lead'}Hunter`;
    const fakeUser = `${'tran'}huy`;

    const badSamples = [
      ['secret-anthropic', `const k = "${fakeSecret}";\n`, /anthropic-key/],
      ['secret-gh', `const g = "${fakeGh}";\n`, /github-token/],
      ['secret-gcp', `const a = "${fakeGcp}";\n`, /google-api-key/],
      ['secret-pem', `${fakeKey}\n`, /private-key/],
      ['posix-home', `const p = "${fakeHome}";\n`, /hardcoded personal path/],
      ['win-home', `const w = "${fakeWin}";\n`, /hardcoded Windows user path/],
      ['local-port', `const u = "http://${fakePort}";\n`, /personal-local-port/],
      ['donor-dir', `const d = "${fakeDonor}";\n`, /personal-donor-dir/],
      ['project-ref', `const r = "${fakeRef}";\n`, /personal-project-ref/],
      ['personal-user', `const u = "${fakeUser}";\n`, /personal-user/],
    ];

    for (const [label, content, pattern] of badSamples) {
      const res = checkPublicHygiene({ rootDir: dir, files: [{ path: `src/${label}.mjs`, content }] });
      assert.equal(res.ok, false, `Expected failure for ${label}`);
      assert.match(res.errors.join('\n'), pattern, `Expected pattern for ${label}`);
    }

    writeRel(dir, 'dist/extension.cjs', 'module.exports = {};\n');
    execFileSync('git', ['add', '-f', 'dist/extension.cjs'], { cwd: dir, stdio: 'pipe' });
    const distRes = checkPublicHygiene({ rootDir: dir, staged: true });
    assert.equal(distRes.ok, false);
    assert.match(distRes.errors.join('\n'), /dist\/extension\.cjs/);

    // Tracked mode must ALSO fail when dist/* is git-tracked
    execFileSync('git', ['commit', '-m', 'chore(test): track dist [NO-SPEC-CHANGE]'], { cwd: dir, stdio: 'pipe' });
    const trackedDist = checkPublicHygiene({ rootDir: dir, staged: false });
    assert.equal(trackedDist.ok, false);
    assert.match(trackedDist.errors.join('\n'), /Tracked file under dist\/.*dist\/extension\.cjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkPublicHygiene catches expanded home paths, docs/specs leaks, and OpenRouter/GitHub secrets', () => {
  const dir = makeTempDir('hygiene-strict');
  try {
    const fakeOr = `${'sk'}-or-v1-${'A'.repeat(24)}`;
    const fakePat = `${'github'}_pat_${'B'.repeat(24)}`;
    const fakeGhs = `${'gh'}s_${'C'.repeat(24)}`;
    const fakeGhr = `${'gh'}r_${'D'.repeat(24)}`;
    const homeTok = `${'ho'}me`;
    const usersTok = `${'Us'}ers`;

    const badCases = [
      ['docs/specs/note.md', `path: /${homeTok}/realperson/repo\n`, /hardcoded personal path/],
      ['src/env.mjs', `const e = "HOME=/${homeTok}/realperson/.config";\n`, /hardcoded personal path/],
      ['src/uri.mjs', `const u = "file:///${homeTok}/realperson/file.mjs";\n`, /hardcoded personal path/],
      ['src/win-fwd.mjs', `const w = "C:/${usersTok}/RealPerson/app";\n`, /hardcoded Windows user path/],
      ['src/win-uri.mjs', `const w = "file:///C:/${usersTok}/RealPerson/app";\n`, /hardcoded Windows user path/],
      ['src/mac.mjs', `const m = "/${usersTok}/realperson/Documents";\n`, /hardcoded macOS user path/],
      ['src/mac-uri.mjs', `const m = "file:///${usersTok}/realperson/app";\n`, /hardcoded macOS user path/],
      ['src/or.mjs', `const k = "${fakeOr}";\n`, /openrouter-key/],
      ['src/pat.mjs', `const k = "${fakePat}";\n`, /github-pat/],
      ['src/ghs.mjs', `const k = "${fakeGhs}";\n`, /github-token/],
      ['src/ghr.mjs', `const k = "${fakeGhr}";\n`, /github-token/],
    ];

    for (const [rel, content, pattern] of badCases) {
      const res = checkPublicHygiene({ rootDir: dir, files: [{ path: rel, content }] });
      assert.equal(res.ok, false, `Expected failure for ${rel}`);
      assert.match(res.errors.join('\n'), pattern, `Expected pattern for ${rel}`);
    }

    // Lowercase REST route /users/profile must not false-positive
    const safeApi = checkPublicHygiene({
      rootDir: dir,
      files: [{ path: 'src/api.mjs', content: 'const url = "https://api.example.com/users/profile";\n' }],
    });
    assert.equal(safeApi.ok, true, safeApi.errors.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkPublicHygiene honors non-expired public-hygiene exceptions for legacy traces, rejects expired dates, and never exempts secrets', () => {
  const dir = makeTempDir('hygiene-ex');
  try {
    const legacyRel = 'worker-orchestrator/rule/worker-orchestrator.md';
    const legacyTrace = `Legacy ref: ${'127.0.0.1'}:4174 and ${'Lead'}Hunter\n`;
    const fakeSecret = ['sk', 'ant', 'Z'.repeat(24)].join('-');
    writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({
      schemaVersion: 1,
      exceptions: [{
        path: legacyRel,
        rule: 'public-hygiene',
        reason: 'Legacy v1.0.3 rule pending Phase 1 ORCH-01 cleanup',
        owner: 'maintainers',
        approved_by: 'owner',
        review_date: '2026-12-31',
      }],
    }));

    // Non-expired exception passes legacy personal-trace file
    const allowed = checkPublicHygiene({
      rootDir: dir,
      today: '2026-06-01',
      files: [{ path: legacyRel, content: legacyTrace }],
    });
    assert.equal(allowed.ok, true, allowed.errors.join('\n'));

    // Real secret is NEVER exempted even on an exempted path
    const secretBlocked = checkPublicHygiene({
      rootDir: dir,
      today: '2026-06-01',
      files: [{ path: legacyRel, content: `${legacyTrace}token=${fakeSecret}\n` }],
    });
    assert.equal(secretBlocked.ok, false);
    assert.match(secretBlocked.errors.join('\n'), /anthropic-key/);

    // Expired review_date ALWAYS fails (even if file itself is clean)
    const expired = checkPublicHygiene({
      rootDir: dir,
      today: '2027-01-01',
      files: [{ path: legacyRel, content: 'clean content\n' }],
    });
    assert.equal(expired.ok, false);
    assert.match(expired.errors.join('\n'), /Expired hygiene exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkI18nParity passes when absent, passes on match, and fails on missing keys or placeholder drift', async () => {
  const dir = makeTempDir('i18n');
  try {
    const empty = await checkI18nParity(dir);
    assert.equal(empty.ok, true);
    assert.ok(empty.info.length > 0);

    writeRel(dir, 'src/i18n/vi.mjs', 'export default { greet: "Chào {user}, còn {count} lượt" };\n');
    const half = await checkI18nParity(dir);
    assert.equal(half.ok, false);
    assert.match(half.errors[0], /Incomplete i18n module pair/);

    writeRel(dir, 'src/i18n/en.mjs', 'export default { greet: "{count} left for {user}" };\n');
    writeRel(dir, 'package.nls.json', JSON.stringify({ title: 'Quota Panel' }));
    writeRel(dir, 'package.nls.vi.json', JSON.stringify({ title: 'Quota tài khoản' }));
    const okRes = await checkI18nParity(dir);
    assert.equal(okRes.ok, true, okRes.errors.join('\n'));

    writeRel(dir, 'src/i18n/en.mjs', 'export default { greet: "Hello {name}", extra: "Extra" };\n');
    const mismatch = await checkI18nParity(dir);
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.errors.join('\n'), /Missing key "extra"/);
    assert.match(mismatch.errors.join('\n'), /Placeholder mismatch/);

    writeRel(dir, 'src/i18n/en.mjs', 'export default { greet: "{count} left for {user}" };\n');
    writeRel(dir, 'package.nls.vi.json', JSON.stringify({}));
    const nlsMismatch = await checkI18nParity(dir);
    assert.equal(nlsMismatch.ok, false);
    assert.match(nlsMismatch.errors.join('\n'), /Missing key "title"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkFileSize enforces 300-LOC limit, legacy ratchet, function length, circular imports, and exceptions', () => {
  const dir = makeTempDir('filesize');
  try {
    writeRel(dir, 'docs/specs/loc-baseline.json', JSON.stringify({
      softLimit: 200,
      hardLimit: 300,
      functionSoftLimit: 40,
      functionHardLimit: 80,
      files: { 'src/legacy.mjs': 350 },
    }));
    writeRel(dir, 'src/legacy.mjs', 'const x = 1;\n'.repeat(350));
    writeRel(dir, 'src/small.mjs', 'export function ok() {\n  return 1;\n}\n');
    assert.equal(checkFileSize(dir, { today: '2026-06-01' }).ok, true);

    // 301-LOC new file fails
    writeRel(dir, 'src/too-big.mjs', 'const a = 1;\n'.repeat(301));
    const over300 = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(over300.ok, false);
    assert.match(over300.errors.join('\n'), /301 LOC/);

    // Non-expired exception allows it
    writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({
      schemaVersion: 1,
      exceptions: [{
        path: 'src/too-big.mjs',
        rule: 'file-size',
        reason: 'temporary migration',
        owner: 'team',
        approved_by: 'lead',
        review_date: '2026-12-31',
      }],
    }));
    assert.equal(checkFileSize(dir, { today: '2026-06-01' }).ok, true);

    // Expired exception ALWAYS fails
    const expired = checkFileSize(dir, { today: '2027-01-01' });
    assert.equal(expired.ok, false);
    assert.match(expired.errors.join('\n'), /Expired exception/);

    // Clean up exception & big file; test legacy ratchet violation
    rmSync(join(dir, 'src/too-big.mjs'));
    writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({ schemaVersion: 1, exceptions: [] }));
    writeRel(dir, 'src/legacy.mjs', 'const x = 1;\n'.repeat(351));
    const ratchet = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(ratchet.ok, false);
    assert.match(ratchet.errors.join('\n'), /ratchet violation/);

    // Restore legacy; test >80-line function block
    writeRel(dir, 'src/legacy.mjs', 'const x = 1;\n'.repeat(350));
    writeRel(dir, 'src/long-fn.mjs', `export function huge() {\n${'  const n = 1;\n'.repeat(82)}}\n`);
    const longFn = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(longFn.ok, false);
    assert.match(longFn.errors.join('\n'), /Function "huge"/);
    rmSync(join(dir, 'src/long-fn.mjs'));

    // Circular import block
    writeRel(dir, 'src/cyc-a.mjs', 'import { b } from "./cyc-b.mjs";\nexport const a = b;\n');
    writeRel(dir, 'src/cyc-b.mjs', 'import { a } from "./cyc-a.mjs";\nexport const b = a;\n');
    const cycle = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(cycle.ok, false);
    assert.match(cycle.errors.join('\n'), /Circular ESM import/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkFileSize catches destructured-param 85-line fns, malformed exceptions, max-file-lines, and >300-LOC .sh', () => {
  const dir = makeTempDir('filesize-strict');
  try {
    writeRel(dir, 'docs/specs/loc-baseline.json', JSON.stringify({
      softLimit: 200,
      hardLimit: 300,
      functionSoftLimit: 40,
      functionHardLimit: 80,
      files: {},
    }));

    // 85-line function with destructured/default {} param AND braces inside strings/comments
    const bodyLines = '  const s = "} { ) ("; // }\n'.repeat(83);
    writeRel(dir, 'src/destruct.mjs', `export function hugeParams({ a = 1, b = { nested: true } } = {}) {\n${bodyLines}}\n`);
    const destructRes = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(destructRes.ok, false);
    assert.match(destructRes.errors.join('\n'), /Function "hugeParams" in src\/destruct\.mjs:1 is 85 lines/);

    // Arrow function with destructured/default {} param also caught
    writeRel(dir, 'src/destruct.mjs', `export const hugeArrow = async ({ a = {} } = {}) => {\n${bodyLines}};\n`);
    const arrowRes = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(arrowRes.ok, false);
    assert.match(arrowRes.errors.join('\n'), /Function "hugeArrow" in src\/destruct\.mjs:1 is 85 lines/);

    // rule: "max-lines-per-function" with normalized ./ path exempts function length
    writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({
      schemaVersion: 1,
      exceptions: [{
        path: './src\\destruct.mjs',
        rule: 'max-lines-per-function',
        reason: 'temporary refactor window',
        owner: 'team',
        approved_by: 'lead',
        review_date: '2026-12-31',
      }],
    }));
    assert.equal(checkFileSize(dir, { today: '2026-06-01' }).ok, true);
    rmSync(join(dir, 'src/destruct.mjs'));

    // "review_date": "never", invalid calendar date "2026-02-30", and missing metadata all fail
    for (const badEx of [
      { path: 'src/a.mjs', rule: 'max-file-lines', reason: 'r', owner: 'o', approved_by: 'a', review_date: 'never' },
      { path: 'src/a.mjs', rule: 'max-file-lines', reason: 'r', owner: 'o', approved_by: 'a', review_date: '2026-02-30' },
      { path: 'src/a.mjs', rule: 'max-file-lines', reason: '', owner: 'o', approved_by: 'a', review_date: '2026-12-31' },
      { path: 'src/a.mjs', rule: 'max-file-lines', reason: 'r', owner: '', approved_by: 'a', review_date: '2026-12-31' },
    ]) {
      writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({ schemaVersion: 1, exceptions: [badEx] }));
      const badRes = checkFileSize(dir, { today: '2026-06-01' });
      assert.equal(badRes.ok, false, `Expected failure for ${JSON.stringify(badEx)}`);
      assert.match(badRes.errors.join('\n'), /Malformed exception/);
    }

    // 305-LOC .sh file is scanned and fails, then accepted via rule: "max-file-lines"
    writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({ schemaVersion: 1, exceptions: [] }));
    writeRel(dir, 'scripts/big.sh', '#!/bin/sh\n' + 'echo ok\n'.repeat(304));
    const shFail = checkFileSize(dir, { today: '2026-06-01' });
    assert.equal(shFail.ok, false);
    assert.match(shFail.errors.join('\n'), /scripts\/big\.sh has 305 LOC/);

    writeRel(dir, 'docs/specs/exceptions.json', JSON.stringify({
      schemaVersion: 1,
      exceptions: [{
        path: './scripts/big.sh',
        rule: 'max-file-lines',
        reason: 'verified shell script exception',
        owner: 'team',
        approved_by: 'lead',
        review_date: '2026-12-31',
      }],
    }));
    assert.equal(checkFileSize(dir, { today: '2026-06-01' }).ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSpecLinks validates requirements graph, duplicate IDs, cycles, acceptance, and file paths', () => {
  const dir = makeTempDir('spec');
  try {
    writeRel(dir, 'src/app.mjs', 'export const ok = true;\n');
    writeRel(dir, 'src/app.test.mjs', 'export {};\n');
    const baseSpec = {
      version: '1.0',
      cores: ['GOV'],
      requirements: [{
        id: 'GOV-01',
        parent: 'GOV',
        phase: 0,
        title: 'Spec',
        status: 'approved',
        acceptance: [{ id: 'GOV-01-AC01', rule: 'Must exist' }],
        code_paths: ['src/app.mjs'],
        planned_code_paths: ['src/future.mjs'],
        test_paths: ['src/app.test.mjs'],
        planned_test_paths: ['src/future.test.mjs'],
      }],
    };
    writeRel(dir, 'docs/specs/requirements.json', JSON.stringify(baseSpec));
    assert.equal(checkSpecLinks(dir).ok, true);

    // Duplicate ID + missing path
    const broken = structuredClone(baseSpec);
    broken.requirements.push({ ...structuredClone(baseSpec.requirements[0]) });
    broken.requirements[0].code_paths.push('src/does-not-exist.mjs');
    writeRel(dir, 'docs/specs/requirements.json', JSON.stringify(broken));
    const dupRes = checkSpecLinks(dir);
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.errors.join('\n'), /Duplicate ID/);
    assert.match(dupRes.errors.join('\n'), /missing path in "code_paths"/);

    // Parent cycle + empty acceptance
    writeRel(dir, 'docs/specs/requirements.json', JSON.stringify({
      version: '1.0',
      cores: ['GOV'],
      requirements: [
        { id: 'R1', parent: 'R2', phase: 0, title: 'A', status: 'draft', acceptance: [] },
        { id: 'R2', parent: 'R1', phase: 0, title: 'B', status: 'draft', acceptance: [{ id: 'A1', rule: 'r' }] },
      ],
    }));
    const cycRes = checkSpecLinks(dir);
    assert.equal(cycRes.ok, false);
    assert.match(cycRes.errors.join('\n'), /Parent cycle/);
    assert.match(cycRes.errors.join('\n'), /acceptance list must be non-empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateCommitMessage accepts valid conventional tags & bypasses and rejects invalid formats', () => {
  const ids = new Set(['GOV-01', 'GOV-03', 'SEC-01', 'Phase-0']);
  assert.equal(validateCommitMessage('feat(gates): add quality gates [GOV-03]', ids).ok, true);
  assert.equal(validateCommitMessage('fix(hygiene): tighten check [GOV-01, SEC-01]', ids).ok, true);
  assert.equal(validateCommitMessage('chore(deps): bump lockfile [NO-SPEC-CHANGE]', ids).ok, true);
  assert.equal(validateCommitMessage("Merge branch 'feat/v1.1-upgrade'", ids).ok, true);
  assert.equal(validateCommitMessage('Revert "feat(gates): add quality gates [GOV-03]"', ids).ok, true);

  assert.equal(validateCommitMessage('', ids).ok, false);
  assert.equal(validateCommitMessage('feat(gates): missing bracket tag', ids).ok, false);
  assert.equal(validateCommitMessage('invalid(gates): bad type [GOV-01]', ids).ok, false);
  assert.equal(validateCommitMessage('feat(gates): unknown id [FAKE-99]', ids).ok, false);
  assert.equal(validateCommitMessage('feat(gates): empty tag []', ids).ok, false);
});

test('checkSync passes when pairs and manifests match and fails on byte drift or hash mismatch', () => {
  const dir = makeTempDir('sync');
  try {
    const binContent = '#!/bin/sh\necho ok\n';
    const instContent = '#!/bin/sh\necho install\n';
    const pyContent = 'print("win")\n';
    writeRel(dir, 'worker-orchestrator/bin/tool', binContent);
    writeRel(dir, 'resources/worker-orchestrator/bin/tool', binContent);
    writeRel(dir, 'resources/worker-orchestrator/install.sh', instContent);
    writeRel(dir, 'resources/worker-orchestrator/manifest.json', JSON.stringify({ sha256: sha256(instContent) }));
    writeRel(dir, 'resources/worker-orchestrator/windows/mod.py', pyContent);
    writeRel(dir, 'resources/worker-orchestrator/windows/manifest.json', JSON.stringify({
      files: [{ path: 'mod.py', size: Buffer.byteLength(pyContent), sha256: sha256(pyContent) }],
    }));
    writeRel(dir, 'worker-orchestrator/install.sh', instContent);
    writeRel(dir, 'docs/specs/payload-map.json', JSON.stringify({
      version: 1,
      pairs: [{ source: 'worker-orchestrator/bin/tool', target: 'resources/worker-orchestrator/bin/tool' }],
      generated: [{
        source: 'worker-orchestrator/install.sh',
        target: 'resources/worker-orchestrator/install.sh',
        manifest: 'resources/worker-orchestrator/manifest.json',
      }],
      manifests: [
        'resources/worker-orchestrator/manifest.json',
        'resources/worker-orchestrator/windows/manifest.json',
      ],
    }));

    assert.equal(checkSync(dir).ok, true);

    // Pair drift
    writeRel(dir, 'resources/worker-orchestrator/bin/tool', '#!/bin/sh\necho drifted\n');
    const drifted = checkSync(dir);
    assert.equal(drifted.ok, false);
    assert.match(drifted.errors.join('\n'), /Sync drift detected/);

    // Restore pair, tamper manifest target
    writeRel(dir, 'resources/worker-orchestrator/bin/tool', binContent);
    writeRel(dir, 'resources/worker-orchestrator/windows/mod.py', 'print("tampered")\n');
    const badHash = checkSync(dir);
    assert.equal(badHash.ok, false);
    assert.match(badHash.errors.join('\n'), /SHA-256 mismatch/);

    // Restore mod.py, remove generated source -> fails
    writeRel(dir, 'resources/worker-orchestrator/windows/mod.py', pyContent);
    rmSync(join(dir, 'worker-orchestrator/install.sh'));
    const missingGenSrc = checkSync(dir);
    assert.equal(missingGenSrc.ok, false);
    assert.match(missingGenSrc.errors.join('\n'), /Missing generated source file/);

    // Restore generated source, tamper generated target without listing manifest in manifests[] -> fails SHA-256
    writeRel(dir, 'worker-orchestrator/install.sh', instContent);
    writeRel(dir, 'resources/worker-orchestrator/install.sh', '#!/bin/sh\necho tampered\n');
    writeRel(dir, 'docs/specs/payload-map.json', JSON.stringify({
      version: 1,
      pairs: [],
      generated: [{
        source: 'worker-orchestrator/install.sh',
        target: 'resources/worker-orchestrator/install.sh',
        manifest: 'resources/worker-orchestrator/manifest.json',
      }],
      manifests: [],
    }));
    const badGenHash = checkSync(dir);
    assert.equal(badGenHash.ok, false);
    assert.match(badGenHash.errors.join('\n'), /SHA-256 mismatch/);

    // Remove generated target -> fails
    rmSync(join(dir, 'resources/worker-orchestrator/install.sh'));
    const missingGenDst = checkSync(dir);
    assert.equal(missingGenDst.ok, false);
    assert.match(missingGenDst.errors.join('\n'), /Missing generated target file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.githooks scripts have valid POSIX sh syntax, LF endings, and installHooks configures git', () => {
  const hooks = ['pre-commit', 'commit-msg', 'pre-push'];
  for (const hook of hooks) {
    const full = join(REPO_ROOT, '.githooks', hook);
    const text = readFileSync(full, 'utf8');
    assert.ok(text.startsWith('#!/bin/sh\n'), `${hook} must start with #!/bin/sh`);
    assert.equal(text.includes('\r\n'), false, `${hook} must use LF line endings`);
    if (process.platform !== 'win32') {
      execFileSync('sh', ['-n', full], { stdio: 'pipe' });
      assert.ok((statSync(full).mode & 0o111) !== 0, `${hook} must be executable on POSIX`);
    }
  }

  const dir = makeTempDir('hooks');
  try {
    initTempGit(dir);
    for (const hook of hooks) writeRel(dir, `.githooks/${hook}`, '#!/bin/sh\nset -eu\n');
    const res = installHooks(dir);
    assert.equal(res.ok, true);
    const hooksPath = execFileSync('git', ['config', '--get', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' }).trim();
    assert.equal(hooksPath, '.githooks');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
