import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { readAliases, resolveDisplayName, setAlias } from './aliases.mjs';
import { buildAgentPrompt, PROMPT_KINDS } from './agent-prompts.mjs';
import { buildSafeDiagnostics } from './diagnostics.mjs';
import { createFailoverTracker } from './failover.mjs';
import { classifyWorkspaceState } from './first-run.mjs';
import { createTranslator, detectIncognitoShortcut, detectSystemLocale, LOCALE_PREFERENCES, resolveLocale } from './i18n/index.mjs';
import { resolveNativeCliLaunch } from './native-cli-launch.mjs';
import { purgeNativeProfile, validatePurgeTarget } from './profile-purge.mjs';
import { classifyApiError } from './providers/errors.mjs';
import { probeApiConnection } from './providers/models.mjs';
import { normalizeApiBaseUrl } from './providers/normalize.mjs';
import { createSecretStore, validateApiKey } from './secret-store.mjs';
import { formatStatusBar } from './status-bar.mjs';
import { pingEnabledWorkers } from './worker-ping.mjs';
import { classifySaveError, readSecretForRow, removeSecretForRow, resolveCredentialStates, resolveRowOrigin } from './host-credentials.mjs';
import { buildPoolSchema, checkDuplicateCodexLifecycle, cleanupManagedRuleAndSkill, createOpenRouterTracker, delegatePhase2Lifecycle, dismissReadyBannerLifecycle, evaluateAlertsLifecycle, HAD_ACCOUNTS_KEY, initPhase2Lifecycle, listNativeCliProfilesLifecycle, pingNativeRow, readBundledRuleText, reconcileOrchestratorLifecycle, recordManualToggleLifecycle, resolveHostPaths, runAutoInstallLifecycle } from './host-lifecycle.mjs';

const LOCALE_KEY = 'quota-panel.locale';
export const DISMISSED_TOOLS_KEY = 'quota-panel.dismissedToolsSig';
const NATIVE_CLI_ID_RE = /^(?:claude|gemini)[1-9]\d*$/;
const KOFI_SUPPORT_URL = 'https://ko-fi.com/tonycraft';
const postNotice = (panel, callId, action, ok, message) => void panel.postMessage({ type: 'hostNotice', callId, action, ok, message });

function findOnPath(name, env, isWin) {
  const pathKey = Object.keys(env || {}).find(k => k.toUpperCase() === 'PATH');
  const dirs = String(pathKey ? env[pathKey] : '').split(isWin ? ';' : ':').map(d => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const joinPath = isWin ? win32.join : posix.join;
  for (const dir of dirs) {
    for (const file of isWin ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]) {
      const full = joinPath(dir, file);
      try { if (!isWin) accessSync(full, fsConstants.X_OK); if (statSync(full).isFile()) return full; } catch {}
    }
  }
  return null;
}

function detectMissingCliTools(ctx) {
  const missing = [];
  try {
    const env = ctx.platform?.safeEnv?.() ?? process.env;
    const home = ctx.paths?.home ?? homedir();
    const codex = ctx.platform?.resolveCodexBinary?.();
    const codexCmd = typeof codex === 'string' ? codex : codex?.command;
    if (!(codexCmd && (ctx.isWindows || posix.isAbsolute(codexCmd)))) missing.push('codex');
    for (const tool of ['claude', 'gemini']) {
      const cmd = ctx.isWindows ? tool : (env?.[`${tool.toUpperCase()}_BIN_OVERRIDE`] || findOnPath(tool, env, false) || tool);
      if (!resolveNativeCliLaunch({ provider: tool, command: cmd, args: [], home, isWin: ctx.isWindows, env })) missing.push(tool);
    }
    const winNpm = ctx.isWindows ? `${env?.APPDATA ?? ''}\\npm;${home}\\AppData\\Roaming\\npm` : '';
    if (!findOnPath('cline', env, ctx.isWindows) && !(winNpm && findOnPath('cline', { PATH: winNpm }, true))) missing.push('cline');
  } catch {}
  return missing;
}

function getLocaleInfo(ctx) {
  const raw = ctx.context.globalState?.get(LOCALE_KEY);
  const preference = LOCALE_PREFERENCES.includes(raw) ? raw : 'auto';
  const hostLocale = detectSystemLocale(ctx.vscode.env?.language ?? '');
  const locale = resolveLocale(preference, hostLocale);
  const { t } = createTranslator({ preference, hostLocale });
  return { preference, locale, shortcut: detectIncognitoShortcut(ctx.platformName), t };
}

