import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPlatform } from './platform.mjs';
import { resolveTerminalLaunch } from './platform-paths.mjs';
import { listWindowsNativeCliAccounts } from './native-cli-launch.mjs';

const exec = promisify(execFile);
const nativePlatform = createPlatform();

function executable(path) {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsFrom(result) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  return [limits?.primary, limits?.secondary].flatMap((window, index) => {
    const used = window?.usedPercent;
    if (!Number.isFinite(used) || used < 0 || used > 100) return [];
    return [{
      slot: index + 1,
      usedPercent: used,
      resetsAt: Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 &&
        window.resetsAt <= 8_640_000_000_000 ? window.resetsAt : null,
      windowMinutes: Number.isSafeInteger(window.windowDurationMins) &&
        window.windowDurationMins > 0 ? window.windowDurationMins : null,
    }];
  });
}

function codexQuota(binary, engine, platform) {
  const match = /^codex([1-9]\d*)$/.exec(engine);
  if (!match) return [];
  const accountHome = join(platform.homeDir(), match[1] === '1' ? '.codex' : `.codex-acc${match[1]}`);
  if (!executable(accountHome)) return [];
  return readCodexQuota(binary, accountHome, platform, spawn);
}

async function killProcessTree(child, platform) {
  if (!child?.pid) return;
  if (platform.isWindows) {
    try {
      await exec('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false, windowsHide: true, timeout: 1_000,
      });
    } catch {
      if (child.exitCode == null && child.signalCode == null) child.kill();
    }
    return;
  }

  const killGroup = signal => {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') child.kill(signal);
    }
  };
  killGroup('SIGTERM');
  setTimeout(killGroup, 150, 'SIGKILL').unref();
}

function readCodexQuota(binary, accountHome, platform, spawnProcess, signal) {
  if (signal?.aborted) return [];
  return new Promise(resolve => {
    let child;
    try {
      child = spawnProcess(binary.command, [...binary.args, 'app-server', '--listen', 'stdio://'], {
        env: { ...platform.safeEnv(), CODEX_HOME: accountHome },
        stdio: ['pipe', 'pipe', 'ignore'],
        ...(platform.isWindows ? { windowsHide: true, shell: false } : { detached: true }),
      });
    } catch {
      resolve([]);
      return;
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let windows = [];
    let stopping = false;
    let closed = false;
    let grace;
    const done = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      clearTimeout(grace);
      signal?.removeEventListener('abort', abort);
      lines.close();
      resolve(windows);
    };
    const kill = async () => {
      clearTimeout(grace);
      clearTimeout(timeout);
      try {
        if (!closed) await killProcessTree(child, platform);
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
        if (platform.isWindows) done();
      }
    };
    const finish = (result = [], cancelled = false) => {
      if (stopping || closed) return;
      stopping = true;
      windows = result;
      if (platform.isWindows && !cancelled) {
        // EOF lets the npm entry and its app-server child exit before a forced stop.
        child.stdin.end();
        grace = setTimeout(kill, 150);
      } else {
        kill();
        if (!platform.isWindows) done();
      }
    };
    const abort = () => finish([], true);
    const timeout = setTimeout(() => {
      stopping = true;
      kill();
      if (!platform.isWindows) done();
    }, 10_000);
    child.on('error', () => finish());
    child.once('close', done);
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    signal?.addEventListener('abort', abort, { once: true });
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');

    let responseId = 1;
    lines.on('line', line => {
      if (stopping || closed) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        finish();
        return;
      }
      if (message?.id !== responseId) return;
      if (responseId === 1) {
        if (message.error) {
          finish();
          return;
        }
        responseId = 2;
        send({ method: 'initialized' });
        send({ id: responseId, method: 'account/rateLimits/read' });
      } else {
        finish(windowsFrom(message.result));
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'quota-panel', version: '1.0.0' },
    } });
    if (signal?.aborted) abort();
  });
}

