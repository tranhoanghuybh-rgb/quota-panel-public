import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep, win32 } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { writeFileAtomic } from './atomic-write.mjs';
import {
  CORE_VERSION_KEY,
  WELCOME_SHOWN_KEY,
  createAutoInstaller,
} from './auto-install.mjs';
import { withFileLock } from './file-lock.mjs';
import { createBridgeInstaller } from './installer.mjs';
import {
  assertNoSymlinkAncestors,
  assertNotProtectedPath,
  normalizePathKey,
  writeExclusiveBackup,
} from './path-guard.mjs';
import { augmentPosixPath } from './platform-paths.mjs';
import { createPlatform } from './platform.mjs';
import {
  applyRuleUpgrade,
  formatBackupStamp,
  planRuleUpgrade,
  readManagedReceipt,
  readRegularTextSafe,
  sha256Text,
} from './rule-upgrade.mjs';
import {
  cleanupPlaybookSkill,
  deployPlaybookSkill,
} from './skill-deploy.mjs';
import {
  WINDOWS_ALLOWLIST,
  buildWindowsManifest,
} from './windows-payload.mjs';

const execFileAsync = promisify(execFile);
const IS_WINDOWS = process.platform === 'win32';
const ONE_MIB = 1024 * 1024;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WINDOWS_SRC_DIR = join(REPO_ROOT, 'worker-orchestrator', 'windows');
const INSTALL_SH_PATH = join(REPO_ROOT, 'worker-orchestrator', 'install.sh');
const UNINSTALL_SH_PATH = join(REPO_ROOT, 'worker-orchestrator', 'uninstall.sh');

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeRuleFixture(t, prefix = 'orch-rule-test-') {
  const dir = await makeTempDir(t, prefix);
  const rulesDir = join(dir, 'rules');
  const stateDir = join(dir, 'state');
  const locksDir = join(dir, 'locks');
  return {
    dir,
    rulesDir,
    stateDir,
    locksDir,
    activePath: join(rulesDir, 'worker-orchestrator.md'),
    disabledPath: join(rulesDir, 'worker-orchestrator.md.bak'),
    receiptPath: join(stateDir, 'rule-receipt.json'),
    lockPath: join(locksDir, 'rule-upgrade.lock'),
  };
}

function makeMemoryStateStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    map,
    writes,
    async get(key) {
      return map.get(key);
    },
    async update(key, value) {
      writes.push({ key, value });
      map.set(key, value);
    },
  };
}

