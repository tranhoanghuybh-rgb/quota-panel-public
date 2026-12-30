import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileAtomic, writeJsonAtomic } from './atomic-write.mjs';
import { acquireLock, withFileLock } from './file-lock.mjs';

const FILE_LOCK_URL = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), 'file-lock.mjs')).href;

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runChild(script, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectPromise);
    child.on('close', code => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`child exited ${code}: ${stderr.trim()}`));
    });
  });
}

test('withFileLock enforces mutual exclusion across concurrent callers', async t => {
  const dir = await tempDir(t, 'file-lock-mutex-');
  const lockPath = join(dir, 'state.lock');
  let active = 0;
  let maxActive = 0;
  let completed = 0;

  await Promise.all(Array.from({ length: 8 }, () => withFileLock(lockPath, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    completed += 1;
    active -= 1;
  }, { timeoutMs: 5_000, retryMs: 5 })));

  assert.equal(maxActive, 1);
  assert.equal(completed, 8);
  assert.deepEqual(await readdir(dir), []);
});

test('multi-process stale lock recovery maintains mutual exclusion and leaves no sidecars', async t => {
  const dir = await tempDir(t, 'file-lock-mp-stale-');
  const lockPath = join(dir, 'state.lock');
  const sentinelPath = join(dir, 'active.sentinel');
  const eventsPath = join(dir, 'events.log');
  const counterPath = join(dir, 'counter.json');

  await writeFile(lockPath, JSON.stringify({
    pid: 999_999_999, createdAt: Date.now() - 60_000, token: 'stale-seed',
  }));
  await writeFile(counterPath, JSON.stringify({ count: 0 }));

  const workerScript = `
    import { appendFile, open, readFile, unlink, writeFile } from 'node:fs/promises';
    import { withFileLock } from ${JSON.stringify(FILE_LOCK_URL)};
    const [id, lockPath, sentinelPath, eventsPath, counterPath, startAtStr] = process.argv.slice(1);
    const delay = Number(startAtStr) - Date.now();
    if (delay > 0) await new Promise(r => setTimeout(r, delay));
    await withFileLock(lockPath, async () => {
      const h = await open(sentinelPath, 'wx');
      await h.close();
      try {
        await appendFile(eventsPath, id + ' ENTER\\n');
        const state = JSON.parse(await readFile(counterPath, 'utf8'));
        await new Promise(r => setTimeout(r, 25));
        await writeFile(counterPath, JSON.stringify({ count: state.count + 1 }));
        await appendFile(eventsPath, id + ' EXIT\\n');
      } finally {
        await unlink(sentinelPath);
      }
    }, { staleMs: 5_000, timeoutMs: 10_000, retryMs: 5 });
  `;

  const startAt = String(Date.now() + 250);
  await Promise.all(Array.from({ length: 6 }, (_, i) => runChild(workerScript, [
    String(i), lockPath, sentinelPath, eventsPath, counterPath, startAt,
  ])));

  const lines = (await readFile(eventsPath, 'utf8')).trim().split('\n');
  let active = 0;
  let maxActive = 0;
  let exits = 0;
  for (const line of lines) {
    if (line.endsWith(' ENTER')) {
      active += 1;
      maxActive = Math.max(maxActive, active);
    } else if (line.endsWith(' EXIT')) {
      active -= 1;
      exits += 1;
    }
  }

  assert.equal(maxActive, 1);
  assert.equal(exits, 6);
  assert.equal(JSON.parse(await readFile(counterPath, 'utf8')).count, 6);
  const leftover = (await readdir(dir)).filter(name => name.includes('.lock'));
  assert.deepEqual(leftover, []);
});

test('acquireLock times out while held and releases on error', async t => {
  const dir = await tempDir(t, 'file-lock-timeout-');
  const lockPath = join(dir, 'busy.lock');

  const first = await acquireLock(lockPath, { timeoutMs: 1_000 });
  try {
    await assert.rejects(
      acquireLock(lockPath, { timeoutMs: 60, retryMs: 10, staleMs: 60_000 }),
      { code: 'ELOCKTIMEOUT' },
    );
  } finally {
    await first.release();
  }

  await assert.rejects(
    withFileLock(lockPath, async () => { throw new Error('boom'); }),
    { message: 'boom' },
  );
  const afterError = await acquireLock(lockPath, { timeoutMs: 200 });
  await afterError.release();
  assert.deepEqual(await readdir(dir), []);
});

