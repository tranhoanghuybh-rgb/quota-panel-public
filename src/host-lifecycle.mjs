import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setAlias } from './aliases.mjs';
import { createAutoInstaller } from './auto-install.mjs';
import { checkDuplicateCodexLogin } from './duplicate-guard.mjs';
import { createFailoverTracker } from './failover.mjs';
import { classifyWorkspaceState, hasExistingUserConfig } from './first-run.mjs';
import { createOpenRouterBalanceReader, OPENROUTER_ORIGIN } from './openrouter.mjs';
import { readFallbackKeyFile } from './host-credentials.mjs';
import { createPhase2HostController, LOCALE_KEY } from './host-phase2.mjs';
import { discoverAuthedNativeCliProfiles } from './native-cli-launch.mjs';
import { applyManualToggle, normalizeOrchPrefs, reconcileOrchestratorState } from './orch-state.mjs';
import { generatePoolId } from './providers/catalog.mjs';
import { applyRuleUpgrade, sha256Text } from './rule-upgrade.mjs';
import { cleanupPlaybookSkill, deployPlaybookSkill } from './skill-deploy.mjs';
import { cleanupManagedRule } from './uninstall-cleanup.mjs';

export const ORCH_PREFS_KEY = 'quota-panel.orchPrefs';
export const HAD_ACCOUNTS_KEY = 'quota-panel.hadConfiguredAccounts';
const OPENROUTER_RE = /^https:\/\/openrouter\.ai(?:\/|$)/i;

const isOpenRouterRow = row => row?.provider === 'openrouter' || OPENROUTER_RE.test(String(row?.base_url ?? ''));

export function buildPoolSchema(raw, norm, create, existingIds) {
  const provider = typeof raw?.provider === 'string' && raw.provider.trim() ? raw.provider.trim().toLowerCase() : 'custom';
  const rawId = typeof raw?.id === 'string' ? raw.id.trim() : '';
  const id = (!create && rawId) || rawId || generatePoolId(provider, existingIds);
  const p = Number(raw?.max_parallel ?? raw?.maxParallel ?? 4);
  return {
    version: 1, id, name: String(raw?.name ?? id).trim() || id, engine: 'openai-compatible', provider,
    model: typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    base_url: norm.baseUrl, key_env: null,
    max_parallel: Number.isInteger(p) && p >= 1 && p <= 64 ? p : 4, enabled: raw?.enabled !== false,
  };
}

export function pingNativeRow(row, accounts, t) {
  const target = String(row.id || '').toLowerCase();
  const hit = (accounts || []).find(a => String(a?.id ?? a?.engine ?? '').toLowerCase() === target);
  if (!hit) {
    return {
      ok: false, latencyMs: 1, status: 'error', errorCode: 'AUTH',
      message: typeof t === 'function' ? t('accounts.statusNeedsLogin') : 'Not connected',
    };
  }
  const st = String(hit.status || '').toUpperCase();
  if (st === 'READY' || st === 'BUSY') return { ok: true, latencyMs: 1, status: 'ok', message: 'PONG' };
  if (st === 'COOLDOWN') {
    return {
      ok: false, latencyMs: 1, status: 'resting', errorCode: 'RATE_LIMIT',
      message: typeof t === 'function' ? t('error.429') : 'Resting',
    };
  }
  const fallback = st === 'LOGIN_REQUIRED' || st === 'UNAUTHORIZED'
    ? (typeof t === 'function' ? t('accounts.statusNeedsLogin') : 'Sign-in needed')
    : (typeof t === 'function' ? t('accounts.statusError') : (st || 'Unavailable'));
  return { ok: false, latencyMs: 1, status: 'error', errorCode: 'AUTH', message: fallback };
}