async function handleProbeApi(ctx, msg, panel) {
  const rawUrl = String(msg.baseUrl ?? '');
  const norm = normalizeApiBaseUrl(rawUrl, { providerId: msg.providerId });
  let apiKey = typeof msg.apiKey === 'string' && msg.apiKey.trim() ? msg.apiKey.trim() : '';
  if (!apiKey && norm.ok && msg.poolId) apiKey = (await readSecretForRow({ id: msg.poolId, base_url: norm.baseUrl, provider: msg.providerId }, ctx)) ?? '';
  const result = await probeApiConnection({ baseUrl: rawUrl, apiKey, providerId: msg.providerId });
  void panel.postMessage({ type: 'probeResult', callId: msg.callId, result });
}

async function handleSaveApi(ctx, msg, panel) {
  const { snapshot } = ctx.getState();
  const create = Boolean(msg.create);
  const norm = normalizeApiBaseUrl(msg.pool?.baseUrl ?? msg.pool?.base_url ?? '', { providerId: msg.pool?.provider });
  if (!norm.ok) return void panel.postMessage({ type: 'saveApiResult', callId: msg.callId, ok: false, error: classifyApiError({ code: norm.errorCode }) });
  const pool = buildPoolSchema(msg.pool, norm, create, (snapshot?.rows || []).map(r => r.id));
  const rawKey = typeof msg.apiKey === 'string' ? msg.apiKey.trim() : '';
  const prevRow = !create ? (snapshot?.rows || []).find(r => r.id === pool.id) : null;
  const prevOrigin = prevRow ? resolveRowOrigin(prevRow) : null;
  try {
    const cleanKey = rawKey ? validateApiKey(rawKey) : '';
    const next = await ctx.savePoolAction(msg.revision ?? snapshot?.revision, pool, { create, credential: cleanKey, origin: norm.origin });
    if (cleanKey && ctx.secretStore) {
      await ctx.secretStore.store(pool.id, norm.origin, cleanKey);
      if (prevOrigin && prevOrigin !== norm.origin) await ctx.secretStore.remove(pool.id, prevOrigin).catch(() => {});
    }
    if (next) await ctx.onSnapshotUpdated(next);
    void panel.postMessage({ type: 'saveApiResult', callId: msg.callId, ok: true, snapshot: next });
    await reconcileOrchestratorLifecycle(ctx, panel);
  } catch (error) {
    void panel.postMessage({ type: 'saveApiResult', callId: msg.callId, ok: false, error: classifySaveError(error, ctx.isWindows) });
  }
}

async function handleRuleAction(ctx, msg, panel) {
  const { t } = getLocaleInfo(ctx);
  if (msg.type === 'resetRule') {
    const bundled = await readBundledRuleText(ctx);
    if (!bundled) return postNotice(panel, msg.callId, 'resetRule', false, t('error.unknown'));
    try {
      const cur = await ctx.readRuleAction().catch(() => null);
      const nextRule = cur?.revision ? await ctx.saveRuleAction(cur.revision, bundled) : null;
      if (nextRule?.state) { ctx.ruleState = nextRule.state; ctx.onRuleChanged?.(nextRule); }
      void panel.postMessage({ type: 'ruleUpdated', rule: nextRule, ruleCustomized: false });
      postNotice(panel, msg.callId, 'resetRule', true, t('settings.ruleResetDone'));
    } catch { postNotice(panel, msg.callId, 'resetRule', false, t('error.unknown')); }
    return;
  }
  try { await cleanupManagedRuleAndSkill(ctx); postNotice(panel, msg.callId, 'cleanupRule', true, t('settings.cleanupDone')); }
  catch { postNotice(panel, msg.callId, 'cleanupRule', false, t('error.unknown')); }
}

