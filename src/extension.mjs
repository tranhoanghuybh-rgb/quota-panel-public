import * as vscode from 'vscode';
import { constants } from 'node:fs';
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
import { deletePool, restoreCard, savePool } from './pools.mjs';
import { readRule, saveRule, setRuleEnabled } from './rule.mjs';
import { createPlatform } from './platform.mjs';
import { createWorkerClient } from './worker-client.mjs';
import { buildReadOnlySnapshot } from './quota-view.mjs';
import {
  connectWindowsWorker, createActionRegistry, formatActionError,
  hasFields, prepareWindowsActionArgs, registryActions, renderWebviewHtml,
  resolveWindowsPython, validateActionMessage, windowsSnapshot, workerActions,
} from './host-actions.mjs';
import {
  handleLoginLinkAction, runChooseBrowser, runConfigureClineCommand, runConfigureDeepSeek,
  runEditCline, runPosixAddCodex, runSaveApiWithConfirmation,
} from './host-dialogs.mjs';
import { createPosixCredentialWatcher } from './host-credentials.mjs';
import { createExtendedHost } from './host-extended.mjs';

const viewId = 'quota-panel.accounts';
const browserPreference = 'quota-panel.loginBrowser';
const configureDeepSeekCommand = 'quota-panel.configureDeepSeek';
const deepSeekSecret = 'deepseek-official@https://api.deepseek.com';

const actions = createActionRegistry({
  readRule, saveRule, setRuleEnabled, savePriority, savePool, restoreCard, deletePool,
});