export function resolveHostPaths(platform, extensionPath) {
  const isWin = Boolean(platform?.isWindows);
  const home = typeof platform?.homeDir === 'function' ? platform.homeDir() : homedir();
  const cfgDir = typeof platform?.configDir === 'function' ? platform.configDir() : join(home, '.config', 'agent-bridge');
  const activeRule = typeof platform?.ruleActivePath === 'function'
    ? platform.ruleActivePath()
    : join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md');
  const disabledRule = typeof platform?.ruleDisabledPath === 'function'
    ? platform.ruleDisabledPath()
    : join(cfgDir, 'rule.disabled.md');
  const res = join(extensionPath, 'resources', 'worker-orchestrator');
  return {
    home, cfgDir, activeRule, disabledRule,
    aliasesFile: join(cfgDir, 'aliases.json'),
    aliasesLock: join(cfgDir, '.aliases.lock'),
    ruleReceipt: join(cfgDir, 'rule-receipt.json'),
    ruleLock: join(cfgDir, '.rule.lock'),
    skillTarget: join(home, '.gemini', 'config', 'skills', 'worker-orchestrator-playbook', 'SKILL.md'),
    skillReceipt: join(cfgDir, 'skill-receipt.json'),
    skillLock: join(cfgDir, '.skill.lock'),
    legacySkillDir: join(home, '.gemini', 'config', 'skills', 'worker-orchestrator'),
    bundledRule: join(res, isWin ? 'windows' : 'rule', 'worker-orchestrator.md'),
    bundledSkill: join(res, isWin ? 'windows' : join('skill', 'worker-orchestrator-playbook'), 'SKILL.md'),
  };
}

export async function readBundledRuleText(ctx) {
  const text = await readFile(ctx.paths.bundledRule, 'utf8').catch(() => null);
  if (typeof text === 'string') ctx.bundledRuleHash = sha256Text(text);
  return text;
}

export async function deployBundledRuleAndSkill(ctx) {
  const bundledRule = await readBundledRuleText(ctx);
  if (ctx.isWindows) return;
  if (bundledRule) {
    await applyRuleUpgrade({
      activePath: ctx.paths.activeRule, disabledPath: ctx.paths.disabledRule,
      receiptPath: ctx.paths.ruleReceipt, lockPath: ctx.paths.ruleLock,
      bundledText: bundledRule, installAs: 'disabled',
    }).catch(() => null);
  }
  const bundledSkill = await readFile(ctx.paths.bundledSkill, 'utf8').catch(() => null);
  if (bundledSkill) {
    await deployPlaybookSkill({
      bundledText: bundledSkill, targetPath: ctx.paths.skillTarget,
      receiptPath: ctx.paths.skillReceipt, lockPath: ctx.paths.skillLock,
      legacySkillDir: ctx.paths.legacySkillDir, legacyBackupParent: ctx.paths.cfgDir,
    }).catch(() => null);
  }
}

export async function runAutoInstallLifecycle(ctx, getLocaleInfo) {
  const installer = ctx.autoInstaller ?? ctx.installer;
  if (!ctx.context.globalState || !installer) return null;
  const auto = createAutoInstaller({
    installer, stateStore: ctx.context.globalState, extensionVersion: ctx.version,
    deployPlaybook: () => deployBundledRuleAndSkill(ctx),
  });
  const outcome = await auto.ensureInstalled({ silent: true });
  await Promise.resolve(ctx.onAutoInstallComplete?.(outcome)).catch(() => {});
  if (outcome.showWelcomeToast) {
    const { t } = getLocaleInfo(ctx);
    const openNow = t('banner.openNow');
    void Promise.resolve(ctx.vscode.window?.showInformationMessage?.(t('banner.installed'), openNow))
      .then(choice => { if (choice === openNow) void ctx.vscode.commands?.executeCommand?.('quota-panel.accounts.focus'); });
  }
  return outcome;
}