function makeSteppingClock(start = 1_000, step = 25) {
  let current = start;
  return () => {
    const value = current;
    current += step;
    return value;
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function writeShellScript(path, body) {
  const text = `#!/bin/sh\nset -eu\n${body}\n`;
  await writeFile(path, text, { mode: 0o755 });
  return createHash('sha256').update(text).digest('hex');
}

async function writeManifest(path, sha256) {
  await writeFile(path, JSON.stringify({ sha256 }));
}

async function makeBridgeIntegrationFixture(t, confirm = async () => true) {
  const temp = await makeTempDir(t, 'orch-auto-install-e2e-');
  const extensionPath = join(temp, 'extension');
  const home = join(temp, 'home');
  const packageDir = join(extensionPath, 'resources', 'worker-orchestrator');
  const bridgePath = join(home, '.local', 'bin', 'worker-bridge');
  const installerPath = join(packageDir, 'install.sh');
  const manifestPath = join(packageDir, 'manifest.json');
  await mkdir(packageDir, { recursive: true });
  await mkdir(dirname(bridgePath), { recursive: true });
  const installer = createBridgeInstaller({ extensionPath, home, confirm });
  return {
    temp,
    extensionPath,
    home,
    packageDir,
    bridgePath,
    installerPath,
    manifestPath,
    installer,
  };
}

// ============================================================================
// Part A — src/rule-upgrade.mjs (ORCH-03-AC01, ORCH-03-AC02)
// ============================================================================

describe('Part A: rule-upgrade.mjs', () => {
  describe('formatBackupStamp', () => {
    test('zero-pads month, day, hour, and minute in local time', () => {
      assert.equal(formatBackupStamp(new Date(2026, 0, 5, 4, 7)), '20260105-0407');
      assert.equal(formatBackupStamp(new Date(2026, 4, 3, 9, 5)), '20260503-0905');
      assert.equal(formatBackupStamp(new Date(2026, 11, 29, 23, 59)), '20261229-2359');
      assert.equal(formatBackupStamp(new Date(2026, 0, 1, 0, 0)), '20260101-0000');
    });

    test('accepts timestamp numbers, defaults to current time, and rejects invalid dates', () => {
      const localDate = new Date(2026, 4, 3, 9, 5);
      const originalTime = localDate.getTime();
      assert.equal(formatBackupStamp(originalTime), '20260503-0905');
      assert.equal(localDate.getTime(), originalTime);
      assert.match(formatBackupStamp(), /^\d{8}-\d{4}$/);

      for (const invalid of [
        new Date('invalid'),
        'not-a-date',
        null,
        true,
        false,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        {},
      ]) {
        assert.throws(() => formatBackupStamp(invalid), RangeError);
      }
    });
  });

  describe('sha256Text', () => {
    test('computes exact UTF-8 SHA-256 hex for ASCII and Unicode/Vietnamese text', () => {
      assert.equal(
        sha256Text(''),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      assert.equal(
        sha256Text('abc'),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );

      const viText = 'Quy tắc điều phối — phiên bản 2.0 (tiếng Việt)\n';
      const expected = createHash('sha256').update(viText, 'utf8').digest('hex');
      const actual = sha256Text(viText);
      assert.equal(actual, expected);
      assert.match(actual, /^[a-f0-9]{64}$/);
    });

    test('throws TypeError for non-string inputs', () => {
      for (const bad of [null, undefined, 42, Buffer.from('abc'), {}, []]) {
        assert.throws(() => sha256Text(bad), TypeError);
      }
    });
  });

  describe('planRuleUpgrade', () => {
    const v1 = '# Rule v1.0\n';
    const v2 = '# Rule v2.0\n';
    const custom = '# Custom user rule\n';

    test('returns conflict when both activeText and disabledText are non-null (including empty strings)', () => {
      assert.deepEqual(planRuleUpgrade({ activeText: v1, disabledText: v2, bundledText: v2 }), {
        action: 'conflict',
      });
      assert.deepEqual(planRuleUpgrade({ activeText: '', disabledText: '', bundledText: v2 }), {
        action: 'conflict',
      });
      assert.deepEqual(planRuleUpgrade({ activeText: '', disabledText: v1, bundledText: v2 }), {
        action: 'conflict',
      });
      assert.deepEqual(planRuleUpgrade({ activeText: v1, disabledText: '', bundledText: v2 }), {
        action: 'conflict',
      });
    });

    test('installs fresh as disabled by default and honors installAs="active"', () => {
      assert.deepEqual(planRuleUpgrade({ bundledText: v2 }), {
        action: 'install_fresh',
        target: 'disabled',
      });
      assert.deepEqual(
        planRuleUpgrade({ activeText: null, disabledText: null, bundledText: v2 }),
        { action: 'install_fresh', target: 'disabled' },
      );
      assert.deepEqual(
        planRuleUpgrade({ activeText: null, disabledText: null, bundledText: v2, installAs: 'active' }),
        { action: 'install_fresh', target: 'active' },
      );
    });

    test('returns already_current when active or disabled text matches bundledText', () => {
      assert.deepEqual(planRuleUpgrade({ activeText: v2, disabledText: null, bundledText: v2 }), {
        action: 'already_current',
        target: 'active',
      });
      assert.deepEqual(planRuleUpgrade({ activeText: null, disabledText: v2, bundledText: v2 }), {
        action: 'already_current',
        target: 'disabled',
      });
    });

    test('returns upgrade_managed when hash matches managedHashes (case-insensitive, Array or Set)', () => {
      const v1Upper = sha256Text(v1).toUpperCase();
      const v1Lower = sha256Text(v1).toLowerCase();

      assert.deepEqual(
        planRuleUpgrade({
          activeText: v1,
          disabledText: null,
          bundledText: v2,
          managedHashes: [v1Upper],
        }),
        { action: 'upgrade_managed', target: 'active' },
      );
      assert.deepEqual(
        planRuleUpgrade({
          activeText: null,
          disabledText: v1,
          bundledText: v2,
          managedHashes: new Set([v1Upper]),
        }),
        { action: 'upgrade_managed', target: 'disabled' },
      );
      assert.deepEqual(
        planRuleUpgrade({
          activeText: v1,
          disabledText: null,
          bundledText: v2,
          managedHashes: new Set([v1Lower]),
        }),
        { action: 'upgrade_managed', target: 'active' },
      );
    });

    test('returns preserve_custom when existing rule hash is not in managedHashes', () => {
      const known = [sha256Text(v1)];
      assert.deepEqual(
        planRuleUpgrade({
          activeText: custom,
          disabledText: null,
          bundledText: v2,
          managedHashes: known,
        }),
        { action: 'preserve_custom', target: 'active' },
      );
      assert.deepEqual(
        planRuleUpgrade({
          activeText: null,
          disabledText: custom,
          bundledText: v2,
          managedHashes: known,
        }),
        { action: 'preserve_custom', target: 'disabled' },
      );
      // String passed instead of iterable collection must not match substrings
      assert.deepEqual(
        planRuleUpgrade({
          activeText: v1,
          disabledText: null,
          bundledText: v2,
          managedHashes: sha256Text(v1),
        }),
        { action: 'preserve_custom', target: 'active' },
      );
      assert.deepEqual(
        planRuleUpgrade({
          activeText: v1,
          disabledText: null,
          bundledText: v2,
          managedHashes: 'abc',
        }),
        { action: 'preserve_custom', target: 'active' },
      );
    });

    test('rejects invalid bundledText, activeText, disabledText, managedHashes, or installAs with TypeError', () => {
      assert.throws(() => planRuleUpgrade({}), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: null }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: 123 }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, installAs: 'enabled' }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, installAs: '' }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, installAs: null }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, activeText: 42 }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, disabledText: {} }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, managedHashes: 123 }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, managedHashes: {} }), TypeError);
      assert.throws(() => planRuleUpgrade({ bundledText: v2, managedHashes: true }), TypeError);
    });
  });

  describe('applyRuleUpgrade', () => {
    const v1 = '# Orchestrator Rule v1.0.3\nOriginal managed content.\n';
    const v2 = '# Orchestrator Rule v1.1.0\nUpdated managed content — tiếng Việt.\n';
    const v3 = '# Orchestrator Rule v1.2.0\nNext managed revision.\n';

    test('validates arguments before touching the filesystem', async t => {
      const fx = await makeRuleFixture(t, 'orch-validate-');
      const base = {
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
      };
      await assert.rejects(applyRuleUpgrade({ ...base, activePath: '' }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, activePath: '   ' }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, disabledPath: null }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, disabledPath: '\t\n' }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, receiptPath: '' }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, receiptPath: '  \t ' }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, lockPath: undefined }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, lockPath: '   ' }), TypeError);
      await assert.rejects(readRegularTextSafe('   '), TypeError);
      await assert.rejects(readManagedReceipt('\t\n'), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, bundledText: 123 }), TypeError);
      await assert.rejects(applyRuleUpgrade({ ...base, installAs: 'invalid' }), TypeError);
      for (const badHashes of ['abc', sha256Text(v1), 123, {}, true]) {
        await assert.rejects(applyRuleUpgrade({ ...base, knownManagedHashes: badHashes }), TypeError);
      }
      for (const badNow of [
        new Date('invalid'),
        null,
        true,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ]) {
        await assert.rejects(applyRuleUpgrade({ ...base, now: badNow }), RangeError);
      }
      assert.deepEqual(await readdir(fx.dir), []);
    });

    test('rejects colliding active, disabled, receipt, and lock paths with EINVAL before touching disk', async t => {
      const buildCollisionCases = fx => {
        const activeAlias = [fx.stateDir, '..', 'rules', 'worker-orchestrator.md'].join(sep);
        const disabledAlias = [fx.locksDir, '..', 'rules', 'worker-orchestrator.md.bak'].join(sep);
        const receiptAlias = [fx.rulesDir, '..', 'state', 'rule-receipt.json'].join(sep);
        const base = {
          activePath: fx.activePath,
          disabledPath: fx.disabledPath,
          receiptPath: fx.receiptPath,
          lockPath: fx.lockPath,
          bundledText: v2,
          knownManagedHashes: [sha256Text(v1)],
          now: new Date(2026, 4, 3, 9, 5),
        };
        return [
          ['active === disabled', { ...base, disabledPath: fx.activePath }],
          ['active === receipt', { ...base, receiptPath: fx.activePath }],
          ['disabled === receipt', { ...base, receiptPath: fx.disabledPath }],
          ['lock === active', { ...base, lockPath: fx.activePath }],
          ['lock === disabled', { ...base, lockPath: fx.disabledPath }],
          ['lock === receipt', { ...base, lockPath: fx.receiptPath }],
          ['active === disabled via ..', { ...base, disabledPath: activeAlias }],
          ['active === receipt via ..', { ...base, receiptPath: activeAlias }],
          ['disabled === receipt via ..', { ...base, receiptPath: disabledAlias }],
          ['lock === active via ..', { ...base, lockPath: activeAlias }],
          ['lock === disabled via ..', { ...base, lockPath: disabledAlias }],
          ['lock === receipt via ..', { ...base, lockPath: receiptAlias }],
        ];
      };

      // 1. Empty directory: rejects all 12 collisions without creating any directory or lock file
      {
        const fx = await makeRuleFixture(t, 'orch-collision-empty-');
        for (const [label, opts] of buildCollisionCases(fx)) {
          await assert.rejects(applyRuleUpgrade(opts), { code: 'EINVAL' }, label);
        }
        assert.deepEqual(await readdir(fx.dir), []);
      }

      // 2. Existing rule and receipt files: rejects all 12 collisions and leaves files untouched
      {
        const fx = await makeRuleFixture(t, 'orch-collision-existing-');
        const existingDisabled = '# Disabled existing rule\n';
        const existingReceipt = JSON.stringify({
          managedSha256: sha256Text(v1),
          updatedAt: '2026-01-01T00:00:00.000Z',
        }) + '\n';
        await mkdir(fx.rulesDir, { recursive: true });
        await mkdir(fx.stateDir, { recursive: true });
        await writeFile(fx.activePath, v1, 'utf8');
        await writeFile(fx.disabledPath, existingDisabled, 'utf8');
        await writeFile(fx.receiptPath, existingReceipt, 'utf8');

        for (const [label, opts] of buildCollisionCases(fx)) {
          await assert.rejects(applyRuleUpgrade(opts), { code: 'EINVAL' }, label);
        }

        assert.equal(await readFile(fx.activePath, 'utf8'), v1);
        assert.equal(await readFile(fx.disabledPath, 'utf8'), existingDisabled);
        assert.equal(await readFile(fx.receiptPath, 'utf8'), existingReceipt);
        assert.deepEqual((await readdir(fx.rulesDir)).sort(), [
          'worker-orchestrator.md',
          'worker-orchestrator.md.bak',
        ]);
        await assert.rejects(access(fx.locksDir), { code: 'ENOENT' });
      }
    });

    test('fresh install defaults to disabledPath, keeps activePath absent, and writes receipt', async t => {
      const fx = await makeRuleFixture(t, 'orch-fresh-disabled-');
      const fixedNow = new Date(2026, 4, 3, 9, 5);

      const res = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
        now: fixedNow,
      });

      assert.deepEqual(res, {
        status: 'installed_fresh',
        action: 'install_fresh',
        target: 'disabled',
        targetPath: fx.disabledPath,
        backupPath: null,
        receiptPath: fx.receiptPath,
        needsMergePrompt: false,
      });
      assert.equal(await readFile(fx.disabledPath, 'utf8'), v2);
      await assert.rejects(access(fx.activePath), { code: 'ENOENT' });

      const receipt = JSON.parse(await readFile(fx.receiptPath, 'utf8'));
      assert.deepEqual(receipt, {
        managedSha256: sha256Text(v2),
        updatedAt: fixedNow.toISOString(),
      });
      assert.deepEqual(await readdir(fx.rulesDir), ['worker-orchestrator.md.bak']);
      assert.deepEqual(await readdir(fx.locksDir), []);
    });

    test('fresh install with installAs="active" writes activePath and receipt', async t => {
      const fx = await makeRuleFixture(t, 'orch-fresh-active-');
      const fixedNow = new Date(2026, 4, 3, 9, 5);

      const res = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
        installAs: 'active',
        now: fixedNow,
      });

      assert.deepEqual(res, {
        status: 'installed_fresh',
        action: 'install_fresh',
        target: 'active',
        targetPath: fx.activePath,
        backupPath: null,
        receiptPath: fx.receiptPath,
        needsMergePrompt: false,
      });
      assert.equal(await readFile(fx.activePath, 'utf8'), v2);
      await assert.rejects(access(fx.disabledPath), { code: 'ENOENT' });

      const receipt = JSON.parse(await readFile(fx.receiptPath, 'utf8'));
      assert.equal(receipt.managedSha256, sha256Text(v2));
      assert.equal(receipt.updatedAt, fixedNow.toISOString());
    });

    test('upgrades managed active and disabled rules via knownManagedHashes with timestamped backup', async t => {
      for (const target of ['active', 'disabled']) {
        const fx = await makeRuleFixture(t, `orch-upgrade-${target}-`);
        const targetPath = target === 'active' ? fx.activePath : fx.disabledPath;
        const otherPath = target === 'active' ? fx.disabledPath : fx.activePath;
        await mkdir(fx.rulesDir, { recursive: true });
        await writeFile(targetPath, v1, 'utf8');

        const upgradeTime = new Date(2026, 4, 3, 9, 5);
        const expectedBackup = `${targetPath}.bak.20260503-0905`;

        const res = await applyRuleUpgrade({
          activePath: fx.activePath,
          disabledPath: fx.disabledPath,
          receiptPath: fx.receiptPath,
          lockPath: fx.lockPath,
          bundledText: v2,
          knownManagedHashes: [sha256Text(v1).toUpperCase()],
          now: upgradeTime,
        });

        assert.deepEqual(res, {
          status: 'upgraded',
          action: 'upgrade_managed',
          target,
          targetPath,
          backupPath: expectedBackup,
          receiptPath: fx.receiptPath,
          needsMergePrompt: false,
        });
        assert.equal(await readFile(expectedBackup, 'utf8'), v1);
        assert.equal(await readFile(targetPath, 'utf8'), v2);
        await assert.rejects(access(otherPath), { code: 'ENOENT' });
        assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
          managedSha256: sha256Text(v2),
          updatedAt: upgradeTime.toISOString(),
        });
      }
    });

    test('subsequent upgrade is recognized via recorded receipt hash even with empty knownManagedHashes', async t => {
      const fx = await makeRuleFixture(t, 'orch-receipt-chain-');
      await mkdir(fx.rulesDir, { recursive: true });
      await writeFile(fx.activePath, v1, 'utf8');

      const t1 = new Date(2026, 4, 3, 9, 5);
      const first = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
        knownManagedHashes: [sha256Text(v1)],
        now: t1,
      });
      assert.equal(first.status, 'upgraded');
      assert.equal(first.backupPath, `${fx.activePath}.bak.20260503-0905`);

      const t2 = new Date(2026, 11, 29, 23, 59);
      const second = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v3,
        knownManagedHashes: [],
        now: t2,
      });

      assert.deepEqual(second, {
        status: 'upgraded',
        action: 'upgrade_managed',
        target: 'active',
        targetPath: fx.activePath,
        backupPath: `${fx.activePath}.bak.20261229-2359`,
        receiptPath: fx.receiptPath,
        needsMergePrompt: false,
      });
      assert.equal(await readFile(fx.activePath, 'utf8'), v3);
      assert.equal(await readFile(first.backupPath, 'utf8'), v1);
      assert.equal(await readFile(second.backupPath, 'utf8'), v2);
      assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
        managedSha256: sha256Text(v3),
        updatedAt: t2.toISOString(),
      });
    });

    test('already_current leaves active and disabled rules untouched, creates no backup, and backfills missing receipt', async t => {
      for (const target of ['active', 'disabled']) {
        const fx = await makeRuleFixture(t, `orch-current-${target}-`);
        const targetPath = target === 'active' ? fx.activePath : fx.disabledPath;
        const expectedFile = target === 'active'
          ? 'worker-orchestrator.md'
          : 'worker-orchestrator.md.bak';
        await mkdir(fx.rulesDir, { recursive: true });
        await writeFile(targetPath, v2, 'utf8');

        const fixedNow = new Date(2026, 4, 3, 9, 5);
        const res = await applyRuleUpgrade({
          activePath: fx.activePath,
          disabledPath: fx.disabledPath,
          receiptPath: fx.receiptPath,
          lockPath: fx.lockPath,
          bundledText: v2,
          now: fixedNow,
        });

        assert.deepEqual(res, {
          status: 'already_current',
          action: 'already_current',
          target,
          targetPath,
          backupPath: null,
          receiptPath: fx.receiptPath,
          needsMergePrompt: false,
        });
        assert.equal(await readFile(targetPath, 'utf8'), v2);
        assert.deepEqual(await readdir(fx.rulesDir), [expectedFile]);
        assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
          managedSha256: sha256Text(v2),
          updatedAt: fixedNow.toISOString(),
        });

        // Re-running when receipt already matches does not rewrite receipt timestamp
        const laterNow = new Date(2026, 4, 4, 12, 30);
        const repeat = await applyRuleUpgrade({
          activePath: fx.activePath,
          disabledPath: fx.disabledPath,
          receiptPath: fx.receiptPath,
          lockPath: fx.lockPath,
          bundledText: v2,
          now: laterNow,
        });
        assert.equal(repeat.status, 'already_current');
        assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
          managedSha256: sha256Text(v2),
          updatedAt: fixedNow.toISOString(),
        });
      }
    });

    test('same-minute managed upgrades allocate collision-safe .bak.<stamp> and -1 backups without clobbering', async t => {
      const fx = await makeRuleFixture(t, 'orch-same-minute-bak-');
      await mkdir(fx.rulesDir, { recursive: true });
      await writeFile(fx.activePath, v1, 'utf8');

      const sameNow = new Date(2026, 4, 3, 9, 5);
      const first = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
        knownManagedHashes: [sha256Text(v1)],
        now: sameNow,
      });
      const second = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v3,
        knownManagedHashes: [],
        now: sameNow,
      });

      const firstExpectedBackup = `${fx.activePath}.bak.20260503-0905`;
      const secondExpectedBackup = `${fx.activePath}.bak.20260503-0905-1`;
      assert.equal(first.status, 'upgraded');
      assert.equal(first.backupPath, firstExpectedBackup);
      assert.equal(second.status, 'upgraded');
      assert.equal(second.backupPath, secondExpectedBackup);
      assert.equal(await readFile(firstExpectedBackup, 'utf8'), v1);
      assert.equal(await readFile(secondExpectedBackup, 'utf8'), v2);
      assert.equal(await readFile(fx.activePath, 'utf8'), v3);
      assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
        managedSha256: sha256Text(v3),
        updatedAt: sameNow.toISOString(),
      });
    });

    test('normalizePathKey folds case on win32/darwin and preserves case on linux', async t => {
      const dir = await makeTempDir(t, 'orch-case-key-');
      const upper = join(dir, 'Rule.md');
      const lower = join(dir, 'rule.md');
      const nestedUpper = join(dir, 'Rules', 'Worker-Orchestrator.md');
      const nestedLower = join(dir, 'rules', 'worker-orchestrator.md');

      assert.equal(normalizePathKey(upper, 'win32'), normalizePathKey(lower, 'win32'));
      assert.equal(normalizePathKey(upper, 'darwin'), normalizePathKey(lower, 'darwin'));
      assert.notEqual(normalizePathKey(upper, 'linux'), normalizePathKey(lower, 'linux'));

      assert.equal(normalizePathKey(nestedUpper, 'win32'), normalizePathKey(nestedLower, 'win32'));
      assert.equal(normalizePathKey(nestedUpper, 'darwin'), normalizePathKey(nestedLower, 'darwin'));
      assert.notEqual(normalizePathKey(nestedUpper, 'linux'), normalizePathKey(nestedLower, 'linux'));

      if (process.platform === 'win32' || process.platform === 'darwin') {
        const fx = await makeRuleFixture(t, 'orch-case-collision-');
        await assert.rejects(
          applyRuleUpgrade({
            activePath: join(fx.rulesDir, 'Rule.md'),
            disabledPath: join(fx.rulesDir, 'rule.md'),
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EINVAL' },
        );
      }
    });

    test('rejects symlinked non-protected ancestor directories with ELOOP across rule-upgrade, atomic-write, and file-lock', { skip: IS_WINDOWS }, async t => {
      const root = await makeTempDir(t, 'orch-sym-ancestor-');
      const sensitiveDir = join(root, 'outside', 'sensitive-notes');
      const sensitiveRule = join(sensitiveDir, 'worker-orchestrator.md');
      const sensitiveExtra = join(sensitiveDir, 'keep-me.txt');
      await mkdir(sensitiveDir, { recursive: true });
      await writeFile(sensitiveRule, v1, 'utf8');
      await writeFile(sensitiveExtra, 'untouched-sensitive-data\n', 'utf8');

      const geminiConfigDir = join(root, '.gemini', 'config');
      const rulesLink = join(geminiConfigDir, 'rules');
      await mkdir(geminiConfigDir, { recursive: true });
      await symlink(sensitiveDir, rulesLink, 'dir');

      const activeViaLink = join(rulesLink, 'worker-orchestrator.md');
      const disabledPath = join(root, 'state', 'rule.disabled.md');
      const receiptPath = join(root, 'state', 'rule-receipt.json');
      const lockPath = join(root, 'locks', 'rule-upgrade.lock');

      // 1. applyRuleUpgrade rejects with ELOOP and leaves sensitiveDir untouched
      await assert.rejects(
        applyRuleUpgrade({
          activePath: activeViaLink,
          disabledPath,
          receiptPath,
          lockPath,
          bundledText: v2,
          knownManagedHashes: [sha256Text(v1)],
          now: new Date(2026, 4, 3, 9, 5),
        }),
        { code: 'ELOOP' },
      );

      // 2. readRegularTextSafe rejects with ELOOP (existing and non-existent targets under symlink ancestor)
      await assert.rejects(readRegularTextSafe(activeViaLink), { code: 'ELOOP' });
      await assert.rejects(readRegularTextSafe(join(rulesLink, 'nonexistent.md')), { code: 'ELOOP' });

      // 3. writeFileAtomic rejects with ELOOP (with and without ensureDir)
      await assert.rejects(writeFileAtomic(activeViaLink, v2), { code: 'ELOOP' });
      await assert.rejects(
        writeFileAtomic(join(rulesLink, 'sub', 'new.md'), v2, { ensureDir: true }),
        { code: 'ELOOP' },
      );

      // 4. withFileLock rejects with ELOOP when lock parent is a symlink
      let lockCallbackRan = false;
      await assert.rejects(
        withFileLock(join(rulesLink, 'rule.lock'), async () => {
          lockCallbackRan = true;
        }),
        { code: 'ELOOP' },
      );
      assert.equal(lockCallbackRan, false);

      // sensitiveDir must remain completely untouched
      assert.equal(await readFile(sensitiveRule, 'utf8'), v1);
      assert.equal(await readFile(sensitiveExtra, 'utf8'), 'untouched-sensitive-data\n');
      assert.deepEqual((await readdir(sensitiveDir)).sort(), [
        'keep-me.txt',
        'worker-orchestrator.md',
      ]);
      await assert.rejects(access(receiptPath), { code: 'ENOENT' });
    });

    test('preserves customized active and disabled rules byte-for-byte without backup or receipt overwrite', async t => {
      for (const target of ['active', 'disabled']) {
        const fx = await makeRuleFixture(t, `orch-custom-${target}-`);
        const targetPath = target === 'active' ? fx.activePath : fx.disabledPath;
        const customText = `# My Custom Rule (${target})\nCustom note: giữ nguyên 100%.\r\n`;
        const priorReceipt = JSON.stringify({
          managedSha256: sha256Text(v1),
          updatedAt: '2026-01-01T00:00:00.000Z',
        }, null, 2) + '\n';

        await mkdir(fx.rulesDir, { recursive: true });
        await mkdir(fx.stateDir, { recursive: true });
        await writeFile(targetPath, customText, 'utf8');
        await writeFile(fx.receiptPath, priorReceipt, 'utf8');

        const res = await applyRuleUpgrade({
          activePath: fx.activePath,
          disabledPath: fx.disabledPath,
          receiptPath: fx.receiptPath,
          lockPath: fx.lockPath,
          bundledText: v2,
          knownManagedHashes: [sha256Text(v1)],
          now: new Date(2026, 4, 3, 9, 5),
        });

        assert.deepEqual(res, {
          status: 'preserved_custom',
          action: 'preserve_custom',
          target,
          targetPath,
          backupPath: null,
          receiptPath: fx.receiptPath,
          needsMergePrompt: true,
        });
        assert.deepEqual(await readFile(targetPath), Buffer.from(customText, 'utf8'));
        assert.equal(await readFile(fx.receiptPath, 'utf8'), priorReceipt);
        const ruleEntries = await readdir(fx.rulesDir);
        assert.equal(ruleEntries.length, 1);
      }
    });

    test('conflict state refuses overwrite, leaves both files untouched, and creates no backup', async t => {
      const fx = await makeRuleFixture(t, 'orch-conflict-');
      await mkdir(fx.rulesDir, { recursive: true });
      await writeFile(fx.activePath, v1, 'utf8');
      await writeFile(fx.disabledPath, '# Disabled copy\n', 'utf8');

      const res = await applyRuleUpgrade({
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
        knownManagedHashes: [sha256Text(v1)],
        now: new Date(2026, 4, 3, 9, 5),
      });

      assert.deepEqual(res, {
        status: 'conflict',
        action: 'conflict',
        target: null,
        targetPath: null,
        backupPath: null,
        receiptPath: fx.receiptPath,
        needsMergePrompt: false,
      });
      assert.equal(await readFile(fx.activePath, 'utf8'), v1);
      assert.equal(await readFile(fx.disabledPath, 'utf8'), '# Disabled copy\n');
      assert.deepEqual((await readdir(fx.rulesDir)).sort(), [
        'worker-orchestrator.md',
        'worker-orchestrator.md.bak',
      ]);
      await assert.rejects(access(fx.receiptPath), { code: 'ENOENT' });
    });

    test('corrupt or malformed receipt JSON safely falls back to knownManagedHashes or preserves custom', async t => {
      const malformedPayloads = [
        '{truncated json',
        '["array-not-object"]',
        '"plain-string"',
        JSON.stringify({ managedSha256: 'not-a-valid-sha256', updatedAt: 123 }),
      ];

      for (const [idx, payload] of malformedPayloads.entries()) {
        // Case 1: matches knownManagedHashes -> upgrades cleanly and repairs receipt
        const fxManaged = await makeRuleFixture(t, `orch-corrupt-managed-${idx}-`);
        await mkdir(fxManaged.rulesDir, { recursive: true });
        await mkdir(fxManaged.stateDir, { recursive: true });
        await writeFile(fxManaged.activePath, v1, 'utf8');
        await writeFile(fxManaged.receiptPath, payload, 'utf8');

        const parsedReceipt = await readManagedReceipt(fxManaged.receiptPath);
        assert.deepEqual(parsedReceipt, { exists: true, managedSha256: null, updatedAt: null });

        const upgraded = await applyRuleUpgrade({
          activePath: fxManaged.activePath,
          disabledPath: fxManaged.disabledPath,
          receiptPath: fxManaged.receiptPath,
          lockPath: fxManaged.lockPath,
          bundledText: v2,
          knownManagedHashes: [sha256Text(v1)],
          now: new Date(2026, 4, 3, 9, 5),
        });
        assert.equal(upgraded.status, 'upgraded');
        assert.equal(await readFile(fxManaged.activePath, 'utf8'), v2);
        assert.equal(
          JSON.parse(await readFile(fxManaged.receiptPath, 'utf8')).managedSha256,
          sha256Text(v2),
        );

        // Case 2: unknown rule -> preserves custom without crashing
        const fxCustom = await makeRuleFixture(t, `orch-corrupt-custom-${idx}-`);
        await mkdir(fxCustom.rulesDir, { recursive: true });
        await mkdir(fxCustom.stateDir, { recursive: true });
        await writeFile(fxCustom.activePath, v1, 'utf8');
        await writeFile(fxCustom.receiptPath, payload, 'utf8');

        const preserved = await applyRuleUpgrade({
          activePath: fxCustom.activePath,
          disabledPath: fxCustom.disabledPath,
          receiptPath: fxCustom.receiptPath,
          lockPath: fxCustom.lockPath,
          bundledText: v2,
          knownManagedHashes: [],
          now: new Date(2026, 4, 3, 9, 5),
        });
        assert.equal(preserved.status, 'preserved_custom');
        assert.equal(preserved.needsMergePrompt, true);
        assert.equal(await readFile(fxCustom.activePath, 'utf8'), v1);
      }
    });

    test('refuses symlinks with ELOOP on active, disabled, receipt, lock, and backup paths', { skip: IS_WINDOWS }, async t => {
      // 1. Live symlink on activePath
      {
        const fx = await makeRuleFixture(t, 'orch-sym-active-live-');
        await mkdir(fx.rulesDir, { recursive: true });
        const victim = join(fx.dir, 'victim.md');
        await writeFile(victim, 'untouched', 'utf8');
        await symlink(victim, fx.activePath);

        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'ELOOP' },
        );
        assert.equal(await readFile(victim, 'utf8'), 'untouched');
      }

      // 2. Dangling symlink on activePath
      {
        const fx = await makeRuleFixture(t, 'orch-sym-active-dangling-');
        await mkdir(fx.rulesDir, { recursive: true });
        await symlink(join(fx.dir, 'missing-target.md'), fx.activePath);

        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'ELOOP' },
        );
      }

      // 3. Symlink on disabledPath (live and dangling)
      for (const mode of ['live', 'dangling']) {
        const fx = await makeRuleFixture(t, `orch-sym-disabled-${mode}-`);
        await mkdir(fx.rulesDir, { recursive: true });
        const victim = join(fx.dir, `victim-disabled-${mode}.md`);
        if (mode === 'live') await writeFile(victim, 'keep-disabled', 'utf8');
        await symlink(victim, fx.disabledPath);

        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'ELOOP' },
        );
        if (mode === 'live') assert.equal(await readFile(victim, 'utf8'), 'keep-disabled');
      }

      // 4. Symlink on receiptPath (live and dangling)
      for (const mode of ['live', 'dangling']) {
        const fx = await makeRuleFixture(t, `orch-sym-receipt-${mode}-`);
        await mkdir(fx.stateDir, { recursive: true });
        const victim = join(fx.dir, `victim-receipt-${mode}.json`);
        if (mode === 'live') await writeFile(victim, '{"keep":true}', 'utf8');
        await symlink(victim, fx.receiptPath);

        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'ELOOP' },
        );
        if (mode === 'live') assert.equal(await readFile(victim, 'utf8'), '{"keep":true}');
      }

      // 5. Symlink on lockPath (live and dangling)
      for (const mode of ['live', 'dangling']) {
        const fx = await makeRuleFixture(t, `orch-sym-lock-${mode}-`);
        await mkdir(fx.locksDir, { recursive: true });
        const target = join(fx.dir, `lock-target-${mode}.txt`);
        if (mode === 'live') await writeFile(target, 'lock-victim', 'utf8');
        await symlink(target, fx.lockPath);

        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'ELOOP' },
        );
        if (mode === 'live') assert.equal(await readFile(target, 'utf8'), 'lock-victim');
      }

      // 6. Pre-existing symlink at exact backupPath (live and dangling) leaves active rule and victim untouched
      for (const mode of ['live', 'dangling']) {
        const fx = await makeRuleFixture(t, `orch-sym-backup-${mode}-`);
        await mkdir(fx.rulesDir, { recursive: true });
        await writeFile(fx.activePath, v1, 'utf8');
        const victim = join(fx.dir, `victim-backup-${mode}.txt`);
        if (mode === 'live') await writeFile(victim, 'do-not-overwrite', 'utf8');
        const fixedNow = new Date(2026, 4, 3, 9, 5);
        const backupPath = `${fx.activePath}.bak.20260503-0905`;
        await symlink(victim, backupPath);

        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
            knownManagedHashes: [sha256Text(v1)],
            now: fixedNow,
          }),
          { code: 'ELOOP' },
        );
        assert.equal(await readFile(fx.activePath, 'utf8'), v1);
        if (mode === 'live') assert.equal(await readFile(victim, 'utf8'), 'do-not-overwrite');
        await assert.rejects(access(fx.receiptPath), { code: 'ENOENT' });
      }
    });

    test('rejects directories with EISDIR and oversized files (> 1 MiB) with EFBIG', async t => {
      // Directory at activePath
      {
        const fx = await makeRuleFixture(t, 'orch-dir-active-');
        await mkdir(fx.activePath, { recursive: true });
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EISDIR' },
        );
      }

      // Directory at disabledPath
      {
        const fx = await makeRuleFixture(t, 'orch-dir-disabled-');
        await mkdir(fx.disabledPath, { recursive: true });
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EISDIR' },
        );
      }

      // Directory at receiptPath
      {
        const fx = await makeRuleFixture(t, 'orch-dir-receipt-');
        await mkdir(fx.receiptPath, { recursive: true });
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EISDIR' },
        );
      }

      // Directory at lockPath
      {
        const fx = await makeRuleFixture(t, 'orch-dir-lock-');
        await mkdir(fx.lockPath, { recursive: true });
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EISDIR' },
        );
      }

      // Oversized (> 1 MiB) at activePath, disabledPath, and receiptPath
      const oversized = Buffer.alloc(ONE_MIB + 1, 'a');
      {
        const fx = await makeRuleFixture(t, 'orch-big-active-');
        await mkdir(fx.rulesDir, { recursive: true });
        await writeFile(fx.activePath, oversized);
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EFBIG' },
        );
      }
      {
        const fx = await makeRuleFixture(t, 'orch-big-disabled-');
        await mkdir(fx.rulesDir, { recursive: true });
        await writeFile(fx.disabledPath, oversized);
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EFBIG' },
        );
      }
      {
        const fx = await makeRuleFixture(t, 'orch-big-receipt-');
        await mkdir(fx.stateDir, { recursive: true });
        await writeFile(fx.receiptPath, oversized);
        await assert.rejects(
          applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
          }),
          { code: 'EFBIG' },
        );
      }

      // Exact 1 MiB boundary is accepted by readRegularTextSafe
      {
        const fx = await makeRuleFixture(t, 'orch-exact-1mib-');
        await mkdir(fx.rulesDir, { recursive: true });
        const exact = 'x'.repeat(ONE_MIB);
        await writeFile(fx.activePath, exact, 'utf8');
        const readBack = await readRegularTextSafe(fx.activePath);
        assert.equal(readBack.length, ONE_MIB);
      }
    });

    test('concurrent applyRuleUpgrade calls sharing lockPath serialize cleanly without corruption', async t => {
      // Scenario 1: concurrent fresh installs
      {
        const fx = await makeRuleFixture(t, 'orch-concurrent-fresh-');
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, i) => applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
            now: new Date(2026, 4, 3, 9, i),
          })),
        );

        const installed = results.filter(r => r.status === 'installed_fresh');
        const current = results.filter(r => r.status === 'already_current');
        assert.equal(installed.length, 1);
        assert.equal(current.length, 5);
        assert.equal(await readFile(fx.disabledPath, 'utf8'), v2);
        const receipt = JSON.parse(await readFile(fx.receiptPath, 'utf8'));
        assert.equal(receipt.managedSha256, sha256Text(v2));
        assert.deepEqual(await readdir(fx.locksDir), []);
        assert.deepEqual(await readdir(fx.rulesDir), ['worker-orchestrator.md.bak']);
      }

      // Scenario 2: concurrent managed upgrades
      {
        const fx = await makeRuleFixture(t, 'orch-concurrent-upgrade-');
        await mkdir(fx.rulesDir, { recursive: true });
        await writeFile(fx.activePath, v1, 'utf8');

        const results = await Promise.all(
          Array.from({ length: 6 }, (_, i) => applyRuleUpgrade({
            activePath: fx.activePath,
            disabledPath: fx.disabledPath,
            receiptPath: fx.receiptPath,
            lockPath: fx.lockPath,
            bundledText: v2,
            knownManagedHashes: [sha256Text(v1)],
            now: new Date(2026, 4, 3, 10, i),
          })),
        );

        const upgraded = results.filter(r => r.status === 'upgraded');
        const current = results.filter(r => r.status === 'already_current');
        assert.equal(upgraded.length, 1);
        assert.equal(current.length, 5);
        assert.equal(await readFile(fx.activePath, 'utf8'), v2);
        assert.equal(await readFile(upgraded[0].backupPath, 'utf8'), v1);
        const receipt = JSON.parse(await readFile(fx.receiptPath, 'utf8'));
        assert.equal(receipt.managedSha256, sha256Text(v2));
        assert.deepEqual(await readdir(fx.locksDir), []);
      }
    });

    test('rejects protected user-data paths across active, disabled, receipt, and lock slots with EACCES', async t => {
      const fx = await makeRuleFixture(t, 'orch-protected-paths-');
      const seededFiles = [
        { path: join(fx.dir, 'pools.d', 'pool.json'), content: '{"pool":"primary"}\n' },
        { path: join(fx.dir, 'priority.json'), content: v1 },
        { path: join(fx.dir, 'secrets', 'token.json'), content: '{"secret":"keep-intact"}\n' },
        { path: join(fx.dir, '.codex', 'config.toml'), content: 'profile = "main"\n' },
        { path: join(fx.dir, '.codex-acc2', 'config.toml'), content: 'profile = "acc2"\n' },
        { path: join(fx.dir, '.cline', 'state.json'), content: '{"cline":true}\n' },
      ];
      for (const file of seededFiles) {
        await mkdir(dirname(file.path), { recursive: true });
        await writeFile(file.path, file.content, 'utf8');
      }

      const protectedCandidates = [
        ...seededFiles.map(file => file.path),
        join(fx.dir, 'pools.d', 'worker-orchestrator.md'),
        join(fx.dir, 'secrets', 'worker-orchestrator.md'),
        join(fx.dir, '.codex', 'worker-orchestrator.md'),
        join(fx.dir, '.codex-acc2', 'worker-orchestrator.md'),
        join(fx.dir, '.cline', 'worker-orchestrator.md'),
        join(fx.dir, 'priority.json.'),
        join(fx.dir, 'priority.json '),
        join(fx.dir, 'pools.d .', 'worker-orchestrator.md'),
        join(fx.dir, 'worker-orchestrator.md:$DATA'),
        join(fx.dir, 'priority.json:$DATA'),
        'C:\\safe\\priority.json.',
        'C:\\safe\\secrets \\worker-orchestrator.md',
        'C:\\safe\\worker-orchestrator.md:$DATA',
      ];
      const base = {
        activePath: fx.activePath,
        disabledPath: fx.disabledPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        bundledText: v2,
        knownManagedHashes: [sha256Text(v1)],
        now: new Date(2026, 4, 3, 9, 5),
      };
      const slots = ['activePath', 'disabledPath', 'receiptPath', 'lockPath'];

      for (const candidate of protectedCandidates) {
        for (const slot of slots) {
          await assert.rejects(
            applyRuleUpgrade({ ...base, [slot]: candidate }),
            { code: 'EACCES' },
            `${slot}=${candidate}`,
          );
        }
      }

      for (const file of seededFiles) {
        assert.deepEqual(await readFile(file.path), Buffer.from(file.content, 'utf8'));
      }
      assert.deepEqual(await readdir(join(fx.dir, 'pools.d')), ['pool.json']);
      assert.deepEqual(await readdir(join(fx.dir, 'secrets')), ['token.json']);
      assert.deepEqual(await readdir(join(fx.dir, '.codex')), ['config.toml']);
      assert.deepEqual(await readdir(join(fx.dir, '.codex-acc2')), ['config.toml']);
      assert.deepEqual(await readdir(join(fx.dir, '.cline')), ['state.json']);
      await assert.rejects(access(fx.rulesDir), { code: 'ENOENT' });
      await assert.rejects(access(fx.stateDir), { code: 'ENOENT' });
      await assert.rejects(access(fx.locksDir), { code: 'ENOENT' });
    });
  });
});

