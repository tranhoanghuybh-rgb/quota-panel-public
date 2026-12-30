import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  isValidCardId,
  readAliases,
  removeAlias,
  resolveDisplayName,
  sanitizeAlias,
  setAlias,
} from './aliases.mjs';
import { readUsage } from './cline.mjs';
import {
  estimateUsageCostUsd,
  formatDailyCostSummary,
  loadPricingTable,
  lookupModelPricing,
  summarizeDailyUsage,
} from './daily-cost.mjs';

const QUOTA_CONFIG_URL = new URL('../quota.config.json', import.meta.url);
const IS_WIN = process.platform === 'win32';

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function loadRepoConfig() {
  return JSON.parse(await readFile(QUOTA_CONFIG_URL, 'utf8'));
}

describe('aliases.mjs (ACCT-02)', () => {
  test('isValidCardId accepts valid card IDs including 1-char and 64-char boundaries', () => {
    const validIds = [
      'codex1',
      'deepseek-official',
      'a',
      '0',
      'a_b-0',
      'a' + 'b'.repeat(63),
      '0' + 'a_b-'.repeat(15) + '123',
    ];

    assert.equal(validIds[5].length, 64);
    assert.equal(validIds[6].length, 64);
    for (const id of validIds) {
      assert.equal(isValidCardId(id), true, `expected valid cardId: ${JSON.stringify(id)}`);
    }
  });

  test('isValidCardId rejects empty, oversized, uppercase, path-like, control, and non-string values', () => {
    const invalidIds = [
      '',
      'a'.repeat(65),
      'Codex1',
      'DEEPSEEK',
      '-codex1',
      '_codex1',
      '__proto__',
      'toString',
      '../etc',
      '..',
      '.',
      'a/b',
      'a\\b',
      'codex 1',
      ' codex1',
      'codex1 ',
      'codex1\n',
      'codex\t1',
      'codex\u00001',
      'codex.1',
      'códex1',
      null,
      undefined,
      123,
      true,
      {},
      [],
      Symbol('card'),
    ];

    for (const id of invalidIds) {
      assert.equal(isValidCardId(id), false, `expected invalid cardId: ${String(id)}`);
    }
  });

  test('sanitizeAlias trims, collapses whitespace, strips control/format chars, and enforces 48-char limit', () => {
    assert.equal(sanitizeAlias('  Acc   Chính\t1  '), 'Acc Chính 1');
    assert.equal(sanitizeAlias('Line1\r\n\t  Line2\nLine3'), 'Line1 Line2 Line3');
    assert.equal(sanitizeAlias('Acc\u0000\u0007\u001B\u007F\u200B\u202E\uFEFF Chính'), 'Acc Chính');
    assert.equal(sanitizeAlias('  \u200BAlpha\u0000   Beta\u202E  '), 'Alpha Beta');

    // Empty, nullish, whitespace-only, and control/format-only inputs normalize to null
    for (const blank of [null, undefined, '', '   ', '\t\r\n  ', '\u0000\u0007\u200B\u202E\uFEFF']) {
      assert.equal(sanitizeAlias(blank), null, `expected null for ${JSON.stringify(blank)}`);
    }

    // 48-character boundaries (ASCII and Vietnamese Unicode)
    const ascii48 = 'a'.repeat(48);
    assert.equal(ascii48.length, 48);
    assert.equal(sanitizeAlias(ascii48), ascii48);

    const vi48 = 'Tài khoản chính dự phòng làm việc số một 0123456';
    assert.equal(vi48.length, 48);
    assert.equal(sanitizeAlias(vi48), vi48);

    // Raw input longer than 48 chars that collapses/strips down to 48 chars is accepted
    assert.equal(sanitizeAlias(`  ${vi48}\u200B\u0000   `), vi48);

    // 49+ characters reject with EINVAL
    const ascii49 = 'a'.repeat(49);
    const vi49 = `${vi48}7`;
    assert.equal(vi49.length, 49);
    assert.throws(() => sanitizeAlias(ascii49), { code: 'EINVAL' });
    assert.throws(() => sanitizeAlias(vi49), { code: 'EINVAL' });

    // Non-string values reject with TypeError + EINVAL
    for (const bad of [0, 42, true, false, {}, [], Symbol('alias')]) {
      assert.throws(
        () => sanitizeAlias(bad),
        err => err instanceof TypeError && err.code === 'EINVAL',
      );
    }
  });

  test('readAliases handles ENOENT, malformed/non-object JSON, invalid entries, and prototype keys safely', async t => {
    const dir = await tempDir(t, 'aliases-read-');
    const missing = join(dir, 'does-not-exist.json');
    assert.deepEqual(await readAliases(missing), {});

    for (const badPath of ['', '   ', null, undefined, 123]) {
      await assert.rejects(() => readAliases(badPath), TypeError);
    }

    const malformedPath = join(dir, 'malformed.json');
    for (const raw of [
      '{not-json',
      '',
      'null',
      '[]',
      '123',
      '"hello"',
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, aliases: [] }),
      JSON.stringify({ version: 1, aliases: null }),
    ]) {
      await writeFile(malformedPath, raw, 'utf8');
      assert.deepEqual(await readAliases(malformedPath), {});
    }

    // Filter out invalid cardIds, oversized, blank, and non-string entries; remain prototype-safe
    const mixedPath = join(dir, 'mixed.json');
    const rawJson = `{
      "version": 1,
      "aliases": {
        "__proto__": "evil-proto",
        "toString": "evil-toString",
        "constructor": "  Safe   Constructor  ",
        "codex1": "  Acc\u200B  Chính\\t1  ",
        "BadUpper": "ignored",
        "../escape": "ignored",
        "oversized": ${JSON.stringify('x'.repeat(49))},
        "blank_entry": "   \\t\\n\\u200B ",
        "num_entry": 12345,
        "obj_entry": { "nested": true }
      }
    }`;
    await writeFile(mixedPath, rawJson, 'utf8');

    const loaded = await readAliases(mixedPath);
    assert.equal(Object.getPrototypeOf(loaded), Object.prototype);
    assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
    assert.equal(({}).toString, Object.prototype.toString);
    assert.equal(({}).constructor, Object.prototype.constructor);
    assert.equal(Object.hasOwn(loaded, '__proto__'), false);
    assert.equal(Object.hasOwn(loaded, 'toString'), false);

    const expected = Object.defineProperty(
      { codex1: 'Acc Chính 1' },
      'constructor',
      { value: 'Safe Constructor', enumerable: true, writable: true, configurable: true },
    );
    assert.deepEqual(loaded, expected);
  });

  test('readAliases refuses live symlink, dangling symlink, symlinked ancestor, and directory targets', { skip: IS_WIN }, async t => {
    const dir = await tempDir(t, 'aliases-read-guards-');
    const realFile = join(dir, 'real.json');
    const liveLink = join(dir, 'live.json');
    const danglingLink = join(dir, 'dangling.json');
    const realSubdir = join(dir, 'real-sub');
    const linkSubdir = join(dir, 'link-sub');

    await writeFile(realFile, JSON.stringify({ version: 1, aliases: { codex1: 'Main' } }), 'utf8');
    await mkdir(realSubdir, { recursive: true });
    await writeFile(join(realSubdir, 'aliases.json'), JSON.stringify({ version: 1, aliases: { codex1: 'Sub' } }), 'utf8');
    await symlink(realFile, liveLink);
    await symlink(join(dir, 'missing-target.json'), danglingLink);
    await symlink(realSubdir, linkSubdir, 'dir');

    await assert.rejects(() => readAliases(liveLink), { code: 'ELOOP' });
    await assert.rejects(() => readAliases(danglingLink), { code: 'ELOOP' });
    await assert.rejects(() => readAliases(join(linkSubdir, 'aliases.json')), { code: 'ELOOP' });
    await assert.rejects(() => readAliases(realSubdir), { code: 'EISDIR' });
  });

  test('setAlias and removeAlias write atomically with strict permissions, deterministic sort, updates, and clears', async t => {
    const dir = await tempDir(t, 'aliases-write-');
    const dataDir = join(dir, 'nested-data');
    const lockDir = join(dir, 'nested-lock');
    const filePath = join(dataDir, 'aliases.json');
    const lockPath = join(lockDir, 'aliases.lock');

    const afterFirst = await setAlias(filePath, lockPath, 'zeta-2', '  Tài   khoản\tZeta  ');
    assert.deepEqual(afterFirst, { 'zeta-2': 'Tài khoản Zeta' });

    const afterSecond = await setAlias(filePath, lockPath, 'alpha-1', 'Alpha\u200B Chính');
    assert.deepEqual(afterSecond, {
      'alpha-1': 'Alpha Chính',
      'zeta-2': 'Tài khoản Zeta',
    });

    const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
    assert.equal(onDisk.version, 1);
    assert.deepEqual(Object.keys(onDisk.aliases), ['alpha-1', 'zeta-2']);
    assert.deepEqual(onDisk.aliases, afterSecond);

    if (!IS_WIN) {
      const fileInfo = await stat(filePath);
      assert.equal(fileInfo.mode & 0o777, 0o600);
      const dataDirInfo = await stat(dataDir);
      assert.equal(dataDirInfo.mode & 0o777, 0o700);
      const lockDirInfo = await stat(lockDir);
      assert.equal(lockDirInfo.mode & 0o777, 0o700);
    }

    // Update existing alias
    const afterUpdate = await setAlias(filePath, lockPath, 'alpha-1', 'Alpha Updated');
    assert.deepEqual(afterUpdate, {
      'alpha-1': 'Alpha Updated',
      'zeta-2': 'Tài khoản Zeta',
    });

    // Clear alias via empty string, whitespace-only, and null
    assert.deepEqual(await setAlias(filePath, lockPath, 'alpha-1', ''), { 'zeta-2': 'Tài khoản Zeta' });
    await setAlias(filePath, lockPath, 'beta-1', 'Beta');
    assert.deepEqual(await setAlias(filePath, lockPath, 'beta-1', '   \t\n '), { 'zeta-2': 'Tài khoản Zeta' });
    await setAlias(filePath, lockPath, 'gamma-1', 'Gamma');
    assert.deepEqual(await setAlias(filePath, lockPath, 'gamma-1', null), { 'zeta-2': 'Tài khoản Zeta' });

    // Remove via removeAlias (existing and already-absent cardId)
    assert.deepEqual(await removeAlias(filePath, lockPath, 'zeta-2'), {});
    assert.deepEqual(await removeAlias(filePath, lockPath, 'nonexistent'), {});
    assert.deepEqual(await readAliases(filePath), {});

    // No temp or stale lock artifacts left behind
    assert.deepEqual(await readdir(dataDir), ['aliases.json']);
    assert.deepEqual(await readdir(lockDir), []);
  });

  test('setAlias rejects invalid inputs and symlinked targets or ancestors without clobbering', async t => {
    const dir = await tempDir(t, 'aliases-write-guards-');
    const filePath = join(dir, 'aliases.json');
    const lockPath = join(dir, 'aliases.lock');

    await assert.rejects(() => setAlias(filePath, lockPath, 'Invalid_ID', 'Ok'), { code: 'EINVAL' });
    await assert.rejects(() => setAlias(filePath, lockPath, '../evil', 'Ok'), { code: 'EINVAL' });
    await assert.rejects(() => setAlias(filePath, lockPath, 'codex1', 'x'.repeat(49)), { code: 'EINVAL' });
    await assert.rejects(() => setAlias(filePath, lockPath, 'codex1', 123), { code: 'EINVAL' });
    await assert.rejects(() => setAlias('', lockPath, 'codex1', 'Ok'), TypeError);
    await assert.rejects(() => setAlias(filePath, '   ', 'codex1', 'Ok'), TypeError);

    if (IS_WIN) return;

    const victim = join(dir, 'victim.json');
    await writeFile(victim, 'untouched-victim', 'utf8');
    const fileLink = join(dir, 'file-link.json');
    const danglingFileLink = join(dir, 'dangling-file-link.json');
    await symlink(victim, fileLink);
    await symlink(join(dir, 'does-not-exist.json'), danglingFileLink);

    await assert.rejects(() => setAlias(fileLink, lockPath, 'codex1', 'Main'), { code: 'ELOOP' });
    await assert.rejects(() => setAlias(danglingFileLink, lockPath, 'codex1', 'Main'), { code: 'ELOOP' });
    assert.equal(await readFile(victim, 'utf8'), 'untouched-victim');

    const outsideDir = join(dir, 'outside');
    const linkDir = join(dir, 'link-dir');
    const lockTarget = join(dir, 'lock-target.txt');
    const lockLink = join(dir, 'lock-link.lock');
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, linkDir, 'dir');
    await writeFile(lockTarget, 'keep-lock-target', 'utf8');
    await symlink(lockTarget, lockLink);

    // Directory filePath and symlinked lockPath
    await assert.rejects(() => setAlias(outsideDir, lockPath, 'codex1', 'Main'), { code: 'EISDIR' });
    await assert.rejects(() => setAlias(filePath, lockLink, 'codex1', 'Main'), { code: 'ELOOP' });
    assert.equal(await readFile(lockTarget, 'utf8'), 'keep-lock-target');

    // Symlinked filePath ancestor
    await assert.rejects(
      () => setAlias(join(linkDir, 'aliases.json'), lockPath, 'codex1', 'Main'),
      { code: 'ELOOP' },
    );

    // Symlinked lockPath ancestor
    await assert.rejects(
      () => setAlias(filePath, join(linkDir, 'aliases.lock'), 'codex1', 'Main'),
      { code: 'ELOOP' },
    );
    await assert.rejects(
      () => setAlias(filePath, join(linkDir, 'sub', 'aliases.lock'), 'codex1', 'Main'),
      { code: 'ELOOP' },
    );

    assert.deepEqual(await readdir(outsideDir), []);
  });

  test('setAlias preserves all 12 concurrent writes under shared lockPath with no stale lock', async t => {
    const dir = await tempDir(t, 'aliases-concurrent-');
    const filePath = join(dir, 'aliases.json');
    const lockPath = join(dir, 'aliases.lock');
    const count = 12;

    const pairs = Array.from({ length: count }, (_, idx) => [
      `card-${String(idx).padStart(2, '0')}`,
      `Tài khoản ${idx + 1}`,
    ]);

    await Promise.all(pairs.map(([cardId, label]) => setAlias(filePath, lockPath, cardId, label)));

    const persisted = await readAliases(filePath);
    assert.equal(Object.keys(persisted).length, count);
    assert.deepEqual(persisted, Object.fromEntries(pairs));
    assert.deepEqual(Object.keys(persisted), pairs.map(([id]) => id).sort());

    const entries = await readdir(dir);
    assert.deepEqual(entries, ['aliases.json']);
  });

  test('resolveDisplayName prioritizes sanitized alias, then trimmed fallback, then cardId, and is prototype-safe', () => {
    assert.equal(resolveDisplayName('codex1', 'Fallback Name', { codex1: '  Acc   Chính\t1\u200B  ' }), 'Acc Chính 1');
    assert.equal(resolveDisplayName('codex1', '  Fallback Name  ', {}), 'Fallback Name');
    assert.equal(resolveDisplayName('codex1', '  Fallback Name  ', { codex1: '   \t\n ' }), 'Fallback Name');
    assert.equal(resolveDisplayName('codex1', 'Fallback Name', { codex1: '\u0000\u200B' }), 'Fallback Name');
    assert.equal(resolveDisplayName('codex1', 'Fallback Name', { codex1: 'x'.repeat(49) }), 'Fallback Name');
    assert.equal(resolveDisplayName('codex1', 'Fallback Name', { codex1: 123 }), 'Fallback Name');

    assert.equal(resolveDisplayName('codex1', '', {}), 'codex1');
    assert.equal(resolveDisplayName('codex1', '   ', {}), 'codex1');
    assert.equal(resolveDisplayName('codex1', null, {}), 'codex1');
    assert.equal(resolveDisplayName('codex1', undefined, {}), 'codex1');

    // Prototype keys must never resolve to Object.prototype functions
    assert.equal(resolveDisplayName('toString', 'Safe Fallback', {}), 'Safe Fallback');
    assert.equal(resolveDisplayName('toString', '', {}), 'toString');
    assert.equal(resolveDisplayName('constructor', 'Safe Fallback', {}), 'Safe Fallback');
    assert.equal(resolveDisplayName('constructor', '', {}), 'constructor');
    assert.equal(resolveDisplayName('valueOf', '', {}), 'valueOf');
    assert.equal(resolveDisplayName('hasOwnProperty', '', {}), 'hasOwnProperty');

    // Nullish or malformed aliases maps
    assert.equal(resolveDisplayName('codex1', 'Fallback', null), 'Fallback');
    assert.equal(resolveDisplayName('codex1', 'Fallback', undefined), 'Fallback');
    assert.equal(resolveDisplayName('codex1', '', null), 'codex1');
    assert.equal(resolveDisplayName('codex1', 'Fallback', ['not-an-object']), 'Fallback');
    assert.equal(resolveDisplayName(null, '', null), '');
  });

  test('setAlias rejects filePath/lockPath collisions (exact, .., case-insensitive) without corrupting aliases.json', async t => {
    const dir = await tempDir(t, 'aliases-lock-collision-');
    const subDir = join(dir, 'sub');
    await mkdir(subDir, { recursive: true });
    const filePath = join(dir, 'aliases.json');
    const initial = JSON.stringify({ version: 1, aliases: { codex1: 'Primary' } });
    await writeFile(filePath, initial, 'utf8');

    // Exact path collision
    await assert.rejects(() => setAlias(filePath, filePath, 'codex2', 'Second'), { code: 'EINVAL' });
    // Normalized '..' alias collision
    const dotDotAlias = join(subDir, '..', 'aliases.json');
    await assert.rejects(() => setAlias(filePath, dotDotAlias, 'codex2', 'Second'), { code: 'EINVAL' });
    await assert.rejects(() => removeAlias(filePath, dotDotAlias, 'codex1'), { code: 'EINVAL' });
    // Case-insensitive collision on Windows/macOS platform mode
    const upperAlias = join(dir, 'ALIASES.JSON');
    await assert.rejects(
      () => setAlias(filePath, upperAlias, 'codex2', 'Second', { platform: 'win32' }),
      { code: 'EINVAL' },
    );
    await assert.rejects(
      () => setAlias(filePath, upperAlias, 'codex2', 'Second', { platform: 'darwin' }),
      { code: 'EINVAL' },
    );

    assert.equal(await readFile(filePath, 'utf8'), initial);
    assert.deepEqual(await readAliases(filePath), { codex1: 'Primary' });
  });

  test('readAliases and setAlias handle UTF-8 BOM, null options, and MAX_ALIAS_BYTES bound cleanly', async t => {
    const dir = await tempDir(t, 'aliases-bom-null-size-');
    const filePath = join(dir, 'aliases.json');
    const lockPath = join(dir, 'aliases.lock');

    // UTF-8 BOM-prefixed file parses cleanly and is preserved across setAlias
    const bomPayload = `\uFEFF${JSON.stringify({ version: 1, aliases: { codex1: 'Acc Chính' } })}`;
    await writeFile(filePath, bomPayload, 'utf8');
    assert.deepEqual(await readAliases(filePath), { codex1: 'Acc Chính' });

    const afterUpdate = await setAlias(filePath, lockPath, 'codex2', 'Acc Phụ');
    assert.deepEqual(afterUpdate, { codex1: 'Acc Chính', codex2: 'Acc Phụ' });
    assert.deepEqual(await readAliases(filePath), { codex1: 'Acc Chính', codex2: 'Acc Phụ' });

    // Passing null options never throws TypeError
    assert.deepEqual(await readAliases(filePath, null), { codex1: 'Acc Chính', codex2: 'Acc Phụ' });
    assert.deepEqual(await setAlias(filePath, lockPath, 'codex3', 'Acc Ba', null), {
      codex1: 'Acc Chính',
      codex2: 'Acc Phụ',
      codex3: 'Acc Ba',
    });
    assert.deepEqual(await removeAlias(filePath, lockPath, 'codex3', null), {
      codex1: 'Acc Chính',
      codex2: 'Acc Phụ',
    });

    // Oversized alias file (> 1 MiB) rejects with EFBIG without creating a stray lock dir
    const oversizedPath = join(dir, 'oversized.json');
    const strayLockDir = join(dir, 'never-created-efbig-lock');
    await writeFile(oversizedPath, Buffer.alloc(1_048_577, 0x20));
    await assert.rejects(() => readAliases(oversizedPath), { code: 'EFBIG' });
    await assert.rejects(
      () => setAlias(oversizedPath, join(strayLockDir, 'aliases.lock'), 'codex1', 'Main'),
      { code: 'EFBIG' },
    );
    await assert.rejects(() => stat(strayLockDir), { code: 'ENOENT' });
  });

  test('setAlias on symlinked or directory filePath does not create a stray lock directory', { skip: IS_WIN }, async t => {
    const dir = await tempDir(t, 'aliases-no-stray-lock-dir-');
    const victim = join(dir, 'victim.json');
    const fileLink = join(dir, 'link.json');
    const targetDir = join(dir, 'dir-target');
    const strayLockDir1 = join(dir, 'stray-lock-symlink');
    const strayLockDir2 = join(dir, 'stray-lock-dir');

    await writeFile(victim, 'keep-untouched', 'utf8');
    await symlink(victim, fileLink);
    await mkdir(targetDir, { recursive: true });

    await assert.rejects(
      () => setAlias(fileLink, join(strayLockDir1, 'aliases.lock'), 'codex1', 'Main'),
      { code: 'ELOOP' },
    );
    await assert.rejects(() => stat(strayLockDir1), { code: 'ENOENT' });
    assert.equal(await readFile(victim, 'utf8'), 'keep-untouched');

    await assert.rejects(
      () => setAlias(targetDir, join(strayLockDir2, 'aliases.lock'), 'codex1', 'Main'),
      { code: 'EISDIR' },
    );
    await assert.rejects(() => stat(strayLockDir2), { code: 'ENOENT' });
  });

  test('readAliases validates schema version and setAlias backs up corrupt/incompatible files before overwriting', async t => {
    const dir = await tempDir(t, 'aliases-version-backup-');
    const filePath = join(dir, 'aliases.json');
    const lockPath = join(dir, 'aliases.lock');

    // Omitted version is still accepted as legacy v1
    await writeFile(filePath, JSON.stringify({ aliases: { codex1: 'Legacy Main' } }), 'utf8');
    assert.deepEqual(await readAliases(filePath), { codex1: 'Legacy Main' });

    // Unexpected schema versions return {} on readAliases
    for (const badVersion of [0, 2, '1', null, true]) {
      await writeFile(filePath, JSON.stringify({ version: badVersion, aliases: { codex1: 'Should Ignore' } }), 'utf8');
      assert.deepEqual(await readAliases(filePath), {}, `expected {} for version=${JSON.stringify(badVersion)}`);
    }

    // Corrupt JSON is backed up verbatim before setAlias overwrites
    const corruptRaw = '{corrupt-user-aliases-payload';
    await writeFile(filePath, corruptRaw, 'utf8');
    const recovered = await setAlias(filePath, lockPath, 'codex1', 'Recovered Main');
    assert.deepEqual(recovered, { codex1: 'Recovered Main' });
    assert.deepEqual(await readAliases(filePath), { codex1: 'Recovered Main' });

    const filesAfterCorrupt = (await readdir(dir)).sort();
    const corruptBackups = filesAfterCorrupt.filter(f => f.startsWith('aliases.json.bak.corrupt-'));
    assert.equal(corruptBackups.length, 1);
    assert.equal(await readFile(join(dir, corruptBackups[0]), 'utf8'), corruptRaw);
    if (!IS_WIN) {
      const bakInfo = await stat(join(dir, corruptBackups[0]));
      assert.equal(bakInfo.mode & 0o777, 0o600);
    }

    // Unsupported schema version is also backed up verbatim before setAlias overwrites
    const futureRaw = JSON.stringify({ version: 2, aliases: { codex9: 'Future Schema' } });
    await writeFile(filePath, futureRaw, 'utf8');
    const afterFuture = await setAlias(filePath, lockPath, 'codex2', 'V1 Again', { platform: process.platform });
    assert.deepEqual(afterFuture, { codex2: 'V1 Again' });
    const backupsAfterFuture = (await readdir(dir)).filter(f => f.startsWith('aliases.json.bak.corrupt-')).sort();
    assert.equal(backupsAfterFuture.length, 2);
    const contents = await Promise.all(backupsAfterFuture.map(f => readFile(join(dir, f), 'utf8')));
    assert.ok(contents.includes(corruptRaw));
    assert.ok(contents.includes(futureRaw));

    // Forwarding { platform } through setAlias / removeAlias / readAliases works cleanly
    const afterDarwin = await setAlias(filePath, lockPath, 'codex3', 'Darwin Opt', { platform: 'darwin' });
    assert.deepEqual(afterDarwin, { codex2: 'V1 Again', codex3: 'Darwin Opt' });
    assert.deepEqual(await readAliases(filePath, { platform: 'darwin' }), afterDarwin);
    assert.deepEqual(await removeAlias(filePath, lockPath, 'codex3', { platform: 'darwin' }), { codex2: 'V1 Again' });
  });
});

