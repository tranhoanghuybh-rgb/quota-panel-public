import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBridgeInstaller } from './installer.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_BIN_DIR = join(REPO_ROOT, 'worker-orchestrator', 'bin');

async function findSafeBaseDir() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const xdg = process.env.XDG_RUNTIME_DIR;
  const candidates = [
    xdg && isAbsolute(xdg) ? xdg : null,
    uid !== null ? `/run/user/${uid}` : null,
    homedir(),
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const resolved = await realpath(dir);
      await access(resolved, constants.W_OK | constants.X_OK);
      let ok = true;
      for (let cur = resolved; ;) {
        const st = await lstat(cur);
        if (!st.isDirectory() || (uid !== null && st.uid !== 0 && st.uid !== uid) || (st.mode & 0o022) !== 0) {
          ok = false;
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (ok) return resolved;
    } catch {}
  }
  return null;
}

async function setupLiveHome(t) {
  const baseDir = await findSafeBaseDir();
  assert.ok(baseDir, 'Expected a safe private base directory (XDG_RUNTIME_DIR, /run/user/<uid>, or homedir)');
  const sandbox = await mkdtemp(join(baseDir, '.quota-installer-live-'));
  await chmod(sandbox, 0o700);
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const safeHome = join(sandbox, 'home');
  const binDir = join(safeHome, '.local', 'bin');
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await chmod(safeHome, 0o700);

  const entries = await readdir(SOURCE_BIN_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const dest = join(binDir, entry.name);
    await copyFile(join(SOURCE_BIN_DIR, entry.name), dest);
    await chmod(dest, 0o755);
  }
  return { baseDir, sandbox, safeHome };
}

test('bridgeStatus succeeds with real worker-bridge binary and leaves zero status temp dirs', { skip: process.platform === 'win32' }, async t => {
  const { sandbox, safeHome } = await setupLiveHome(t);
  const installer = createBridgeInstaller({
    extensionPath: REPO_ROOT,
    home: safeHome,
    confirm: async () => true,
  });

  // 1. Real ambient environment check (proves unsafe registry ancestor is resolved)
  const ambientStatus = await installer.bridgeStatus();
  assert.deepEqual(ambientStatus, { installed: true, canInstall: true });

  // 2. Dedicated XDG_RUNTIME_DIR verifies zero leftover .quota-bridge-status-* dirs
  const runtimeDir = join(sandbox, 'runtime');
  await mkdir(runtimeDir, { mode: 0o700 });
  const prevXdg = process.env.XDG_RUNTIME_DIR;
  try {
    process.env.XDG_RUNTIME_DIR = runtimeDir;
    const runtimeStatus = await installer.bridgeStatus();
    assert.deepEqual(runtimeStatus, { installed: true, canInstall: true });
    const leftovers = (await readdir(runtimeDir)).filter(name => name.startsWith('.quota-bridge-status-'));
    assert.deepEqual(leftovers, [], 'bridgeStatus must remove temporary status directories');

    // 3. Unsafe XDG_RUNTIME_DIR (/tmp) is rejected in favor of a safe ancestor chain
    process.env.XDG_RUNTIME_DIR = tmpdir();
    const fallbackStatus = await installer.bridgeStatus();
    assert.deepEqual(fallbackStatus, { installed: true, canInstall: true });
    const homeLeftovers = (await readdir(safeHome)).filter(name => name.startsWith('.quota-bridge-status-'));
    assert.deepEqual(homeLeftovers, [], 'bridgeStatus must leave zero leftover status dirs in safeHome');
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prevXdg;
  }
});