// ============================================================================
// Part B — src/auto-install.mjs (ORCH-03-AC01, QUOTA-03-AC02, SEC-04)
// ============================================================================

describe('Part B: auto-install.mjs', () => {
  test('validates factory configuration and exports expected state keys', () => {
    assert.equal(CORE_VERSION_KEY, 'quota-panel.coreVersion');
    assert.equal(WELCOME_SHOWN_KEY, 'quota-panel.welcomeShown');

    const validInstaller = {
      bridgeStatus: async () => ({ installed: false }),
      installBridge: async () => ({ exitCode: 0 }),
    };
    const validStore = makeMemoryStateStore();

    assert.throws(() => createAutoInstaller(), TypeError);
    assert.throws(() => createAutoInstaller({}), TypeError);
    assert.throws(
      () => createAutoInstaller({ installer: { bridgeStatus: () => {} }, stateStore: validStore, extensionVersion: '1.1.0' }),
      TypeError,
    );
    assert.throws(
      () => createAutoInstaller({ installer: { installBridge: () => {} }, stateStore: validStore, extensionVersion: '1.1.0' }),
      TypeError,
    );
    assert.throws(
      () => createAutoInstaller({ installer: validInstaller, stateStore: { get: () => {} }, extensionVersion: '1.1.0' }),
      TypeError,
    );
    assert.throws(
      () => createAutoInstaller({ installer: validInstaller, stateStore: { update: () => {} }, extensionVersion: '1.1.0' }),
      TypeError,
    );
    for (const badVersion of ['', '   ', null, undefined, 123]) {
      assert.throws(
        () => createAutoInstaller({ installer: validInstaller, stateStore: validStore, extensionVersion: badVersion }),
        TypeError,
      );
    }
    for (const badNow of [null, 123, 'now', {}]) {
      assert.throws(
        () => createAutoInstaller({
          installer: validInstaller,
          stateStore: validStore,
          extensionVersion: '1.1.0',
          now: badNow,
        }),
        TypeError,
      );
    }
  });

  test('clean first-run silent install records version + welcomeShown, then becomes up_to_date', async () => {
    let installed = false;
    let installCalls = 0;
    const installer = {
      async bridgeStatus() {
        return installed
          ? { installed: true, canInstall: true }
          : { installed: false, reason: 'missing', canInstall: true };
      },
      async installBridge() {
        installCalls += 1;
        installed = true;
        return {
          exitCode: 0,
          summary: { installed: 1, skipped: 0, backedUp: 0 },
          status: { installed: true, canInstall: true },
        };
      },
    };
    const stateStore = makeMemoryStateStore();
    const auto = createAutoInstaller({
      installer,
      stateStore,
      extensionVersion: '1.1.0',
      now: makeSteppingClock(1_000, 30),
    });

    const first = await auto.ensureInstalled();
    assert.deepEqual(first, {
      action: 'installed',
      status: { installed: true, canInstall: true },
      summary: { installed: 1, skipped: 0, backedUp: 0 },
      reason: null,
      reloadRecommended: false,
      showWelcomeToast: true,
      durationMs: 30,
    });
    assert.equal(installCalls, 1);
    assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
    assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);

    const second = await auto.ensureInstalled();
    assert.deepEqual(second, {
      action: 'up_to_date',
      status: { installed: true, canInstall: true },
      reason: null,
      reloadRecommended: false,
      showWelcomeToast: false,
      durationMs: 30,
    });
    assert.equal(installCalls, 1);
  });

  test('upgrades from earlier versions (legacy v1.0.3 without coreVersion and v1.1.0 -> v1.2.0) and enforces 1-time welcome toast', async () => {
    let installCalls = 0;
    const installer = {
      async bridgeStatus() {
        return { installed: true, canInstall: true };
      },
      async installBridge() {
        installCalls += 1;
        return {
          exitCode: 0,
          summary: { installed: 1, skipped: 0, backedUp: 1 },
          status: { installed: true, canInstall: true },
        };
      },
    };
    const stateStore = makeMemoryStateStore();

    // Legacy v1.0.3 user: bridge already installed, no coreVersion or welcomeShown stored
    const upgradeFromLegacy = createAutoInstaller({
      installer,
      stateStore,
      extensionVersion: '1.1.0',
      now: makeSteppingClock(5_000, 20),
    });
    const firstUpgrade = await upgradeFromLegacy.ensureInstalled();
    assert.equal(firstUpgrade.action, 'upgraded');
    assert.equal(firstUpgrade.reloadRecommended, true);
    assert.equal(firstUpgrade.showWelcomeToast, true);
    assert.equal(firstUpgrade.reason, null);
    assert.equal(installCalls, 1);
    assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
    assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);

    // Subsequent v1.1.0 -> v1.2.0 upgrade: reloadRecommended stays true, welcome toast stays false
    const upgradeTo120 = createAutoInstaller({
      installer,
      stateStore,
      extensionVersion: '1.2.0',
      now: makeSteppingClock(6_000, 20),
    });
    const secondUpgrade = await upgradeTo120.ensureInstalled();
    assert.equal(secondUpgrade.action, 'upgraded');
    assert.equal(secondUpgrade.reloadRecommended, true);
    assert.equal(secondUpgrade.showWelcomeToast, false);
    assert.equal(secondUpgrade.reason, null);
    assert.equal(installCalls, 2);
    assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.2.0');

    // Re-running v1.2.0 is up_to_date with neither toast nor reload prompt
    const steady = await upgradeTo120.ensureInstalled();
    assert.equal(steady.action, 'up_to_date');
    assert.equal(steady.reloadRecommended, false);
    assert.equal(steady.showWelcomeToast, false);
    assert.equal(installCalls, 2);
  });

  test('conflict protection from bridgeStatus and from installBridge never writes stateStore', async () => {
    // Case 1: bridgeStatus reports conflict -> installBridge must NEVER be invoked
    {
      let installCalls = 0;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { state: 'conflict', installed: false, reason: 'CONFLICT' };
          },
          async installBridge() {
            installCalls += 1;
            return { exitCode: 0 };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(100, 10),
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'conflict',
        status: { state: 'conflict', installed: false, reason: 'CONFLICT' },
        reason: 'CONFLICT',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 10,
      });
      assert.equal(installCalls, 0);
      assert.equal(stateStore.writes.length, 0);
    }

    // Case 2: installBridge returns conflict -> stateStore must NOT be updated
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: null, reason: 'CONFLICT', status: { state: 'conflict' } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(200, 15),
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'conflict',
        status: { state: 'conflict' },
        reason: 'CONFLICT',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 15,
      });
      assert.equal(stateStore.writes.length, 0);
    }
  });

  test('non-silent mode enforces explicit confirmation gating', async () => {
    let installCalls = 0;
    const installer = {
      async bridgeStatus() {
        return { installed: false, reason: 'missing' };
      },
      async installBridge() {
        installCalls += 1;
        return { exitCode: 0, status: { installed: true } };
      },
    };

    // 1. silent: false without confirm/confirmed -> cancelled
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({ installer, stateStore, extensionVersion: '1.1.0' });
      const res = await auto.ensureInstalled({ silent: false });
      assert.equal(res.action, 'cancelled');
      assert.equal(res.reason, 'cancelled');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      assert.equal(installCalls, 0);
      assert.equal(stateStore.writes.length, 0);
    }

    // 2. silent: false with confirm returning false or non-boolean truthy -> cancelled
    for (const answer of [false, 'yes', 1, undefined]) {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({ installer, stateStore, extensionVersion: '1.1.0' });
      let receivedCtx = null;
      const res = await auto.ensureInstalled({
        silent: false,
        confirm: async ctx => {
          receivedCtx = ctx;
          return answer;
        },
      });
      assert.equal(res.action, 'cancelled');
      assert.deepEqual(receivedCtx, {
        status: { installed: false, reason: 'missing' },
        wasUpgrade: false,
        extensionVersion: '1.1.0',
      });
      assert.equal(installCalls, 0);
      assert.equal(stateStore.writes.length, 0);
    }

    // 3. silent: false with confirm: async () => true -> succeeds
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({ installer, stateStore, extensionVersion: '1.1.0' });
      const res = await auto.ensureInstalled({ silent: false, confirm: async () => true });
      assert.equal(res.action, 'installed');
      assert.equal(res.showWelcomeToast, true);
      assert.equal(installCalls, 1);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
    }

    // 4. silent: false with confirmed: true -> succeeds
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({ installer, stateStore, extensionVersion: '1.1.0' });
      const res = await auto.ensureInstalled({ silent: false, confirmed: true });
      assert.equal(res.action, 'installed');
      assert.equal(res.showWelcomeToast, true);
      assert.equal(installCalls, 2);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
    }
  });

  test('protects against concurrent calls and installing/busy states', async () => {
    // 1. Concurrent ensureInstalled while first call is in-flight
    {
      const gate = makeDeferred();
      let installCalls = 0;
      let isInstalled = false;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: isInstalled };
          },
          async installBridge() {
            installCalls += 1;
            await gate.promise;
            isInstalled = true;
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });

      const firstPromise = auto.ensureInstalled();
      const secondResult = await auto.ensureInstalled();
      assert.deepEqual(secondResult, {
        action: 'busy',
        status: null,
        reason: 'busy',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 0,
      });

      gate.resolve();
      const firstResult = await firstPromise;
      assert.equal(firstResult.action, 'installed');
      assert.equal(installCalls, 1);

      // Lock releases after completion
      const thirdResult = await auto.ensureInstalled();
      assert.equal(thirdResult.action, 'up_to_date');
      assert.equal(installCalls, 1);
    }

    // 2. bridgeStatus reports state: 'installing'
    {
      let installCalls = 0;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { state: 'installing', installed: false };
          },
          async installBridge() {
            installCalls += 1;
            return { exitCode: 0 };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'busy');
      assert.equal(res.reason, 'busy');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      assert.equal(installCalls, 0);
      assert.equal(stateStore.writes.length, 0);
    }

    // 3. installBridge returns reason: 'busy'
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: null, reason: 'busy' };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'busy');
      assert.equal(res.reason, 'busy');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      assert.equal(stateStore.writes.length, 0);
    }
  });

  test('handles failure results without updating stateStore', async () => {
    const cases = [
      {
        name: 'hash-mismatch',
        status: { installed: false, reason: 'missing' },
        installResult: { exitCode: null, reason: 'hash-mismatch', status: { installed: false, reason: 'missing' } },
        expectedReason: 'hash-mismatch',
        expectedExitCode: null,
      },
      {
        name: 'INTEGRITY',
        status: { installed: false, reason: 'missing' },
        installResult: { exitCode: null, reason: 'INTEGRITY', status: { installed: false } },
        expectedReason: 'INTEGRITY',
        expectedExitCode: null,
      },
      {
        name: 'non-zero exitCode',
        status: { installed: false, reason: 'missing' },
        installResult: { exitCode: 2, status: { installed: false, reason: 'missing' } },
        expectedReason: 'install-failed',
        expectedExitCode: 2,
      },
      {
        name: 'unsupported platform status',
        status: { state: 'unsupported', installed: false, reason: 'unsupported' },
        installResult: null,
        expectedReason: 'unsupported',
        expectedExitCode: undefined,
      },
    ];

    for (const tc of cases) {
      let installCalls = 0;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return tc.status;
          },
          async installBridge() {
            installCalls += 1;
            return tc.installResult;
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed', tc.name);
      assert.equal(res.reason, tc.expectedReason, tc.name);
      assert.equal(res.reloadRecommended, false, tc.name);
      assert.equal(res.showWelcomeToast, false, tc.name);
      if (tc.expectedExitCode !== undefined) {
        assert.equal(res.exitCode, tc.expectedExitCode, tc.name);
      } else {
        assert.equal(installCalls, 0, tc.name);
      }
      assert.equal(stateStore.writes.length, 0, tc.name);
      assert.equal(stateStore.map.has(CORE_VERSION_KEY), false, tc.name);
      assert.equal(stateStore.map.has(WELCOME_SHOWN_KEY), false, tc.name);
    }
  });

  test('treats exitCode 0 with post-install installed:false or state:conflict as non-success without updating stateStore', async () => {
    // 1. exitCode 0 but post-install status reports installed: false with specific reason
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: false, reason: 'not-executable' } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(1_000, 25),
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'failed',
        status: { installed: false, reason: 'not-executable' },
        reason: 'not-executable',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 25,
        exitCode: 0,
      });
      assert.equal(stateStore.writes.length, 0);
      assert.equal(stateStore.map.has(CORE_VERSION_KEY), false);
      assert.equal(stateStore.map.has(WELCOME_SHOWN_KEY), false);
    }

    // 2. exitCode 0 with installed: false and no status.reason falls back to install-failed
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: false } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(2_000, 20),
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed');
      assert.equal(res.reason, 'install-failed');
      assert.equal(res.showWelcomeToast, false);
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.exitCode, 0);
      assert.equal(stateStore.writes.length, 0);
    }

    // 3. exitCode 0 with post-install status state: 'conflict' returns conflict without touching stateStore
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return {
              exitCode: 0,
              status: { state: 'conflict', installed: false, reason: 'CONFLICT' },
            };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(3_000, 15),
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'conflict',
        status: { state: 'conflict', installed: false, reason: 'CONFLICT' },
        reason: 'CONFLICT',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 15,
      });
      assert.equal(stateStore.writes.length, 0);
      assert.equal(stateStore.map.has(CORE_VERSION_KEY), false);
      assert.equal(stateStore.map.has(WELCOME_SHOWN_KEY), false);
    }

    // 4. exitCode 0 with post-install status state: 'conflict' alone also returns conflict
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { state: 'conflict' } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(4_000, 10),
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'conflict');
      assert.equal(res.reason, 'conflict');
      assert.equal(res.showWelcomeToast, false);
      assert.equal(res.reloadRecommended, false);
      assert.equal(stateStore.writes.length, 0);
    }
  });

  test('rolls back CORE_VERSION_KEY and returns failed cleanly when WELCOME_SHOWN_KEY update throws', async () => {
    // 1. Fresh install: CORE_VERSION_KEY rolls back to undefined
    {
      const map = new Map();
      const writes = [];
      const stateStore = {
        async get(key) {
          return map.get(key);
        },
        async update(key, value) {
          writes.push({ key, value });
          if (key === WELCOME_SHOWN_KEY) {
            throw Object.assign(new Error('storage quota exceeded'), { code: 'ENOSPC' });
          }
          if (value === undefined) map.delete(key);
          else map.set(key, value);
        },
      };
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(1_000, 20),
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'failed',
        status: null,
        reason: 'ENOSPC',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 20,
      });
      assert.equal(map.get(CORE_VERSION_KEY), undefined);
      assert.equal(map.get(WELCOME_SHOWN_KEY), undefined);
      assert.deepEqual(writes, [
        { key: CORE_VERSION_KEY, value: '1.1.0' },
        { key: WELCOME_SHOWN_KEY, value: true },
        { key: CORE_VERSION_KEY, value: undefined },
      ]);
    }

    // 2. Upgrade from 1.0.3: CORE_VERSION_KEY rolls back to '1.0.3'
    {
      const map = new Map([[CORE_VERSION_KEY, '1.0.3']]);
      const writes = [];
      const stateStore = {
        async get(key) {
          return map.get(key);
        },
        async update(key, value) {
          writes.push({ key, value });
          if (key === WELCOME_SHOWN_KEY) {
            throw new Error('welcome flag persistence failed');
          }
          map.set(key, value);
        },
      };
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: true, canInstall: true };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true, canInstall: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(2_000, 15),
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'failed',
        status: null,
        reason: 'unexpected-error',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 15,
      });
      assert.equal(map.get(CORE_VERSION_KEY), '1.0.3');
      assert.equal(map.get(WELCOME_SHOWN_KEY), undefined);
      assert.deepEqual(writes, [
        { key: CORE_VERSION_KEY, value: '1.1.0' },
        { key: WELCOME_SHOWN_KEY, value: true },
        { key: CORE_VERSION_KEY, value: '1.0.3' },
      ]);
    }

    // 3. Even if rollback update itself throws, ensureInstalled still resolves cleanly to failed
    {
      let updateCalls = 0;
      const stateStore = {
        async get() {
          return undefined;
        },
        async update(key) {
          updateCalls += 1;
          if (key === WELCOME_SHOWN_KEY) {
            throw Object.assign(new Error('welcome write failed'), { code: 'EIO' });
          }
          if (updateCalls > 1) {
            throw new Error('rollback write failed');
          }
        },
      };
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed');
      assert.equal(res.reason, 'EIO');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      assert.equal(updateCalls, 3);
    }
  });

  test('reinstalls deleted or damaged binary when recordedVersion already matches extensionVersion', async () => {
    let installed = false;
    let installCalls = 0;
    const stateStore = makeMemoryStateStore({
      [CORE_VERSION_KEY]: '1.1.0',
      [WELCOME_SHOWN_KEY]: true,
    });
    const auto = createAutoInstaller({
      installer: {
        async bridgeStatus() {
          return installed
            ? { installed: true, canInstall: true }
            : { installed: false, reason: 'missing', canInstall: true };
        },
        async installBridge() {
          installCalls += 1;
          installed = true;
          return {
            exitCode: 0,
            summary: { installed: 1, skipped: 0, backedUp: 0 },
            status: { installed: true, canInstall: true },
          };
        },
      },
      stateStore,
      extensionVersion: '1.1.0',
      now: makeSteppingClock(7_000, 25),
    });

    const repaired = await auto.ensureInstalled();
    assert.deepEqual(repaired, {
      action: 'installed',
      status: { installed: true, canInstall: true },
      summary: { installed: 1, skipped: 0, backedUp: 0 },
      reason: null,
      reloadRecommended: false,
      showWelcomeToast: false,
      durationMs: 25,
    });
    assert.equal(installCalls, 1);
    assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
    assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);

    const steady = await auto.ensureInstalled();
    assert.equal(steady.action, 'up_to_date');
    assert.equal(steady.reloadRecommended, false);
    assert.equal(steady.showWelcomeToast, false);
    assert.equal(installCalls, 1);
  });

  test('handles null or undefined bridgeStatus cleanly without throwing', async () => {
    for (const rawStatus of [null, undefined]) {
      // 1. Silent install proceeds cleanly when installBridge returns status
      {
        const stateStore = makeMemoryStateStore();
        const auto = createAutoInstaller({
          installer: {
            async bridgeStatus() {
              return rawStatus;
            },
            async installBridge() {
              return { exitCode: 0, status: { installed: true } };
            },
          },
          stateStore,
          extensionVersion: '1.1.0',
          now: makeSteppingClock(1_000, 10),
        });

        const res = await auto.ensureInstalled();
        assert.deepEqual(res, {
          action: 'installed',
          status: { installed: true },
          summary: null,
          reason: null,
          reloadRecommended: false,
          showWelcomeToast: true,
          durationMs: 10,
        });
        assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
        assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);
      }

      // 2. Silent install when installBridge omits status still resolves cleanly
      {
        const stateStore = makeMemoryStateStore();
        const auto = createAutoInstaller({
          installer: {
            async bridgeStatus() {
              return rawStatus;
            },
            async installBridge() {
              return { exitCode: 0 };
            },
          },
          stateStore,
          extensionVersion: '1.1.0',
          now: makeSteppingClock(2_000, 10),
        });

        const res = await auto.ensureInstalled();
        assert.equal(res.action, 'installed');
        assert.equal(res.status, rawStatus);
        assert.equal(res.reason, null);
        assert.equal(res.reloadRecommended, false);
        assert.equal(res.showWelcomeToast, true);
      }

      // 3. Non-silent cancellation with null/undefined bridgeStatus resolves cleanly
      {
        const stateStore = makeMemoryStateStore();
        const auto = createAutoInstaller({
          installer: {
            async bridgeStatus() {
              return rawStatus;
            },
            async installBridge() {
              return { exitCode: 0 };
            },
          },
          stateStore,
          extensionVersion: '1.1.0',
        });

        const res = await auto.ensureInstalled({ silent: false });
        assert.equal(res.action, 'cancelled');
        assert.equal(res.status, rawStatus);
        assert.equal(res.reason, 'cancelled');
        assert.equal(stateStore.writes.length, 0);
      }
    }
  });

  test('never rejects on throwing dependencies and sanitizes error reasons', async () => {
    const secretFragment = 'private-internal-path-fragment';

    // 1. Throwing bridgeStatus (no safe code) -> sanitized to unexpected-error
    {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            throw new Error(`boom reading /var/private/${secretFragment}/cfg.json`);
          },
          async installBridge() {
            return { exitCode: 0 };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });
      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed');
      assert.equal(res.reason, 'unexpected-error');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      assert.equal(JSON.stringify(res).includes(secretFragment), false);
    }

    // 2. Throwing installBridge with safe code vs unsafe code
    {
      const stateStore = makeMemoryStateStore();
      const autoSafeCode = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            throw Object.assign(new Error(`leak ${secretFragment}`), { code: 'EIO' });
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });
      const resSafe = await autoSafeCode.ensureInstalled();
      assert.equal(resSafe.action, 'failed');
      assert.equal(resSafe.reason, 'EIO');
      assert.equal(JSON.stringify(resSafe).includes(secretFragment), false);

      const autoUnsafeCode = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            throw Object.assign(new Error(`leak ${secretFragment}`), { code: `../${secretFragment}` });
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });
      const resUnsafe = await autoUnsafeCode.ensureInstalled();
      assert.equal(resUnsafe.action, 'failed');
      assert.equal(resUnsafe.reason, 'unexpected-error');
      assert.equal(JSON.stringify(resUnsafe).includes(secretFragment), false);
    }

    // 3. Throwing stateStore.get() and stateStore.update()
    {
      const autoBadGet = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0 };
          },
        },
        stateStore: {
          async get() {
            throw new Error(`get failure ${secretFragment}`);
          },
          async update() {},
        },
        extensionVersion: '1.1.0',
      });
      const resGet = await autoBadGet.ensureInstalled();
      assert.equal(resGet.action, 'failed');
      assert.equal(resGet.reason, 'unexpected-error');
      assert.equal(JSON.stringify(resGet).includes(secretFragment), false);

      const autoBadUpdate = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore: {
          async get() {
            return undefined;
          },
          async update() {
            throw new Error(`update failure ${secretFragment}`);
          },
        },
        extensionVersion: '1.1.0',
      });
      const resUpdate = await autoBadUpdate.ensureInstalled();
      assert.equal(resUpdate.action, 'failed');
      assert.equal(resUpdate.reason, 'unexpected-error');
      assert.equal(JSON.stringify(resUpdate).includes(secretFragment), false);
    }

    // 4. Throwing now() never rejects and falls back safely to finite durationMs
    {
      const stateStore = makeMemoryStateStore();
      const autoBadClock = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now() {
          throw new Error(`clock error ${secretFragment}`);
        },
      });
      const resClock = await autoBadClock.ensureInstalled();
      assert.equal(resClock.action, 'installed');
      assert.equal(Number.isFinite(resClock.durationMs), true);
      assert.ok(resClock.durationMs >= 0);
      assert.equal(JSON.stringify(resClock).includes(secretFragment), false);
    }

    // 5. Throwing confirm() in non-silent mode never rejects and releases inFlight lock
    {
      let shouldThrow = true;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });
      const first = await auto.ensureInstalled({
        silent: false,
        async confirm() {
          if (shouldThrow) throw new Error(`confirm crash ${secretFragment}`);
          return true;
        },
      });
      assert.equal(first.action, 'failed');
      assert.equal(first.reason, 'unexpected-error');
      assert.equal(JSON.stringify(first).includes(secretFragment), false);

      // inFlight lock must be released after failure
      shouldThrow = false;
      const retry = await auto.ensureInstalled({ silent: false, confirmed: true });
      assert.equal(retry.action, 'installed');
    }
  });

  describe('End-to-end integration with createBridgeInstaller', () => {
    test('silent verified-payload auto-unpack succeeds, stabilizes as up_to_date, and upgrades cleanly', { skip: IS_WINDOWS }, async t => {
      const fx = await makeBridgeIntegrationFixture(t, async () => true);
      const stubInstallerBody = [
        'test "$#" -eq 1 && test "$1" = --no-global && test "$PWD" = "${0%/*}" || exit 42',
        'printf \'#!/bin/sh\\ntest "$#" -eq 1 && test "$1" = --status\\n\' > "$HOME/.local/bin/worker-bridge"',
        'chmod +x "$HOME/.local/bin/worker-bridge"',
        "printf '%s\\n' 'Đã cài 2, bỏ qua 1, sao lưu 0.'",
      ].join('\n');
      const digest = await writeShellScript(fx.installerPath, stubInstallerBody);
      await writeManifest(fx.manifestPath, digest);

      const stateStore = makeMemoryStateStore();
      const auto110 = createAutoInstaller({
        installer: fx.installer,
        stateStore,
        extensionVersion: '1.1.0',
      });

      const installed = await auto110.ensureInstalled();
      assert.equal(installed.action, 'installed');
      assert.equal(installed.showWelcomeToast, true);
      assert.equal(installed.reloadRecommended, false);
      assert.equal(installed.reason, null);
      assert.deepEqual(installed.summary, { installed: 2, skipped: 1, backedUp: 0 });
      assert.deepEqual(installed.status, { installed: true });
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);

      const upToDate = await auto110.ensureInstalled();
      assert.equal(upToDate.action, 'up_to_date');
      assert.equal(upToDate.showWelcomeToast, false);
      assert.equal(upToDate.reloadRecommended, false);

      const auto120 = createAutoInstaller({
        installer: fx.installer,
        stateStore,
        extensionVersion: '1.2.0',
      });
      const upgraded = await auto120.ensureInstalled();
      assert.equal(upgraded.action, 'upgraded');
      assert.equal(upgraded.reloadRecommended, true);
      assert.equal(upgraded.showWelcomeToast, false);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.2.0');
    });

    test('silent auto-install rejects tampered install.sh with hash-mismatch and never executes it', { skip: IS_WINDOWS }, async t => {
      const fx = await makeBridgeIntegrationFixture(t, async () => true);
      const validDigest = await writeShellScript(fx.installerPath, 'exit 0');
      await writeManifest(fx.manifestPath, validDigest);

      // Tamper with install.sh after manifest signing
      await writeShellScript(fx.installerPath, 'touch "$HOME/tampered-marker"\nexit 0');

      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: fx.installer,
        stateStore,
        extensionVersion: '1.1.0',
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed');
      assert.equal(res.reason, 'hash-mismatch');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      await assert.rejects(access(join(fx.home, 'tampered-marker')), { code: 'ENOENT' });
      await assert.rejects(access(fx.bridgePath), { code: 'ENOENT' });
      assert.equal(stateStore.writes.length, 0);
    });

    test('silent auto-install rejects symlink install.sh pointing outside extension dir with outside-package', { skip: IS_WINDOWS }, async t => {
      const fx = await makeBridgeIntegrationFixture(t, async () => true);
      const outsideScript = join(fx.temp, 'outside-install.sh');
      const outsideDigest = await writeShellScript(
        outsideScript,
        'touch "$HOME/escaped-marker"\nexit 0',
      );
      await writeManifest(fx.manifestPath, outsideDigest);
      await symlink(outsideScript, fx.installerPath);

      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: fx.installer,
        stateStore,
        extensionVersion: '1.1.0',
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed');
      assert.equal(res.reason, 'outside-package');
      assert.equal(res.reloadRecommended, false);
      assert.equal(res.showWelcomeToast, false);
      await assert.rejects(access(join(fx.home, 'escaped-marker')), { code: 'ENOENT' });
      await assert.rejects(access(fx.bridgePath), { code: 'ENOENT' });
      assert.equal(stateStore.writes.length, 0);
    });

    test('createBridgeInstaller passes augmented POSIX PATH to install.sh and worker-bridge --status while isolating HOME', { skip: IS_WINDOWS }, async t => {
      const fx = await makeBridgeIntegrationFixture(t, async () => true);
      const localBin = join(fx.home, '.local', 'bin');
      assert.equal((process.env.PATH || '').split(':').includes(localBin), false);

      const helperBin = join(localBin, 'quota-path-probe');
      await writeShellScript(helperBin, 'exit 0');

      const shQuote = value => `'${value.replace(/'/g, "'\\''")}'`;
      const installEnvPath = join(fx.temp, 'install-env.txt');
      const statusEnvPath = join(fx.temp, 'status-env.txt');

      const bridgeScript = [
        '#!/bin/sh',
        'set -eu',
        'test "$#" -eq 1 && test "$1" = --status && test "$PWD" = "$HOME"',
        'touch "$HOME/status-probe"',
        'command -v quota-path-probe >/dev/null',
        'quota-path-probe',
        `printf 'HOME=%s\\nPATH=%s\\n' "$HOME" "$PATH" > ${shQuote(statusEnvPath)}`,
      ].join('\n');

      const installerBody = [
        `test "$HOME" = ${shQuote(fx.home)}`,
        'command -v quota-path-probe >/dev/null',
        'quota-path-probe',
        `printf 'HOME=%s\\nPATH=%s\\n' "$HOME" "$PATH" > ${shQuote(installEnvPath)}`,
        `cat <<'EOF' > "$HOME/.local/bin/worker-bridge"\n${bridgeScript}\nEOF`,
        'chmod +x "$HOME/.local/bin/worker-bridge"',
        "printf '%s\\n' 'Đã cài 1, bỏ qua 0, sao lưu 0.'",
      ].join('\n');

      const digest = await writeShellScript(fx.installerPath, installerBody);
      await writeManifest(fx.manifestPath, digest);

      const parseEnvLog = async filePath => {
        const lines = (await readFile(filePath, 'utf8')).trim().split('\n');
        const map = new Map(lines.map(line => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        }));
        return { home: map.get('HOME'), pathEntries: (map.get('PATH') || '').split(':') };
      };

      const installRes = await fx.installer.installBridge();
      assert.equal(installRes.exitCode, 0);
      assert.equal(installRes.reason, undefined);
      assert.deepEqual(installRes.summary, { installed: 1, skipped: 0, backedUp: 0 });
      assert.deepEqual(installRes.status, { installed: true });

      const installEnv = await parseEnvLog(installEnvPath);
      assert.equal(installEnv.home, fx.home);
      assert.notEqual(installEnv.home, homedir());
      assert.equal(installEnv.pathEntries.includes(localBin), true);

      const statusEnv = await parseEnvLog(statusEnvPath);
      assert.ok(statusEnv.home);
      assert.notEqual(statusEnv.home, fx.home);
      assert.notEqual(statusEnv.home, homedir());
      assert.equal(statusEnv.pathEntries.includes(join(statusEnv.home, '.local', 'bin')), true);
      await assert.rejects(access(statusEnv.home), { code: 'ENOENT' });
      await assert.rejects(access(join(fx.home, 'status-probe')), { code: 'ENOENT' });

      // Direct bridgeStatus() call also augments isolated HOME/.local/bin without leaking probe to fx.home
      await rm(statusEnvPath);
      const directStatus = await fx.installer.bridgeStatus();
      assert.deepEqual(directStatus, { installed: true, canInstall: true });
      const directEnv = await parseEnvLog(statusEnvPath);
      assert.ok(directEnv.home);
      assert.notEqual(directEnv.home, fx.home);
      assert.notEqual(directEnv.home, homedir());
      assert.equal(directEnv.pathEntries.includes(join(directEnv.home, '.local', 'bin')), true);
      await assert.rejects(access(directEnv.home), { code: 'ENOENT' });
      await assert.rejects(access(join(fx.home, 'status-probe')), { code: 'ENOENT' });
    });

    test('createBridgeInstaller preserves real ~/.nvm, ~/.volta, ~/.fnm in readBridgeStatus PATH and forwards platform="darwin" to augmentPosixPath', { skip: IS_WINDOWS }, async t => {
      assert.equal(createPlatform({ platform: 'darwin' }).platform, 'darwin');
      assert.equal(createPlatform({ platform: 'linux' }).platform, 'linux');
      assert.equal(createPlatform({ platform: 'win32' }).platform, 'win32');

      const temp = await makeTempDir(t, 'orch-installer-darwin-path-');
      const extensionPath = join(temp, 'extension');
      const home = join(temp, 'home');
      const localBin = join(home, '.local', 'bin');
      const nvmBin = join(home, '.nvm', 'versions', 'node', 'v22.9.0', 'bin');
      const voltaBin = join(home, '.volta', 'bin');
      const fnmBin = join(home, '.fnm', 'current', 'bin');
      for (const dir of [join(extensionPath, 'resources', 'worker-orchestrator'), localBin, nvmBin, voltaBin, fnmBin]) {
        await mkdir(dir, { recursive: true });
      }
      await writeShellScript(join(nvmBin, 'probe-nvm-bin'), 'exit 0');
      await writeShellScript(join(voltaBin, 'probe-volta-bin'), 'exit 0');
      await writeShellScript(join(fnmBin, 'probe-fnm-bin'), 'exit 0');

      const shQuote = value => `'${value.replace(/'/g, "'\\''")}'`;
      const envLogPath = join(temp, 'darwin-status-env.txt');
      await writeShellScript(join(localBin, 'worker-bridge'), [
        'test "$#" -eq 1 && test "$1" = --status && test "$PWD" = "$HOME"',
        'command -v probe-nvm-bin >/dev/null',
        'command -v probe-volta-bin >/dev/null',
        'command -v probe-fnm-bin >/dev/null',
        `printf 'HOME=%s\\nPATH=%s\\n' "$HOME" "$PATH" > ${shQuote(envLogPath)}`,
      ].join('\n'));

      const parseEnvLog = async () => {
        const lines = (await readFile(envLogPath, 'utf8')).trim().split('\n');
        const map = new Map(lines.map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
        return { home: map.get('HOME'), pathEntries: (map.get('PATH') || '').split(':') };
      };

      // 1. Both string platform='darwin' and createPlatform({ platform: 'darwin' }) forward platform & real home
      for (const platArg of ['darwin', createPlatform({ platform: 'darwin', homeDir: () => home })]) {
        const calls = [];
        const installer = createBridgeInstaller({
          extensionPath,
          home,
          platform: platArg,
          confirm: async () => true,
          augmentPath: (envObj, opts) => {
            calls.push(opts);
            return augmentPosixPath(envObj, opts);
          },
        });
        const status = await installer.bridgeStatus();
        assert.deepEqual(status, { installed: true, canInstall: true });
        assert.deepEqual(calls, [{ home, platform: 'darwin' }]);

        const recorded = await parseEnvLog();
        assert.ok(recorded.home && recorded.home !== home && recorded.home !== homedir());
        assert.equal(recorded.pathEntries[0], join(recorded.home, '.local', 'bin'));
        assert.equal(recorded.pathEntries.includes(nvmBin), true);
        assert.equal(recorded.pathEntries.includes(voltaBin), true);
        assert.equal(recorded.pathEntries.includes(fnmBin), true);
      }

      // 2. Default augmentPosixPath (no mock) preserves ~/.nvm, ~/.volta, ~/.fnm and applies darwin PATH order
      const prevPath = process.env.PATH;
      process.env.PATH = '/usr/bin:/bin';
      try {
        const darwinInstaller = createBridgeInstaller({
          extensionPath, home, platform: createPlatform({ platform: 'darwin' }), confirm: async () => true,
        });
        assert.deepEqual(await darwinInstaller.bridgeStatus(), { installed: true, canInstall: true });
        const darwinEnv = await parseEnvLog();
        assert.equal(darwinEnv.pathEntries.includes(nvmBin), true);
        assert.equal(darwinEnv.pathEntries.includes(voltaBin), true);
        assert.equal(darwinEnv.pathEntries.includes(fnmBin), true);

        const linuxInstaller = createBridgeInstaller({
          extensionPath, home, platform: 'linux', confirm: async () => true,
        });
        assert.deepEqual(await linuxInstaller.bridgeStatus(), { installed: true, canInstall: true });
        const linuxEnv = await parseEnvLog();
        const hasUsrLocal = await stat('/usr/local/bin').then(s => s.isDirectory(), () => false);
        if (hasUsrLocal) {
          assert.ok(
            darwinEnv.pathEntries.indexOf('/usr/local/bin') < darwinEnv.pathEntries.indexOf(voltaBin),
            'darwin must place /usr/local/bin ahead of home node manager bins',
          );
          assert.ok(
            linuxEnv.pathEntries.indexOf(voltaBin) < linuxEnv.pathEntries.indexOf('/usr/local/bin'),
            'linux must place home node manager bins ahead of /usr/local/bin',
          );
        }
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      }
    });
  });

  test('enforces strict boolean silent option so truthy non-booleans require authorization', async () => {
    for (const badSilent of ['false', 1, {}, 'true']) {
      let installCalls = 0;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            installCalls += 1;
            return { exitCode: 0, status: { installed: true } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
      });

      // Without confirm/confirmed -> cancelled, never installs
      const cancelled = await auto.ensureInstalled({ silent: badSilent });
      assert.equal(cancelled.action, 'cancelled', `Expected cancel for silent=${JSON.stringify(badSilent)}`);
      assert.equal(cancelled.reason, 'cancelled');
      assert.equal(installCalls, 0);
      assert.equal(stateStore.writes.length, 0);

      // With confirm -> confirm MUST be invoked and respected
      let confirmCalls = 0;
      const declined = await auto.ensureInstalled({
        silent: badSilent,
        async confirm() {
          confirmCalls += 1;
          return false;
        },
      });
      assert.equal(confirmCalls, 1, `Expected confirm invoked for silent=${JSON.stringify(badSilent)}`);
      assert.equal(declined.action, 'cancelled');
      assert.equal(installCalls, 0);

      const approved = await auto.ensureInstalled({
        silent: badSilent,
        async confirm() {
          confirmCalls += 1;
          return true;
        },
      });
      assert.equal(confirmCalls, 2);
      assert.equal(approved.action, 'installed');
      assert.equal(installCalls, 1);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
    }
  });

  test('treats exitCode 0 with post-install damaged or unsupported state as failed without persisting CORE_VERSION_KEY', async () => {
    const failedCases = [
      {
        label: 'damaged with installed:false and reason INTEGRITY',
        status: { state: 'damaged', installed: false, reason: 'INTEGRITY' },
        expectedReason: 'INTEGRITY',
      },
      {
        label: 'damaged without installed flag',
        status: { state: 'damaged', reason: 'INTEGRITY' },
        expectedReason: 'INTEGRITY',
      },
      {
        label: 'damaged without reason falls back to damaged',
        status: { state: 'damaged', installed: false },
        expectedReason: 'damaged',
      },
      {
        label: 'unsupported with installed:false and reason UNSUPPORTED',
        status: { state: 'unsupported', installed: false, reason: 'UNSUPPORTED' },
        expectedReason: 'UNSUPPORTED',
      },
      {
        label: 'unsupported without installed flag',
        status: { state: 'unsupported', reason: 'UNSUPPORTED' },
        expectedReason: 'UNSUPPORTED',
      },
    ];

    for (const tc of failedCases) {
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: tc.status };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(3_000, 15),
      });

      const res = await auto.ensureInstalled();
      assert.equal(res.action, 'failed', tc.label);
      assert.equal(res.reason, tc.expectedReason, tc.label);
      assert.equal(res.exitCode, 0, tc.label);
      assert.equal(res.reloadRecommended, false, tc.label);
      assert.equal(res.showWelcomeToast, false, tc.label);
      assert.equal(stateStore.writes.length, 0, tc.label);
      assert.equal(stateStore.map.has(CORE_VERSION_KEY), false, tc.label);
      assert.equal(stateStore.map.has(WELCOME_SHOWN_KEY), false, tc.label);
    }
  });

  test('validates deployPlaybook option and invokes it after installBridge succeeds and on up_to_date', async () => {
    const validInstaller = {
      bridgeStatus: async () => ({ installed: false }),
      installBridge: async () => ({ exitCode: 0, status: { installed: true } }),
    };
    const validStore = makeMemoryStateStore();

    for (const badDeploy of [null, 123, 'deploy', {}, true]) {
      assert.throws(
        () => createAutoInstaller({
          installer: validInstaller,
          stateStore: validStore,
          extensionVersion: '1.1.0',
          deployPlaybook: badDeploy,
        }),
        TypeError,
      );
    }

    // 1. Fresh install invokes deployPlaybook AFTER installBridge succeeds, then up_to_date also invokes it
    const events = [];
    const playbookCalls = [];
    let installed = false;
    const stateStore = makeMemoryStateStore();
    const auto = createAutoInstaller({
      installer: {
        async bridgeStatus() {
          return installed ? { installed: true, state: 'ready' } : { installed: false, reason: 'missing' };
        },
        async installBridge() {
          events.push('installBridge');
          installed = true;
          return { exitCode: 0, status: { installed: true, state: 'ready' } };
        },
      },
      stateStore,
      extensionVersion: '1.1.0',
      now: makeSteppingClock(1_000, 10),
      async deployPlaybook(ctx) {
        events.push('deployPlaybook');
        playbookCalls.push(ctx);
        return { status: playbookCalls.length === 1 ? 'installed_fresh' : 'already_current' };
      },
    });

    const first = await auto.ensureInstalled();
    assert.equal(first.action, 'installed');
    assert.deepEqual(first.playbook, { status: 'installed_fresh' });
    assert.deepEqual(events, ['installBridge', 'deployPlaybook']);
    assert.deepEqual(playbookCalls[0], {
      status: { installed: true, state: 'ready' },
      wasUpgrade: false,
      extensionVersion: '1.1.0',
    });

    const second = await auto.ensureInstalled();
    assert.equal(second.action, 'up_to_date');
    assert.deepEqual(second.playbook, { status: 'already_current' });
    assert.equal(playbookCalls.length, 2);
    assert.deepEqual(playbookCalls[1], {
      status: { installed: true, state: 'ready' },
      wasUpgrade: false,
      extensionVersion: '1.1.0',
    });

    // 2. Failed installBridge must NOT invoke deployPlaybook
    let failedDeployCalls = 0;
    const autoFail = createAutoInstaller({
      installer: {
        async bridgeStatus() {
          return { installed: false, reason: 'missing' };
        },
        async installBridge() {
          return { exitCode: 1, status: { state: 'damaged', installed: false, reason: 'INTEGRITY' } };
        },
      },
      stateStore: makeMemoryStateStore(),
      extensionVersion: '1.1.0',
      async deployPlaybook() {
        failedDeployCalls += 1;
        return { status: 'installed_fresh' };
      },
    });
    const failedOutcome = await autoFail.ensureInstalled();
    assert.equal(failedOutcome.action, 'failed');
    assert.equal(failedDeployCalls, 0);
  });

  test('evaluatePrecheck checks unsupported and damaged before up_to_date even when installed and version match', async () => {
    // 1. unsupported with installed:true and matching recordedVersion -> failed, never calls installBridge or deployPlaybook
    {
      let installCalls = 0;
      let playbookCalls = 0;
      const stateStore = makeMemoryStateStore({
        [CORE_VERSION_KEY]: '1.1.0',
        [WELCOME_SHOWN_KEY]: true,
      });
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { state: 'unsupported', installed: true, reason: 'UNSUPPORTED' };
          },
          async installBridge() {
            installCalls += 1;
            return { exitCode: 0, status: { installed: true, state: 'ready' } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(1_000, 15),
        async deployPlaybook() {
          playbookCalls += 1;
          return { status: 'already_current' };
        },
      });

      const res = await auto.ensureInstalled();
      assert.deepEqual(res, {
        action: 'failed',
        status: { state: 'unsupported', installed: true, reason: 'UNSUPPORTED' },
        reason: 'UNSUPPORTED',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 15,
      });
      assert.equal(installCalls, 0);
      assert.equal(playbookCalls, 0);
      assert.equal(stateStore.writes.length, 0);
    }

    // 2. damaged with installed:true and matching recordedVersion -> repairs via installBridge (success path)
    {
      let repaired = false;
      let installCalls = 0;
      let playbookCalls = 0;
      const stateStore = makeMemoryStateStore({
        [CORE_VERSION_KEY]: '1.1.0',
        [WELCOME_SHOWN_KEY]: true,
      });
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return repaired
              ? { state: 'ready', installed: true }
              : { state: 'damaged', installed: true, reason: 'INTEGRITY' };
          },
          async installBridge() {
            installCalls += 1;
            repaired = true;
            return {
              exitCode: 0,
              summary: { installed: 1, skipped: 0, backedUp: 0 },
              status: { state: 'ready', installed: true },
            };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(2_000, 20),
        async deployPlaybook(ctx) {
          playbookCalls += 1;
          return { status: 'already_current', seenWasUpgrade: ctx.wasUpgrade };
        },
      });

      const repairRes = await auto.ensureInstalled();
      assert.deepEqual(repairRes, {
        action: 'installed',
        status: { state: 'ready', installed: true },
        summary: { installed: 1, skipped: 0, backedUp: 0 },
        reason: null,
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 20,
        playbook: { status: 'already_current', seenWasUpgrade: false },
      });
      assert.equal(installCalls, 1);
      assert.equal(playbookCalls, 1);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);

      const steady = await auto.ensureInstalled();
      assert.equal(steady.action, 'up_to_date');
      assert.equal(installCalls, 1);
      assert.equal(playbookCalls, 2);
    }

    // 3. damaged with installed:true and matching recordedVersion -> failed repair returns failed without corrupting stateStore
    {
      let installCalls = 0;
      let playbookCalls = 0;
      const stateStore = makeMemoryStateStore({
        [CORE_VERSION_KEY]: '1.1.0',
        [WELCOME_SHOWN_KEY]: true,
      });
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { state: 'damaged', installed: true, reason: 'INTEGRITY' };
          },
          async installBridge() {
            installCalls += 1;
            return {
              exitCode: 1,
              reason: 'INTEGRITY',
              status: { state: 'damaged', installed: true, reason: 'INTEGRITY' },
            };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(3_000, 10),
        async deployPlaybook() {
          playbookCalls += 1;
          return { status: 'already_current' };
        },
      });

      const failRes = await auto.ensureInstalled();
      assert.deepEqual(failRes, {
        action: 'failed',
        status: { state: 'damaged', installed: true, reason: 'INTEGRITY' },
        reason: 'INTEGRITY',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 10,
        exitCode: 1,
      });
      assert.equal(installCalls, 1);
      assert.equal(playbookCalls, 0);
      assert.equal(stateStore.writes.length, 0);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);
    }
  });

  test('non-silent mode enforces authorization before deployPlaybook on up_to_date', async () => {
    let installCalls = 0;
    let playbookCalls = 0;
    const stateStore = makeMemoryStateStore({
      [CORE_VERSION_KEY]: '1.1.0',
      [WELCOME_SHOWN_KEY]: true,
    });
    const readyStatus = { installed: true, state: 'ready' };
    const auto = createAutoInstaller({
      installer: {
        async bridgeStatus() {
          return readyStatus;
        },
        async installBridge() {
          installCalls += 1;
          return { exitCode: 0, status: readyStatus };
        },
      },
      stateStore,
      extensionVersion: '1.1.0',
      now: makeSteppingClock(4_000, 10),
      async deployPlaybook(ctx) {
        playbookCalls += 1;
        return { status: 'already_current', call: playbookCalls, wasUpgrade: ctx.wasUpgrade };
      },
    });

    // 1. silent: false without confirm or confirmed -> cancelled, deployPlaybook NOT invoked
    const noConfirm = await auto.ensureInstalled({ silent: false });
    assert.deepEqual(noConfirm, {
      action: 'cancelled',
      status: readyStatus,
      reason: 'cancelled',
      reloadRecommended: false,
      showWelcomeToast: false,
      durationMs: 10,
    });
    assert.equal(playbookCalls, 0);

    // 2. silent: false with confirm returning false -> cancelled, deployPlaybook NOT invoked
    let receivedCtx = null;
    const declined = await auto.ensureInstalled({
      silent: false,
      async confirm(ctx) {
        receivedCtx = ctx;
        return false;
      },
    });
    assert.equal(declined.action, 'cancelled');
    assert.equal(declined.reason, 'cancelled');
    assert.deepEqual(receivedCtx, {
      status: readyStatus,
      wasUpgrade: false,
      extensionVersion: '1.1.0',
    });
    assert.equal(playbookCalls, 0);

    // 3. silent: false with confirmed: true -> invokes deployPlaybook and returns up_to_date
    const viaConfirmed = await auto.ensureInstalled({ silent: false, confirmed: true });
    assert.deepEqual(viaConfirmed, {
      action: 'up_to_date',
      status: readyStatus,
      reason: null,
      reloadRecommended: false,
      showWelcomeToast: false,
      durationMs: 10,
      playbook: { status: 'already_current', call: 1, wasUpgrade: false },
    });
    assert.equal(playbookCalls, 1);

    // 4. silent: false with confirm: async () => true -> invokes deployPlaybook and returns up_to_date
    const viaConfirmFn = await auto.ensureInstalled({ silent: false, confirm: async () => true });
    assert.deepEqual(viaConfirmFn, {
      action: 'up_to_date',
      status: readyStatus,
      reason: null,
      reloadRecommended: false,
      showWelcomeToast: false,
      durationMs: 10,
      playbook: { status: 'already_current', call: 2, wasUpgrade: false },
    });
    assert.equal(playbookCalls, 2);
    assert.equal(installCalls, 0);
    assert.equal(stateStore.writes.length, 0);
  });

  test('throwing deployPlaybook resolves cleanly with sanitized reason, preserves prior state, and releases inFlight', async () => {
    const secretFragment = 'sensitive-playbook-internal-path';

    // 1. Fresh install: throwing deployPlaybook with safe code (ENOSPC) leaves state untouched and releases inFlight
    {
      let shouldThrow = true;
      const stateStore = makeMemoryStateStore();
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: false, reason: 'missing' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true, state: 'ready' } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(1_000, 15),
        async deployPlaybook() {
          if (shouldThrow) {
            throw Object.assign(new Error(`disk full at /private/${secretFragment}`), { code: 'ENOSPC' });
          }
          return { status: 'installed_fresh' };
        },
      });

      const failed = await auto.ensureInstalled();
      assert.deepEqual(failed, {
        action: 'failed',
        status: null,
        reason: 'ENOSPC',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 15,
      });
      assert.equal(JSON.stringify(failed).includes(secretFragment), false);
      assert.equal(stateStore.writes.length, 0);
      assert.equal(stateStore.map.has(CORE_VERSION_KEY), false);
      assert.equal(stateStore.map.has(WELCOME_SHOWN_KEY), false);

      shouldThrow = false;
      const retry = await auto.ensureInstalled();
      assert.equal(retry.action, 'installed');
      assert.deepEqual(retry.playbook, { status: 'installed_fresh' });
      assert.equal(retry.showWelcomeToast, true);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);
    }

    // 2. Upgrade: throwing deployPlaybook with sensitive message and no safe code preserves prior version & welcome flag
    {
      let shouldThrow = true;
      const stateStore = makeMemoryStateStore({
        [CORE_VERSION_KEY]: '1.0.3',
        [WELCOME_SHOWN_KEY]: true,
      });
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: true, state: 'ready' };
          },
          async installBridge() {
            return { exitCode: 0, status: { installed: true, state: 'ready' } };
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(2_000, 15),
        async deployPlaybook() {
          if (shouldThrow) {
            throw new Error(`secret leak: ${secretFragment}`);
          }
          return { status: 'upgraded' };
        },
      });

      const failed = await auto.ensureInstalled();
      assert.deepEqual(failed, {
        action: 'failed',
        status: null,
        reason: 'unexpected-error',
        reloadRecommended: false,
        showWelcomeToast: false,
        durationMs: 15,
      });
      assert.equal(JSON.stringify(failed).includes(secretFragment), false);
      assert.equal(stateStore.writes.length, 0);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.0.3');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);

      shouldThrow = false;
      const retry = await auto.ensureInstalled();
      assert.equal(retry.action, 'upgraded');
      assert.equal(retry.reloadRecommended, true);
      assert.equal(retry.showWelcomeToast, false);
      assert.deepEqual(retry.playbook, { status: 'upgraded' });
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);
    }

    // 3. up_to_date: throwing deployPlaybook (safe code & unsanitized message) leaves state unchanged and releases inFlight
    {
      let mode = 'safe-code';
      const stateStore = makeMemoryStateStore({
        [CORE_VERSION_KEY]: '1.1.0',
        [WELCOME_SHOWN_KEY]: true,
      });
      const auto = createAutoInstaller({
        installer: {
          async bridgeStatus() {
            return { installed: true, state: 'ready' };
          },
          async installBridge() {
            throw new Error('installBridge should not be called on up_to_date');
          },
        },
        stateStore,
        extensionVersion: '1.1.0',
        now: makeSteppingClock(3_000, 10),
        async deployPlaybook() {
          if (mode === 'safe-code') {
            throw Object.assign(new Error(`quota hit ${secretFragment}`), { code: 'ENOSPC' });
          }
          if (mode === 'raw-error') {
            throw new Error(`boom ${secretFragment}`);
          }
          return { status: 'already_current' };
        },
      });

      const first = await auto.ensureInstalled();
      assert.equal(first.action, 'failed');
      assert.equal(first.reason, 'ENOSPC');
      assert.equal(JSON.stringify(first).includes(secretFragment), false);
      assert.equal(stateStore.writes.length, 0);

      mode = 'raw-error';
      const second = await auto.ensureInstalled();
      assert.equal(second.action, 'failed');
      assert.equal(second.reason, 'unexpected-error');
      assert.equal(JSON.stringify(second).includes(secretFragment), false);
      assert.equal(stateStore.writes.length, 0);

      mode = 'ok';
      const third = await auto.ensureInstalled();
      assert.equal(third.action, 'up_to_date');
      assert.deepEqual(third.playbook, { status: 'already_current' });
      assert.equal(stateStore.writes.length, 0);
      assert.equal(stateStore.map.get(CORE_VERSION_KEY), '1.1.0');
      assert.equal(stateStore.map.get(WELCOME_SHOWN_KEY), true);
    }
  });
});

