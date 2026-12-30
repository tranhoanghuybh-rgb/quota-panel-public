import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { augmentPosixPath } from './platform-paths.mjs';
import { createWindowsInstaller } from './windows-installer.mjs';

const outputLimit = 64 * 1024;

function run(file, args, cwd, envHome, timeout, {
  pathHome = envHome, platform: runPlatform = process.platform, augmentPath = augmentPosixPath,
} = {}) {
  return new Promise(resolve => {
    let path = augmentPath(process.env, { home: pathHome, platform: runPlatform });
    if (envHome !== pathHome) {
      const localBin = join(envHome, '.local', 'bin');
      const entries = path ? path.split(':') : [];
      if (!entries.includes(localBin)) path = path ? `${localBin}:${path}` : localBin;
    }
    const child = spawn(file, args, {
      cwd,
      env: path ? { HOME: envHome, PATH: path } : { HOME: envHome },
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks = [];
    let bytes = 0;
    let reason;

    function terminate(error) {
      if (reason) return;
      reason = error;
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
    const timer = setTimeout(() => terminate('timeout'), timeout);
    child.stdout.on('data', chunk => {
      if (reason) return;
      bytes += chunk.length;
      if (bytes > outputLimit) terminate('output-limit');
      else chunks.push(chunk);
    });
    child.on('error', () => { reason ??= 'spawn-failed'; });
    child.on('close', exitCode => {
      clearTimeout(timer);
      resolve({ exitCode, reason, output: reason ? '' : Buffer.concat(chunks).toString('utf8') });
    });
  });
}

function within(root, path) {
  const location = relative(root, path);
  return location !== '' && location !== '..' && !location.startsWith('..' + sep) && !isAbsolute(location);
}

function summarize(output) {
  const match = /^Đã cài ([0-9]{1,6}), bỏ qua ([0-9]{1,6}), sao lưu ([0-9]{1,6})\.$/m.exec(output);
  return match ? { installed: Number(match[1]), skipped: Number(match[2]), backedUp: Number(match[3]) } : null;
}

async function isSafeAncestorChain(dir) {
  try {
    const resolved = await realpath(dir);
    await access(resolved, constants.W_OK | constants.X_OK);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    for (let cur = resolved; ;) {
      const st = await lstat(cur);
      if (!st.isDirectory()) return null;
      if (uid !== null && st.uid !== 0 && st.uid !== uid) return null;
      if ((st.mode & 0o022) !== 0) return null;
      const parent = dirname(cur);
      if (parent === cur) return resolved;
      cur = parent;
    }
  } catch {
    return null;
  }
}

async function resolveSafeStatusParent(home) {
  const xdgRuntime = process.env.XDG_RUNTIME_DIR;
  const candidates = [
    xdgRuntime && isAbsolute(xdgRuntime) ? xdgRuntime : null,
    typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : null,
    home,
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    const safe = await isSafeAncestorChain(dir);
    if (safe) return safe;
  }
  return realpath(tmpdir()).catch(() => tmpdir());
}

async function probeBridgeStatus({ bridge, home, resolvedPlatform, augmentPath }) {
  let temp;
  let checked = false;
  try {
    if (!(await stat(bridge)).isFile()) return { installed: false, reason: 'not-executable' };
    await access(bridge, constants.X_OK);
    checked = true;

    // The current bridge creates scheduler state even for --status.
    const statusParent = await resolveSafeStatusParent(home);
    temp = await mkdtemp(join(statusParent, '.quota-bridge-status-'));
    await chmod(temp, 0o700);
    const tempReal = await realpath(temp).catch(() => temp);
    const local = join(tempReal, '.local');
    await mkdir(local, { mode: 0o700 });
    await symlink(dirname(bridge), join(local, 'bin'), 'dir');
    const result = await run(bridge, ['--status'], tempReal, tempReal, 5000, {
      pathHome: home, platform: resolvedPlatform, augmentPath,
    });
    if (result.exitCode === 0 && !result.reason) return { installed: true };
    return { installed: false, reason: result.reason ?? 'status-failed' };
  } catch (error) {
    const reason = error.code === 'ENOENT' && !checked ? 'missing' :
      error.code === 'EACCES' && !checked ? 'not-executable' : 'status-failed';
    return { installed: false, reason };
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

export function createBridgeInstaller({
  extensionPath, confirm, home = homedir(), platform = process.platform,
  payloadDir, spawnFn, pythonExe, expectedDigest, expectedArch, augmentPath = augmentPosixPath,
}) {
  const resolvedPlatform = typeof platform === 'string' ? platform : (platform?.platform ?? process.platform);
  if (resolvedPlatform === 'win32' || platform?.isWindows) {
    const installer = createWindowsInstaller({
      platform,
      payloadDir: payloadDir ?? (extensionPath && join(extensionPath, 'resources', 'worker-orchestrator', 'windows')),
      spawnFn, pythonExe, expectedDigest, expectedArch,
    });
    return { bridgeStatus: installer.status, installBridge: () => installer.install(confirm ?? (() => false)) };
  }
  const bridge = join(home, '.local', 'bin', 'worker-bridge');
  const readBridgeStatus = () => probeBridgeStatus({ bridge, home, resolvedPlatform, augmentPath });
  let installing = false;

  async function installBridge() {
    if (installing) return { exitCode: null, reason: 'busy' };
    installing = true;
    try {
      if (await confirm() !== true) return { exitCode: null, reason: 'cancelled' };
      const root = await realpath(extensionPath);
      const resource = join(root, 'resources', 'worker-orchestrator');
      const cwd = await realpath(resource);
      if (!within(root, cwd)) return { exitCode: null, reason: 'outside-package' };

      const installer = await realpath(join(cwd, 'install.sh'));
      const manifest = await realpath(join(cwd, 'manifest.json'));
      if (!within(cwd, installer) || !within(cwd, manifest)) {
        return { exitCode: null, reason: 'outside-package' };
      }
      if (!(await stat(installer)).isFile() || !(await stat(manifest)).isFile()) {
        return { exitCode: null, reason: 'invalid-package' };
      }

      const { sha256 } = JSON.parse(await readFile(manifest, 'utf8'));
      const digest = createHash('sha256').update(await readFile(installer)).digest('hex');
      if (sha256 !== digest) return { exitCode: null, reason: 'hash-mismatch' };

      const { exitCode, reason, output } = await run(installer, ['--no-global'], cwd, home, 60_000, {
        pathHome: home, platform: resolvedPlatform, augmentPath,
      });
      return { exitCode, reason, summary: summarize(output), status: await readBridgeStatus() };
    } catch {
      return { exitCode: null, reason: 'install-failed' };
    } finally {
      installing = false;
    }
  }

  return {
    bridgeStatus: async () => ({ ...await readBridgeStatus(), canInstall: true }),
    installBridge,
  };
}