describe('quota.config.json & daily-cost.mjs (QUOTA-02-AC01)', () => {
  test('quota.config.json preserves deepSeekBalance and all 4 original v1.0.3 entries verbatim', async () => {
    const config = await loadRepoConfig();
    assert.equal(config.deepSeekBalance, false);

    const prices = config.pricesUsdPerMillion;
    assert.deepEqual(prices.deepseek['deepseek-flash'], {
      inputIncludesCache: true,
      cacheMiss: 0.3,
      cacheHit: 0.006,
      output: 1.2,
    });
    assert.deepEqual(prices.deepseek['deepseek-v4-pro'], {
      inputIncludesCache: true,
      cacheMiss: 1.32,
      cacheHit: 0.044,
      output: 3.96,
    });
    assert.deepEqual(prices.deepseek['deepseek-ai/deepseek-v4.1-flash-1214'], {
      cacheWriteNote: 'Chưa có giá cache write; tạm tính theo giá input (0.10 USD/1M token).',
      inputIncludesCache: true,
      cacheMiss: 0.1,
      cacheHit: 0.003,
      output: 0.35,
      cacheWrite: 0.1,
    });
    assert.deepEqual(prices['openai-compatible']['deepseek-ai/deepseek-v4.1-flash-1214'], {
      inputIncludesCache: true,
      cacheMiss: 0.1,
      cacheHit: 0.003,
      output: 0.35,
    });
  });

  test('quota.config.json includes all 14 newly bundled models with finite non-negative pricing', async () => {
    const config = await loadRepoConfig();
    const prices = config.pricesUsdPerMillion;

    const bundledModels = [
      ['deepseek', 'deepseek-chat', true],
      ['deepseek', 'deepseek-reasoner', true],
      ['openai', 'gpt-4.1', true],
      ['openai', 'gpt-4.1-mini', true],
      ['openai', 'gpt-4o', true],
      ['openai', 'gpt-4o-mini', true],
      ['openai', 'o3-mini', true],
      ['anthropic', 'claude-sonnet-4-5', false],
      ['anthropic', 'claude-3-7-sonnet', false],
      ['anthropic', 'claude-3-5-haiku', false],
      ['gemini', 'gemini-2.5-pro', true],
      ['gemini', 'gemini-2.5-flash', true],
      ['openrouter', 'deepseek/deepseek-chat', true],
      ['openrouter', 'anthropic/claude-sonnet-4.5', false],
    ];

    assert.equal(bundledModels.length, 14);
    for (const [provider, model, expectedInputIncludesCache] of bundledModels) {
      const entry = prices?.[provider]?.[model];
      assert.ok(entry && typeof entry === 'object', `missing bundled model ${provider}/${model}`);
      assert.equal(entry.inputIncludesCache, expectedInputIncludesCache, `inputIncludesCache mismatch for ${provider}/${model}`);
      for (const field of ['cacheMiss', 'cacheHit', 'output']) {
        assert.equal(typeof entry[field], 'number', `${provider}/${model} missing numeric ${field}`);
        assert.ok(Number.isFinite(entry[field]) && entry[field] >= 0, `${provider}/${model} invalid ${field}`);
      }
      if (entry.cacheWrite !== undefined) {
        assert.ok(Number.isFinite(entry.cacheWrite) && entry.cacheWrite >= 0, `${provider}/${model} invalid cacheWrite`);
      }
    }
  });

  test('loadPricingTable and lookupModelPricing normalize case, support fallback, isolate mutations, and guard prototypes', async () => {
    const config = await loadRepoConfig();
    const table = loadPricingTable(config);

    // Case-insensitive and trimmed lookups
    const gptMini = lookupModelPricing(table, { provider: 'OpenAI', model: 'GPT-4O-MINI' });
    assert.deepEqual(gptMini, {
      cacheMiss: 0.15,
      cacheHit: 0.075,
      cacheWrite: 0.15,
      output: 0.6,
      inputIncludesCache: true,
    });

    const sonnet = lookupModelPricing(table, { provider: '  Anthropic ', model: ' CLAUDE-SONNET-4-5 ' });
    assert.deepEqual(sonnet, {
      cacheMiss: 3.0,
      cacheHit: 0.3,
      cacheWrite: 3.75,
      output: 15.0,
      inputIncludesCache: false,
    });

    // Fallback to openai-compatible for custom/unknown provider
    const fallback = lookupModelPricing(table, {
      provider: 'custom-proxy',
      model: 'DEEPSEEK-AI/DEEPSEEK-V4.1-FLASH-1214',
    });
    assert.deepEqual(fallback, {
      cacheMiss: 0.1,
      cacheHit: 0.003,
      cacheWrite: 0.1,
      output: 0.35,
      inputIncludesCache: true,
    });

    // Explicit unknown provider does not cross-match unrelated providers
    assert.equal(lookupModelPricing(table, { provider: 'custom-proxy', model: 'gpt-4o-mini' }), null);

    // Omitted provider searches across table
    const acrossTable = lookupModelPricing(table, { model: 'gpt-4o-mini' });
    assert.deepEqual(acrossTable, gptMini);
    assert.deepEqual(lookupModelPricing(table, { model: 'claude-3-5-haiku' }), {
      cacheMiss: 0.8,
      cacheHit: 0.08,
      cacheWrite: 1.0,
      output: 4.0,
      inputIncludesCache: false,
    });
    assert.equal(lookupModelPricing(table, { model: 'unknown-model-xyz' }), null);
    assert.equal(lookupModelPricing(table, { provider: 'openai', model: '' }), null);
    assert.equal(lookupModelPricing(table, {}), null);

    // Returned pricing is a defensive copy
    gptMini.cacheMiss = 999;
    gptMini.output = 888;
    gptMini.inputIncludesCache = false;
    assert.equal(lookupModelPricing(table, { provider: 'openai', model: 'gpt-4o-mini' }).cacheMiss, 0.15);
    assert.equal(lookupModelPricing(table, { provider: 'openai', model: 'gpt-4o-mini' }).output, 0.6);
    assert.equal(lookupModelPricing(table, { provider: 'openai', model: 'gpt-4o-mini' }).inputIncludesCache, true);

    // Null/empty/malformed config handling
    assert.deepEqual(loadPricingTable(null), {});
    assert.deepEqual(loadPricingTable(undefined), {});
    assert.deepEqual(loadPricingTable({}), {});
    assert.deepEqual(loadPricingTable({ pricesUsdPerMillion: [] }), {});
    assert.deepEqual(loadPricingTable({
      pricesUsdPerMillion: {
        badProvider: 'not-an-object',
        emptyProvider: {
          broken: { cacheMiss: -1, cacheHit: Number.NaN, output: Number.POSITIVE_INFINITY },
          nonObj: null,
        },
      },
    }), {});
    assert.equal(lookupModelPricing(null, { model: 'gpt-4o-mini' }), null);

    // Prototype safety on lookup and load
    assert.equal(lookupModelPricing(table, { provider: 'toString', model: 'valueOf' }), null);
    assert.equal(lookupModelPricing(table, { provider: '__proto__', model: 'constructor' }), null);
    assert.equal(lookupModelPricing(table, { model: 'toString' }), null);
    assert.equal(lookupModelPricing(table, { model: 'constructor' }), null);

    const maliciousConfig = JSON.parse(
      '{"pricesUsdPerMillion":{"__proto__":{"polluted":{"cacheMiss":1,"output":2}},"constructor":{"toString":{"cacheMiss":1,"output":2}}}}',
    );
    const safeTable = loadPricingTable(maliciousConfig);
    assert.equal(Object.getPrototypeOf(safeTable), Object.prototype);
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).toString, Object.prototype.toString);
  });

  test('estimateUsageCostUsd matches cline.mjs for inputIncludesCache: true including clamped cache and partial pricing', async t => {
    const config = await loadRepoConfig();
    const table = loadPricingTable(config);
    const v41Price = lookupModelPricing(table, {
      provider: 'openai-compatible',
      model: 'deepseek-ai/deepseek-v4.1-flash-1214',
    });

    // Normal cacheRead + cacheWrite without double charging (and cacheReadTokens alias)
    const normalCost = estimateUsageCostUsd(
      { inputTokens: 120, cachedInputTokens: 100, cacheWriteTokens: 10, outputTokens: 10 },
      { cacheMiss: 0.1, cacheHit: 0.003, cacheWrite: 0.2, output: 0.35, inputIncludesCache: true },
    );
    const normalAliasCost = estimateUsageCostUsd(
      { inputTokens: 120, cacheReadTokens: 100, cacheWriteTokens: 10, outputTokens: 10 },
      { cacheMiss: 0.1, cacheHit: 0.003, cacheWrite: 0.2, output: 0.35, inputIncludesCache: true },
    );
    const expectedNormal = (10 * 0.1 + 100 * 0.003 + 10 * 0.2 + 10 * 0.35) / 1_000_000;
    assert.ok(Math.abs(normalCost - expectedNormal) < 1e-15);
    assert.equal(normalAliasCost, normalCost);

    // Cache write exceeding remaining uncached input is capped to remaining input (matches cline.mjs)
    const cappedWriteCost = estimateUsageCostUsd(
      { inputTokens: 120, cachedInputTokens: 100, cacheWriteTokens: 50, outputTokens: 10 },
      { cacheMiss: 0.1, cacheHit: 0.003, cacheWrite: 0.2, output: 0.35, inputIncludesCache: true },
    );
    const expectedCappedWrite = (0 * 0.1 + 100 * 0.003 + 20 * 0.2 + 10 * 0.35) / 1_000_000;
    assert.ok(Math.abs(cappedWriteCost - expectedCappedWrite) < 1e-15);

    // Clamped edge case: cachedInputTokens > inputTokens
    const clampedCost = estimateUsageCostUsd(
      { inputTokens: 5, cachedInputTokens: 8, outputTokens: 4 },
      v41Price,
    );
    const expectedClamped = (8 * 0.003 + 4 * 0.35) / 1_000_000;
    assert.ok(Math.abs(clampedCost - expectedClamped) < 1e-15);

    // Direct parity check against src/cline.mjs readUsage on normal + clamped messages
    const sessions = await tempDir(t, 'daily-cost-cline-parity-');
    await mkdir(join(sessions, 's1'));
    const messages = [
      {
        id: 'm1',
        ts: Date.now(),
        modelInfo: { provider: 'openai-compatible', id: 'deepseek-ai/deepseek-v4.1-flash-1214' },
        metrics: { inputTokens: 120, cacheReadTokens: 100, cacheWriteTokens: 10, outputTokens: 10 },
      },
      {
        id: 'm2',
        ts: Date.now(),
        modelInfo: { provider: 'openai-compatible', id: 'deepseek-ai/deepseek-v4.1-flash-1214' },
        metrics: { inputTokens: 5, cacheReadTokens: 8, cacheWriteTokens: 0, outputTokens: 4 },
      },
    ];
    await writeFile(join(sessions, 's1', 'main.messages.json'), JSON.stringify(messages), 'utf8');
    const clineTotals = (await readUsage(config.pricesUsdPerMillion, sessions)).total;
    const directSum = messages.reduce(
      (sum, msg) => sum + estimateUsageCostUsd(msg.metrics, v41Price),
      0,
    );
    assert.ok(Math.abs(directSum - clineTotals.estimatedUsd) < 1e-15);

    // Partial pricing (missing output rate) matches src/cline.mjs behavior
    const partialPrice = { cacheHit: 0, cacheMiss: 1, cacheWrite: 2, inputIncludesCache: true };
    const partialCost = estimateUsageCostUsd(
      { inputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 4, outputTokens: 2 },
      partialPrice,
    );
    assert.equal(partialCost, 14 / 1_000_000);
  });

  test('estimateUsageCostUsd handles inputIncludesCache: false, cacheReadTokens alias, sanitization, and unpriced edges', async () => {
    const config = await loadRepoConfig();
    const table = loadPricingTable(config);
    const anthropicPrice = lookupModelPricing(table, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
    });

    // Anthropic: inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens billed independently
    const anthropicCost = estimateUsageCostUsd(
      { inputTokens: 1_000, cachedInputTokens: 400, cacheWriteTokens: 200, outputTokens: 100 },
      anthropicPrice,
    );
    const expectedAnthropic = (1_000 * 3.0 + 400 * 0.3 + 200 * 3.75 + 100 * 15.0) / 1_000_000;
    assert.ok(Math.abs(anthropicCost - expectedAnthropic) < 1e-15);

    // cacheReadTokens alias matches cachedInputTokens
    const aliasCost = estimateUsageCostUsd(
      { inputTokens: 1_000, cacheReadTokens: 400, cacheWriteTokens: 200, outputTokens: 100 },
      anthropicPrice,
    );
    assert.equal(aliasCost, anthropicCost);

    // Zero tokens returns 0
    assert.equal(estimateUsageCostUsd({}, anthropicPrice), 0);
    assert.equal(estimateUsageCostUsd({ inputTokens: 0, outputTokens: 0 }, anthropicPrice), 0);

    // Negative / NaN / Infinity tokens sanitized to 0 (always finite non-negative)
    assert.equal(
      estimateUsageCostUsd({
        inputTokens: -500,
        cachedInputTokens: Number.NaN,
        cacheWriteTokens: Number.POSITIVE_INFINITY,
        outputTokens: Number.NEGATIVE_INFINITY,
      }, anthropicPrice),
      0,
    );
    const partiallySanitized = estimateUsageCostUsd(
      { inputTokens: -100, outputTokens: 1_000_000 },
      anthropicPrice,
    );
    assert.equal(partiallySanitized, 15.0);

    // Missing pricing returns null
    assert.equal(estimateUsageCostUsd({ inputTokens: 100 }, null), null);
    assert.equal(estimateUsageCostUsd({ inputTokens: 100 }, undefined), null);
    assert.equal(estimateUsageCostUsd({}, null), null);

    // Completely unpriced non-zero usage returns null
    assert.equal(estimateUsageCostUsd({ inputTokens: 1_000 }, { output: 1.0 }), null);
    assert.equal(estimateUsageCostUsd({ outputTokens: 500 }, {}), null);
  });

  test('summarizeDailyUsage aggregates priced/unpriced entries, avoids double-counting, and filters local day', async () => {
    const config = await loadRepoConfig();
    const table = loadPricingTable(config);

    // Empty / invalid inputs
    const emptyExpected = {
      totalUsd: 0,
      totalTokens: 0,
      pricedEntries: 0,
      unpricedEntries: 0,
      hasUsage: false,
    };
    assert.deepEqual(summarizeDailyUsage([], table), emptyExpected);
    assert.deepEqual(summarizeDailyUsage(null, table), emptyExpected);
    assert.deepEqual(summarizeDailyUsage(undefined, table), emptyExpected);
    assert.deepEqual(summarizeDailyUsage([null, {}, { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 0 }], table), emptyExpected);

    // Mixed priced (inputIncludesCache: true and false) + unpriced + zero-token skipped
    const mixed = summarizeDailyUsage([
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 1_000,
        cachedInputTokens: 400,
        cacheWriteTokens: 200,
        outputTokens: 100,
      }, // inputIncludesCache: true -> 400 uncached + 400 read + 200 write + 100 out = 1_100 tokens (no double count)
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        inputTokens: 1_000,
        cacheReadTokens: 400,
        cacheWriteTokens: 200,
        outputTokens: 100,
      }, // inputIncludesCache: false -> 1_000 + 400 + 200 + 100 = 1_700 tokens
      {
        provider: 'custom',
        model: 'mystery-model',
        inputTokens: 500,
        outputTokens: 250,
      }, // unpriced -> 750 tokens
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 0,
        outputTokens: 0,
      }, // zero-token -> skipped
    ], table);

    const expectedOpenAiUsd = (400 * 0.15 + 400 * 0.075 + 200 * 0.15 + 100 * 0.6) / 1_000_000;
    const expectedAnthropicUsd = (1_000 * 3.0 + 400 * 0.3 + 200 * 3.75 + 100 * 15.0) / 1_000_000;
    assert.equal(mixed.hasUsage, true);
    assert.equal(mixed.totalTokens, 1_100 + 1_700 + 750);
    assert.equal(mixed.pricedEntries, 2);
    assert.equal(mixed.unpricedEntries, 1);
    assert.ok(Math.abs(mixed.totalUsd - (expectedOpenAiUsd + expectedAnthropicUsd)) < 1e-15);

    // Optional local-day filtering when { now } is passed
    const dayStart = new Date(2026, 5, 15, 0, 0, 0, 0).getTime();
    const nextDayStart = new Date(2026, 5, 16, 0, 0, 0, 0).getTime();
    const noon = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();

    const filtered = summarizeDailyUsage([
      { ts: dayStart - 1, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 1_000 }, // yesterday
      { ts: dayStart, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 2_000 }, // today start (included)
      { ts: nextDayStart - 1, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 3_000 }, // today end (included)
      { ts: nextDayStart, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 4_000 }, // tomorrow
    ], table, { now: noon });

    assert.equal(filtered.hasUsage, true);
    assert.equal(filtered.totalTokens, 5_000);
    assert.equal(filtered.pricedEntries, 2);
    assert.equal(filtered.unpricedEntries, 0);
    assert.ok(Math.abs(filtered.totalUsd - (5_000 * 0.6) / 1_000_000) < 1e-15);

    // Purely unpriced usage still reports hasUsage: true, totalTokens > 0, pricedEntries: 0, totalUsd: 0
    const unpricedOnly = summarizeDailyUsage([
      { provider: 'unknown', model: 'local-gguf', inputTokens: 10_000, outputTokens: 2_500 },
    ], table);
    assert.deepEqual(unpricedOnly, {
      totalUsd: 0,
      totalTokens: 12_500,
      pricedEntries: 0,
      unpricedEntries: 1,
      hasUsage: true,
    });
  });

  test('formatDailyCostSummary formats VI/EN strings, USD edge cases, unpriced mode, compact tokens, and single-line output', () => {
    // Empty / no-usage summary returns ''
    assert.equal(formatDailyCostSummary(null), '');
    assert.equal(formatDailyCostSummary(undefined), '');
    assert.equal(formatDailyCostSummary({}), '');
    assert.equal(formatDailyCostSummary({ totalUsd: 0, totalTokens: 0, pricedEntries: 0, unpricedEntries: 0, hasUsage: false }), '');

    // Exact VI & EN outputs
    const sample = { totalUsd: 0.12, totalTokens: 245_000, pricedEntries: 3, unpricedEntries: 0, hasUsage: true };
    assert.equal(formatDailyCostSummary(sample), 'Hôm nay: ~$0.12 · 245k token');
    assert.equal(formatDailyCostSummary(sample, 'vi'), 'Hôm nay: ~$0.12 · 245k token');
    assert.equal(formatDailyCostSummary(sample, 'en'), 'Today: ~$0.12 · 245k tokens');
    assert.equal(formatDailyCostSummary(sample, 'en-US'), 'Today: ~$0.12 · 245k tokens');

    // Singular EN '1 token' vs VI '1 token'
    const singleToken = { totalUsd: 0.01, totalTokens: 1, pricedEntries: 1, unpricedEntries: 0, hasUsage: true };
    assert.equal(formatDailyCostSummary(singleToken, 'en'), 'Today: ~$0.01 · 1 token');
    assert.equal(formatDailyCostSummary(singleToken, 'vi'), 'Hôm nay: ~$0.01 · 1 token');

    // Sub-cent positive cost formats as <$0.01; exact zero priced cost formats as ~$0.00
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0.0004, totalTokens: 500, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'vi'),
      'Hôm nay: <$0.01 · 500 token',
    );
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0.0099, totalTokens: 500, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'en'),
      'Today: <$0.01 · 500 tokens',
    );
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0, totalTokens: 1_000, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'vi'),
      'Hôm nay: ~$0.00 · 1k token',
    );
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0, totalTokens: 1_000, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'en'),
      'Today: ~$0.00 · 1k tokens',
    );

    // Completely unpriced usage omits USD and renders tokens-only
    const unpriced = { totalUsd: 0, totalTokens: 12_500, pricedEntries: 0, unpricedEntries: 2, hasUsage: true };
    assert.equal(formatDailyCostSummary(unpriced, 'vi'), 'Hôm nay: 12.5k token');
    assert.equal(formatDailyCostSummary(unpriced, 'en'), 'Today: 12.5k tokens');

    // Compact token formatting edge cases
    const compactCases = [
      [0, '0'],
      [1, '1'],
      [999, '999'],
      [1_000, '1k'],
      [1_500, '1.5k'],
      [12_500, '12.5k'],
      [99_950, '100k'],
      [245_000, '245k'],
      [999_499, '999k'],
      [999_500, '1M'],
      [999_950, '1M'],
      [1_000_000, '1M'],
      [1_250_000, '1.3M'],
      [999_500_000, '1B'],
      [1_000_000_000, '1B'],
      [1_500_000_000, '1.5B'],
      [125_000_000_000, '125B'],
    ];

    for (const [tokens, expectedCompact] of compactCases) {
      const viOut = formatDailyCostSummary(
        { totalUsd: 0, totalTokens: tokens, pricedEntries: 0, unpricedEntries: 1, hasUsage: true },
        'vi',
      );
      const enOut = formatDailyCostSummary(
        { totalUsd: 0.5, totalTokens: tokens, pricedEntries: 1, unpricedEntries: 0, hasUsage: true },
        'en',
      );
      assert.equal(viOut, `Hôm nay: ${expectedCompact} token`, `VI compact mismatch for ${tokens}`);
      assert.equal(enOut, `Today: ~$0.50 · ${expectedCompact} ${tokens === 1 ? 'token' : 'tokens'}`, `EN compact mismatch for ${tokens}`);
      assert.equal(/[\r\n]/.test(viOut), false);
      assert.equal(/[\r\n]/.test(enOut), false);
    }
  });

  test('estimateUsageCostUsd and loadPricingTable match cline.mjs parity on omitted or invalid cacheHit/cacheWrite', async t => {
    const cases = [
      {
        label: 'omitted cacheHit',
        rawPrice: { cacheMiss: 1.0, output: 2.0, inputIncludesCache: true },
        metrics: { inputTokens: 150, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 10 },
        onlyBadMetrics: { inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 0 },
        expectedUsd: (50 * 1.0 + 10 * 2.0) / 1_000_000,
      },
      {
        label: 'negative cacheHit',
        rawPrice: { cacheMiss: 1.0, cacheHit: -5, output: 2.0, inputIncludesCache: true },
        metrics: { inputTokens: 150, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 10 },
        onlyBadMetrics: { inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 0 },
        expectedUsd: (50 * 1.0 + 10 * 2.0) / 1_000_000,
      },
      {
        label: 'NaN cacheHit',
        rawPrice: { cacheMiss: 1.0, cacheHit: Number.NaN, output: 2.0, inputIncludesCache: true },
        metrics: { inputTokens: 150, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 10 },
        onlyBadMetrics: { inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 0 },
        expectedUsd: (50 * 1.0 + 10 * 2.0) / 1_000_000,
      },
      {
        label: 'negative cacheWrite',
        rawPrice: { cacheMiss: 1.0, cacheHit: 0.1, cacheWrite: -5, output: 2.0, inputIncludesCache: true },
        metrics: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 40, outputTokens: 10 },
        onlyBadMetrics: { inputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 40, outputTokens: 0 },
        expectedUsd: (60 * 1.0 + 10 * 2.0) / 1_000_000,
      },
      {
        label: 'NaN cacheWrite',
        rawPrice: { cacheMiss: 1.0, cacheHit: 0.1, cacheWrite: Number.NaN, output: 2.0, inputIncludesCache: true },
        metrics: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 40, outputTokens: 10 },
        onlyBadMetrics: { inputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 40, outputTokens: 0 },
        expectedUsd: (60 * 1.0 + 10 * 2.0) / 1_000_000,
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const table = loadPricingTable({ pricesUsdPerMillion: { testprov: { testmodel: c.rawPrice } } });
      const loadedPrice = lookupModelPricing(table, { provider: 'testprov', model: 'testmodel' });
      assert.ok(loadedPrice, `loadedPrice missing for ${c.label}`);

      // Verify raw pricing and loadPricingTable-normalized pricing agree and do NOT bill at cacheMiss
      const rawUsd = estimateUsageCostUsd(c.metrics, c.rawPrice);
      const loadedUsd = estimateUsageCostUsd(c.metrics, loadedPrice);
      assert.ok(Math.abs(rawUsd - c.expectedUsd) < 1e-15, `raw mismatch for ${c.label}`);
      assert.ok(Math.abs(loadedUsd - c.expectedUsd) < 1e-15, `loaded mismatch for ${c.label}`);
      assert.equal(estimateUsageCostUsd(c.onlyBadMetrics, c.rawPrice), null, `raw only-bad should be null (${c.label})`);
      assert.equal(estimateUsageCostUsd(c.onlyBadMetrics, loadedPrice), null, `loaded only-bad should be null (${c.label})`);

      // Direct parity check against src/cline.mjs readUsage
      const sessions = await tempDir(t, `daily-cost-parity-${idx}-`);
      await mkdir(join(sessions, 's1'));
      await writeFile(
        join(sessions, 's1', 'main.messages.json'),
        JSON.stringify([{
          id: `m-${idx}`,
          ts: Date.now(),
          modelInfo: { provider: 'testprov', id: 'testmodel' },
          metrics: c.metrics,
        }]),
        'utf8',
      );
      const clineRes = await readUsage({ testprov: { testmodel: c.rawPrice } }, sessions);
      assert.equal(clineRes.total.unpriced, true, `cline should flag unpriced for ${c.label}`);
      assert.ok(Math.abs(clineRes.total.estimatedUsd - loadedUsd) < 1e-15, `cline parity mismatch for ${c.label}`);

      // Only unpriced tokens -> cline estimatedUsd === null too
      const sessionsOnlyBad = await tempDir(t, `daily-cost-parity-bad-${idx}-`);
      await mkdir(join(sessionsOnlyBad, 's1'));
      await writeFile(
        join(sessionsOnlyBad, 's1', 'main.messages.json'),
        JSON.stringify([{
          id: `mb-${idx}`,
          ts: Date.now(),
          modelInfo: { provider: 'testprov', id: 'testmodel' },
          metrics: c.onlyBadMetrics,
        }]),
        'utf8',
      );
      const clineBadRes = await readUsage({ testprov: { testmodel: c.rawPrice } }, sessionsOnlyBad);
      assert.equal(clineBadRes.total.estimatedUsd, null, `cline only-bad should be null (${c.label})`);
    }
  });

  test('summarizeDailyUsage with { now } excludes non-finite ts values like NaN and bad strings', async () => {
    const config = await loadRepoConfig();
    const table = loadPricingTable(config);
    const noon = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();

    const filtered = summarizeDailyUsage([
      { ts: Number.NaN, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 1_000 },
      { ts: 'bad', provider: 'openai', model: 'gpt-4o-mini', outputTokens: 2_000 },
      { ts: Number.POSITIVE_INFINITY, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 3_000 },
      { ts: noon, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 500 },
    ], table, { now: noon });

    assert.equal(filtered.hasUsage, true);
    assert.equal(filtered.totalTokens, 500);
    assert.equal(filtered.pricedEntries, 1);
    assert.equal(filtered.unpricedEntries, 0);
    assert.ok(Math.abs(filtered.totalUsd - (500 * 0.6) / 1_000_000) < 1e-15);
  });

  test('formatDailyCostSummary enforces exact English locale matching and rounded singular token wording', () => {
    const sample = { totalUsd: 0.12, totalTokens: 245_000, pricedEntries: 3, unpricedEntries: 0, hasUsage: true };
    assert.equal(formatDailyCostSummary(sample, 'en'), 'Today: ~$0.12 · 245k tokens');
    assert.equal(formatDailyCostSummary(sample, 'en-US'), 'Today: ~$0.12 · 245k tokens');
    assert.equal(formatDailyCostSummary(sample, 'en_GB'), 'Today: ~$0.12 · 245k tokens');
    assert.equal(formatDailyCostSummary(sample, ' EN-au '), 'Today: ~$0.12 · 245k tokens');
    assert.equal(formatDailyCostSummary(sample, 'eo'), 'Hôm nay: ~$0.12 · 245k token');
    assert.equal(formatDailyCostSummary(sample, 'eng'), 'Hôm nay: ~$0.12 · 245k token');

    // Fractional token counts use rounded count for singular/plural in EN
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0.01, totalTokens: 1.2, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'en'),
      'Today: ~$0.01 · 1 token',
    );
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0.01, totalTokens: 0.6, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'en'),
      'Today: ~$0.01 · 1 token',
    );
    assert.equal(
      formatDailyCostSummary({ totalUsd: 0.01, totalTokens: 1.5, pricedEntries: 1, unpricedEntries: 0, hasUsage: true }, 'en'),
      'Today: ~$0.01 · 2 tokens',
    );
  });

  test('summarizeDailyUsage excludes missing/null ts when { now } is active and fails safely on out-of-range/invalid now', async () => {
    const config = await loadRepoConfig();
    const table = loadPricingTable(config);
    const noon = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();

    const entries = [
      { provider: 'openai', model: 'gpt-4o-mini', outputTokens: 1_000 }, // missing ts
      { ts: null, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 2_000 }, // null ts
      { ts: undefined, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 3_000 }, // undefined ts
      { ts: noon, provider: 'openai', model: 'gpt-4o-mini', outputTokens: 500 }, // valid today
    ];

    // With { now } active, missing/null/undefined ts entries are excluded
    const filtered = summarizeDailyUsage(entries, table, { now: noon });
    assert.equal(filtered.hasUsage, true);
    assert.equal(filtered.totalTokens, 500);
    assert.equal(filtered.pricedEntries, 1);
    assert.ok(Math.abs(filtered.totalUsd - (500 * 0.6) / 1_000_000) < 1e-15);

    // Without { now } (omitted, null opts, or { now: undefined }), all entries are included
    assert.equal(summarizeDailyUsage(entries, table).totalTokens, 6_500);
    assert.equal(summarizeDailyUsage(entries, table, null).totalTokens, 6_500);
    assert.equal(summarizeDailyUsage(entries, table, { now: undefined }).totalTokens, 6_500);

    // Out-of-range or invalid { now } fails safely with empty summary (no NaN day bounds)
    const emptyExpected = {
      totalUsd: 0,
      totalTokens: 0,
      pricedEntries: 0,
      unpricedEntries: 0,
      hasUsage: false,
    };
    for (const badNow of [1e20, -1e20, 8.64e15, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, '2026-06-15']) {
      assert.deepEqual(
        summarizeDailyUsage(entries, table, { now: badNow }),
        emptyExpected,
        `expected safe empty summary for now=${String(badNow)}`,
      );
    }
  });

  test('estimateUsageCostUsd falls back to cacheMiss when pricing.cacheWrite is null (matching loadPricingTable)', () => {
    const rawPrice = { cacheMiss: 1.0, cacheHit: 0.1, cacheWrite: null, output: 2.0, inputIncludesCache: true };
    const table = loadPricingTable({ pricesUsdPerMillion: { testprov: { testmodel: rawPrice } } });
    const loadedPrice = lookupModelPricing(table, { provider: 'testprov', model: 'testmodel' });
    const metrics = { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 30, outputTokens: 10 };
    const expected = (50 * 1.0 + 20 * 0.1 + 30 * 1.0 + 10 * 2.0) / 1_000_000;

    assert.ok(Math.abs(estimateUsageCostUsd(metrics, rawPrice) - expected) < 1e-15);
    assert.ok(Math.abs(estimateUsageCostUsd(metrics, loadedPrice) - expected) < 1e-15);
  });
});
