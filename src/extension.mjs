import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, lstatSync, unwatchFile, watchFile } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { browserArguments, discoverBrowsers, windowsBrowserArguments } from './browsers.mjs';
import { createBrowserLogin, createWindowsBrowserLogin } from './browser-login.mjs';
import { listAccounts } from './bridge.mjs';
import { createBridgeInstaller } from './installer.mjs';
import { readCline } from './cline.mjs';
import { clearBalanceCache, createBalanceReader, readAccountBalance, readDirectBalance } from './deepseek.mjs';
import { readAntigravityPools } from './antigravity.mjs';
import { readSnapshot, savePriority } from './priority.mjs';
import { apiCredentialOrigin, clineCredentialOrigin, configureCline, deletePool, restoreCard, savePool } from './pools.mjs';
import { readRule, saveRule, setRuleEnabled } from './rule.mjs';
import { createPlatform } from './platform.mjs';
import { createWorkerClient } from './worker-client.mjs';
import { buildReadOnlySnapshot } from './quota-view.mjs';

const viewId = 'quota-panel.accounts';
const browserPreference = 'quota-panel.loginBrowser';
const title = 'Quota tài khoản';
const configureDeepSeekCommand = 'quota-panel.configureDeepSeek';
const deepSeekSecret = 'deepseek-official@https://api.deepseek.com';
const readOnlyMessage = 'Thao tác này chưa được hỗ trợ trong chế độ xem quota trên Windows.';
const number = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

const actions = new Map([
  ['readRule', [[], () => true, () => readRule()]],
  ['saveRule', [['text'], ({ text }) => typeof text === 'string' &&
    Buffer.byteLength(text) <= 1024 * 1024, (revision, { text }) => saveRule(revision, text)]],
  ['setRuleEnabled', [['enabled'], ({ enabled }) => typeof enabled === 'boolean',
    (revision, { enabled }) => setRuleEnabled(revision, enabled)]],
  ['savePriority', [['order'], ({ order }) => Array.isArray(order) &&
    order.every(id => typeof id === 'string'), (revision, { order }) => savePriority(revision, order)]],
  ['savePool', [['pool', 'create'], ({ pool, create }) => pool !== null &&
    typeof pool === 'object' && !Array.isArray(pool) && typeof create === 'boolean',
    (revision, { pool, create }) => savePool(revision, pool, { create })]],
  ['configureCline', [['id'], ({ id }) => typeof id === 'string', null]],
  ['restoreCard', [['id'], ({ id }) => typeof id === 'string', (revision, { id }) => restoreCard(revision, id)]],
  ['deletePool', [['id'], ({ id }) => typeof id === 'string', (revision, { id }) => deletePool(revision, id)]],
]);

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

const workerActions = new Map([
  ['readRule', 'rule.read'],
  ['saveRule', 'rule.save'],
  ['setRuleEnabled', 'rule.enable'],
  ['savePriority', 'priority.save'],
  ['savePool', 'pools.save'],
  ['restoreCard', 'pools.restore'],
  ['deletePool', 'pools.delete'],
]);
const registryActions = new Set(['savePriority', 'savePool', 'deletePool', 'restoreCard', 'configureCline']);
const poolFields = ['id', 'name', 'engine', 'provider', 'model', 'base_url', 'key_env', 'max_parallel', 'enabled'];
const runExecutable = promisify(execFile);

async function* windowsPythonCandidates(platform, env, run) {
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

async function resolveWindowsPython(platform, versionDir, manifest, signal) {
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
    if (!/^[a-z]:[\\/]/i.test(file) || pathApi.basename(file).toLowerCase() !== 'python.exe' ||
        /[\\/]WindowsApps[\\/]/i.test(file) || seen.has(file.toLowerCase()) ||
        (!manifest.runtime && pathApi.dirname(pathApi.resolve(file)).toLowerCase() === versionDir.toLowerCase())) continue;
    seen.add(file.toLowerCase());
    if (!(await lstat(file).catch(() => null))?.isFile()) continue;
    if ((await run(file, ['-I', '-B', '-X', 'utf8', '-c', probe])).trim() === 'quota-panel-python-ok') return file;
  }
  return null;
}