test('acquireLock recovers stale locks by age and by dead POSIX PID', async t => {
  const dir = await tempDir(t, 'file-lock-stale-');
  const agedLock = join(dir, 'aged.lock');
  await writeFile(agedLock, JSON.stringify({
    pid: process.pid, createdAt: Date.now() - 10_000, token: 'old-token',
  }));

  const acquiredAged = await acquireLock(agedLock, { staleMs: 100, timeoutMs: 500, retryMs: 10 });
  await acquiredAged.release();

  if (process.platform !== 'win32') {
    const deadLock = join(dir, 'dead.lock');
    await writeFile(deadLock, JSON.stringify({
      pid: 999_999_999, createdAt: Date.now(), token: 'dead-token',
    }));
    const acquiredDead = await acquireLock(deadLock, { staleMs: 60_000, timeoutMs: 500, retryMs: 10 });
    await acquiredDead.release();
  }

  // Ownership guard: releasing an expired lock must not delete a new owner's lock
  const guardLock = join(dir, 'guard.lock');
  const ownerA = await acquireLock(guardLock, { staleMs: 20 });
  await new Promise(resolve => setTimeout(resolve, 40));
  const ownerB = await acquireLock(guardLock, { staleMs: 20, timeoutMs: 500, retryMs: 5 });
  await ownerA.release();
  const stillHeld = JSON.parse(await readFile(guardLock, 'utf8'));
  assert.equal(stillHeld.token, ownerB.token);
  await ownerB.release();
});

test('acquireLock falls back to mtime when createdAt is missing or non-finite', async t => {
  const dir = await tempDir(t, 'file-lock-bad-createdat-');
  const past = new Date(Date.now() - 5_000);

  for (const [name, content] of [
    ['empty-obj.lock', '{}'],
    ['bad-createdAt.lock', JSON.stringify({ createdAt: 'bad', token: 'legacy' })],
    ['null-createdAt.lock', JSON.stringify({ createdAt: null, token: 'legacy' })],
  ]) {
    const lockPath = join(dir, name);
    await writeFile(lockPath, content);

    // Fresh mtime must still block acquisition rather than immediately recovering
    await assert.rejects(
      acquireLock(lockPath, { staleMs: 60_000, timeoutMs: 40, retryMs: 10 }),
      { code: 'ELOCKTIMEOUT' },
    );

    // Aged mtime must recover instead of deadlocking with ELOCKTIMEOUT
    await utimes(lockPath, past, past);
    const lock = await acquireLock(lockPath, { staleMs: 100, timeoutMs: 500, retryMs: 10 });
    await lock.release();
  }
  assert.deepEqual(await readdir(dir), []);
});

test('inspectLock and createRelease retry transient EBUSY/EPERM/EACCES without leaking locks', async t => {
  const dir = await tempDir(t, 'file-lock-transient-');
  const stalePath = join(dir, 'stale-transient.lock');
  await writeFile(stalePath, JSON.stringify({
    pid: process.pid, createdAt: Date.now() - 10_000, token: 'stale-token',
  }));

  // Phase 1: transient open/readFile errors during inspectLock stale recovery
  const readFaults = ['EBUSY', 'EPERM', 'EACCES'];
  let readOpens = 0;
  let openedHandles = 0;
  let closedHandles = 0;

  const inspectFsOps = {
    async open(path, flags, mode) {
      const isReadOnly = (flags & constants.O_CREAT) === 0;
      if (isReadOnly && path === stalePath && readFaults.length > 0) {
        readOpens += 1;
        if (readOpens === 1) {
          throw Object.assign(new Error('transient open EBUSY'), { code: readFaults.shift() });
        }
        const realHandle = await open(path, flags, mode);
        openedHandles += 1;
        const fault = readFaults.shift();
        return {
          stat: () => realHandle.stat(),
          async readFile(options) {
            if (fault) throw Object.assign(new Error(`transient readFile ${fault}`), { code: fault });
            return realHandle.readFile(options);
          },
          async close() {
            closedHandles += 1;
            return realHandle.close();
          },
        };
      }
      return open(path, flags, mode);
    },
  };

  const recoveredLock = await acquireLock(stalePath, {
    staleMs: 100, timeoutMs: 3_000, retryMs: 10, fsOps: inspectFsOps,
  });
  await recoveredLock.release();
  assert.equal(readFaults.length, 0);
  assert.equal(openedHandles, closedHandles);

  // Phase 2: transient EBUSY/EPERM/EACCES during createRelease unlink inside withFileLock
  const releasePath = join(dir, 'release-transient.lock');
  const releaseUnlinkFaults = ['EBUSY', 'EPERM', 'EACCES'];
  let releaseUnlinkCalls = 0;
  let insideCriticalSection = false;

  const releaseFsOps = {
    async unlink(path) {
      if (path === releasePath && insideCriticalSection) {
        releaseUnlinkCalls += 1;
        const fault = releaseUnlinkFaults.shift();
        if (fault) throw Object.assign(new Error(`transient release unlink ${fault}`), { code: fault });
      }
      return unlink(path);
    },
  };

  const result = await withFileLock(releasePath, async () => {
    insideCriticalSection = true;
    return 'released-ok';
  }, { timeoutMs: 3_000, retryMs: 10, fsOps: releaseFsOps });

  assert.equal(result, 'released-ok');
  assert.equal(releaseUnlinkFaults.length, 0);
  assert.equal(releaseUnlinkCalls, 4);
  assert.deepEqual(await readdir(dir), []);
});

