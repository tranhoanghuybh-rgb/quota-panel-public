import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { machine, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createPlatform } from './platform.mjs';
import { validateRelPath, verifyWindowsManifest, WINDOWS_ALLOWLIST } from './windows-payload.mjs';

const pythonFlags = ['-I', '-B', '-X', 'utf8'];
const hashPattern = /^[a-f0-9]{64}$/;
const architectures = { x64: 'win-amd64', arm64: 'win-arm64' };
const nativeWindowsArch = () => ({
  AMD64: 'x64', X86_64: 'x64', ARM64: 'arm64', AARCH64: 'arm64',
})[machine().toUpperCase()];
const messages = {
  unsupported: 'Môi trường Windows này chưa được hỗ trợ.',
  absent: 'Chưa cài bộ điều phối worker.',
  installing: 'Đang cài bộ điều phối worker.',
  ready: 'Bộ điều phối worker đã sẵn sàng.',
  damaged: 'Bản cài bộ điều phối worker thiếu tệp hoặc sai mã kiểm tra.',
  conflict: 'Phát hiện xung đột cấu hình bộ điều phối worker.',
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function entry(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function regular(file) {
  if (!(await entry(file))?.isFile()) throw new Error('Expected a regular file');
  return readFile(file);
}

function run(spawnFn, file, args, cwd, env, timeout = 5000) {
  return new Promise(resolve => {
    const child = spawnFn(file, args, {
      cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks = [];
    let size = 0;
    let reason;
    function stop(code) {
      if (reason) return;
      reason = code;
      child.kill();
    }
    const timer = setTimeout(() => stop('TIMEOUT'), timeout);
    child.stdout.on('data', chunk => {
      if (reason) return;
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 64 * 1024) stop('output-limit');
      else chunks.push(bytes);
    });
    child.once('error', () => { reason ??= 'spawn-failed'; });
    child.once('close', exitCode => {
      clearTimeout(timer);
      resolve({ exitCode, reason, output: reason ? '' : Buffer.concat(chunks).toString('utf8') });
    });
  });
}

async function verifyPayload(dir, digest, arch, allowLegacy = false) {
  if (!(await entry(dir))?.isDirectory()) throw new Error('Invalid payload directory');
  const bytes = await regular(join(dir, 'manifest.json'));
  if (sha256(bytes) !== digest) throw new Error('Unexpected manifest digest');
  const manifest = JSON.parse(bytes);
  if (manifest.runtime === null) {
    if (!Object.hasOwn(architectures, manifest.arch)) return null;
    if (!verifyWindowsManifest(dir, manifest, { expectedDigest: digest, expectedArch: manifest.arch, allowLegacy }).ok) {
      throw new Error('Invalid Windows payload');
    }
    return manifest;
  }
  if (manifest.arch !== arch) return null;
  // The shared verifier handles the flat application payload. Validate the
  // pinned runtime tree separately and pass only application entries to it.
  const { runtime, files, ...metadata } = manifest;
  const app = new Set(WINDOWS_ALLOWLIST);
  const names = files.map(file => file.path);
  if (!runtime || !/^3\.(?:1[1-9]|[2-9]\d)\.\d+$/.test(runtime.version) ||
      !/^https:\/\/www\.python\.org\//.test(runtime.url) || !hashPattern.test(runtime.sha256) ||
      !runtime.license?.startsWith('runtime/') || !names.includes(runtime.license) ||
      !names.includes('runtime/python.exe') ||
      names.some((name, index) => !validateRelPath(name) ||
        (!app.has(name) && !name.startsWith('runtime/')) ||
        (index > 0 && Buffer.compare(Buffer.from(names[index - 1]), Buffer.from(name)) >= 0)) ||
      new Set(names.map(name => name.toLowerCase())).size !== names.length) {
    throw new Error('Invalid bundled runtime');
  }
  const stdlib = 'python' + runtime.version.split('.').slice(0, 2).join('');
  const isolationFile = 'runtime/' + stdlib + '._pth';
  if (!names.includes(isolationFile) || !names.includes('runtime/' + stdlib + '.zip')) {
    throw new Error('Missing bundled Python isolation files');
  }
  const expected = new Set([...names, 'manifest.json']);
  const directories = new Set(names.flatMap(name => name.split('/').slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join('/'))));
  async function inspectTree(prefix = '') {
    for (const file of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + file.name;
      if (file.isDirectory() && directories.has(name)) await inspectTree(name + '/');
      else if (!file.isFile() || !expected.delete(name)) throw new Error('Unexpected payload entry');
    }
  }
  await inspectTree();
  if (expected.size) throw new Error('Missing payload entry');
  const scratch = await mkdtemp(join(tmpdir(), 'quota-win-verify-'));
  try {
    for (const file of files) {
      const source = join(dir, file.path);
      if (app.has(file.path)) {
        await copyFile(source, join(scratch, file.path));
        continue;
      }
      const content = await regular(source);
      if (content.length !== file.size || sha256(content) !== file.sha256) {
        throw new Error('Bundled runtime integrity check failed');
      }
      if (file.path === isolationFile) {
        const paths = content.toString('utf8').split(/\r?\n/).map(line => line.trim())
          .filter(line => line && !line.startsWith('#'));
        if (!paths.includes(stdlib + '.zip') ||
            paths.some(line => line !== stdlib + '.zip' && line !== '.')) {
          throw new Error('Bundled Python isolation check failed');
        }
      }
    }
    const core = { ...metadata, runtime: null, files: files.filter(file => app.has(file.path)) };
    if (!verifyWindowsManifest(scratch, core, { expectedArch: arch, allowLegacy }).ok) {
      throw new Error('Invalid Windows payload');
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return manifest;
}

async function* systemPython(runPython, env, pathApi, cwd) {
  const systemRoot = env.SYSTEMROOT;
  if (systemRoot && pathApi.isAbsolute(systemRoot)) {
    const reg = pathApi.join(systemRoot, 'System32', 'reg.exe');
    for (const hive of ['HKCU', 'HKLM']) {
      const result = await runPython(reg, ['query', hive + '\\Software\\Python', '/s', '/v',
        'ExecutablePath'], cwd, env);
      if (result.exitCode !== 0 || result.reason) continue;
      for (const match of result.output.matchAll(/^\s*ExecutablePath[ \t]+REG_SZ[ \t]+(.+?)\s*$/gm)) {
        yield match[1];
      }
    }
  }
  for (const directory of (env.PATH ?? '').split(';')) {
    const path = directory.trim().replace(/^"(.*)"$/, '$1');
    if (pathApi.isAbsolute(path)) yield pathApi.join(path, 'python.exe');
  }
}

export function createWindowsInstaller({
  platform = createPlatform(), payloadDir, spawnFn = spawn, pythonExe,
  expectedDigest = typeof __WINDOWS_PAYLOAD_DIGEST__ !== 'undefined'
    ? __WINDOWS_PAYLOAD_DIGEST__ : globalThis.__WINDOWS_PAYLOAD_DIGEST__,
  expectedArch = nativeWindowsArch(),
} = {}) {
  if (typeof platform === 'string') platform = createPlatform({ platform });
  if (payloadDir) payloadDir = resolve(payloadDir);
  const root = platform.agentBridgeRoot?.();
  const pathApi = platform.pathApi;
  const env = platform.safeEnv?.();
  const supported = Boolean(platform.isWindows && root && Object.hasOwn(architectures, expectedArch));
  let installing = false;
  const info = (state, reason = null, version = null, summary = messages[state]) => ({
    state, installed: state === 'ready', canInstall: true, version, summary, reason,
  });

  async function status() {
    if (!supported) return info('unsupported', 'UNSUPPORTED');
    if (installing) return info('installing');
    return readStatus();
  }

  async function readStatus() {
    try {
      const [base, active, disabled, journal, pointer, shim] = await Promise.all([
        entry(root), entry(platform.ruleActivePath()), entry(platform.ruleDisabledPath()),
        entry(pathApi.join(root, 'journal.json')),
        entry(platform.agentBridgeCurrentJson()), entry(platform.agentBridgeLaunchPy()),
      ]);
      if (active && disabled) return info('conflict', 'CONFLICT');
      if ((base && !base.isDirectory()) || [active, disabled, journal].some(x => x && !x.isFile())) {
        return info('damaged', 'UNSAFE_PATH');
      }
      if (journal) return info('installing', 'INTERRUPTED_INSTALL');
      if (!pointer && !shim) return info('absent', 'missing');
      if (!pointer?.isFile() || !shim?.isFile()) return info('damaged', 'INTEGRITY');
      const current = JSON.parse(await regular(platform.agentBridgeCurrentJson()));
      if (current.schema !== 1 || typeof current.digest !== 'string' ||
          !hashPattern.test(current.digest)) {
        return info('damaged', 'INTEGRITY');
      }
      const receiptDir = pathApi.join(root, 'receipts');
      const versionsDir = platform.agentBridgeVersionsDir();
      if (!(await entry(receiptDir))?.isDirectory() || !(await entry(versionsDir))?.isDirectory()) {
        return info('damaged', 'INTEGRITY');
      }
      const receipt = JSON.parse(await regular(pathApi.join(receiptDir, current.digest + '.json')));
      const versionDir = pathApi.join(versionsDir, current.digest);
      const manifest = await verifyPayload(versionDir, current.digest, expectedArch, true);
      if (!manifest) return info('unsupported', 'UNSUPPORTED');
      const prefix = 'versions/' + current.digest + '/';
      const owned = new Map(manifest.files.map(file => [prefix + file.path, file.sha256]));
      owned.set(prefix + 'manifest.json', current.digest);
      owned.set('launch.py', sha256(await regular(platform.agentBridgeLaunchPy())));
      if (receipt.schema !== 1 || receipt.protocol !== 1 || receipt.digest !== current.digest ||
          receipt.version !== manifest.version || !Array.isArray(receipt.files) ||
          receipt.files.length !== owned.size ||
          receipt.files.some(file => !owned.has(file.path) || owned.get(file.path) !== file.sha256 ||
            !owned.delete(file.path))) {
        return info('damaged', 'INTEGRITY');
      }
      return info('ready', null, receipt.version);
    } catch {
      return info('damaged', 'INTEGRITY');
    }
  }

  const runPython = (...args) => run(spawnFn, ...args);

  async function findPython(dir, manifest) {
    const candidate = manifest.runtime ? join(dir, 'runtime', 'python.exe') : pythonExe;
    const candidates = candidate ? [candidate] : systemPython(runPython, env, pathApi, dir);
    const absolute = process.platform === 'win32' ? file => /^[a-z]:[\\/]/i.test(file) : isAbsolute;
    const seen = new Set();
    for await (const file of candidates) {
      if (typeof file !== 'string' || !absolute(file) ||
          basename(file.replaceAll('\\', '/')).toLowerCase() !== 'python.exe' ||
          /[\\/]WindowsApps[\\/]/i.test(file) || seen.has(file.toLowerCase()) ||
          (!candidate && dirname(resolve(file)).toLowerCase() === dir.toLowerCase()) ||
          !(await entry(file))?.isFile()) continue;
      seen.add(file.toLowerCase());
      const probe = [
        'import sys, sysconfig, ssl, sqlite3, ctypes, msvcrt, encodings',
        'assert sys.version_info[:2] >= (3, 11) and sys.flags.isolated and sys.dont_write_bytecode',
        `assert sysconfig.get_platform() == '${architectures[expectedArch]}'`,
        'print("quota-panel-python-ok")',
      ].join('; ');
      const result = await runPython(file, [...pythonFlags, '-c', probe], dir, env);
      if (result.exitCode === 0 && !result.reason && result.output.trim() === 'quota-panel-python-ok') {
        return file;
      }
    }
    return null;
  }

  async function install(confirm = async () => true) {
    if (installing) return { exitCode: null, reason: 'busy' };
    installing = true;
    const failure = (reason, message, status, exitCode = null) =>
      ({ exitCode, reason, summary: null, message, status });
    try {
      if (await confirm() !== true) return { exitCode: null, reason: 'cancelled' };
      const previous = supported ? await readStatus() : info('unsupported', 'UNSUPPORTED');
      if (previous.state === 'unsupported' || previous.state === 'conflict' ||
          previous.reason === 'UNSAFE_PATH') {
        return failure(previous.reason, previous.summary, previous);
      }
      let manifest;
      try {
        if (!payloadDir || typeof expectedDigest !== 'string' || !hashPattern.test(expectedDigest)) throw new Error('Missing package digest');
        manifest = await verifyPayload(payloadDir, expectedDigest, expectedArch);
      } catch {
        return failure('INTEGRITY', 'Gói cài Worker Orchestrator thiếu tệp hoặc sai mã kiểm tra.', previous);
      }
      if (!manifest) return failure('UNSUPPORTED', messages.unsupported, previous);
      const python = await findPython(payloadDir, manifest);
      if (!python) {
        const message = manifest.runtime ? 'Python đi kèm không vượt qua bước kiểm tra.' :
          'Cần Python 3.11 trở lên đúng kiến trúc. Hãy cài Python cho Windows rồi thử lại.';
        return failure(manifest.runtime ? 'INTEGRITY' : 'PYTHON_MISSING', message, previous);
      }
      // Setup owns the Windows transaction, including the rule and existing configuration.
      const result = await runPython(python, [...pythonFlags, join(payloadDir, 'setup.py'),
        previous.state === 'damaged' ? 'repair' : 'install'], payloadDir, env, 60_000);
      const after = await readStatus();
      let data;
      try { data = JSON.parse(result.output); } catch { /* Never expose child output. */ }
      const counts = data?.summary;
      const summary = ['installed', 'skipped', 'backedUp'].every(key =>
        Number.isSafeInteger(counts?.[key]) && counts[key] >= 0)
        ? { installed: counts.installed, skipped: counts.skipped, backedUp: counts.backedUp } : null;
      if (result.reason || result.exitCode !== 0 || data?.exitCode !== 0 || !after.installed) {
        const reason = typeof data?.reason === 'string' && /^[A-Z_]{1,40}$/.test(data.reason)
          ? data.reason : 'install-failed';
        return failure(result.reason ?? reason, 'Cài bộ điều phối worker thất bại.', after,
          result.exitCode || (result.exitCode === 0 ? 1 : null));
      }
      const message = summary
        ? `Đã cài ${summary.installed}, bỏ qua ${summary.skipped}, sao lưu ${summary.backedUp}.`
        : 'Đã cài bộ điều phối worker.';
      return { exitCode: 0, reason: null, summary, message, status: after };
    } catch {
      return failure('install-failed', 'Cài bộ điều phối worker thất bại.', supported ? await readStatus() : undefined);
    } finally {
      installing = false;
    }
  }

  return { status, install };
}
