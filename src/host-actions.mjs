import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const runExecutable = promisify(execFile);
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const REVISION_RE = /^[a-f0-9]{64}$/;
const MESSAGE_FIELDS = ['type', 'requestId', 'revision', 'payload'];
const statusNumber = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

export const workerActions = new Map([
  ['readRule', 'rule.read'], ['saveRule', 'rule.save'], ['setRuleEnabled', 'rule.enable'],
  ['savePriority', 'priority.save'], ['savePool', 'pools.save'],
  ['restoreCard', 'pools.restore'], ['deletePool', 'pools.delete'],
]);
export const registryActions = new Set(['savePriority', 'savePool', 'deletePool', 'restoreCard', 'configureCline']);
export const poolFields = ['id', 'name', 'engine', 'provider', 'model', 'base_url', 'key_env', 'max_parallel', 'enabled'];

export function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function createActionRegistry({
  readRule, saveRule, setRuleEnabled, savePriority, savePool, restoreCard, deletePool,
} = {}) {
  const isStringId = ({ id }) => typeof id === 'string';
  return new Map([
    ['readRule', [[], () => true, () => readRule()]],
    ['saveRule', [['text'], ({ text }) => typeof text === 'string' && Buffer.byteLength(text) <= 1024 * 1024, (rev, { text }) => saveRule(rev, text)]],
    ['setRuleEnabled', [['enabled'], ({ enabled }) => typeof enabled === 'boolean', (rev, { enabled }) => setRuleEnabled(rev, enabled)]],
    ['savePriority', [['order'], ({ order }) => Array.isArray(order) && order.every(id => typeof id === 'string'), (rev, { order }) => savePriority(rev, order)]],
    ['savePool', [['pool', 'create'], ({ pool, create }) => pool !== null && typeof pool === 'object' && !Array.isArray(pool) && typeof create === 'boolean', (rev, { pool, create }) => savePool(rev, pool, { create })]],
    ['configureCline', [['id'], isStringId, null]],
    ['restoreCard', [['id'], isStringId, (rev, { id }) => restoreCard(rev, id)]],
    ['deletePool', [['id'], isStringId, (rev, { id }) => deletePool(rev, id)]],
  ]);
}

const tr = (t, key, fallback) => { const v = typeof t === 'function' ? t(key) : ''; return v && v !== key ? v : fallback; };

export function validateActionMessage(message, actions, t) {
  const action = actions.get(message?.type);
  if (!action) return null;
  const { type, requestId, revision, payload } = message;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return { valid: false, drop: true, type };
  const [fields, validate, execute] = action;
  const revisionOk = type === 'readRule' ? revision === null : typeof revision === 'string' && REVISION_RE.test(revision);
  if (!hasFields(message, MESSAGE_FIELDS) || !revisionOk || !hasFields(payload, fields) || !validate(payload)) {
    return { valid: false, drop: false, type, requestId, message: tr(t, 'dialog.invalidRequest', 'Yêu cầu không hợp lệ.') };
  }
  return { valid: true, drop: false, type, requestId, revision, payload, execute };
}

export function formatActionError(error, { isWindows, readOnlyMessage, t }) {
  const conflict = isWindows ? error?.code === 'CONFLICT' : /conflict|revision|already exists/i.test(error?.message ?? '');
  if (conflict) return { status: 'conflict', message: tr(t, 'error.conflict', 'Dữ liệu đã thay đổi. Hãy tải lại.') };
  const message = isWindows
    ? (error?.message === readOnlyMessage ? readOnlyMessage : tr(t, 'dialog.actionFailed', 'Không thực hiện được thao tác. Hãy thử lại.'))
    : error?.message;
  return { status: 'error', message };
}

export function windowsSnapshot(registry) {
  return { ...registry, canReadQuota: true, canReadBalance: true, canLogin: true, canInstall: undefined, canOrchestrate: true, canToggleRule: true };
}

export function prepareWindowsActionArgs(type, revision, payload, snapshot) {
  const args = type === 'readRule' ? {} : { ...payload, revision };
  if (type === 'savePool') {
    let pool = payload.pool;
    if (!payload.create && hasFields(pool, ['id', 'enabled'])) {
      if (snapshot?.revision !== revision) throw Object.assign(new Error(), { code: 'CONFLICT' });
      const row = snapshot.rows.find(item => item.id === pool.id);
      if (!row || typeof pool.enabled !== 'boolean') throw new Error('Yêu cầu không hợp lệ.');
      pool = { ...row, enabled: pool.enabled };
    }
    args.pool = { version: 1, ...Object.fromEntries(poolFields.map(field => [field, pool[field]])) };
  }
  return args;
}

export async function* windowsPythonCandidates(platform, env, run) {
  const { pathApi } = platform;
  if (/^[a-z]:[\\/]/i.test(env.SYSTEMROOT ?? '')) {
    const reg = pathApi.join(env.SYSTEMROOT, 'System32', 'reg.exe');
    for (const hive of ['HKCU', 'HKLM']) {
      const output = await run(reg, ['query', hive + '\\Software\\Python', '/s', '/v', 'ExecutablePath']);
      for (const match of output.matchAll(/^\s*ExecutablePath[ \t]+REG_SZ[ \t]+(.+?)\s*$/gm)) yield match[1];
    }
  }
  for (const directory of (env.PATH ?? '').split(';')) {
    if (/^[a-z]:[\\/]/i.test(directory)) yield pathApi.join(directory, 'python.exe');
  }
}