async function windowsCliIssue(binary, platform, execProcess, signal) {
  if (!binary) return 'Không tìm thấy Codex CLI.';
  if (signal?.aborted) return 'Không xác minh được phiên bản Codex CLI.';
  let timeout;
  let stop;
  try {
    const probe = execProcess(binary.command, [...binary.args, '--version'], {
      env: platform.safeEnv(), maxBuffer: 16_384, windowsHide: true,
    });
    const interrupted = new Promise(resolve => {
      stop = () => {
        clearTimeout(timeout);
        resolve({ stdout: '' });
        void killProcessTree(probe.child, platform).finally(() => {
          probe.child?.stdout?.destroy();
          probe.child?.stderr?.destroy();
          probe.child?.unref();
        });
      };
      timeout = setTimeout(stop, 3_000);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
    const { stdout } = await Promise.race([probe, interrupted]);
    if (/^codex(?:-cli)?\s+\d+\.\d+\.\d+(?:[+.-][\w.+-]+)?$/im.test(stdout)) return null;
  } catch {
    // Keep profile discovery available when the executable cannot start.
  } finally {
    clearTimeout(timeout);
    if (stop) signal?.removeEventListener('abort', stop);
  }
  return 'Không xác minh được phiên bản Codex CLI.';
}

async function listWindowsAccounts(platform, spawnProcess, execProcess, signal) {
  const profiles = platform.codexProfiles();
  const cliRows = typeof platform.homeDir === 'function'
    ? listWindowsNativeCliAccounts({ home: platform.homeDir(), env: platform.safeEnv?.() ?? {}, stateDir: platform.agentBridgeStateDir?.() })
    : [];
  if ((!profiles.length && !cliRows.length) || signal?.aborted) return [];
  if (!profiles.length) return cliRows;
  const binary = platform.resolveCodexBinary();
  const cliIssue = await windowsCliIssue(binary, platform, execProcess, signal);
  const rows = [];
  let next = 0;
  async function readProfiles() {
    while (next < profiles.length && !signal?.aborted) {
      const index = next++;
      const { id, home } = profiles[index];
      const quota = cliIssue ? [] : await readCodexQuota(binary, home, platform, spawnProcess, signal);
      rows[index] = { id, engine: id, pool: 'codex', quota,
        status: quota.length ? null : 'UNAVAILABLE', load: null, capacity: null, cooldownUntil: null,
        reason: quota.length ? null : cliIssue ?? 'Không đọc được quota Codex.' };
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, profiles.length) }, readProfiles));
  return signal?.aborted ? [] : [...rows, ...cliRows];
}

export async function listAccounts({ platform = nativePlatform, spawnProcess = spawn,
  execProcess = exec, signal } = {}) {
  if (platform.isWindows) return listWindowsAccounts(platform, spawnProcess, execProcess, signal);
  const observedAt = Date.now();
  const bin = join(platform.homeDir(), '.local', 'bin');
  const { stdout } = await exec(join(bin, 'worker-bridge'), ['--list-engines', '--json'],
    { timeout: 5_000, env: platform.safeEnv() });
  const engines = JSON.parse(stdout);
  if (!Array.isArray(engines)) throw new Error('Invalid worker list');
  const codex = platform.resolveCodexBinary();

  return Promise.all(engines.map(async row => {
    if (typeof row?.engine !== 'string' || !row.engine || typeof row.status !== 'string') {
      throw new Error('Invalid worker entry');
    }
    const id = typeof row.id === 'string' && row.id ? row.id : row.engine;
    const engine = /^codex[1-9]\d*$/.test(id) ? id : row.engine;
    const legacyPool = /^codex[1-9]\d*$/.test(engine) ? 'codex' : null;
    const seconds = row.cooldown_remaining_seconds;
    return {
      engine,
      id,
      pool: typeof row.pool === 'string' && row.pool ? row.pool
        : engine === 'cline' ? 'cline' : legacyPool,
      status: row.status,
      load: Number.isSafeInteger(row.load) && row.load >= 0 ? row.load : null,
      capacity: Number.isSafeInteger(row.capacity) && row.capacity >= 0 ? row.capacity : null,
      reason: typeof row.reason === 'string' ? row.reason : null,
      cooldownUntil: Number.isSafeInteger(seconds) && seconds > 0
        ? observedAt + seconds * 1000 : null,
      quota: await codexQuota(codex, engine, platform),
    };
  }));
}

export async function launchLogin({ platform = nativePlatform } = {}) {
  if (platform.isWindows) {
    const files = [platform.agentBridgeCurrentJson(), platform.agentBridgeLaunchPy()];
    const installed = files.every(Boolean) && (await Promise.all(files.map(async path =>
      (await stat(path).catch(() => null))?.isFile()))).every(Boolean);
    const issues = [];
    if (!installed) issues.push('Chưa cài bộ điều phối Worker Orchestrator.');
    if (!platform.resolveCodexBinary()) issues.push('Không tìm thấy Codex CLI. Hãy cài Codex CLI rồi thử lại.');
    if (!issues.length) {
      issues.push('Mở extension Quota Panel và bấm Thêm tài khoản để đăng nhập Codex trên Windows.');
    }
    throw Object.assign(new Error(issues.join(' ')), { code: 'WINDOWS_LOGIN_UNAVAILABLE' });
  }
  const script = fileURLToPath(new URL('./login.sh', import.meta.url));
  const env = platform.safeEnv();
  const launch = resolveTerminalLaunch(script, { platform: process.platform, env });
  if (!launch) throw Object.assign(new Error('Terminal unavailable'), { code: 'TERMINAL_UNAVAILABLE' });
  return new Promise((resolve, reject) => {
    const terminal = spawn(launch.command, launch.args, { detached: true, stdio: 'ignore', env });
    const started = setTimeout(() => { terminal.unref(); resolve(); }, 600);
    terminal.once('error', () => {
      clearTimeout(started);
      reject(Object.assign(new Error('Terminal unavailable'), { code: 'TERMINAL_UNAVAILABLE' }));
    });
    terminal.once('exit', code => {
      clearTimeout(started);
      if (code === 0) resolve();
      else reject(new Error('Terminal failed to open'));
    });
  });
}