async function handleClipboardAction(ctx, msg, panel) {
  const { snapshot, quota, bridgeStatus } = ctx.getState();
  const { locale, t } = getLocaleInfo(ctx);
  const buildDiag = () => buildSafeDiagnostics({ version: ctx.version, platform: ctx.platformName, locale, bridgeStatus, snapshot, aliases: ctx.aliases });
  if (msg.type === 'copyDiagnostics') {
    await ctx.vscode.env?.clipboard?.writeText(buildDiag());
    return postNotice(panel, msg.callId, 'copyDiagnostics', true, t('settings.diagnosticsCopied'));
  }
  const kind = PROMPT_KINDS.includes(msg.kind) ? msg.kind : 'customize_rule';
  const missingTools = Array.isArray(msg.missingTools) && msg.missingTools.length
    ? msg.missingTools : (kind === 'install_cli' ? detectMissingCliTools(ctx) : []);
  const installOpts = kind === 'install_cli'
    ? { ideName: ctx.vscode.env?.appName || 'Antigravity IDE', appVersion: ctx.version, existingAccounts: snapshot ? classifyWorkspaceState({ snapshot, quota }).visibleRows.length : 0 } : {};
  const prompt = buildAgentPrompt(kind, { locale, platform: ctx.platformName, missingTools, diagnostics: kind === 'diagnose' ? buildDiag() : '', ...installOpts });
  await ctx.vscode.env?.clipboard?.writeText(prompt);
  const customMsg = t('settings.customizeRuleCopied');
  const notice = kind === 'install_cli' ? t('settings.installCliCopied')
    : (kind === 'customize_rule' ? (customMsg !== 'settings.customizeRuleCopied' ? customMsg : t('settings.installCliCopied')) : t('toast.copied'));
  postNotice(panel, msg.callId, 'copyAgentPrompt', true, notice);
}

async function handleLocaleOrAlias(ctx, msg, panel) {
  if (msg.type === 'setLocale') {
    const pref = LOCALE_PREFERENCES.includes(msg.preference) ? msg.preference : 'auto';
    await ctx.context.globalState?.update(LOCALE_KEY, pref);
    const info = getLocaleInfo(ctx);
    ctx.failover = createFailoverTracker({ locale: info.locale });
    ctx.onLocaleChanged?.();
    return void panel.postMessage({ type: 'locale', preference: info.preference, locale: info.locale, shortcut: info.shortcut });
  }
  const { t } = getLocaleInfo(ctx);
  try {
    ctx.aliases = await setAlias(ctx.paths.aliasesFile, ctx.paths.aliasesLock, msg.id, msg.alias ?? null, { platform: ctx.platformName });
    ctx.onLocaleChanged?.();
    void panel.postMessage({ type: 'aliases', aliases: ctx.aliases });
    postNotice(panel, msg.callId, 'setAlias', true, t('toast.saved'));
  } catch { postNotice(panel, msg.callId, 'setAlias', false, t('error.unknown')); }
}

async function handlePingAndLogin(ctx, msg, panel) {
  if (msg.type === 'openSupportUrl') {
    const ok = Boolean(ctx.vscode.env?.openExternal && ctx.vscode.Uri?.parse)
      && (await Promise.resolve().then(() => ctx.vscode.env.openExternal(ctx.vscode.Uri.parse(KOFI_SUPPORT_URL))).catch(() => false)) !== false;
    return postNotice(panel, msg.callId, 'openSupportUrl', ok, '');
  }
  const info = getLocaleInfo(ctx);
  if (msg.type === 'pingWorkers') {
    const { snapshot, quota } = ctx.getState();
    const rows = snapshot ? classifyWorkspaceState({ snapshot, quota }).visibleRows : [];
    const rowById = new Map(rows.map(r => [r.id, r]));
    const rawResults = await pingEnabledWorkers({
      rows, locale: info.locale, getApiKey: row => readSecretForRow(row, ctx), pingNativeWorker: row => pingNativeRow(row, quota?.accounts, info.t),
    });
    const results = rawResults.map(item => ({
      ...item, name: resolveDisplayName(item.id, rowById.get(item.id)?.name ?? item.id, ctx.aliases), reason: item.ok ? null : (item.reason || item.message || null),
    }));
    return void panel.postMessage({ type: 'pingResults', callId: msg.callId, results });
  }
  const url = typeof msg.url === 'string' ? msg.url.trim() : '';
  if (/^https:\/\//i.test(url) && ctx.vscode.env?.openExternal && ctx.vscode.Uri?.parse) {
    await ctx.vscode.env.openExternal(ctx.vscode.Uri.parse(url));
    void panel.postMessage({ type: 'loginActionResult', message: info.t('login.waiting') });
  }
}

