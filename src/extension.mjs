import * as vscode from 'vscode';
import { constants, lstatSync, unwatchFile, watchFile } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
import {
  connectWindowsWorker, createActionRegistry, formatActionError, formatStatusSummary,
  hasFields, prepareWindowsActionArgs, registryActions, renderWebviewHtml,
  resolveWindowsPython, validateActionMessage, windowsSnapshot, workerActions,
} from './host-actions.mjs';

const viewId = 'quota-panel.accounts';
const browserPreference = 'quota-panel.loginBrowser';
const title = 'Quota tài khoản';
const configureDeepSeekCommand = 'quota-panel.configureDeepSeek';
const deepSeekSecret = 'deepseek-official@https://api.deepseek.com';
const readOnlyMessage = 'Thao tác này chưa được hỗ trợ trong chế độ xem quota trên Windows.';

const actions = createActionRegistry({
  readRule, saveRule, setRuleEnabled, savePriority, savePool, restoreCard, deletePool,
});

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
  const status = Object.assign(vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left), {
    name: title, command: `${viewId}.focus`, text: '$(dashboard) Quota…',
  });
  status.show();
  const poolLog = vscode.window.createOutputChannel('Quota Panel');
  context.subscriptions.push(poolLog);

  let webview, activeView, quota, snapshot, phaseASnapshot, workerClient, workerDigest;
  let balanceRequest = 0, balancesById = {}, bridgeStatusSequence = 0;
  let sequence = 0, snapshotSequence = 0, registryMutationSequence = 0;
  let refresh, terminal, browserLogin, loginUrl, loginChoice;
  let choosingBrowser = false, stopped = false, editingApi = false;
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

  async function confirmAndPromptKey(confirmMessage, origin) {
    const confirmed = await vscode.window.showWarningMessage(confirmMessage, { modal: true }, 'Lưu');
    if (confirmed !== 'Lưu') return undefined;
    if (!origin) return '';
    return vscode.window.showInputBox({
      title: 'Khóa API',
      prompt: `Nhập khóa cho ${origin} hoặc để trống để giữ khóa đã lưu.`,
      password: true,
      ignoreFocusOut: true,
    });
  }

  async function saveApiWithConfirmation(revision, pool, create) {
    if (editingApi) return;
    editingApi = true;
    try {
      const origin = await apiCredentialOrigin(pool);
      const prompt = origin ? `Lưu cấu hình API ${pool.id} cho ${origin}?` : `Lưu cấu hình API ${pool.id}?`;
      const key = await confirmAndPromptKey(prompt, origin);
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
      for (const [field, fieldTitle, validateInput] of fields) {
        const value = await vscode.window.showInputBox({
          title: `Cài đặt Cline · ${fieldTitle}`, value: String(row[field] ?? ''), validateInput,
        });
        if (value === undefined) return;
        pool[field] = field === 'max_parallel' ? Number(value) : value.trim() || null;
      }
      const origin = await clineCredentialOrigin(pool);
      const prompt = origin ? `Lưu cài đặt Cline ${id} cho ${origin}?` : `Lưu cài đặt Cline ${id}?`;
      const key = await confirmAndPromptKey(prompt, origin);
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
    const { state, client, digest } = await connectWindowsWorker({
      platform, installer, result, reconnect, currentDigest: workerDigest, currentClient: workerClient,
      resolvePython, makeWorkerClient, signal: windowsReads.signal,
    });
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
    const args = prepareWindowsActionArgs(type, revision, payload, snapshot);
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
      const summary = formatStatusSummary(accounts, { isWindows, hasWorkerClient: Boolean(workerClient) });
      status.text = summary.text;
      status.tooltip = summary.tooltip;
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
    const installed = isWindows || process.platform === 'linux' || process.platform === 'darwin' ? await discoverBrowsers() : [];
    if (token?.isCancellationRequested) return {};
    if (!installed.length) return { message: 'Không tìm thấy trình duyệt được hỗ trợ trên máy này.' };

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

  function disposeFailedTerminal() {
    const failedTerminal = terminal;
    terminal = undefined;
    failedTerminal?.dispose();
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
        } finally { cancellation.dispose(); }
      });
    } catch {
      if (!stopped) void vscode.window.showErrorMessage('Không mở được phiên đăng nhập Codex.');
      disposeFailedTerminal();
    } finally {
      if (!terminal && browserLogin === login) {
        await login.dispose();
        if (browserLogin === login) browserLogin = undefined;
      }
    }
  }

  async function addAccount() {
    if (stopped || choosingBrowser) return '';
    if (terminal) { terminal.show(); return 'Terminal thêm tài khoản đang mở.'; }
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
      if (stopped) { await browserLogin.dispose(); browserLogin = undefined; return ''; }
      terminal = vscode.window.createTerminal(browserLogin.options);
      terminal.show();
      return 'Hoàn tất đăng nhập trong trình duyệt. Tài khoản sẽ xuất hiện ở lần cập nhật tiếp theo.';
    } catch {
      if (isWindows) disposeFailedTerminal();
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
          const checked = validateActionMessage(message, actions);
          if (checked) {
            if (checked.drop) return;
            const { type, requestId, revision, payload, execute } = checked;
            const respond = data => panel.postMessage({ type: 'hostResponse', action: type, requestId, ...data });
            if (!checked.valid) {
              void respond({ status: 'error', message: checked.message });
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
              void respond(formatActionError(error, { isWindows, readOnlyMessage }));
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
          panel.html = renderWebviewHtml(html, { isWindows, configureDeepSeekCommand });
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