// ============================================================================
// Part C — src/skill-deploy.mjs (Blocker 6 regression tests)
// ============================================================================

describe('Part C: skill-deploy.mjs', () => {
  const skillV1 = '# Worker Orchestrator Playbook v1.0\nTemplate v1.\n';
  const skillV2 = '# Worker Orchestrator Playbook v1.1\nTemplate v2.\n';
  const skillV3 = '# Worker Orchestrator Playbook v1.2\nTemplate v3.\n';
  const fixedNow = new Date(2026, 4, 3, 9, 5);
  const fixedStamp = '20260503-0905';

  async function makeSkillFixture(t, prefix = 'orch-skill-test-') {
    const dir = await makeTempDir(t, prefix);
    return {
      dir,
      targetPath: join(dir, '.gemini', 'config', 'skills', 'worker-orchestrator-playbook', 'SKILL.md'),
      receiptPath: join(dir, '.config', 'agent-bridge', 'skill-receipt.json'),
      lockPath: join(dir, '.config', 'agent-bridge', 'skill.lock'),
      legacySkillDir: join(dir, '.gemini', 'config', 'skills', 'worker-orchestrator'),
      legacyBackupParent: join(dir, '.gemini', 'config', 'backups'),
    };
  }

  test('installed_fresh writes SKILL.md and receipt, then already_current backfills missing receipt without backup', async t => {
    const fx = await makeSkillFixture(t, 'orch-skill-fresh-');
    const fresh = await deployPlaybookSkill({
      bundledText: skillV1,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      now: fixedNow,
    });

    assert.deepEqual(fresh, {
      status: 'installed_fresh',
      targetPath: fx.targetPath,
      backupPath: null,
      receiptPath: fx.receiptPath,
      retiredLegacyPath: null,
    });
    assert.equal(await readFile(fx.targetPath, 'utf8'), skillV1);
    assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
      managedSha256: sha256Text(skillV1),
      updatedAt: fixedNow.toISOString(),
    });

    // Remove receipt and re-run with identical bundledText -> already_current backfills receipt without backup
    await rm(fx.receiptPath);
    const backfillNow = new Date(2026, 4, 4, 10, 15);
    const current = await deployPlaybookSkill({
      bundledText: skillV1,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      now: backfillNow,
    });
    assert.deepEqual(current, {
      status: 'already_current',
      targetPath: fx.targetPath,
      backupPath: null,
      receiptPath: fx.receiptPath,
      retiredLegacyPath: null,
    });
    assert.deepEqual(await readdir(dirname(fx.targetPath)), ['SKILL.md']);
    assert.deepEqual(JSON.parse(await readFile(fx.receiptPath, 'utf8')), {
      managedSha256: sha256Text(skillV1),
      updatedAt: backfillNow.toISOString(),
    });
  });

  test('managed upgrade creates same-minute collision-safe .bak.<stamp> and -1 backups and preserves custom edits', async t => {
    const fx = await makeSkillFixture(t, 'orch-skill-upgrade-');
    await deployPlaybookSkill({
      bundledText: skillV1,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      now: fixedNow,
    });

    // Two upgrades in the exact same minute -> .bak.<stamp> and .bak.<stamp>-1
    const up1 = await deployPlaybookSkill({
      bundledText: skillV2,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      now: fixedNow,
    });
    const up2 = await deployPlaybookSkill({
      bundledText: skillV3,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      now: fixedNow,
    });

    const bak0 = `${fx.targetPath}.bak.${fixedStamp}`;
    const bak1 = `${fx.targetPath}.bak.${fixedStamp}-1`;
    assert.equal(up1.status, 'upgraded');
    assert.equal(up1.backupPath, bak0);
    assert.equal(up2.status, 'upgraded');
    assert.equal(up2.backupPath, bak1);
    assert.equal(await readFile(bak0, 'utf8'), skillV1);
    assert.equal(await readFile(bak1, 'utf8'), skillV2);
    assert.equal(await readFile(fx.targetPath, 'utf8'), skillV3);

    // User customizes SKILL.md -> preserved_custom leaves file and receipt untouched
    const customSkill = '# Custom Playbook\nKeep user instructions.\n';
    const receiptBefore = await readFile(fx.receiptPath, 'utf8');
    await writeFile(fx.targetPath, customSkill, 'utf8');

    const preserved = await deployPlaybookSkill({
      bundledText: '# Worker Orchestrator Playbook v2.0\n',
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      now: new Date(2026, 4, 5, 11, 0),
    });
    assert.deepEqual(preserved, {
      status: 'preserved_custom',
      targetPath: fx.targetPath,
      backupPath: null,
      receiptPath: fx.receiptPath,
      retiredLegacyPath: null,
    });
    assert.equal(await readFile(fx.targetPath, 'utf8'), customSkill);
    assert.equal(await readFile(fx.receiptPath, 'utf8'), receiptBefore);
  });

  test('retires legacy skills/worker-orchestrator directory into backups/skills-worker-orchestrator-retired-<stamp>', async t => {
    const fx = await makeSkillFixture(t, 'orch-skill-legacy-');
    const legacyContent = '# Legacy worker-orchestrator skill\n';
    await mkdir(fx.legacySkillDir, { recursive: true });
    await writeFile(join(fx.legacySkillDir, 'SKILL.md'), legacyContent, 'utf8');

    const res = await deployPlaybookSkill({
      bundledText: skillV1,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      legacySkillDir: fx.legacySkillDir,
      legacyBackupParent: fx.legacyBackupParent,
      now: fixedNow,
    });

    const expectedRetired = join(fx.legacyBackupParent, `skills-worker-orchestrator-retired-${fixedStamp}`);
    assert.equal(res.status, 'installed_fresh');
    assert.equal(res.retiredLegacyPath, expectedRetired);
    await assert.rejects(lstat(fx.legacySkillDir), { code: 'ENOENT' });
    assert.equal(await readFile(join(expectedRetired, 'SKILL.md'), 'utf8'), legacyContent);
    assert.equal(await readFile(fx.targetPath, 'utf8'), skillV1);

    // Same-minute collision on legacy directory retirement allocates -1 suffix
    const legacyContent2 = '# Second legacy skill snapshot\n';
    await mkdir(fx.legacySkillDir, { recursive: true });
    await writeFile(join(fx.legacySkillDir, 'SKILL.md'), legacyContent2, 'utf8');

    const res2 = await deployPlaybookSkill({
      bundledText: skillV1,
      targetPath: fx.targetPath,
      receiptPath: fx.receiptPath,
      lockPath: fx.lockPath,
      legacySkillDir: fx.legacySkillDir,
      legacyBackupParent: fx.legacyBackupParent,
      now: fixedNow,
    });
    const expectedRetired2 = join(fx.legacyBackupParent, `skills-worker-orchestrator-retired-${fixedStamp}-1`);
    assert.equal(res2.status, 'already_current');
    assert.equal(res2.retiredLegacyPath, expectedRetired2);
    assert.equal(await readFile(join(expectedRetired, 'SKILL.md'), 'utf8'), legacyContent);
    assert.equal(await readFile(join(expectedRetired2, 'SKILL.md'), 'utf8'), legacyContent2);
  });

  test('rejects symlinked ancestor directories with ELOOP in deployPlaybookSkill and cleanupPlaybookSkill', { skip: IS_WINDOWS }, async t => {
    const fx = await makeSkillFixture(t, 'orch-skill-sym-');
    const outsideDir = join(fx.dir, 'outside', 'sensitive-skills');
    const outsideSkill = join(outsideDir, 'worker-orchestrator-playbook', 'SKILL.md');
    await mkdir(dirname(outsideSkill), { recursive: true });
    await writeFile(outsideSkill, skillV1, 'utf8');

    const skillsLink = join(fx.dir, '.gemini', 'config', 'skills');
    await mkdir(dirname(skillsLink), { recursive: true });
    await symlink(outsideDir, skillsLink, 'dir');

    await assert.rejects(
      deployPlaybookSkill({
        bundledText: skillV2,
        targetPath: fx.targetPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        knownManagedHashes: [sha256Text(skillV1)],
        now: fixedNow,
      }),
      { code: 'ELOOP' },
    );

    await assert.rejects(
      cleanupPlaybookSkill({
        targetPath: fx.targetPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        knownManagedHashes: [sha256Text(skillV1)],
        now: fixedNow,
      }),
      { code: 'ELOOP' },
    );

    assert.equal(await readFile(outsideSkill, 'utf8'), skillV1);
    await assert.rejects(access(fx.receiptPath), { code: 'ENOENT' });
  });

  test('cleanupPlaybookSkill removes managed skill with backup and preserves customized skill', async t => {
    // 1. Managed skill -> backed up and removed along with receipt
    {
      const fx = await makeSkillFixture(t, 'orch-skill-clean-managed-');
      await deployPlaybookSkill({
        bundledText: skillV1,
        targetPath: fx.targetPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        now: fixedNow,
      });

      const cleaned = await cleanupPlaybookSkill({
        targetPath: fx.targetPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        now: fixedNow,
      });
      const expectedBackup = `${fx.targetPath}.bak.${fixedStamp}`;
      assert.deepEqual(cleaned, {
        removed: true,
        preservedCustom: false,
        targetPath: fx.targetPath,
        backupPath: expectedBackup,
        receiptRemoved: true,
      });
      await assert.rejects(lstat(fx.targetPath), { code: 'ENOENT' });
      await assert.rejects(lstat(fx.receiptPath), { code: 'ENOENT' });
      assert.equal(await readFile(expectedBackup, 'utf8'), skillV1);
    }

    // 2. Customized skill -> preserved byte-for-byte, receipt removed, no backup
    {
      const fx = await makeSkillFixture(t, 'orch-skill-clean-custom-');
      await deployPlaybookSkill({
        bundledText: skillV1,
        targetPath: fx.targetPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        now: fixedNow,
      });
      const customSkill = '# Custom Playbook\nDo not delete.\n';
      await writeFile(fx.targetPath, customSkill, 'utf8');

      const cleaned = await cleanupPlaybookSkill({
        targetPath: fx.targetPath,
        receiptPath: fx.receiptPath,
        lockPath: fx.lockPath,
        now: fixedNow,
      });
      assert.deepEqual(cleaned, {
        removed: false,
        preservedCustom: true,
        targetPath: fx.targetPath,
        backupPath: null,
        receiptRemoved: true,
      });
      assert.equal(await readFile(fx.targetPath, 'utf8'), customSkill);
      await assert.rejects(lstat(fx.receiptPath), { code: 'ENOENT' });
      assert.deepEqual(await readdir(dirname(fx.targetPath)), ['SKILL.md']);
    }
  });
});