test('acquireLock cleans up abandoned stale .recover sidecar lock', async t => {
  const dir = await tempDir(t, 'file-lock-stale-recover-');
  const lockPath = join(dir, 'state.lock');
  const recoverPath = `${lockPath}.recover`;
  await writeFile(lockPath, JSON.stringify({
    pid: process.pid, createdAt: Date.now() - 10_000, token: 'old-main',
  }));
  await writeFile(recoverPath, JSON.stringify({
    pid: process.pid, createdAt: Date.now() - 10_000, token: 'abandoned-recover',
  }));

  const lock = await acquireLock(lockPath, { staleMs: 100, timeoutMs: 1_000, retryMs: 10 });
  await lock.release();
  assert.deepEqual(await readdir(dir), []);
});

test('acquireLock enforces timeoutMs deadline even when recoverStaleLock always returns true', async t => {
  const dir = await tempDir(t, 'file-lock-deadline-');
  const lockPath = join(dir, 'spin.lock');
  let attempts = 0;

  const fsOps = {
    async open(_path, flags) {
      if (flags & constants.O_CREAT) {
        attempts += 1;
        throw Object.assign(new Error('already exists'), { code: 'EEXIST' });
      }
      throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
    },
  };

  const start = Date.now();
  await assert.rejects(
    acquireLock(lockPath, { timeoutMs: 60, retryMs: 5, fsOps }),
    { code: 'ELOCKTIMEOUT' },
  );
  const elapsed = Date.now() - start;
  assert.ok(attempts >= 2, `expected multiple attempts, got ${attempts}`);
  assert.ok(elapsed >= 50 && elapsed < 2_000, `unexpected elapsed ${elapsed}ms`);
});

test('acquireLock refuses live symlinks, dangling symlinks, and directories', { skip: process.platform === 'win32' }, async t => {
  const dir = await tempDir(t, 'file-lock-symlink-');
  const target = join(dir, 'target.txt');
  const liveLink = join(dir, 'sneaky.lock');
  const missingTarget = join(dir, 'missing-target.txt');
  const danglingLink = join(dir, 'dangling.lock');
  await writeFile(target, 'keep');
  await symlink(target, liveLink);
  await symlink(missingTarget, danglingLink);

  await assert.rejects(acquireLock(liveLink, { timeoutMs: 200 }), { code: 'ELOOP' });
  await assert.rejects(acquireLock(danglingLink, { timeoutMs: 200 }), { code: 'ELOOP' });
  await assert.rejects(acquireLock(dir, { timeoutMs: 200 }), { code: 'EISDIR' });
  assert.equal(await readFile(target, 'utf8'), 'keep');
  const entries = (await readdir(dir)).sort();
  assert.deepEqual(entries, ['dangling.lock', 'sneaky.lock', 'target.txt']);
});

test('writeFileAtomic and writeJsonAtomic support Unicode/spaced paths and clean replacement', async t => {
  const dir = await tempDir(t, 'atomic-unicode-');
  const unicodeDir = join(dir, 'Người dùng thử');
  const jsonPath = join(unicodeDir, 'cấu hình mới.json');

  await writeJsonAtomic(jsonPath, { version: 1, label: 'Thử nghiệm' }, { ensureDir: true });
  assert.deepEqual(JSON.parse(await readFile(jsonPath, 'utf8')), { version: 1, label: 'Thử nghiệm' });

  await writeFileAtomic(jsonPath, Buffer.from('{"version":2}\n'));
  assert.deepEqual(JSON.parse(await readFile(jsonPath, 'utf8')), { version: 2 });

  if (process.platform !== 'win32') {
    const info = await stat(jsonPath);
    assert.equal(info.mode & 0o777, 0o600);
    const dirInfo = await stat(unicodeDir);
    assert.equal(dirInfo.mode & 0o777, 0o700);
  }
  assert.deepEqual(await readdir(unicodeDir), ['cấu hình mới.json']);
});