export function activate(context, {
  platform = createPlatform(), makeInstaller = createBridgeInstaller,
  makeWorkerClient = createWorkerClient, resolvePython = resolveWindowsPython,
} = {}) {
  const { isWindows, codexProfiles, resolveCodexBinary } = platform;
  const installer = makeInstaller({
    platform,
    extensionPath: context.extensionPath,
    ...(isWindows && {
      payloadDir: join(context.extensionPath, 'resources', 'worker-orchestrator', 'windows'),
      expectedDigest: typeof __WINDOWS_PAYLOAD_DIGEST__ === 'string' ? __WINDOWS_PAYLOAD_DIGEST__ : undefined,
    }),
    confirm: async () => (await vscode.window.showWarningMessage(
      isWindows ? 'Cài bộ điều phối worker cho Windows?' : 'Cài Worker Bridge vào ~/.local/bin?',
      { modal: true }, 'Cài đặt',
    )) === 'Cài đặt',
  });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.name = title;
  status.command = `${viewId}.focus`;
  status.text = '$(dashboard) Quota…';
  status.show();
  const poolLog = vscode.window.createOutputChannel('Quota Panel');
  context.subscriptions.push(poolLog);

  let webview;
  let activeView;
  let balanceRequest = 0;
  let balancesById = {};
  let quota;
  let snapshot;
  let phaseASnapshot;
  let workerClient;
  let workerDigest;
  let bridgeStatusSequence = 0;
  let sequence = 0, snapshotSequence = 0, registryMutationSequence = 0;
  let refresh;
  let terminal;
  let browserLogin;
  let loginUrl;
  let choosingBrowser = false;
  let loginChoice;
  let stopped = false;

  let editingApi = false;
  const windowsReads = isWindows ? new AbortController() : undefined;
  const balanceReader = isWindows ? createBalanceReader({
    bridge: () => readDirectBalance({
      getSecret: () => context.secrets.get(deepSeekSecret),
      fetchImpl: (url, options) => fetch(url, {
        ...options, signal: AbortSignal.any([options.signal, windowsReads.signal]),
      }),
    }),
  }) : { readAccountBalance, clearBalanceCache };

  async function configureDeepSeek() {
    if (stopped || editingApi) return;
    editingApi = true;
    try {
      const remove = 'Xóa khóa';
      const save = 'Nhập khóa';
      const hasKey = Boolean(await context.secrets.get(deepSeekSecret));
      const choice = await vscode.window.showWarningMessage(
        'Cấu hình khóa DeepSeek cho https://api.deepseek.com?', { modal: true },
        save, ...(hasKey ? [remove] : []),
      );
      if (stopped) return;
      if (choice === remove) {
        await context.secrets.delete(deepSeekSecret);
      } else if (choice === save) {
        const key = await vscode.window.showInputBox({
          title: 'Khóa API DeepSeek', password: true, ignoreFocusOut: true,
          validateInput: value => /^\S+$/.test(value.trim()) ? undefined : 'Nhập khóa API hợp lệ.',
        });
        if (!stopped && key?.trim()) await context.secrets.store(deepSeekSecret, key.trim());
      }
    } catch {
      void vscode.window.showErrorMessage('Không cập nhật được khóa DeepSeek trong kho bí mật của IDE.');
    } finally {
      editingApi = false;
    }
  }

  async function saveApiWithConfirmation(revision, pool, create) {
    if (editingApi) return;
    editingApi = true;
    try {
      const origin = await apiCredentialOrigin(pool);
      const confirmed = await vscode.window.showWarningMessage(
        origin ? `Lưu cấu hình API ${pool.id} cho ${origin}?` : `Lưu cấu hình API ${pool.id}?`,
        { modal: true }, 'Lưu',
      );
      if (confirmed !== 'Lưu') return;
      const key = origin ? await vscode.window.showInputBox({
        title: 'Khóa API',
        prompt: `Nhập khóa cho ${origin} hoặc để trống để giữ khóa đã lưu.`,
        password: true,
        ignoreFocusOut: true,
      }) : '';
      if (key === undefined) return;
      return await savePool(revision, pool, { create, credential: key, origin });
    } finally {
      editingApi = false;
    }
  }

  async function editCline(revision, id) {
    if (!snapshot?.canWrite || snapshot.revision !== revision) throw new Error('Registry revision conflict');
    const row = snapshot.rows.find(item => item.id === id && item.engine === 'cline');
    if (!row || editingApi) return;
    editingApi = true;
    try {
      const fields = [
        ['max_parallel', 'Tối đa song song', value => /^([1-9]|[1-5][0-9]|6[0-4])$/.test(value) ? undefined : 'Nhập số từ 1 đến 64.'],
        ['provider', 'Nhà cung cấp', value => /^[a-z0-9][a-z0-9_-]*$/.test(value) ? undefined : 'Nhập ID nhà cung cấp.'],
        ['model', 'Model'],
        ['base_url', 'URL HTTPS'],
      ];
      const pool = { version: 1, id, name: row.name, engine: 'cline', enabled: row.enabled, key_env: null };
      for (const [field, title, validateInput] of fields) {
        const value = await vscode.window.showInputBox({
          title: `Cài đặt Cline · ${title}`, value: String(row[field] ?? ''), validateInput,
        });
        if (value === undefined) return;
        pool[field] = field === 'max_parallel' ? Number(value) : value.trim() || null;
      }
      const origin = await clineCredentialOrigin(pool);
      const confirmed = await vscode.window.showWarningMessage(
        origin ? `Lưu cài đặt Cline ${id} cho ${origin}?` : `Lưu cài đặt Cline ${id}?`, { modal: true }, 'Lưu',
      );
      if (confirmed !== 'Lưu') return;
      const key = origin ? await vscode.window.showInputBox({
        title: 'Khóa API', prompt: `Nhập khóa cho ${origin} hoặc để trống để giữ khóa đã lưu.`,
        password: true, ignoreFocusOut: true,
      }) : '';
      if (key === undefined) return;
      return await configureCline(revision, pool, key, origin);
    } finally {
      editingApi = false;
    }
  }

  function publish() {
    if (webview && quota && Object.hasOwn(quota, 'accounts')) {
      void webview.postMessage({
        type: 'quota', snapshot, sequence: snapshotSequence, quota: { ...quota, balancesById, credentialStates: isWindows
          ? { 'deepseek-official': balancesById['deepseek-official']?.state === 'missing' ? false : null }
          : Object.fromEntries((snapshot?.rows || []).filter(row => /^[a-z0-9][a-z0-9_-]*$/.test(row.id)).map(row => { try { lstatSync(join(homedir(), '.config', 'agent-bridge', 'secrets', `${row.id}.key`)); return [row.id, true]; } catch (error) { return [row.id, error.code === 'ENOENT' ? false : null]; } })) },
      });
    }
  }

  function invalidateBalance() {
    ++balanceRequest;
    balanceReader.clearBalanceCache();
    balancesById = {};
  }

  // Observe file metadata for credentials written by the registry.
  const credentialPath = isWindows ? undefined : join(homedir(), '.config', 'agent-bridge', 'secrets', 'deepseek-official.key');
  function credentialGeneration() {
    try {
      const { dev, ino, ctimeNs, mtimeNs, mode } = lstatSync(credentialPath, { bigint: true });
      return [dev, ino, ctimeNs, mtimeNs, mode].join(':');
    } catch {
      return null;
    }
  }

  let generation = isWindows ? 0 : credentialGeneration();
  function checkCredential() {
    const next = credentialGeneration();
    if (next === generation) return false;
    generation = next;
    invalidateBalance();
    return true;
  }

  function credentialChanged() {
    if (stopped || !checkCredential()) return;
    snapshotSequence = ++sequence;
    publish();
    void update().then(updateBalance);
  }

  function updateBalance() {
    const row = (snapshot?.canReadBalance || snapshot?.canWrite) &&
      snapshot.rows.find(card => card.metricKind === 'deepseekBalance');
    if (stopped || !row) return;
    if (!isWindows && checkCredential()) snapshotSequence = ++sequence;
    const request = ++balanceRequest;
    const visible = Boolean(webview && activeView?.visible);
    if (visible && row.enabled && !balancesById[row.id]) {
      balancesById = { [row.id]: { state: 'loading', asOf: null } };
    }
    void balanceReader.readAccountBalance(row.id, snapshot.revision, {
      enabled: row.enabled, visible, ...(isWindows && { credentialGeneration: generation }),
    }).then(balance => {
      if (stopped || request !== balanceRequest) return;
      if (!isWindows && credentialGeneration() !== generation) {
        credentialChanged();
        return;
      }
      if (JSON.stringify(balancesById[row.id]) === JSON.stringify(balance)) return;
      balancesById = { [row.id]: balance };
      snapshotSequence = ++sequence;
      publish();
    });
  }

  function setSnapshot(registry) {
    const hasBalanceCard = (registry?.canReadBalance || registry?.canWrite) &&
      registry.rows.some(row => row.metricKind === 'deepseekBalance');
    if ((!isWindows && registry?.revision !== snapshot?.revision) || !hasBalanceCard) invalidateBalance();
    snapshot = registry;
    snapshotSequence = ++sequence;
    updateBalance();
    publish();
  }

  function windowsSnapshot(registry) {
    return { ...registry, canReadQuota: true, canReadBalance: true, canLogin: true,
      canInstall: undefined, canOrchestrate: true, canToggleRule: true };
  }

  async function refreshWindowsSnapshot(pollSequence = sequence) {
    const client = workerClient;
    let registry;
    try {
      registry = await client?.call('pools.snapshot', {}, { signal: windowsReads.signal });
    } catch { /* The Phase A snapshot remains available when RPC fails. */ }
    if (stopped || client !== workerClient || pollSequence < registryMutationSequence) return;
    if (registry) setSnapshot(windowsSnapshot(registry));
    else if (phaseASnapshot) setSnapshot({ ...phaseASnapshot, canInstall: undefined,
      canOrchestrate: Boolean(client), canToggleRule: Boolean(client) });
  }

  async function postWindowsBridgeStatus(panel, result, reconnect = false) {
    const request = ++bridgeStatusSequence;
    const pointer = platform.agentBridgeCurrentJson();
    const readPointer = async () => JSON.parse(await readFile(pointer, 'utf8')).digest;
    const digest = await readPointer().catch(() => undefined);
    let state = result?.installed === false ? result : await installer.bridgeStatus();
    let client;
    if (state.installed) {
      try {
        if (await readPointer() !== digest) throw new Error('Worker pointer changed');
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid worker pointer');
        if (!reconnect && digest === workerDigest) {
          client = workerClient;
        } else {
          const versionDir = platform.pathApi.join(platform.agentBridgeVersionsDir(), digest);
          const bytes = await readFile(platform.pathApi.join(versionDir, 'manifest.json'));
          if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Invalid worker manifest');
          const pythonExe = await resolvePython(platform, versionDir, JSON.parse(bytes), windowsReads.signal);
          if (!pythonExe) {
            state = { ...state, installed: false, state: 'damaged', reason: 'PYTHON_MISSING' };
          } else if (await readPointer() === digest) {
            const candidate = makeWorkerClient({
              pythonExe, launchPy: platform.agentBridgeLaunchPy(), env: platform.safeEnv(),
            });
            const checked = await candidate.call('bridge.status', {}, { signal: windowsReads.signal });
            if (checked.installed === true && checked.state === 'ready' && await readPointer() === digest) {
              client = candidate;
            }
          }
        }
      } catch { /* Keep quota available if the installation cannot be opened. */ }
      if (!client && state.installed) state = { ...state, installed: false, state: 'damaged', reason: 'INTEGRITY' };
    }
    if (stopped || request !== bridgeStatusSequence) return;
    if (state.state !== 'installing') {
      workerClient = client;
      workerDigest = client ? digest : undefined;
      status.text = client ? '$(dashboard) Quota' : '$(dashboard) Quota · Chỉ xem';
    }
    await panel.postMessage({ ...state, type: 'bridgeStatus', sequence: request });
    if (activeView?.webview !== panel || stopped || request !== bridgeStatusSequence) return;
    await refreshWindowsSnapshot();
  }

  async function executeWindowsAction(type, revision, payload) {
    const client = workerClient;
    if (!client || !workerActions.has(type) || (registryActions.has(type) && !snapshot?.canWrite)) {
      throw new Error(readOnlyMessage);
    }
    const args = type === 'readRule' ? {} : { ...payload, revision };
    if (type === 'savePool') {
      let pool = payload.pool;
      if (!payload.create && hasFields(pool, ['id', 'enabled'])) {
        if (snapshot.revision !== revision) throw Object.assign(new Error(), { code: 'CONFLICT' });
        const row = snapshot.rows.find(item => item.id === pool.id);
        if (!row || typeof pool.enabled !== 'boolean') throw new Error('Yêu cầu không hợp lệ.');
        pool = { ...row, enabled: pool.enabled };
      }
      args.pool = { version: 1, ...Object.fromEntries(poolFields.map(field => [field, pool[field]])) };
    }
    const result = await client.call(workerActions.get(type), args, { signal: windowsReads.signal });
    if (client !== workerClient || stopped) throw Object.assign(new Error(), { code: 'CONFLICT' });
    return registryActions.has(type) ? windowsSnapshot(result) : result;
  }

  function update() {
    if (stopped || refresh) return refresh ?? Promise.resolve();
    const pollSequence = sequence;
    const registryUpdate = isWindows ? undefined : readSnapshot().then(registry => {
      if (!stopped && pollSequence >= registryMutationSequence) setSnapshot(registry);
    });
    const clineUpdate = readCline().catch(() => null).then(async cline => {
      if (stopped) return;
      if (isWindows) {
        const deepseekConfigured = Boolean(await context.secrets.get(deepSeekSecret).catch(() => undefined));
        if (stopped) return;
        quota = { ...quota, cline };
        phaseASnapshot = buildReadOnlySnapshot({
          codexProfiles: codexProfiles(), clineFound: Boolean(cline?.usage), deepseekConfigured,
        });
        await refreshWindowsSnapshot(pollSequence);
        return;
      }
      quota = { ...quota, cline };
      snapshotSequence = ++sequence;
      publish();
    });
    const accountsUpdate = Promise.all([
      (isWindows ? listAccounts({ signal: windowsReads.signal }) : listAccounts()).catch(() => isWindows ? [] : null),
      readAntigravityPools().catch(() => null),
    ]).then(([accounts, antigravity]) => {
      if (stopped) return;
      quota = { ...quota, accounts, antigravity };
      snapshotSequence = ++sequence;
      if (isWindows) {
        status.text = workerClient ? '$(dashboard) Quota' : '$(dashboard) Quota · Chỉ xem';
        status.tooltip = 'Quota tài khoản trên Windows';
      } else if (accounts) {
        const ready = accounts.filter(account => account.status === 'READY').length;
        const remaining = accounts.flatMap(account => account.quota.map(window => 100 - window.usedPercent));
        const minimum = remaining.length ? `${number.format(Math.min(...remaining))}%` : 'N/A';
        status.text = `$(dashboard) ${ready} READY · ${minimum}`;
        status.tooltip = 'Quota tài khoản · Mức còn lại thấp nhất của Codex';
      } else {
        status.text = '$(warning) Quota lỗi';
        status.tooltip = 'Không đọc được Worker Bridge. Tự thử lại sau 60 giây.';
      }
      publish();
    });
    refresh = Promise.all([registryUpdate, clineUpdate, accountsUpdate]).finally(() => { refresh = undefined; });
    return refresh;
  }

  function publishLoginUrl() {
    if (!isWindows && webview) void webview.postMessage({ type: 'loginUrl', url: loginUrl });
  }

  async function chooseBrowser(token) {
    const saved = isWindows ? undefined : context.globalState.get(browserPreference);
    const installed = isWindows || process.platform === 'linux' ? await discoverBrowsers() : [];
    if (token?.isCancellationRequested) return {};
    if (!installed.length) return { message: 'Không tìm thấy trình duyệt được hỗ trợ trên Linux.' };

    const rememberedBrowser = installed.find(browser => browser.id === saved?.browser);
    const browserOptions = rememberedBrowser
      ? [rememberedBrowser, ...installed.filter(browser => browser !== rememberedBrowser)] : installed;
    const choice = await vscode.window.showQuickPick(
      browserOptions.map(browser => ({ label: browser.name, browser })),
      { title: 'Thêm tài khoản · Trình duyệt', placeHolder: 'Chọn trình duyệt để đăng nhập' },
      token,
    );
    if (!choice) return {};
    const { browser } = choice;
    if (isWindows && browser.id === 'system') return { browser };

    const profiles = [{ label: 'Hồ sơ mặc định' }, ...browser.profiles.map(profile => ({
      label: profile.name, description: profile.directory, profile,
    }))];
    const rememberedProfile = rememberedBrowser === browser && saved.profile
      ? profiles.find(item => item.profile?.id === saved.profile) : undefined;
    const profileChoice = await vscode.window.showQuickPick(
      rememberedProfile ? [rememberedProfile, ...profiles.filter(item => item !== rememberedProfile)] : profiles,
      { title: `Thêm tài khoản · ${browser.name}`, placeHolder: 'Chọn hồ sơ trình duyệt' },
      token,
    );
    if (!profileChoice) return {};

    const normal = { label: 'Cửa sổ thông thường', privateWindow: false };
    const privateOption = { label: 'Cửa sổ ẩn danh/riêng tư', privateWindow: true };
    const mode = await vscode.window.showQuickPick(
      saved?.privateWindow ? [privateOption, normal] : [normal, privateOption],
      { title: 'Thêm tài khoản · Chế độ cửa sổ', placeHolder: 'Chọn chế độ cửa sổ' },
      token,
    );
    if (!mode) return {};
    return { browser, profile: profileChoice.profile, privateWindow: mode.privateWindow };
  }

  async function runWindowsLogin(login, args) {
    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'Đăng nhập Codex trong trình duyệt',
        cancellable: true,
      }, async (_progress, token) => {
        const cancellation = token.onCancellationRequested(() => void login.dispose());
        try {
          if (stopped || token.isCancellationRequested) return;
          const result = await login.launch(args);
          if (stopped || token.isCancellationRequested) return;
          if (result === 'fallback') {
            terminal = vscode.window.createTerminal(login.options);
            terminal.show();
          } else if (result === 'success') {
            await login.dispose({ keepProfile: true });
            await refresh;
            if (!stopped) await update();
          } else if (result === 'failed') {
            void vscode.window.showErrorMessage('Đăng nhập Codex thất bại.');
          }
        } finally {
          cancellation.dispose();
        }
      });
    } catch {
      if (!stopped) void vscode.window.showErrorMessage('Không mở được phiên đăng nhập Codex.');
      const failedTerminal = terminal;
      terminal = undefined;
      failedTerminal?.dispose();
    } finally {
      if (!terminal && browserLogin === login) {
        await login.dispose();
        if (browserLogin === login) browserLogin = undefined;
      }
    }
  }

  async function addAccount() {
    if (stopped) return '';
    if (terminal) {
      terminal.show();
      return 'Terminal thêm tài khoản đang mở.';
    }
    if (choosingBrowser) return '';
    if (isWindows && browserLogin) return 'Phiên đăng nhập Codex đang chạy.';
    choosingBrowser = true;
    try {
      if (isWindows) {
        const binary = resolveCodexBinary();
        if (!binary) return 'Không tìm thấy Codex CLI. Hãy cài Codex CLI rồi thử lại.';
        loginChoice = new vscode.CancellationTokenSource();
        const { browser, profile, privateWindow } = await chooseBrowser(loginChoice.token);
        if (!browser || stopped) return '';
        const args = browser.id === 'system' ? undefined : windowsBrowserArguments(browser, profile, privateWindow);
        browserLogin = await createWindowsBrowserLogin(binary);
        if (args && !stopped) {
          void runWindowsLogin(browserLogin, args);
          return 'Hoàn tất đăng nhập Codex trong trình duyệt.';
        }
      } else {
        const { browser, profile, privateWindow, message } = await chooseBrowser();
        if (!browser || stopped) return message ?? '';
        const bridge = join(homedir(), '.local', 'bin', 'codex-bridge');
        await access(bridge, constants.X_OK);
        await context.globalState.update(browserPreference, { browser: browser.id, profile: profile?.id, privateWindow });
        browserLogin = await createBrowserLogin(bridge, browserArguments(browser, profile, privateWindow), url => {
          loginUrl = url;
          publishLoginUrl();
        });
      }
      if (stopped) {
        await browserLogin.dispose();
        browserLogin = undefined;
        return '';
      }
      terminal = vscode.window.createTerminal(browserLogin.options);
      terminal.show();
      return 'Hoàn tất đăng nhập trong trình duyệt. Tài khoản sẽ xuất hiện ở lần cập nhật tiếp theo.';
    } catch {
      if (isWindows) {
        const failedTerminal = terminal;
        terminal = undefined;
        failedTerminal?.dispose();
      }
      await browserLogin?.dispose();
      browserLogin = undefined;
      return isWindows ? 'Không mở được terminal đăng nhập Codex.'
        : 'Không mở được Codex Bridge. Kiểm tra quyền chạy của ~/.local/bin/codex-bridge.';
    } finally {
      loginChoice?.dispose();
      loginChoice = undefined;
      choosingBrowser = false;
    }
  }

  context.subscriptions.push(
    status,
    ...(isWindows ? [
      vscode.commands.registerCommand(configureDeepSeekCommand, configureDeepSeek),
      context.secrets.onDidChange(({ key }) => {
        if (stopped || key !== deepSeekSecret) return;
        ++generation;
        invalidateBalance();
        updateBalance();
        snapshotSequence = ++sequence;
        publish();
      }),
    ] : [vscode.commands.registerCommand('quota-panel.configureCline', async () => {
      const current = snapshot;
      const cards = current?.rows.filter(row => row.engine === 'cline') ?? [];
      const choice = await vscode.window.showQuickPick(cards.map(row => ({ label: row.name, id: row.id })), {
        title: 'Cài đặt Cline', placeHolder: 'Chọn thẻ Cline',
      });
      if (!choice) return;
      try {
        if (await editCline(current.revision, choice.id)) {
          await refresh;
          await update();
        }
      } catch (error) {
        void vscode.window.showErrorMessage(error.message);
      }
    })]),
    vscode.window.onDidCloseTerminal(closed => {
      if (closed !== terminal) return;
      terminal = undefined;
      const login = browserLogin;
      browserLogin = undefined;
      if (isWindows) {
        const code = closed.exitStatus?.code;
        void login?.dispose({ keepProfile: code === 0 }).then(async () => {
          await refresh;
          if (!stopped) await update();
        });
        if (code && closed.exitStatus.reason === vscode.TerminalExitReason.Process) {
          void vscode.window.showErrorMessage('Đăng nhập Codex thất bại. Kiểm tra terminal.');
        }
        return;
      }
      void login?.dispose();
      loginUrl = undefined;
      publishLoginUrl();
      if (closed.exitStatus?.code) {
        void vscode.window.showErrorMessage('Codex Bridge thêm tài khoản thất bại. Kiểm tra terminal.');
      }
      update();
    }),
    vscode.window.registerWebviewViewProvider(viewId, {
      async resolveWebviewView(view) {
        const panel = view.webview;
        activeView = view;
        const visibility = view.onDidChangeVisibility(() => {
          if (activeView === view && webview === panel) {
            if (view.visible) void update().then(updateBalance);
            else updateBalance();
          }
        });
        view.title = title;
        panel.options = { enableScripts: true, localResourceRoots: [],
          ...(isWindows && { enableCommandUris: [configureDeepSeekCommand] }) };
        const listener = panel.onDidReceiveMessage(async message => {
          if (message?.type === 'bridgeStatus') {
            if (isWindows) await postWindowsBridgeStatus(panel);
            else await panel.postMessage({ type: 'bridgeStatus', ...await installer.bridgeStatus() });
            return;
          }
          if (message?.type === 'installBridge') {
            const { status: bridgeStatus, ...result } = await installer.installBridge();
            if (isWindows) {
              await postWindowsBridgeStatus(panel, bridgeStatus, result.exitCode === 0);
              await panel.postMessage({ type: 'installBridge', ...result });
            } else {
              await panel.postMessage({ type: 'installBridge', ...result });
              if (bridgeStatus) await panel.postMessage({ type: 'bridgeStatus', ...bridgeStatus });
            }
            return;
          }
          const action = actions.get(message?.type);
          if (action) {
            const { type, requestId, revision, payload } = message;
            if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(requestId)) return;
            const [fields, validate, execute] = action;
            const respond = data => panel.postMessage({ type: 'hostResponse', action: type, requestId, ...data });
            if (!hasFields(message, ['type', 'requestId', 'revision', 'payload']) ||
                !(type === 'readRule' ? revision === null :
                  typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)) ||
                !hasFields(payload, fields) || !validate(payload)) {
              void respond({ status: 'error', message: 'Yêu cầu không hợp lệ.' });
              return;
            }
            let result;
            try {
              const fullApiForm = type === 'savePool' && (payload.create || !hasFields(payload.pool, ['id', 'enabled']));
              result = isWindows ? await executeWindowsAction(type, revision, payload) : fullApiForm
                ? await saveApiWithConfirmation(revision, payload.pool, payload.create)
                : type === 'configureCline'
                  ? await editCline(revision, payload.id)
                  : await execute(revision, payload);
              if (result === undefined) {
                void respond({ status: 'cancelled' });
                return;
              }
            } catch (error) {
              const conflict = isWindows ? error.code === 'CONFLICT' : /conflict|revision|already exists/i.test(error.message);
              void respond({
                status: conflict ? 'conflict' : 'error',
                message: conflict ? 'Dữ liệu đã thay đổi. Hãy tải lại.' : isWindows
                  ? (error.message === readOnlyMessage ? readOnlyMessage : 'Không thực hiện được thao tác. Hãy thử lại.')
                  : error.message,
              });
              return;
            }
            if (type === 'deletePool') poolLog.appendLine(`${new Date().toISOString()} Đã xóa cấu hình pool.`);
            const registryChanged = registryActions.has(type);
            const ackSequence = registryChanged ? ++sequence : undefined;
            const response = respond({ status: 'ok', result, sequence: ackSequence });
            if (registryChanged) {
              registryMutationSequence = ackSequence;
              if ((type === 'savePool' && payload.pool.id === 'deepseek-official') ||
                  (type === 'deletePool' && payload.id === 'deepseek-official')) invalidateBalance();
              setSnapshot(result);
            }
            await response;
            if (registryChanged) {
              await refresh;
              await update();
            }
            return;
          }
          if (message?.type === 'ready') {
            if (activeView !== view) return;
            webview = panel;
            if (view.visible) void update().then(updateBalance);
            publish();
            publishLoginUrl();
          }
          if (message?.type === 'addAccount') {
            if (isWindows) {
              void panel.postMessage({ type: 'addResult', message: await addAccount() });
              return;
            }
            let result;
            try {
              const current = snapshot;
              const hiddenCodex = current?.hidden?.filter(id => /^codex(?:-acc)?[0-9]+$/.test(id)) ?? [];
              const choice = hiddenCodex.length && current.canWrite
                ? await vscode.window.showQuickPick([
                  { label: 'Đăng nhập tài khoản mới' },
                  ...hiddenCodex.map(id => ({ label: `Hiện lại ${id}`, id })),
                ], { title: 'Thêm tài khoản Codex' })
                : {};
              if (choice?.id) {
                const registry = await restoreCard(current.revision, choice.id);
                registryMutationSequence = ++sequence;
                setSnapshot(registry);
                await refresh;
                await update();
                result = 'Đã hiện lại tài khoản.';
              } else {
                result = choice ? await addAccount() : '';
              }
            } catch {
              result = 'Không hiện lại được tài khoản. Hãy tải lại dữ liệu và thử lại.';
            }
            void panel.postMessage({ type: 'addResult', message: result });
          }
          if (isWindows && ['openLoginUrl', 'copyLoginUrl'].includes(message?.type)) {
            void panel.postMessage({ type: 'loginActionResult', message: readOnlyMessage });
            return;
          }
          if (message?.type === 'openLoginUrl' && loginUrl && browserLogin) {
            try {
              await browserLogin.open(loginUrl);
            } catch {
              void panel.postMessage({ type: 'loginActionResult', message: 'Không mở được trình duyệt đã chọn.' });
            }
          }
          if (message?.type === 'copyLoginUrl' && loginUrl) {
            try {
              await vscode.env.clipboard.writeText(loginUrl);
              void panel.postMessage({ type: 'loginActionResult', message: 'Đã sao chép liên kết đăng nhập.' });
            } catch {
              void panel.postMessage({ type: 'loginActionResult', message: 'Không sao chép được liên kết.' });
            }
          }
        });
        view.onDidDispose(() => {
          listener.dispose();
          visibility.dispose();
          if (activeView === view) {
            activeView = undefined;
            webview = undefined;
            updateBalance();
          }
        });
        try {
          const html = await readFile(join(context.extensionPath, 'dist', 'panel-vscode.html'), 'utf8');
          const page = isWindows ? html
            .replace('</style>', `
              #configure-deepseek { display: inline-flex; align-items: center; min-height: 24px; padding: 0 4px; }
              </style>`)
            .replace('<button id="add"', `<a id="configure-deepseek" href="command:${configureDeepSeekCommand}">Cấu hình DeepSeek</a><button id="add"`)
            : html;
          panel.html = page.replace("default-src 'none';", "default-src 'none'; img-src data:;").replaceAll('__QUOTA_NONCE__', randomBytes(18).toString('base64'));
        } catch {
          panel.html = '<p>Không tải được giao diện Quota tài khoản.</p>';
        }
      },
    }),
  );

  if (!isWindows) watchFile(credentialPath, { bigint: true, persistent: false, interval: 1_000 }, credentialChanged);
  update();
  const timer = setInterval(update, 60_000);
  context.subscriptions.push({ dispose() {
    stopped = true;
    loginChoice?.cancel();
    invalidateBalance();
    terminal?.dispose();
    void browserLogin?.dispose();
    clearInterval(timer);
    if (isWindows) windowsReads.abort();
    else unwatchFile(credentialPath, credentialChanged);
  } });
}