// ============================================================================
// Part D — Windows setup.py & POSIX install.sh / uninstall.sh live tests
// ============================================================================

async function stageWindowsPayload(dstDir, { version = '1.1.0', overrides = {} } = {}) {
  await mkdir(dstDir, { recursive: true });
  for (const name of WINDOWS_ALLOWLIST) {
    const dest = join(dstDir, name);
    if (Object.hasOwn(overrides, name)) {
      await writeFile(dest, overrides[name], 'utf8');
    } else {
      await copyFile(join(WINDOWS_SRC_DIR, name), dest);
    }
  }
  const manifest = buildWindowsManifest(dstDir, { version });
  const manifestJson = `${JSON.stringify(manifest)}\n`;
  await writeFile(join(dstDir, 'manifest.json'), manifestJson, 'utf8');
  const manifestDigest = createHash('sha256').update(manifestJson, 'utf8').digest('hex');
  return {
    dir: dstDir,
    setupPath: join(dstDir, 'setup.py'),
    manifest,
    manifestDigest,
  };
}

async function makeIsolatedWindowsEnv(t, prefix) {
  const rawTemp = await makeTempDir(t, prefix);
  const root = await realpath(rawTemp);
  const home = join(root, 'home');
  const local = join(home, 'AppData', 'Local');
  await mkdir(local, { recursive: true, mode: 0o700 });
  const base = join(local, 'AgentBridge');
  const env = {
    PATH: process.env.PATH || '',
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: local,
    TEMP: root,
    TMP: root,
  };
  return {
    root,
    home,
    local,
    base,
    env,
    activeRule: join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md'),
    parkedRule: join(home, '.config', 'agent-bridge', 'rule.disabled.md'),
    skillPath: join(home, '.gemini', 'config', 'skills', 'worker-orchestrator-playbook', 'SKILL.md'),
    skillReceipt: join(home, '.config', 'agent-bridge', 'skill-receipt.json'),
  };
}