test('writeJsonAtomic rejects non-serializable values and honors ensureDir dirMode', async t => {
  const dir = await tempDir(t, 'atomic-json-guard-');
  const target = join(dir, 'never-created.json');

  for (const badValue of [undefined, () => {}, Symbol('nope')]) {
    await assert.rejects(writeJsonAtomic(target, badValue), TypeError);
  }
  assert.deepEqual(await readdir(dir), []);

  const defaultDir = join(dir, 'default-mode');
  const customDir = join(dir, 'custom-mode');
  await writeJsonAtomic(join(defaultDir, 'a.json'), { ok: true }, { ensureDir: true });
  await writeJsonAtomic(join(customDir, 'b.json'), { ok: true }, { ensureDir: true, dirMode: 0o750 });

  if (process.platform !== 'win32') {
    const defaultInfo = await stat(defaultDir);
    const customInfo = await stat(customDir);
    assert.equal(defaultInfo.mode & 0o777, 0o700);
    assert.equal(customInfo.mode & 0o777, 0o750);
  }
});

test('writeFileAtomic refuses existing live and dangling symlinks and directories', { skip: process.platform === 'win32' }, async t => {
  const dir = await tempDir(t, 'atomic-symlink-');
  const victim = join(dir, 'victim.txt');
  const liveLink = join(dir, 'live-link.json');
  const danglingLink = join(dir, 'dangling-link.json');
  await writeFile(victim, 'original');
  await symlink(victim, liveLink);
  await symlink(join(dir, 'does-not-exist'), danglingLink);

  await assert.rejects(writeFileAtomic(liveLink, 'overwritten'), { code: 'ELOOP' });
  await assert.rejects(writeJsonAtomic(danglingLink, { bad: true }), { code: 'ELOOP' });
  await assert.rejects(writeFileAtomic(dir, 'nope'), { code: 'EISDIR' });

  assert.equal(await readFile(victim, 'utf8'), 'original');
  const entries = (await readdir(dir)).sort();
  assert.deepEqual(entries, ['dangling-link.json', 'live-link.json', 'victim.txt']);
});

test('acquireLock and withFileLock reject empty, whitespace-only, and non-string lockPath with TypeError', async () => {
  for (const badPath of ['', '   ', '\t\n', null, undefined, 123]) {
    await assert.rejects(
      () => acquireLock(badPath),
      TypeError,
      `Expected acquireLock to reject ${JSON.stringify(badPath)} with TypeError`,
    );
    await assert.rejects(
      () => withFileLock(badPath, async () => 'unreachable'),
      TypeError,
      `Expected withFileLock to reject ${JSON.stringify(badPath)} with TypeError`,
    );
  }
});

test('acquireLock and withFileLock reject symlinked ancestor directories with ELOOP even when fsOps omits or nullifies lstat', { skip: process.platform === 'win32' }, async t => {
  const dir = await tempDir(t, 'file-lock-symlink-ancestor-');
  const outsideDir = join(dir, 'outside');
  const sentinel = join(outsideDir, 'keep.txt');
  const linkDir = join(dir, 'link-dir');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(sentinel, 'untouched', 'utf8');
  await symlink(outsideDir, linkDir, 'dir');

  const fsOpsVariants = [
    ['omits lstat', { open }],
    ['sets lstat: null', { lstat: null }],
    ['sets lstat: undefined', { lstat: undefined }],
  ];

  for (const lockPath of [join(linkDir, 'state.lock'), join(linkDir, 'nested', 'state.lock')]) {
    for (const [label, fsOps] of fsOpsVariants) {
      await assert.rejects(
        () => acquireLock(lockPath, { timeoutMs: 200, fsOps }),
        { code: 'ELOOP' },
        `Expected acquireLock ELOOP for ${lockPath} when fsOps ${label}`,
      );
      let callbackRan = false;
      await assert.rejects(
        () => withFileLock(lockPath, async () => { callbackRan = true; }, { timeoutMs: 200, fsOps }),
        { code: 'ELOOP' },
        `Expected withFileLock ELOOP for ${lockPath} when fsOps ${label}`,
      );
      assert.equal(callbackRan, false);
    }
  }

  assert.equal(await readFile(sentinel, 'utf8'), 'untouched');
  assert.deepEqual(await readdir(outsideDir), ['keep.txt']);
});