export function activate(context, {
  platform = createPlatform(), makeInstaller = createBridgeInstaller,
  makeWorkerClient = createWorkerClient, resolvePython = resolveWindowsPython,
} = {}) {
  const { isWindows, codexProfiles, resolveCodexBinary } = platform;
  let autoInstalling = false;
  const installer = makeInstaller({
    platform,
    extensionPath: context.extensionPath,
    ...(isWindows && {
      payloadDir: join(context.extensionPath, 'resources', 'worker-orchestrator', 'windows'),
      expectedDigest: typeof __WINDOWS_PAYLOAD_DIGEST__ === 'string' ? __WINDOWS_PAYLOAD_DIGEST__ : undefined,
    }),
    confirm: async () => autoInstalling ? true : (await vscode.window.showWarningMessage(
      tr(isWindows ? 'bridge.confirmWindows' : 'bridge.confirmPosix'),
      { modal: true }, tr('bridge.installBtn'),
    )) === tr('bridge.installBtn'),
  });
  const status = Object.assign(vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left), {
    command: `${viewId}.focus`, text: '$(dashboard) Quota…',
  });
  status.show();
  const poolLog = vscode.window.createOutputChannel('Quota Panel');
  context.subscriptions.push(poolLog);

  let webview, activeView, quota, snapshot, phaseASnapshot, workerClient, workerDigest;
  let balanceRequest = 0, balancesById = {}, credentialStates = {}, bridgeStatusSequence = 0, lastBridgeStatus;
  let sequence = 0, snapshotSequence = 0, registryMutationSequence = 0;
  let refresh, terminal, browserLogin, loginUrl, loginChoice, timer, preLoginProfiles;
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

  function syncPolling() {
    if (timer) { clearInterval(timer); timer = undefined; }
    if (!stopped && activeView?.visible) timer = setInterval(update, 60_000);
  }

  const enrichedQuota = () => (quota ? { ...quota, balancesById, credentialStates } : undefined);

  function refreshStatusBar() {
    const fullQuota = enrichedQuota();
    const summary = extended.formatStatus({
      accounts: fullQuota?.accounts, quota: fullQuota, snapshot, workerReady: !isWindows || Boolean(workerClient),
    });
    status.text = summary.text;
    status.tooltip = summary.tooltip;
    if (typeof vscode.ThemeColor === 'function') {
      status.backgroundColor = summary.severity === 'error'
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : (summary.severity === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined);
    }
  }

  async function refreshAfterMutation(reconcilePanel = null) {
    await refresh;
    if (stopped) return;
    await update();
    if (reconcilePanel) await extended.reconcileOrch(reconcilePanel);
  }

  const extended = createExtendedHost({
    vscode, context, platform, installer,
    autoInstaller: {
      bridgeStatus: () => installer.bridgeStatus(),
      installBridge: async () => { autoInstalling = true; try { return await installer.installBridge(); } finally { autoInstalling = false; } },
    },
    onAutoInstallComplete: async outcome => {
      if (stopped || !['installed', 'upgraded', 'up_to_date'].includes(outcome?.action)) return;
      if (isWindows) void postWindowsBridgeStatus(webview, outcome.status, outcome.action !== 'up_to_date');
      else {
        lastBridgeStatus = outcome.status ?? await installer.bridgeStatus();
        if (webview && !stopped) void webview.postMessage({ type: 'bridgeStatus', ...lastBridgeStatus });
      }
      if (!stopped && (outcome.action === 'installed' || outcome.action === 'upgraded')) void update();
    },
    version: context.extension?.packageJSON?.version ?? '1.2.0',
    getState: () => ({ snapshot, quota: enrichedQuota(), bridgeStatus: lastBridgeStatus }),
    onLocaleChanged: () => { status.name = tr('app.title'); if (activeView) activeView.title = tr('app.title'); refreshStatusBar(); },
    onRuleChanged: refreshStatusBar,
    onNativeCliClosed: ({ hasAuth, panel }) => refreshAfterMutation(hasAuth ? panel : null),
    onSnapshotUpdated: async next => { registryMutationSequence = ++sequence; invalidateBalance(); setSnapshot(next); await refreshAfterMutation(); },
    readRuleAction: () => (isWindows ? executeWindowsAction('readRule', null, {}) : readRule()),
    saveRuleAction: (rev, text) => (isWindows ? executeWindowsAction('saveRule', rev, { text }) : saveRule(rev, text)),
    setRuleEnabledAction: (rev, enabled) => (isWindows ? executeWindowsAction('setRuleEnabled', rev, { enabled }) : setRuleEnabled(rev, enabled)),
    savePoolAction: (rev, pool, opts) => (isWindows ? executeWindowsAction('savePool', rev, { pool, create: opts.create }) : savePool(rev, pool, opts)),
    savePriorityAction: (rev, order) => (isWindows ? executeWindowsAction('savePriority', rev, { order }) : savePriority(rev, order)),
    restoreCardAction: (rev, id) => (isWindows ? executeWindowsAction('restoreCard', rev, { id }) : restoreCard(rev, id)),
  });
  const tr = (key, params) => extended.getLocaleInfo().t(key, params);
  status.name = tr('app.title');

  async function withApiLock(fn) {
    if (stopped || editingApi) return undefined;
    editingApi = true;
    try { return await fn(); } finally { editingApi = false; }
  }

  const configureDeepSeek = () => withApiLock(() => runConfigureDeepSeek({ vscode, secrets: context.secrets, secretKey: deepSeekSecret, isStopped: () => stopped, t: tr }));
  const saveApiWithConfirmation = (revision, pool, create) => withApiLock(() => runSaveApiWithConfirmation({ vscode, revision, pool, create, t: tr }));
  const editCline = (revision, id) => withApiLock(() => runEditCline({ vscode, snapshot, revision, id, t: tr }));

  function publish() {
    if (webview && quota && Object.hasOwn(quota, 'accounts')) {
      void webview.postMessage({ type: 'quota', snapshot, sequence: snapshotSequence, quota: enrichedQuota() });
    }
  }

  async function syncCredentials(shouldPublish = false) {
    const next = await extended.resolveCredentialStates(snapshot, balancesById);
    if (stopped || JSON.stringify(next) === JSON.stringify(credentialStates)) return;
    credentialStates = next;
    refreshStatusBar();
    if (shouldPublish) { snapshotSequence = ++sequence; publish(); }
  }

  function invalidateBalance() {
    ++balanceRequest;
    balanceReader.clearBalanceCache();
    extended.clearOpenRouterCache();
    balancesById = {};
  }

  // Observe file metadata for credentials written by the registry.
  let generation = 0;
  function onCredentialChanged() {
    if (stopped) return;
    invalidateBalance();
    snapshotSequence = ++sequence;
    publish();
    void update().then(updateBalance);
  }
  const credWatcher = isWindows
    ? null
    : createPosixCredentialWatcher(join(homedir(), '.config', 'agent-bridge', 'secrets', 'deepseek-official.key'), onCredentialChanged);

  function updateBalance() {
    if (stopped) return;
    const row = (snapshot?.canReadBalance || snapshot?.canWrite) &&
      snapshot.rows.find(card => card.metricKind === 'deepseekBalance');
    const visible = Boolean(webview && activeView?.visible);
    void extended.readOpenRouterBalances(snapshot, visible).then(orBalances => {
      if (stopped || !Object.keys(orBalances).length) return;
      balancesById = { ...balancesById, ...orBalances };
      snapshotSequence = ++sequence;
      extended.evaluateAlerts();
      publish();
    });
    if (!row) return;
    if (credWatcher?.check()) { invalidateBalance(); snapshotSequence = ++sequence; }
    const request = ++balanceRequest;
    if (visible && row.enabled && !balancesById[row.id]) {
      balancesById = { ...balancesById, [row.id]: { state: 'loading', asOf: null } };
    }
    void balanceReader.readAccountBalance(row.id, snapshot.revision, {
      enabled: row.enabled, visible, ...(isWindows && { credentialGeneration: generation }),
    }).then(balance => {
      if (stopped || request !== balanceRequest) return;
      if (credWatcher?.hasChanged()) {
        if (credWatcher.check()) onCredentialChanged();
        return;
      }
      if (JSON.stringify(balancesById[row.id]) === JSON.stringify(balance)) return;
      balancesById = { ...balancesById, [row.id]: balance };
      snapshotSequence = ++sequence;
      void syncCredentials(true);
      extended.evaluateAlerts();
      publish();
    });
  }

  function setSnapshot(registry) {
    const hasBalanceCard = (registry?.canReadBalance || registry?.canWrite) &&
      registry.rows.some(row => row.metricKind === 'deepseekBalance' || row.metricKind === 'openrouterBalance' || row.provider === 'openrouter');
    if ((!isWindows && registry?.revision !== snapshot?.revision) || !hasBalanceCard) invalidateBalance();
    snapshot = registry;
    snapshotSequence = ++sequence;
    updateBalance();
    refreshStatusBar();
    publish();
    void syncCredentials(true);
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
      lastBridgeStatus = state;
      refreshStatusBar();
    }
    await panel?.postMessage({ ...state, type: 'bridgeStatus', sequence: request });
    if ((panel && activeView?.webview !== panel) || stopped || request !== bridgeStatusSequence) return;
    await refreshWindowsSnapshot();
  }

  async function executeWindowsAction(type, revision, payload) {
    const client = workerClient;
    if (!client || !workerActions.has(type) || (registryActions.has(type) && !snapshot?.canWrite)) {
      throw new Error(tr('dialog.readOnlyWindows'));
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
          codexProfiles: codexProfiles(), clineFound: Boolean(cline?.usage), deepseekConfigured, ...extended.listNativeCliProfiles(),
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
      extended.refreshAliases().catch(() => ({})),
    ]).then(async ([accounts, antigravity]) => {
      if (stopped) return;
      quota = { ...quota, accounts, antigravity };
      await syncCredentials(false);
      if (stopped) return;
      snapshotSequence = ++sequence;
      refreshStatusBar();
      extended.observeFailover({ accounts, snapshot });
      extended.evaluateAlerts();
      publish();
    });
    refresh = Promise.all([registryUpdate, clineUpdate, accountsUpdate]).finally(() => { refresh = undefined; });
    return refresh;
  }

  function publishLoginUrl() {
    if (!isWindows && webview) void webview.postMessage({ type: 'loginUrl', url: loginUrl });
  }

  const chooseBrowser = token => runChooseBrowser({
    vscode, isWindows, saved: isWindows ? undefined : context.globalState?.get(browserPreference), token, discoverBrowsers, t: tr,
  });

  function disposeFailedTerminal() {
    const failedTerminal = terminal;
    terminal = undefined;
    failedTerminal?.dispose();
  }

  async function runWindowsLogin(login, args) {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: tr('dialog.codexProgress'), cancellable: true },
        async (_progress, token) => {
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
              await checkNewCodexProfile();
              await refreshAfterMutation(webview);
            } else if (result === 'failed') {
              void vscode.window.showErrorMessage(tr('dialog.codexFailed'));
            }
          } finally { cancellation.dispose(); }
        },
      );
    } catch {
      if (!stopped) void vscode.window.showErrorMessage(tr('dialog.codexOpenFailed'));
      disposeFailedTerminal();
    } finally {
      if (!terminal && browserLogin === login) {
        await login.dispose();
        if (browserLogin === login) browserLogin = undefined;
      }
    }
  }

  async function checkNewCodexProfile() {
    if (!preLoginProfiles || typeof codexProfiles !== 'function') return;
    const before = new Set(preLoginProfiles.map(p => p.home));
    preLoginProfiles = undefined;
    for (const profile of codexProfiles()) {
      if (!before.has(profile.home)) await extended.checkDuplicateCodex(profile.home);
    }
  }

  async function addAccount() {
    if (stopped || choosingBrowser) return '';
    if (terminal) { terminal.show(); return tr('dialog.codexTerminalOpen'); }
    if (isWindows && browserLogin) return tr('dialog.codexLoginRunning');
    choosingBrowser = true;
    preLoginProfiles = typeof codexProfiles === 'function' ? codexProfiles() : undefined;
    try {
      if (isWindows) {
        const binary = resolveCodexBinary();
        if (!binary) return tr('dialog.codexMissingCli');
        loginChoice = new vscode.CancellationTokenSource();
        const { browser, profile, privateWindow } = await chooseBrowser(loginChoice.token);
        if (!browser || stopped) return '';
        const args = browser.id === 'system' ? undefined : windowsBrowserArguments(browser, profile, privateWindow);
        browserLogin = await createWindowsBrowserLogin(binary);
        if (args && !stopped) {
          void runWindowsLogin(browserLogin, args);
          return tr('dialog.codexFinishBrowser');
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
      return tr('dialog.codexFinishNext');
    } catch {
      if (isWindows) disposeFailedTerminal();
      await browserLogin?.dispose();
      browserLogin = undefined;
      return tr(isWindows ? 'panel.terminalOpenFailed' : 'dialog.codexBridgeOpenFailed');
    } finally {
      loginChoice?.dispose();
      loginChoice = undefined;
      choosingBrowser = false;
    }
  }

  context.subscriptions.push(
    status,
    ...(typeof context.secrets?.onDidChange === 'function' ? [
      context.secrets.onDidChange(({ key }) => {
        if (stopped) return;
        if (isWindows && key === deepSeekSecret) ++generation;
        invalidateBalance();
        updateBalance();
        void syncCredentials(true);
      }),
    ] : []),
    ...(isWindows ? [
      vscode.commands.registerCommand(configureDeepSeekCommand, configureDeepSeek),
    ] : [vscode.commands.registerCommand('quota-panel.configureCline', () => runConfigureClineCommand({
      vscode, snapshot, editCline, onUpdated: () => refreshAfterMutation(), t: tr,
    }))]),
    vscode.window.onDidCloseTerminal(closed => {
      if (closed !== terminal) return;
      terminal = undefined;
      const login = browserLogin;
      browserLogin = undefined;
      if (isWindows) {
        const code = closed.exitStatus?.code;
        void login?.dispose({ keepProfile: code === 0 }).then(async () => {
          if (code === 0) await checkNewCodexProfile();
          await refreshAfterMutation(code === 0 ? webview : null);
        });
        if (code && closed.exitStatus.reason === vscode.TerminalExitReason.Process) {
          void vscode.window.showErrorMessage(tr('dialog.codexFailedTerminal'));
        }
        return;
      }
      void login?.dispose();
      loginUrl = undefined;
      publishLoginUrl();
      if (closed.exitStatus?.code) void vscode.window.showErrorMessage(tr('dialog.codexBridgeFailed'));
      void checkNewCodexProfile().finally(() => refreshAfterMutation(!closed.exitStatus?.code ? webview : null));
    }),
    vscode.window.registerWebviewViewProvider(viewId, {
      async resolveWebviewView(view) {
        const panel = view.webview;
        activeView = view;
        const visibility = view.onDidChangeVisibility(() => {
          if (activeView === view && webview === panel) {
            syncPolling();
            if (view.visible) void update().then(updateBalance);
            else updateBalance();
          }
        });
        view.title = tr('app.title');
        panel.options = { enableScripts: true, localResourceRoots: [],
          ...(isWindows && { enableCommandUris: [configureDeepSeekCommand] }) };
        const listener = panel.onDidReceiveMessage(async message => {
          if (await extended.handleMessage(message, panel)) return;
          if (message?.type === 'bridgeStatus') {
            if (isWindows) await postWindowsBridgeStatus(panel);
            else {
              lastBridgeStatus = await installer.bridgeStatus();
              await panel.postMessage({ type: 'bridgeStatus', ...lastBridgeStatus });
            }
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
          const checked = validateActionMessage(message, actions, tr);
          if (checked) {
            if (checked.drop) return;
            const { type, requestId, revision, payload, execute } = checked;
            const respond = data => panel.postMessage({ type: 'hostResponse', action: type, requestId, ...data });
            if (!checked.valid) { void respond({ status: 'error', message: checked.message }); return; }
            let result;
            try {
              const fullApiForm = type === 'savePool' && (payload.create || !hasFields(payload.pool, ['id', 'enabled']));
              result = isWindows ? await executeWindowsAction(type, revision, payload) : fullApiForm
                ? await saveApiWithConfirmation(revision, payload.pool, payload.create)
                : type === 'configureCline'
                  ? await editCline(revision, payload.id)
                  : await execute(revision, payload);
              if (result === undefined) { void respond({ status: 'cancelled' }); return; }
            } catch (error) {
              void respond(formatActionError(error, { isWindows, readOnlyMessage: tr('dialog.readOnlyWindows'), t: tr }));
              return;
            }
            const prevRow = type === 'deletePool' ? snapshot?.rows?.find(r => r.id === payload.id) : null;
            if (type === 'deletePool') {
              poolLog.appendLine(`${new Date().toISOString()} Đã xóa cấu hình pool.`);
              if (prevRow && !(result?.hidden || []).includes(prevRow.id)) await extended.removeSecretForRow(prevRow);
            }
            const registryChanged = registryActions.has(type);
            const ackSequence = registryChanged ? ++sequence : undefined;
            const response = respond({ status: 'ok', result, sequence: ackSequence });
            if (registryChanged) {
              registryMutationSequence = ackSequence;
              if (type === 'savePool' || type === 'deletePool') invalidateBalance();
              setSnapshot(result);
            }
            if (['readRule', 'saveRule', 'setRuleEnabled'].includes(type)) {
              extended.setRuleState(result);
              refreshStatusBar();
            }
            if (type === 'setRuleEnabled') void extended.recordManualRuleToggle(payload.enabled);
            await response;
            if (registryChanged) await refreshAfterMutation(panel);
            return;
          }
          if (message?.type === 'ready') {
            if (activeView !== view) return;
            webview = panel;
            syncPolling();
            void extended.pushReadyMeta(panel);
            if (view.visible) void update().then(updateBalance);
            publish();
            publishLoginUrl();
          }
          if (message?.type === 'addAccount') {
            const result = isWindows ? await addAccount() : await runPosixAddCodex({
              vscode, snapshot, restoreCard, addAccount, t: tr,
              onRestored: async registry => { registryMutationSequence = ++sequence; setSnapshot(registry); await refreshAfterMutation(panel); },
            });
            void panel.postMessage({ type: 'addResult', message: result });
            return;
          }
          await handleLoginLinkAction({ message, isWindows, readOnlyMessage: tr('dialog.readOnlyWindows'), loginUrl, browserLogin, vscode, panel, t: tr });
        });
        view.onDidDispose(() => {
          listener.dispose();
          visibility.dispose();
          if (activeView === view) { activeView = undefined; webview = undefined; syncPolling(); updateBalance(); }
        });
        try {
          const html = await readFile(join(context.extensionPath, 'dist', 'panel-vscode.html'), 'utf8');
          panel.html = renderWebviewHtml(html, { isWindows, configureDeepSeekCommand, t: tr });
        } catch {
          panel.html = `<p>${tr('panel.loadFailed')}</p>`;
        }
      },
    }),
  );

  if (isWindows) void postWindowsBridgeStatus(null);
  void extended.runAutoInstall();
  void extended.checkReleaseOnStartup(() => webview);
  update();
  context.subscriptions.push({ dispose() {
    stopped = true;
    extended.dispose?.();
    loginChoice?.cancel();
    invalidateBalance();
    terminal?.dispose();
    void browserLogin?.dispose();
    if (timer) clearInterval(timer);
    if (isWindows) windowsReads.abort();
    else credWatcher?.dispose();
  } });
}