export async function reconcileOrchestratorLifecycle(ctx, panel) {
  const store = ctx.context.globalState;
  if (!store) return null;
  const { snapshot, quota } = ctx.getState();
  const had = Boolean(store.get(HAD_ACCOUNTS_KEY));
  if (!had && hasExistingUserConfig({ snapshot, quota })) await store.update(HAD_ACCOUNTS_KEY, true);
  const ws = classifyWorkspaceState({ snapshot, quota, hadConfiguredAccounts: had });
  const rule = await ctx.readRuleAction().catch(() => null);
  if (!rule || (rule.state !== 'enabled' && rule.state !== 'disabled')) return null;
  ctx.ruleState = rule.state;
  const prefs = normalizeOrchPrefs(store.get(ORCH_PREFS_KEY));
  const res = reconcileOrchestratorState({
    enabledExternalCount: ws.enabledExternalCount,
    ruleState: rule.state,
    prefs,
  });
  let updatedRule = null;
  if (res.action === 'enable' || res.action === 'disable') {
    updatedRule = await ctx.setRuleEnabledAction(rule.revision, res.action === 'enable').catch(() => null);
    if (!updatedRule) return null;
    ctx.ruleState = updatedRule.state;
    ctx.onRuleChanged?.(updatedRule);
    void panel?.postMessage({ type: 'ruleUpdated', rule: updatedRule });
  }
  await store.update(ORCH_PREFS_KEY, res.nextPrefs);
  if (res.showReadyBanner) void panel?.postMessage({ type: 'readyBanner', show: true });
  return { action: res.action, rule: updatedRule ?? rule, showReadyBanner: res.showReadyBanner };
}

export async function recordManualToggleLifecycle(ctx, enabled) {
  const store = ctx.context.globalState;
  if (!store) return;
  const prefs = normalizeOrchPrefs(store.get(ORCH_PREFS_KEY));
  await store.update(ORCH_PREFS_KEY, applyManualToggle(prefs, Boolean(enabled)));
}

export async function dismissReadyBannerLifecycle(ctx) {
  const store = ctx.context.globalState;
  if (!store) return;
  const prefs = normalizeOrchPrefs(store.get(ORCH_PREFS_KEY));
  await store.update(ORCH_PREFS_KEY, { ...prefs, readyBannerShown: true });
}

export async function checkDuplicateCodexLifecycle(ctx, candidateDir, getLocaleInfo) {
  if (!candidateDir) return { duplicate: false };
  const existingProfiles = typeof ctx.platform?.codexProfiles === 'function' ? ctx.platform.codexProfiles() : [];
  const check = await checkDuplicateCodexLogin({ candidateDir, existingProfiles });
  if (check.duplicate && check.shouldRemoveCandidate) {
    await rm(candidateDir, { recursive: true, force: true }).catch(() => {});
    const { t, shortcut } = getLocaleInfo(ctx);
    void ctx.vscode.window?.showWarningMessage?.(
      t('login.duplicateWarn', {
        account: check.maskedEmail || 'Codex',
        existing: check.matchedId || 'codex1',
        shortcut,
      }),
    );
  }
  return check;
}

export function createOpenRouterTracker(secretStore, { cfgDir = null, isWindows = false } = {}) {
  const reader = createOpenRouterBalanceReader({
    getSecret: async id => {
      const fromStore = secretStore ? await secretStore.get(id, OPENROUTER_ORIGIN).catch(() => null) : null;
      if (fromStore) return fromStore;
      return !isWindows && cfgDir ? readFallbackKeyFile(cfgDir, id, OPENROUTER_ORIGIN) : null;
    },
  });
  return {
    async readBalances(snapshot, visible) {
      if (!snapshot?.revision || !Array.isArray(snapshot.rows)) return {};
      const out = {};
      for (const row of snapshot.rows.filter(isOpenRouterRow)) {
        const bal = await reader.readAccountBalance(row.id, snapshot.revision, {
          enabled: row.enabled !== false,
          visible,
        }).catch(() => null);
        if (bal) out[row.id] = bal;
      }
      return out;
    },
    clearCache: () => reader.clearBalanceCache(),
  };
}