async function handleToolsAndPurge(ctx, msg, panel) {
  if (msg.type === 'dismissToolsBanner') {
    const missingTools = detectMissingCliTools(ctx);
    await ctx.context.globalState?.update?.(DISMISSED_TOOLS_KEY, missingTools.slice().sort().join(','));
    return void panel.postMessage({ type: 'missingTools', missingTools, dismissed: true });
  }
  const { t } = getLocaleInfo(ctx);
  const purgeOpts = { home: ctx.paths.home, configDir: ctx.paths.cfgDir, isWindows: ctx.isWindows };
  const fail = reason => void panel.postMessage({ type: 'profilePurged', callId: msg.callId, ok: false, id: msg.id, reason, message: t('accounts.purgeFailed') });
  const check = await validatePurgeTarget(msg.id, purgeOpts);
  if (!check.ok) return fail(check.reason);
  const snap = ctx.getState?.()?.snapshot;
  const restored = snap?.revision && Array.isArray(snap.hidden) && snap.hidden.includes(msg.id) && typeof ctx.restoreCardAction === 'function'
    ? await Promise.resolve().then(() => ctx.restoreCardAction(snap.revision, msg.id)).catch(() => null) : null;
  const res = await purgeNativeProfile(msg.id, purgeOpts);
  if (!res.ok) return fail(res.reason);
  const row = (ctx.getState?.()?.snapshot?.rows || []).find(r => r.id === msg.id) ?? restored?.rows?.find(r => r.id === msg.id);
  const displayName = resolveDisplayName(msg.id, row?.name ?? msg.id, ctx.aliases);
  const nextAliases = await setAlias(ctx.paths.aliasesFile, ctx.paths.aliasesLock, msg.id, null, { platform: ctx.platformName }).catch(() => null);
  if (nextAliases) ctx.aliases = nextAliases;
  else if (Object.hasOwn(ctx.aliases, msg.id)) { const { [msg.id]: _drop, ...rest } = ctx.aliases; ctx.aliases = rest; }
  ctx.onLocaleChanged?.();
  void panel.postMessage({ type: 'aliases', aliases: ctx.aliases });
  void panel.postMessage({ type: 'profilePurged', callId: msg.callId, ok: true, id: msg.id, mode: res.mode, message: t('accounts.purgeDone', { name: displayName }) });
  await Promise.resolve(ctx.onNativeCliClosed?.({ hasAuth: true, panel })).catch(() => {});
}

const MESSAGE_DISPATCH = new Map([
  ['setLocale', handleLocaleOrAlias], ['setAlias', handleLocaleOrAlias],
  ['probeApiModels', handleProbeApi], ['saveApiWithSecret', handleSaveApi],
  ['pingWorkers', handlePingAndLogin], ['openExternalLogin', handlePingAndLogin], ['openSupportUrl', handlePingAndLogin],
  ['copyDiagnostics', handleClipboardAction], ['copyAgentPrompt', handleClipboardAction],
  ['cleanupRule', handleRuleAction], ['resetRule', handleRuleAction],
  ['dismissReadyBanner', ctx => dismissReadyBannerLifecycle(ctx)],
  ['dismissToolsBanner', handleToolsAndPurge], ['purgeNativeProfile', handleToolsAndPurge],
]);

const refreshAliasesState = async ctx => (ctx.aliases = await readAliases(ctx.paths.aliasesFile, { platform: ctx.platformName }).catch(() => ({})));

async function pushReadyMetadata(ctx, panel) {
  const info = getLocaleInfo(ctx);
  await refreshAliasesState(ctx);
  const missingTools = detectMissingCliTools(ctx);
  const sig = missingTools.slice().sort().join(',');
  const dismissed = Boolean(sig && ctx.context.globalState?.get(DISMISSED_TOOLS_KEY) === sig);
  void panel.postMessage({ type: 'locale', preference: info.preference, locale: info.locale, shortcut: info.shortcut });
  void panel.postMessage({ type: 'aliases', aliases: ctx.aliases });
  void panel.postMessage({ type: 'phase2State', ...ctx.phase2.getPhase2State() });
  void panel.postMessage({ type: 'missingTools', missingTools, dismissed });
}

function observeFailoverState(ctx, opts) {
  const evt = ctx.failover.observe({ ...opts, aliases: ctx.aliases });
  if (evt?.notified && evt.message) void ctx.vscode.window?.showInformationMessage?.(evt.message);
  return evt;
}