function isCandidatePythonPath(file, pathApi, versionDir, manifest, seen) {
  const lower = file.toLowerCase();
  if (!/^[a-z]:[\\/]/i.test(file) || pathApi.basename(file).toLowerCase() !== 'python.exe' ||
      /[\\/]WindowsApps[\\/]/i.test(file) || seen.has(lower)) return false;
  if (!manifest.runtime && pathApi.dirname(pathApi.resolve(file)).toLowerCase() === versionDir.toLowerCase()) return false;
  seen.add(lower);
  return true;
}

export async function resolveWindowsPython(platform, versionDir, manifest, signal) {
  const { pathApi } = platform;
  const env = platform.safeEnv();
  const run = async (file, args) => {
    try {
      const { stdout } = await runExecutable(file, args, {
        cwd: versionDir, env, signal, windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024,
      });
      return stdout;
    } catch { return ''; }
  };
  const candidates = manifest.runtime
    ? [pathApi.join(versionDir, 'runtime', 'python.exe')]
    : windowsPythonCandidates(platform, env, run);
  const arch = { x64: 'win-amd64', arm64: 'win-arm64' }[manifest.arch];
  if (!arch) return null;
  const probe = [
    'import sys, sysconfig, ssl, sqlite3, ctypes, msvcrt, encodings',
    'assert sys.version_info[:2] >= (3, 11) and sys.flags.isolated and sys.dont_write_bytecode',
    `assert sysconfig.get_platform() == '${arch}'`,
    'print("quota-panel-python-ok")',
  ].join('; ');
  const seen = new Set();
  for await (const file of candidates) {
    if (signal.aborted) return null;
    if (!isCandidatePythonPath(file, pathApi, versionDir, manifest, seen)) continue;
    if (!(await lstat(file).catch(() => null))?.isFile()) continue;
    if ((await run(file, ['-I', '-B', '-X', 'utf8', '-c', probe])).trim() === 'quota-panel-python-ok') return file;
  }
  return null;
}

async function openWindowsWorkerClient({ platform, digest, readPointer, resolvePython, makeWorkerClient, signal }) {
  const versionDir = platform.pathApi.join(platform.agentBridgeVersionsDir(), digest);
  const bytes = await readFile(platform.pathApi.join(versionDir, 'manifest.json'));
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Invalid worker manifest');
  const pythonExe = await resolvePython(platform, versionDir, JSON.parse(bytes), signal);
  if (!pythonExe) return { missingPython: true, client: undefined };
  if (await readPointer() !== digest) return { missingPython: false, client: undefined };
  const candidate = makeWorkerClient({ pythonExe, launchPy: platform.agentBridgeLaunchPy(), env: platform.safeEnv() });
  const checked = await candidate.call('bridge.status', {}, { signal });
  const ready = checked.installed === true && checked.state === 'ready' && await readPointer() === digest;
  return { missingPython: false, client: ready ? candidate : undefined };
}

export async function connectWindowsWorker({
  platform, installer, result, reconnect = false, currentDigest, currentClient, resolvePython, makeWorkerClient, signal,
}) {
  const pointer = platform.agentBridgeCurrentJson();
  const readPointer = async () => JSON.parse(await readFile(pointer, 'utf8')).digest;
  const digest = await readPointer().catch(() => undefined);
  let state = result?.installed === false ? result : await installer.bridgeStatus();
  let client;
  if (state.installed) {
    try {
      if (await readPointer() !== digest) throw new Error('Worker pointer changed');
      if (!REVISION_RE.test(digest)) throw new Error('Invalid worker pointer');
      if (!reconnect && digest === currentDigest) client = currentClient;
      else {
        const opened = await openWindowsWorkerClient({ platform, digest, readPointer, resolvePython, makeWorkerClient, signal });
        if (opened.missingPython) state = { ...state, installed: false, state: 'damaged', reason: 'PYTHON_MISSING' };
        else client = opened.client;
      }
    } catch { /* Keep quota available if the installation cannot be opened. */ }
    if (!client && state.installed) state = { ...state, installed: false, state: 'damaged', reason: 'INTEGRITY' };
  }
  return { state, client, digest };
}

export function formatStatusSummary(accounts, { isWindows, hasWorkerClient }) {
  if (isWindows) {
    return { text: hasWorkerClient ? '$(dashboard) Quota' : '$(dashboard) Quota · Chỉ xem', tooltip: 'Quota tài khoản trên Windows' };
  }
  if (!accounts) {
    return { text: '$(warning) Quota lỗi', tooltip: 'Không đọc được Worker Bridge. Tự thử lại sau 60 giây.' };
  }
  const ready = accounts.filter(account => account.status === 'READY').length;
  const remaining = accounts.flatMap(account => account.quota.map(window => 100 - window.usedPercent));
  const minimum = remaining.length ? `${statusNumber.format(Math.min(...remaining))}%` : 'N/A';
  return { text: `$(dashboard) ${ready} READY · ${minimum}`, tooltip: 'Quota tài khoản · Mức còn lại thấp nhất của Codex' };
}

export function renderWebviewHtml(html, {
  isWindows = false, configureDeepSeekCommand = 'quota-panel.configureDeepSeek', nonce = randomBytes(18).toString('base64'), t,
} = {}) {
  const dsLabel = tr(t, 'panel.configureDeepSeek', 'Cấu hình DeepSeek');
  const page = isWindows ? html
    .replace('</style>', () => '\n#configure-deepseek { display: inline-flex; align-items: center; min-height: 24px; padding: 0 4px; }\n</style>')
    .replace('<button id="add"', () => `<a id="configure-deepseek" href="command:${configureDeepSeekCommand}">${dsLabel}</a><button id="add"`)
    : html;
  return page.replace("default-src 'none';", () => "default-src 'none'; img-src data:;").replaceAll('__QUOTA_NONCE__', () => nonce);
}