export async function cleanupManagedRuleAndSkill(ctx) {
  await readBundledRuleText(ctx);
  await cleanupManagedRule({
    activePath: ctx.paths.activeRule, disabledPath: ctx.paths.disabledRule,
    receiptPath: ctx.paths.ruleReceipt, lockPath: ctx.paths.ruleLock,
    knownManagedHashes: ctx.bundledRuleHash ? [ctx.bundledRuleHash] : [],
  });
  await cleanupPlaybookSkill({
    targetPath: ctx.paths.skillTarget, receiptPath: ctx.paths.skillReceipt, lockPath: ctx.paths.skillLock,
  }).catch(() => null);
}

export function listNativeCliProfilesLifecycle(ctx) {
  if (typeof ctx.platform?.homeDir !== 'function') return { claudeProfiles: [], geminiProfiles: [] };
  return discoverAuthedNativeCliProfiles({ home: ctx.platform.homeDir(), platform: ctx.platformName });
}

export function initPhase2Lifecycle(ctx, getLocaleInfo) {
  return createPhase2HostController({
    vscode: ctx.vscode, context: ctx.context, platform: ctx.platform, fetchImpl: ctx.fetchImpl, now: ctx.now,
    getSnapshot: () => ctx.getState?.()?.snapshot,
    getAliases: () => ctx.aliases,
    getLocale: () => getLocaleInfo(ctx).locale,
    getLocalePreference: () => getLocaleInfo(ctx).preference,
    getCurrentVersion: () => ctx.version,
    onNativeCliClosed: opts => ctx.onNativeCliClosed?.(opts),
    savePoolAction: async (rev, pool, opts) => {
      const next = await ctx.savePoolAction?.(rev, pool, opts);
      if (next) ctx.pendingRestoredSnapshot = next;
      return next;
    },
    savePriorityAction: async (rev, order) => {
      const next = await ctx.savePriorityAction?.(rev, order);
      if (next) ctx.pendingRestoredSnapshot = next;
      return next;
    },
    setAliasAction: async (cardId, next) => {
      ctx.aliases = await setAlias(ctx.paths.aliasesFile, ctx.paths.aliasesLock, cardId, next, { platform: ctx.platformName });
      ctx.pendingAliasesChanged = true;
    },
    setLocaleAction: async pref => {
      await ctx.context.globalState?.update?.(LOCALE_KEY, pref);
      const info = getLocaleInfo(ctx);
      ctx.failover = createFailoverTracker({ locale: info.locale });
      ctx.pendingLocaleInfo = info;
    },
  });
}

export async function delegatePhase2Lifecycle(ctx, msg, panel) {
  ctx.pendingRestoredSnapshot = null;
  ctx.pendingAliasesChanged = false;
  ctx.pendingLocaleInfo = null;
  const handled = await ctx.phase2.handlePhase2Message(msg, panel);
  if (!handled) return false;
  if (ctx.pendingLocaleInfo) {
    const info = ctx.pendingLocaleInfo;
    ctx.onLocaleChanged?.();
    void panel.postMessage({ type: 'locale', preference: info.preference, locale: info.locale, shortcut: info.shortcut });
  }
  if (ctx.pendingAliasesChanged) {
    ctx.onLocaleChanged?.();
    void panel.postMessage({ type: 'aliases', aliases: ctx.aliases });
  }
  if (ctx.pendingRestoredSnapshot) {
    await ctx.onSnapshotUpdated?.(ctx.pendingRestoredSnapshot);
    await reconcileOrchestratorLifecycle(ctx, panel);
  }
  return true;
}

export function evaluateAlertsLifecycle(ctx) {
  const { snapshot, quota } = ctx.getState?.() ?? {};
  return ctx.phase2.evaluateAlertsAndNotify({
    rows: snapshot?.rows ?? [], accounts: quota?.accounts ?? [], balancesById: quota?.balancesById ?? {},
    aliases: ctx.aliases, credentialStates: quota?.credentialStates ?? {}, clineUsage: quota?.cline?.usage ?? null,
  });
}