describe('Part D: Windows setup.py & POSIX install.sh/uninstall.sh lifecycle', () => {
  test('Windows setup.py fresh install deploys launch.py (orch + repo-map), rule, and playbook SKILL.md + skill-receipt.json', { skip: IS_WINDOWS }, async t => {
    const fx = await makeIsolatedWindowsEnv(t, 'orch-win-fresh-');
    const payload = await stageWindowsPayload(join(fx.root, 'payload'), { version: '1.1.0' });

    const { stdout } = await execFileAsync(
      'python3',
      ['-I', '-B', payload.setupPath, 'install'],
      { env: fx.env },
    );
    const res = JSON.parse(stdout.trim());
    assert.equal(res.exitCode, 0);
    assert.equal(res.reason, null);
    assert.deepEqual(res.status, { installed: true, state: 'ready', reason: null });

    const installedLaunch = await readFile(join(fx.base, 'launch.py'), 'utf8');
    assert.match(installedLaunch, /"orch"\s*:\s*"orch"/);
    assert.match(installedLaunch, /"repo-map"\s*:\s*"repo_map"/);
    assert.equal(
      await readFile(fx.activeRule, 'utf8'),
      await readFile(join(WINDOWS_SRC_DIR, 'worker-orchestrator.md'), 'utf8'),
    );

    const expectedSkill = await readFile(join(WINDOWS_SRC_DIR, 'SKILL.md'), 'utf8');
    assert.equal(await readFile(fx.skillPath, 'utf8'), expectedSkill);
    const skillReceipt = JSON.parse(await readFile(fx.skillReceipt, 'utf8'));
    assert.equal(skillReceipt.managedSha256, sha256Text(expectedSkill));
    assert.equal(typeof skillReceipt.updatedAt, 'string');
  });

  test('Windows setup.py upgrades owned launch.py from simulated v1.0.3 so launch.py orch and repo-map succeed', { skip: IS_WINDOWS }, async t => {
    const fx = await makeIsolatedWindowsEnv(t, 'orch-win-upgrade-');
    const currentLaunch = await readFile(join(WINDOWS_SRC_DIR, 'launch.py'), 'utf8');
    const legacyLaunch = currentLaunch
      .replace(/^\s*"orch":\s*"orch",\r?\n/m, '')
      .replace(/^\s*"repo-map":\s*"repo_map",\r?\n/m, '');
    assert.notEqual(legacyLaunch, currentLaunch);

    // Seed simulated v1.0.3 installation with old versions/<old_digest>, old launch.py, old receipt, and current.json
    const oldPayload = await stageWindowsPayload(join(fx.root, 'payload-v103'), {
      version: '1.0.3',
      overrides: { 'launch.py': legacyLaunch },
    });
    const oldVersionDir = join(fx.base, 'versions', oldPayload.manifestDigest);
    const receiptsDir = join(fx.base, 'receipts');
    await mkdir(oldVersionDir, { recursive: true, mode: 0o700 });
    await mkdir(receiptsDir, { recursive: true, mode: 0o700 });
    for (const name of [...WINDOWS_ALLOWLIST, 'manifest.json']) {
      await copyFile(join(oldPayload.dir, name), join(oldVersionDir, name));
    }
    await writeFile(join(fx.base, 'launch.py'), legacyLaunch, 'utf8');
    const oldLaunchHash = sha256Text(legacyLaunch);
    const prefix = `versions/${oldPayload.manifestDigest}/`;
    const ownedFiles = [
      ...oldPayload.manifest.files.map(entry => ({ path: prefix + entry.path, sha256: entry.sha256 })),
      { path: `${prefix}manifest.json`, sha256: oldPayload.manifestDigest },
      { path: 'launch.py', sha256: oldLaunchHash },
    ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const oldReceipt = {
      schema: 1,
      protocol: 1,
      version: '1.0.3',
      digest: oldPayload.manifestDigest,
      previous: null,
      files: ownedFiles,
      ruleHash: null,
      timestamp: '2026-01-01T00:00:00+00:00',
    };
    await writeFile(
      join(receiptsDir, `${oldPayload.manifestDigest}.json`),
      `${JSON.stringify(oldReceipt)}\n`,
      'utf8',
    );
    await writeFile(
      join(fx.base, 'current.json'),
      `${JSON.stringify({ schema: 1, digest: oldPayload.manifestDigest })}\n`,
      'utf8',
    );

    // Pre-upgrade check: old launch.py does NOT accept orch
    await assert.rejects(
      execFileAsync('python3', ['-I', '-B', join(fx.base, 'launch.py'), 'orch', 'status', '--json'], { env: fx.env }),
      err => err.code === 2,
    );

    // Run current setup.py install -> must upgrade owned base/launch.py and update receipt
    const newPayload = await stageWindowsPayload(join(fx.root, 'payload-current'), { version: '1.1.0' });
    const { stdout: installOut } = await execFileAsync(
      'python3',
      ['-I', '-B', newPayload.setupPath, 'install'],
      { env: fx.env },
    );
    const installRes = JSON.parse(installOut.trim());
    assert.equal(installRes.exitCode, 0);
    assert.deepEqual(installRes.status, { installed: true, state: 'ready', reason: null });

    const upgradedLaunch = await readFile(join(fx.base, 'launch.py'), 'utf8');
    assert.equal(sha256Text(upgradedLaunch), sha256Text(currentLaunch));
    assert.notEqual(sha256Text(upgradedLaunch), oldLaunchHash);

    const currentPointer = JSON.parse(await readFile(join(fx.base, 'current.json'), 'utf8'));
    assert.equal(currentPointer.digest, newPayload.manifestDigest);
    const newReceipt = JSON.parse(
      await readFile(join(receiptsDir, `${newPayload.manifestDigest}.json`), 'utf8'),
    );
    assert.equal(newReceipt.previous, oldPayload.manifestDigest);
    assert.equal(
      newReceipt.files.find(entry => entry.path === 'launch.py')?.sha256,
      sha256Text(currentLaunch),
    );

    // Upgraded launch.py supports both `orch status --json` and `repo-map <dir>` with exit 0
    const { stdout: orchOut } = await execFileAsync(
      'python3',
      ['-I', '-B', join(fx.base, 'launch.py'), 'orch', 'status', '--json'],
      { env: fx.env },
    );
    const orchStatus = JSON.parse(orchOut.trim());
    assert.equal(orchStatus.ok, true);
    assert.equal(orchStatus.state, 'enabled');

    const sampleDir = join(fx.root, 'sample-repo');
    await mkdir(sampleDir, { recursive: true });
    await writeFile(join(sampleDir, 'app.mjs'), 'export function sampleEntry() {\n  return 42;\n}\n', 'utf8');
    const { stdout: mapOut } = await execFileAsync(
      'python3',
      ['-I', '-B', join(fx.base, 'launch.py'), 'repo-map', sampleDir, '--json'],
      { env: fx.env },
    );
    const repoMap = JSON.parse(mapOut.trim());
    assert.equal(repoMap.fileCount, 1);
    assert.deepEqual(repoMap.files[0].symbols, ['sampleEntry']);
  });

  test('Windows setup.py uninstall removes both parked rule.disabled.md and managed SKILL.md', { skip: IS_WINDOWS }, async t => {
    const fx = await makeIsolatedWindowsEnv(t, 'orch-win-uninstall-');
    const payload = await stageWindowsPayload(join(fx.root, 'payload'), { version: '1.1.0' });

    await execFileAsync('python3', ['-I', '-B', payload.setupPath, 'install'], { env: fx.env });
    assert.equal((await lstat(fx.activeRule)).isFile(), true);
    assert.equal((await lstat(fx.skillPath)).isFile(), true);

    // Park the managed rule via `launch.py orch off --json` -> rule.disabled.md
    const { stdout: offOut } = await execFileAsync(
      'python3',
      ['-I', '-B', join(fx.base, 'launch.py'), 'orch', 'off', '--json'],
      { env: fx.env },
    );
    const offRes = JSON.parse(offOut.trim());
    assert.equal(offRes.ok, true);
    assert.equal(offRes.state, 'disabled');
    assert.equal(offRes.changed, true);
    await assert.rejects(lstat(fx.activeRule), { code: 'ENOENT' });
    assert.equal((await lstat(fx.parkedRule)).isFile(), true);

    // Uninstall must remove BOTH parked rule.disabled.md AND managed SKILL.md (+ skill-receipt.json)
    const { stdout: uninstallOut } = await execFileAsync(
      'python3',
      ['-I', '-B', payload.setupPath, 'uninstall'],
      { env: fx.env },
    );
    const uninstallRes = JSON.parse(uninstallOut.trim());
    assert.equal(uninstallRes.exitCode, 0);
    assert.deepEqual(uninstallRes.status, { installed: false, state: 'absent', reason: null });

    await assert.rejects(lstat(fx.parkedRule), { code: 'ENOENT' });
    await assert.rejects(lstat(fx.activeRule), { code: 'ENOENT' });
    await assert.rejects(lstat(fx.skillPath), { code: 'ENOENT' });
    await assert.rejects(lstat(fx.skillReceipt), { code: 'ENOENT' });
    await assert.rejects(lstat(join(fx.base, 'launch.py')), { code: 'ENOENT' });
  });

  test('POSIX install.sh enforces 0700 rules dir under umask 0002, retires legacy skill, upgrades managed 644, preserves custom, and uninstall.sh cleans up', { skip: IS_WINDOWS }, async t => {
    const rawTemp = await makeTempDir(t, 'orch-posix-install-');
    const prefix = await realpath(rawTemp);
    const env = { ...process.env, HOME: prefix };

    // Pre-seed legacy `.gemini/config/skills/worker-orchestrator` directory
    const legacyDir = join(prefix, '.gemini', 'config', 'skills', 'worker-orchestrator');
    const legacyContent = '# Legacy worker-orchestrator skill\n';
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(join(legacyDir, 'SKILL.md'), legacyContent, 'utf8');

    // 1. Fresh install in subshell with umask 0002
    await execFileAsync(
      'bash',
      ['-c', 'umask 0002 && bash "$1" --prefix "$2"', '_', INSTALL_SH_PATH, prefix],
      { env },
    );

    const rulesDir = join(prefix, '.gemini', 'config', 'rules');
    const rulesStat = await stat(rulesDir);
    assert.equal(rulesStat.mode & 0o777, 0o700);
    assert.equal(rulesStat.mode & 0o022, 0);

    const orchBin = join(prefix, '.local', 'bin', 'orch');
    const { stdout: orchOut } = await execFileAsync(orchBin, ['status', '--json'], { env });
    const orchRes = JSON.parse(orchOut.trim());
    assert.equal(orchRes.ok, true);
    assert.equal(orchRes.state, 'enabled');

    const skillPath = join(prefix, '.gemini', 'config', 'skills', 'worker-orchestrator-playbook', 'SKILL.md');
    const bundledSkill = await readFile(
      join(REPO_ROOT, 'worker-orchestrator', 'skill', 'worker-orchestrator-playbook', 'SKILL.md'),
      'utf8',
    );
    assert.equal(await readFile(skillPath, 'utf8'), bundledSkill);

    // Legacy directory retired into `.gemini/config/backups/skills-worker-orchestrator-retired-*`
    await assert.rejects(lstat(legacyDir), { code: 'ENOENT' });
    const backupsDir = join(prefix, '.gemini', 'config', 'backups');
    const retiredEntries = (await readdir(backupsDir)).filter(name =>
      name.startsWith('skills-worker-orchestrator-retired-'),
    );
    assert.equal(retiredEntries.length, 1);
    assert.equal(await readFile(join(backupsDir, retiredEntries[0], 'SKILL.md'), 'utf8'), legacyContent);

    // 2. Simulate an older managed 644 rule whose SHA-256 matches its receipt -> re-run without --force updates with backup
    const rulePath = join(rulesDir, 'worker-orchestrator.md');
    const ruleReceiptPath = join(
      prefix,
      '.local',
      'share',
      'agent-bridge',
      'installed',
      '.gemini',
      'config',
      'rules',
      'worker-orchestrator.md',
    );
    const bundledRule = await readFile(
      join(REPO_ROOT, 'worker-orchestrator', 'rule', 'worker-orchestrator.md'),
      'utf8',
    );
    const olderManagedRule = '# Older managed rule v1.0.3\n';
    await writeFile(rulePath, olderManagedRule, 'utf8');
    await writeFile(ruleReceiptPath, `${sha256Text(olderManagedRule)}\n`, 'utf8');

    const { stdout: upgradeOut } = await execFileAsync(
      'bash',
      ['-c', 'umask 0002 && bash "$1" --prefix "$2"', '_', INSTALL_SH_PATH, prefix],
      { env },
    );
    assert.equal(await readFile(rulePath, 'utf8'), bundledRule);
    assert.equal((await readFile(ruleReceiptPath, 'utf8')).trim(), sha256Text(bundledRule));
    assert.match(upgradeOut, /sao lưu 1\./);
    const backupRoot = join(prefix, '.agent-bridge-backups');
    const backupRuns = (await readdir(backupRoot)).filter(name => name.startsWith('install-'));
    assert.equal(backupRuns.length, 1);
    assert.equal(
      await readFile(join(backupRoot, backupRuns[0], '.gemini', 'config', 'rules', 'worker-orchestrator.md'), 'utf8'),
      olderManagedRule,
    );

    // 3. Edit rule as user (receipt no longer matches) -> re-run without --force skips user-modified file
    const userCustomRule = '# User customized orchestrator rule\nDo not overwrite!\n';
    await writeFile(rulePath, userCustomRule, 'utf8');
    const { stdout: customOut } = await execFileAsync(
      'bash',
      ['-c', 'umask 0002 && bash "$1" --prefix "$2"', '_', INSTALL_SH_PATH, prefix],
      { env },
    );
    assert.match(customOut, /Bỏ qua tệp global đã sửa/);
    assert.equal(await readFile(rulePath, 'utf8'), userCustomRule);

    // 4. Run uninstall.sh -> removes managed bins + SKILL.md cleanly while preserving user-modified rule
    await execFileAsync('bash', [UNINSTALL_SH_PATH, '--prefix', prefix], { env });
    await assert.rejects(lstat(orchBin), { code: 'ENOENT' });
    await assert.rejects(lstat(join(prefix, '.local', 'bin', 'worker-bridge')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(prefix, '.local', 'bin', 'repo-map')), { code: 'ENOENT' });
    await assert.rejects(lstat(skillPath), { code: 'ENOENT' });
    assert.equal(await readFile(rulePath, 'utf8'), userCustomRule);
  });
});

// ============================================================================
// Part E — path-guard.mjs & rule.mjs security regressions
// ============================================================================

describe('Part E: path-guard.mjs & rule.mjs security regressions', () => {
  test('assertNoSymlinkAncestors rejects relative leading/excess .. traversal and leaf /. or /.. with ELOOP', { skip: IS_WINDOWS }, async t => {
    const rawRoot = await makeTempDir(t, 'orch-rel-traversal-');
    const root = await realpath(rawRoot);
    const outside = join(root, 'outside');
    const workCwd = join(root, 'work-cwd');
    const safeDir = join(root, 'safe-dir');
    await mkdir(outside, { recursive: true });
    await mkdir(workCwd, { recursive: true });
    await mkdir(safeDir, { recursive: true });
    await symlink(outside, join(root, 'evil-link'), 'dir');
    await symlink(outside, join(workCwd, 'evil-link'), 'dir');
    await symlink(outside, join(safeDir, 'evil-link'), 'dir');

    const pathGuardUrl = pathToFileURL(join(REPO_ROOT, 'src', 'path-guard.mjs')).href;
    const childScript = `
      import assert from 'node:assert/strict';
      const { assertNoSymlinkAncestors } = await import(process.env.TEST_PATH_GUARD_URL);
      const root = process.env.TEST_ROOT;
      const workCwd = process.env.TEST_WORK_CWD;
      const excessPrefix = '../'.repeat(24);
      const badRelative = [
        '../evil-link/../work-cwd/target.md',
        '../evil-link/..',
        '../evil-link/.',
        'evil-link/.',
        'evil-link/..',
        excessPrefix + root.replace(/^\\/+/, '') + '/evil-link/../work-cwd/target.md',
      ];
      for (const candidate of badRelative) {
        await assert.rejects(assertNoSymlinkAncestors(candidate), { code: 'ELOOP' }, candidate);
      }
      await assertNoSymlinkAncestors('./target.md');
      await assertNoSymlinkAncestors(excessPrefix + workCwd.replace(/^\\/+/, '') + '/target.md');
      console.log('OK');
    `;

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', childScript],
      {
        cwd: workCwd,
        env: {
          ...process.env,
          TEST_PATH_GUARD_URL: pathGuardUrl,
          TEST_ROOT: root,
          TEST_WORK_CWD: workCwd,
        },
      },
    );
    assert.equal(stdout.trim(), 'OK');

    // In-process absolute leaf /. and /.. (raw unnormalized strings) reject with ELOOP
    const evilAbs = join(safeDir, 'evil-link');
    await assert.rejects(assertNoSymlinkAncestors(`${evilAbs}/.`), { code: 'ELOOP' });
    await assert.rejects(assertNoSymlinkAncestors(`${evilAbs}/..`), { code: 'ELOOP' });
    await assertNoSymlinkAncestors(join(safeDir, 'clean-target.md'));
  });

  test('assertNoSymlinkAncestors handles Windows extended drive and UNC paths cleanly', async () => {
    const dirStat = { isSymbolicLink: () => false, isDirectory: () => true };
    const linkStat = { isSymbolicLink: () => true, isDirectory: () => false };
    const makeMockLstat = entries => {
      const probed = [];
      const lstatFn = async target => {
        probed.push(target);
        if (Object.hasOwn(entries, target)) return entries[target];
        throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
      };
      return { lstatFn, probed };
    };

    // 1. \\?\C:\safe\evil-link\..\file.md rejects with ELOOP and preserves \\?\C:\ prefix
    {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\C:\\safe': dirStat,
        '\\\\?\\C:\\safe\\evil-link': linkStat,
      });
      await assert.rejects(
        assertNoSymlinkAncestors('\\\\?\\C:\\safe\\evil-link\\..\\file.md', { platform: 'win32', lstatFn }),
        { code: 'ELOOP' },
      );
      assert.deepEqual(probed, ['\\\\?\\C:\\safe', '\\\\?\\C:\\safe\\evil-link']);
    }

    // 2. \\?\C:\safe\evil-link\. and \\?\C:\safe\evil-link\.. reject with ELOOP
    for (const leaf of ['\\\\?\\C:\\safe\\evil-link\\.', '\\\\?\\C:\\safe\\evil-link\\..']) {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\C:\\safe': dirStat,
        '\\\\?\\C:\\safe\\evil-link': linkStat,
      });
      await assert.rejects(
        assertNoSymlinkAncestors(leaf, { platform: 'win32', lstatFn }),
        { code: 'ELOOP' },
        leaf,
      );
      assert.deepEqual(probed, ['\\\\?\\C:\\safe', '\\\\?\\C:\\safe\\evil-link']);
    }

    // 3. Excess .. on extended drive path never probes \\?\ or \\?\file.md
    {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\C:\\safe': dirStat,
      });
      await assertNoSymlinkAncestors('\\\\?\\C:\\safe\\..\\..\\..\\file.md', { platform: 'win32', lstatFn });
      assert.deepEqual(probed, ['\\\\?\\C:\\safe']);
      assert.equal(probed.includes('\\\\?\\'), false);
      assert.equal(probed.includes('\\\\?\\file.md'), false);
    }

    // 4. \\?\UNC\server\share\safe\evil-link\..\file.md rejects on evil-link without probing server/share
    {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\UNC\\server\\share\\safe': dirStat,
        '\\\\?\\UNC\\server\\share\\safe\\evil-link': linkStat,
      });
      await assert.rejects(
        assertNoSymlinkAncestors('\\\\?\\UNC\\server\\share\\safe\\evil-link\\..\\file.md', {
          platform: 'win32',
          lstatFn,
        }),
        { code: 'ELOOP' },
      );
      assert.deepEqual(probed, [
        '\\\\?\\UNC\\server\\share\\safe',
        '\\\\?\\UNC\\server\\share\\safe\\evil-link',
      ]);
      assert.equal(probed.includes('\\\\?\\UNC\\server'), false);
      assert.equal(probed.includes('\\\\?\\UNC\\server\\share'), false);
    }

    // 5. Clean \\?\C:\safe\dir\file.md succeeds
    {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\C:\\safe': dirStat,
        '\\\\?\\C:\\safe\\dir': dirStat,
      });
      await assertNoSymlinkAncestors('\\\\?\\C:\\safe\\dir\\file.md', { platform: 'win32', lstatFn });
      assert.deepEqual(probed, ['\\\\?\\C:\\safe', '\\\\?\\C:\\safe\\dir']);
    }
  });

  test('assertNoSymlinkAncestors enforces Darwin-only SIP symlink allowlist and dynamic .. resolution', async () => {
    const dirStat = { isSymbolicLink: () => false, isDirectory: () => true };
    const linkStat = { isSymbolicLink: () => true, isDirectory: () => false };
    const makeSipMocks = linkTargets => ({
      lstatFn: async target => {
        const normalized = target.replace(/\\/g, '/');
        return Object.hasOwn(linkTargets, normalized) ? linkStat : dirStat;
      },
      realpathFn: async target => {
        const normalized = target.replace(/\\/g, '/');
        if (Object.hasOwn(linkTargets, normalized)) return linkTargets[normalized];
        return normalized;
      },
    });

    const sipMocks = makeSipMocks({
      '/var': '/private/var',
      '/tmp': '/private/tmp',
      '/etc': '/private/etc',
    });

    // Darwin ALLOWS genuine SIP top-level symlinks
    await assertNoSymlinkAncestors('/var/folders/a/file.md', { ...sipMocks, platform: 'darwin' });
    await assertNoSymlinkAncestors('/tmp/a/file.md', { ...sipMocks, platform: 'darwin' });
    await assertNoSymlinkAncestors('/etc/a/file.md', { ...sipMocks, platform: 'darwin' });

    // Darwin REJECTS spoofed /var target, non-SIP /opt, and nested /private/var/sub symlinks
    await assert.rejects(
      assertNoSymlinkAncestors('/var/folders/a/file.md', {
        ...makeSipMocks({ '/var': '/evil/var' }),
        platform: 'darwin',
      }),
      { code: 'ELOOP' },
    );
    await assert.rejects(
      assertNoSymlinkAncestors('/opt/a/file.md', {
        ...makeSipMocks({ '/opt': '/private/opt' }),
        platform: 'darwin',
      }),
      { code: 'ELOOP' },
    );
    await assert.rejects(
      assertNoSymlinkAncestors('/var/sub/a/file.md', {
        ...makeSipMocks({ '/var': '/private/var', '/private/var/sub': '/evil/sub' }),
        platform: 'darwin',
      }),
      { code: 'ELOOP' },
    );

    // Darwin SIP rewrite + dynamic .. resolution: /var/.. walks from /private, catching /private/evil-link
    const sipEscapeMocks = makeSipMocks({
      '/var': '/private/var',
      '/tmp': '/private/tmp',
      '/etc': '/private/etc',
      '/private/evil-link': '/outside/evil',
    });
    for (const candidate of [
      '/var/../evil-link/file.md',
      '/var/folders/../../evil-link/file.md',
      '/tmp/../evil-link/file.md',
      '/etc/../evil-link/file.md',
    ]) {
      await assert.rejects(
        assertNoSymlinkAncestors(candidate, { ...sipEscapeMocks, platform: 'darwin' }),
        { code: 'ELOOP' },
        candidate,
      );
    }

    // Verify /var/../safe/file.md probes /private/safe (not /safe) after SIP rewrite
    const probedDarwin = [];
    await assertNoSymlinkAncestors('/var/../safe/file.md', {
      platform: 'darwin',
      lstatFn: async target => {
        probedDarwin.push(target);
        return target === '/var' ? linkStat : dirStat;
      },
      realpathFn: async target => (target === '/var' ? '/private/var' : target),
    });
    assert.deepEqual(probedDarwin, ['/var', '/private/safe']);

    // Linux and Win32 REJECT even when /var, /tmp, /etc point to /private/*
    for (const platform of ['linux', 'win32']) {
      for (const candidate of ['/var/folders/a/file.md', '/tmp/a/file.md', '/etc/a/file.md']) {
        await assert.rejects(
          assertNoSymlinkAncestors(candidate, { ...sipMocks, platform }),
          { code: 'ELOOP' },
          `${platform}:${candidate}`,
        );
      }
    }
  });

  test('POSIX ./C: symlink directory is rejected on linux/darwin without win32 path sniffing', { skip: IS_WINDOWS }, async t => {
    const rawRoot = await makeTempDir(t, 'orch-posix-drive-sym-');
    const root = await realpath(rawRoot);
    const outside = join(root, 'outside');
    const protectedCwd = join(root, '.codex');
    await mkdir(outside, { recursive: true });
    await mkdir(protectedCwd, { recursive: true });
    await symlink(outside, join(root, 'C:'), 'dir');

    const pathGuardUrl = pathToFileURL(join(REPO_ROOT, 'src', 'path-guard.mjs')).href;
    const childScript = `
      import assert from 'node:assert/strict';
      const { assertNoSymlinkAncestors, assertNotProtectedPath } = await import(process.env.TEST_PATH_GUARD_URL);
      for (const platform of ['linux', 'darwin']) {
        for (const candidate of ['C:/target.md', 'C:/sub/target.md']) {
          await assert.rejects(
            assertNoSymlinkAncestors(candidate, { platform }),
            { code: 'ELOOP' },
            platform + ':' + candidate,
          );
        }
      }
      // //?/C:/target.md must stay POSIX on linux/darwin (never sniff to win32)
      for (const platform of ['linux', 'darwin']) {
        const probed = [];
        await assertNoSymlinkAncestors('//?/C:/target.md', {
          platform,
          lstatFn: async target => {
            probed.push(target);
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
        });
        assert.deepEqual(probed, ['/?', '/?/C:'], platform);
      }
      // Under protected cwd (.codex), assertNotProtectedPath must still resolve via posix (not win32)
      process.chdir(process.env.TEST_PROTECTED_CWD);
      for (const platform of ['linux', 'darwin']) {
        assert.throws(() => assertNotProtectedPath('C:/target.md', platform), { code: 'EACCES' }, platform);
      }
      console.log('OK');
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', childScript],
      {
        cwd: root,
        env: {
          ...process.env,
          TEST_PATH_GUARD_URL: pathGuardUrl,
          TEST_PROTECTED_CWD: protectedCwd,
        },
      },
    );
    assert.equal(stdout.trim(), 'OK');
  });

  test('writeExclusiveBackup rejects unsafe stamps, /. and /.. targets, and symlinks when O_NOFOLLOW is 0', async t => {
    const rawDir = await makeTempDir(t, 'orch-backup-stamp-');
    const dir = await realpath(rawDir);
    const targetPath = join(dir, 'nested', 'rule.md');
    for (const badStamp of [
      '2026/05', '2026\\05', '2026:05', '../evil', '2026\0bad',
      '2026 05', '2026*05', '2026;id', '.', '..', '20260503.',
    ]) {
      await assert.rejects(
        writeExclusiveBackup(targetPath, badStamp, '# backup\n', { ensureDir: true }),
        err => err instanceof TypeError && err.code === 'EINVAL',
        `stamp=${JSON.stringify(badStamp)}`,
      );
    }
    assert.deepEqual(await readdir(dir), []);

    const realDir = join(dir, 'real-dir');
    await mkdir(realDir, { recursive: true });
    for (const dirTarget of [`${realDir}/.`, `${realDir}/..`]) {
      await assert.rejects(
        writeExclusiveBackup(dirTarget, '20260503-0905', '# backup\n'),
        { code: 'EISDIR' },
        dirTarget,
      );
    }
    assert.deepEqual(await readdir(realDir), []);

    if (!IS_WINDOWS) {
      const victim = join(dir, 'victim.txt');
      await writeFile(victim, 'untouched\n', 'utf8');
      const liveTarget = join(realDir, 'live.md');
      await symlink(victim, `${liveTarget}.bak.20260503-0905`);
      await assert.rejects(
        writeExclusiveBackup(liveTarget, '20260503-0905', 'overwrite\n', { noFollowFlag: 0 }),
        { code: 'ELOOP' },
      );
      assert.equal(await readFile(victim, 'utf8'), 'untouched\n');

      const danglingTarget = join(realDir, 'dangling.md');
      await symlink(join(dir, 'does-not-exist.txt'), `${danglingTarget}.bak.20260503-0905`);
      await assert.rejects(
        writeExclusiveBackup(danglingTarget, '20260503-0905', 'overwrite\n', { noFollowFlag: 0 }),
        { code: 'ELOOP' },
      );
      await assert.rejects(lstat(join(dir, 'does-not-exist.txt')), { code: 'ENOENT' });
    }
  });

  test('src/rule.mjs Python worker write_backup and rename_exclusive handle collisions, symlinks, ctypes signatures, and unlink rollback', { skip: IS_WINDOWS }, async t => {
    const ruleSource = (await readFile(join(REPO_ROOT, 'src', 'rule.mjs'), 'utf8')).replace(/\r\n/g, '\n');
    const workerMatch = /const worker = String\.raw`([\s\S]*?)`;/.exec(ruleSource);
    assert.ok(workerMatch, 'expected Python worker literal in src/rule.mjs');
    const splitMarker = 'try:\n    print(';
    const splitIdx = workerMatch[1].indexOf(splitMarker);
    assert.ok(splitIdx > 0, 'expected entrypoint marker in src/rule.mjs Python worker');
    const workerDefs = workerMatch[1].slice(0, splitIdx);

    const runPy = async (harnessBody, args = []) => {
      const { stdout } = await execFileAsync(
        'python3',
        ['-B', '-c', `${workerDefs}\n${harnessBody}`, ...args],
      );
      return JSON.parse(stdout.trim());
    };

    // 1. write_backup same-minute collision-safe .bak.<stamp> and -1 suffix without clobbering
    {
      const workDir = await makeTempDir(t, 'orch-rule-py-bak-');
      const res = await runPy(`
work_dir = sys.argv[1]
time.strftime = lambda _fmt: "20260503-0905"
parent = os.open(work_dir, directory)
try:
    write_backup(parent, "rule.md", b"first-copy\\n")
    after_first_bak = open(os.path.join(work_dir, "rule.md.bak"), "rb").read().decode()
    after_first_stamped = open(os.path.join(work_dir, "rule.md.bak.20260503-0905"), "rb").read().decode()
    write_backup(parent, "rule.md", b"second-copy\\n")
finally:
    os.close(parent)
print(json.dumps({"afterFirstBak": after_first_bak, "afterFirstStamped": after_first_stamped}))
`, [workDir]);

      assert.equal(res.afterFirstBak, 'first-copy\n');
      assert.equal(res.afterFirstStamped, 'first-copy\n');
      assert.equal(await readFile(join(workDir, 'rule.md.bak.20260503-0905'), 'utf8'), 'first-copy\n');
      assert.equal(await readFile(join(workDir, 'rule.md.bak.20260503-0905-1'), 'utf8'), 'second-copy\n');
      assert.equal(await readFile(join(workDir, 'rule.md.bak'), 'utf8'), 'second-copy\n');
      assert.deepEqual((await readdir(workDir)).sort(), [
        'rule.md.bak',
        'rule.md.bak.20260503-0905',
        'rule.md.bak.20260503-0905-1',
      ]);
    }

    // 2. write_backup rejects pre-existing live and dangling symlinks at rule.md.bak.20260503-0905
    for (const mode of ['live', 'dangling']) {
      const workDir = await makeTempDir(t, `orch-rule-py-sym-${mode}-`);
      const backupDir = join(workDir, 'rules');
      await mkdir(backupDir, { recursive: true, mode: 0o700 });
      const victim = join(workDir, `victim-${mode}.txt`);
      if (mode === 'live') await writeFile(victim, 'untouched-victim\n', 'utf8');
      await symlink(victim, join(backupDir, 'rule.md.bak.20260503-0905'));

      const res = await runPy(`
backup_dir = sys.argv[1]
time.strftime = lambda _fmt: "20260503-0905"
parent = os.open(backup_dir, directory)
err_type = None
err_msg = None
try:
    write_backup(parent, "rule.md", b"should-not-write\\n")
except Exception as err:
    err_type = type(err).__name__
    err_msg = str(err)
finally:
    os.close(parent)
print(json.dumps({"errType": err_type, "errMsg": err_msg}))
`, [backupDir]);

      assert.equal(res.errType, 'ValueError', mode);
      assert.equal(res.errMsg, 'Unsafe rule file', mode);
      if (mode === 'live') {
        assert.equal(await readFile(victim, 'utf8'), 'untouched-victim\n');
      }
      await assert.rejects(lstat(join(backupDir, 'rule.md.bak')), { code: 'ENOENT' });
      assert.deepEqual(await readdir(backupDir), ['rule.md.bak.20260503-0905']);
    }

    // 3. rename_exclusive sets ctypes argtypes/restype on fake renameat2 AND rolls back target on unlink PermissionError
    {
      const workDir = await makeTempDir(t, 'orch-rule-py-rename-');
      await writeFile(join(workDir, 'src.tmp'), 'rollback-source-data\n', 'utf8');

      const res = await runPy(`
work_dir = sys.argv[1]

# 3a. Verify argtypes and restype on fake libc.renameat2
class FakeRenameAt2:
    def __init__(self):
        self.argtypes = None
        self.restype = None
        self.calls = []
    def __call__(self, *args):
        self.calls.append(args)
        return 0

class FakeLibC:
    def __init__(self, fn):
        self.renameat2 = fn

fake_fn = FakeRenameAt2()
orig_cdll = ctypes.CDLL
orig_platform = sys.platform
try:
    sys.platform = "linux"
    ctypes.CDLL = lambda _name, use_errno=False: FakeLibC(fake_fn)
    rename_exclusive(11, "src.tmp", 22, "dst.md")
    argtypes_ok = fake_fn.argtypes == (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    restype_ok = fake_fn.restype == ctypes.c_int
    call_ok = fake_fn.calls == [(11, b"src.tmp", 22, b"dst.md", 1)]
finally:
    ctypes.CDLL = orig_cdll
    sys.platform = orig_platform

# 3b. Verify rollback when renameat2 is unavailable and os.unlink(source) raises PermissionError
parent = os.open(work_dir, directory)
real_unlink = os.unlink
unlink_calls = []
def flaky_unlink(path, *args, **kwargs):
    unlink_calls.append([path, kwargs.get("dir_fd") == parent])
    if path == "src.tmp":
        raise PermissionError(errno.EACCES, "simulated unlink failure")
    return real_unlink(path, *args, **kwargs)

rollback_err = None
try:
    ctypes.CDLL = lambda _name, use_errno=False: object()
    os.unlink = flaky_unlink
    try:
        rename_exclusive(parent, "src.tmp", parent, "dst.md")
    except PermissionError as err:
        rollback_err = type(err).__name__
finally:
    os.unlink = real_unlink
    ctypes.CDLL = orig_cdll
    os.close(parent)

print(json.dumps({
    "argtypesOk": argtypes_ok,
    "restypeOk": restype_ok,
    "callOk": call_ok,
    "rollbackErr": rollback_err,
    "unlinkCalls": unlink_calls,
}))
`, [workDir]);

      assert.equal(res.argtypesOk, true);
      assert.equal(res.restypeOk, true);
      assert.equal(res.callOk, true);
      assert.equal(res.rollbackErr, 'PermissionError');
      assert.deepEqual(res.unlinkCalls, [['src.tmp', true], ['dst.md', true]]);
      assert.equal(await readFile(join(workDir, 'src.tmp'), 'utf8'), 'rollback-source-data\n');
      assert.equal((await lstat(join(workDir, 'src.tmp'))).nlink, 1);
      await assert.rejects(lstat(join(workDir, 'dst.md')), { code: 'ENOENT' });
    }
  });

  test('trailing path separator bypass is rejected by assertNoSymlinkAncestors and writeExclusiveBackup on POSIX', { skip: IS_WINDOWS }, async t => {
    const rawRoot = await makeTempDir(t, 'orch-trailing-sep-');
    const root = await realpath(rawRoot);
    const outside = join(root, 'outside');
    const realDir = join(root, 'real-dir');
    const evilAbs = join(root, 'evil-link');
    await mkdir(outside, { recursive: true });
    await mkdir(realDir, { recursive: true });
    await writeFile(join(outside, 'keep.txt'), 'untouched\n', 'utf8');
    await symlink(outside, evilAbs, 'dir');

    await assert.rejects(assertNoSymlinkAncestors(`${evilAbs}/`), { code: 'ELOOP' });
    await assert.rejects(
      writeExclusiveBackup(`${evilAbs}/`, '20260503-0905', 'payload'),
      { code: 'ELOOP' },
    );
    assert.deepEqual(await readdir(outside), ['keep.txt']);
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'untouched\n');

    await assert.rejects(
      writeExclusiveBackup(`${realDir}/`, '20260503-0905', 'payload'),
      { code: 'EISDIR' },
    );
    assert.deepEqual(await readdir(realDir), []);
  });

  test('POSIX symlink directory containing literal backslash is rejected with ELOOP', { skip: IS_WINDOWS }, async t => {
    const rawRoot = await makeTempDir(t, 'orch-posix-bslash-');
    const root = await realpath(rawRoot);
    const outside = join(root, 'outside');
    const bsLink = join(root, 'evil\\link');
    await mkdir(outside, { recursive: true });
    await symlink(outside, bsLink, 'dir');

    await assert.rejects(assertNoSymlinkAncestors(join(root, 'evil\\link', 'target.md')), { code: 'ELOOP' });
    await assert.rejects(assertNoSymlinkAncestors(`${bsLink}/`), { code: 'ELOOP' });
  });

  test('Windows trailing separators, forward/mixed-slash extended UNC paths, and drive-relative paths reject symlinks without over-probing', async () => {
    const dirStat = { isSymbolicLink: () => false, isDirectory: () => true };
    const linkStat = { isSymbolicLink: () => true, isDirectory: () => false };
    const makeMockLstat = entries => {
      const probed = [];
      const lstatFn = async target => {
        probed.push(target);
        if (Object.hasOwn(entries, target)) return entries[target];
        throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
      };
      return { lstatFn, probed };
    };

    // 1. Trailing backslash on Windows drive & extended-drive symlink paths rejects with ELOOP
    {
      const { lstatFn, probed } = makeMockLstat({
        'C:\\safe': dirStat,
        'C:\\safe\\evil-link': linkStat,
      });
      await assert.rejects(
        assertNoSymlinkAncestors('C:\\safe\\evil-link\\', { platform: 'win32', lstatFn }),
        { code: 'ELOOP' },
      );
      assert.deepEqual(probed, ['C:\\safe', 'C:\\safe\\evil-link']);
    }
    {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\C:\\safe': dirStat,
        '\\\\?\\C:\\safe\\evil-link': linkStat,
      });
      await assert.rejects(
        assertNoSymlinkAncestors('\\\\?\\C:\\safe\\evil-link\\', { platform: 'win32', lstatFn }),
        { code: 'ELOOP' },
      );
      assert.deepEqual(probed, ['\\\\?\\C:\\safe', '\\\\?\\C:\\safe\\evil-link']);
    }

    // 2. Forward- and mixed-slash extended UNC paths reject symlink without probing server/share
    for (const uncPath of [
      '//?/UNC/server/share/safe/evil-link/../file.md',
      '//?/UNC/server\\share/safe\\evil-link/../file.md',
    ]) {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\UNC\\server\\share\\safe': dirStat,
        '\\\\?\\UNC\\server\\share\\safe\\evil-link': linkStat,
      });
      await assert.rejects(
        assertNoSymlinkAncestors(uncPath, { platform: 'win32', lstatFn }),
        { code: 'ELOOP' },
        uncPath,
      );
      assert.deepEqual(probed, [
        '\\\\?\\UNC\\server\\share\\safe',
        '\\\\?\\UNC\\server\\share\\safe\\evil-link',
      ]);
      assert.equal(probed.includes('\\\\?\\UNC\\server'), false);
      assert.equal(probed.includes('\\\\?\\UNC\\server\\share'), false);
    }

    // 3. Forward-slash extended UNC path with excess .. succeeds without probing server/share
    {
      const { lstatFn, probed } = makeMockLstat({
        '\\\\?\\UNC\\server\\share\\safe': dirStat,
      });
      await assertNoSymlinkAncestors('//?/UNC/server/share/safe/../../../file.md', {
        platform: 'win32',
        lstatFn,
      });
      assert.deepEqual(probed, ['\\\\?\\UNC\\server\\share\\safe']);
      assert.equal(probed.includes('\\\\?\\UNC\\server'), false);
      assert.equal(probed.includes('\\\\?\\UNC\\server\\share'), false);
    }

    // 4. Drive-relative path C:evil-link\file.md rejects with ELOOP when resolved evil-link is a symlink
    {
      const expectedEvilLink = win32.join(win32.resolve('C:.'), 'evil-link');
      const probed = [];
      const lstatFn = async target => {
        probed.push(target);
        if (target === expectedEvilLink) return linkStat;
        if (expectedEvilLink.startsWith(`${target}\\`)) return dirStat;
        throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
      };
      await assert.rejects(
        assertNoSymlinkAncestors('C:evil-link\\file.md', { platform: 'win32', lstatFn }),
        { code: 'ELOOP' },
      );
      assert.equal(probed.at(-1), expectedEvilLink);
    }
  });
});