function formatHostStatus(ctx, opts = {}) {
  const state = ctx.getState?.() ?? {};
  const snapshot = Object.hasOwn(opts, 'snapshot') ? opts.snapshot : state.snapshot;
  const quota = Object.hasOwn(opts, 'quota') ? opts.quota : state.quota;
  const accounts = Object.hasOwn(opts, 'accounts') ? opts.accounts : quota?.accounts;
  const had = Boolean(ctx.context.globalState?.get(HAD_ACCOUNTS_KEY));
  const ws = snapshot ? classifyWorkspaceState({ snapshot, quota, hadConfiguredAccounts: had }) : null;
  const hidden = new Set(Array.isArray(snapshot?.hidden) ? snapshot.hidden : []);
  const hasExtraCli = Array.isArray(accounts) && accounts.some(a => NATIVE_CLI_ID_RE.test(String(a?.id ?? '')) && !hidden.has(a.id));
  return formatStatusBar({
    ...opts, accounts, snapshot, quota, aliases: ctx.aliases,
    locale: getLocaleInfo(ctx).locale, isWindows: ctx.isWindows,
    isFirstRun: opts.isFirstRun ?? Boolean(ws?.isFirstRun && !hasExtraCli),
    orchestratorOn: opts.orchestratorOn ?? (ctx.ruleState === 'enabled'),
  });
}

function dispatchExtendedMessage(ctx, msg, panel) {
  const handler = MESSAGE_DISPATCH.get(msg?.type);
  return handler ? handler(ctx, msg, panel).then(() => true) : delegatePhase2Lifecycle(ctx, msg, panel);
}

export function createExtendedHost(deps) {
  const isWindows = Boolean(deps.platform?.isWindows);
  const platformName = typeof deps.platform?.platform === 'string' ? deps.platform.platform : (isWindows ? 'win32' : process.platform);
  const secretStore = typeof deps.context.secrets?.store === 'function' ? createSecretStore(deps.context.secrets) : null;
  const paths = resolveHostPaths(deps.platform, deps.context.extensionPath);
  const openRouter = createOpenRouterTracker(secretStore, { cfgDir: paths.cfgDir, isWindows });
  const ctx = {
    ...deps, version: deps.version || '1.2.0', isWindows, platformName, secretStore, paths,
    aliases: {}, bundledRuleHash: null, failover: null, ruleState: null, phase2: null,
  };
  ctx.failover = createFailoverTracker({ locale: getLocaleInfo(ctx).locale });
  ctx.phase2 = initPhase2Lifecycle(ctx, getLocaleInfo);
  return {
    getLocaleInfo: () => getLocaleInfo(ctx),
    getAliases: () => ctx.aliases,
    refreshAliases: () => refreshAliasesState(ctx),
    resolveCredentialStates: (snapshot, balancesById) => resolveCredentialStates(snapshot, balancesById, ctx),
    removeSecretForRow: row => removeSecretForRow(row, ctx),
    readOpenRouterBalances: (snapshot, visible) => openRouter.readBalances(snapshot, visible),
    clearOpenRouterCache: () => openRouter.clearCache(),
    setRuleState: rule => { if (rule?.state) ctx.ruleState = rule.state; },
    formatStatus: opts => formatHostStatus(ctx, opts),
    observeFailover: opts => observeFailoverState(ctx, opts),
    evaluateAlerts: () => evaluateAlertsLifecycle(ctx),
    checkReleaseOnStartup: getPanel => ctx.phase2.checkReleaseOnStartup(getPanel),
    listNativeCliProfiles: () => listNativeCliProfilesLifecycle(ctx),
    dispose: () => ctx.phase2.dispose(),
    checkDuplicateCodex: dir => checkDuplicateCodexLifecycle(ctx, dir, getLocaleInfo),
    runAutoInstall: () => runAutoInstallLifecycle(ctx, getLocaleInfo),
    reconcileOrch: panel => reconcileOrchestratorLifecycle(ctx, panel),
    recordManualRuleToggle: enabled => recordManualToggleLifecycle(ctx, enabled),
    pushReadyMeta: panel => pushReadyMetadata(ctx, panel),
    handleMessage: (msg, panel) => dispatchExtendedMessage(ctx, msg, panel),
  };
}
