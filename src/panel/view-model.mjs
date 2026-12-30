import { classifyWorkspaceState } from '../first-run.mjs';
export { createRawRuleController, openDisclaimerDialog, openRenameDialog, openSimpleConfirmDialog } from './dialogs.mjs';

const PLAN_POOLS = new Set(['codex', 'claude', 'gemini', 'gemini-cli']);
const API_ENGINES = new Set(['openai-compatible', 'anthropic']);
const NATIVE_PLAN_ENGINE_RE = /^(?:codex|claude|gemini)(?:[1-9]\d*|-cli)?$/;
const NATIVE_CLI_ID_RE = /^(?:claude|gemini)[1-9]\d*$/;
const STRIP_CTRL_RE = /[\p{Cc}\p{Cf}]/gu;

export function isApiEngineAccount(acc) {
  return API_ENGINES.has(String(acc?.engine || '').toLowerCase());
}

export function isNativePlanAccount(acc) {
  if (isApiEngineAccount(acc)) return false;
  const eng = String(acc?.engine || '').toLowerCase();
  if (eng) return PLAN_POOLS.has(eng) || NATIVE_PLAN_ENGINE_RE.test(eng);
  return acc?.kind === 'plan'
    || acc?.authMode === 'login'
    || PLAN_POOLS.has(String(acc?.pool || '').toLowerCase());
}

export function isNativeManagedAccount(acc) {
  if (isApiEngineAccount(acc)) return false;
  const eng = String(acc?.engine || '').toLowerCase();
  if (eng) return PLAN_POOLS.has(eng) || NATIVE_PLAN_ENGINE_RE.test(eng) || eng === 'cline';
  return PLAN_POOLS.has(String(acc?.pool || '').toLowerCase())
    || acc?.pool === 'cline'
    || acc?.id === 'cline';
}

function resolveDisplayName(cardId, fallbackName, aliases) {
  const raw = aliases && typeof aliases === 'object' && Object.hasOwn(aliases, cardId) ? aliases[cardId] : null;
  const cleaned = typeof raw === 'string' ? raw.replace(STRIP_CTRL_RE, '').replace(/\s+/gu, ' ').trim() : '';
  if (cleaned) return cleaned.slice(0, 48);
  if (typeof fallbackName === 'string' && fallbackName.trim()) return fallbackName.trim();
  return typeof cardId === 'string' ? cardId : '';
}

function findRuntime(row, accounts) {
  const list = accounts || [];
  const target = String(row.id || '').toLowerCase();
  const exact = list.find(a => String(a?.id || '').toLowerCase() === target);
  if (exact) return exact;
  if (isApiEngineAccount(row)) return null;
  return list.find(a => {
    const eng = String(a?.engine || '').toLowerCase();
    return eng === target || (target === 'codex' && String(a?.pool || '').toLowerCase() === 'codex');
  }) ?? null;
}

function resolveQuotaCooldown(runtime, nowSec) {
  if (!Array.isArray(runtime.quota)) return { exhaustedMax: 0, futureMin: 0 };
  const exhausted = [];
  const future = [];
  const isCooldown = String(runtime.status || '').toUpperCase() === 'COOLDOWN';
  for (const w of runtime.quota) {
    if (!Number.isFinite(w?.resetsAt) || w.resetsAt <= nowSec) continue;
    const diff = w.resetsAt - nowSec;
    if (Number.isFinite(w.usedPercent) && w.usedPercent >= 100) exhausted.push(diff);
    else if (isCooldown) future.push(diff);
  }
  return {
    exhaustedMax: exhausted.length ? Math.max(...exhausted) : 0,
    futureMin: future.length ? Math.min(...future) : 0,
  };
}

function resolveCooldownSeconds(runtime) {
  if (!runtime) return 0;
  const nowMs = Date.now();
  const candidates = [];
  if (Number.isFinite(runtime.cooldownUntil) && runtime.cooldownUntil > nowMs) {
    candidates.push(Math.ceil((runtime.cooldownUntil - nowMs) / 1000));
  }
  if (Number.isFinite(runtime.cooldownRemainingSeconds) && runtime.cooldownRemainingSeconds > 0) {
    candidates.push(Math.ceil(runtime.cooldownRemainingSeconds));
  }
  const { exhaustedMax, futureMin } = resolveQuotaCooldown(runtime, Math.floor(nowMs / 1000));
  if (exhaustedMax > 0) return Math.max(exhaustedMax, ...candidates);
  if (futureMin > 0) candidates.push(futureMin);
  return candidates.length ? Math.min(...candidates) : 0;
}

function deriveError(row, runtime, balance, credStates) {
  if (runtime?.error) return runtime.error;
  if (!isNativeManagedAccount(row) && credStates?.[row.id] === false) return { code: 'AUTH' };
  if (balance?.state === 'auth') return { code: 'AUTH' };
  if (balance?.state === 'invalid' && balance?.reason === 'payment') return { code: 'PAYMENT' };
  return null;
}

function deriveDailyCost(quota) {
  if (quota?.dailyCost?.hasUsage) return quota.dailyCost;
  const today = quota?.cline?.usage?.today;
  if (!today) return null;
  const totalTokens = (Number(today.inputTokens) || 0)
    + (Number(today.outputTokens) || 0)
    + (Number(today.cacheReadTokens) || 0)
    + (Number(today.cacheWriteTokens) || 0);
  const totalUsd = Number.isFinite(today.estimatedUsd) ? today.estimatedUsd : 0;
  if (totalTokens <= 0 && totalUsd <= 0) return null;
  return {
    hasUsage: true,
    totalUsd,
    totalTokens,
    pricedEntries: Number.isFinite(today.estimatedUsd) ? 1 : 0,
    unpricedEntries: today.unpriced ? 1 : 0,
  };
}

function enrichRow(row, quota, aliases) {
  const runtime = findRuntime(row, quota?.accounts);
  const balance = quota?.balancesById?.[row.id] ?? null;
  const displayName = resolveDisplayName(row.id, row.name ?? runtime?.name ?? row.id, aliases);
  const cooldownSeconds = resolveCooldownSeconds(runtime);
  const status = runtime?.status ?? row.status ?? (row.enabled === false ? 'PAUSED' : 'READY');
  const error = deriveError(row, runtime, balance, quota?.credentialStates);
  return {
    ...row,
    displayName,
    alias: aliases?.[row.id] ?? null,
    status,
    load: Number(runtime?.load) || 0,
    capacity: Number(runtime?.capacity) || Number(row.max_parallel) || 1,
    quota: runtime?.quota ?? [],
    balance,
    clineUsage: (row.engine === 'cline' || row.id === 'cline') ? (quota?.cline?.usage ?? null) : null,
    hasSavedKey: quota?.credentialStates?.[row.id] === true,
    cooldownSeconds,
    resting: status === 'COOLDOWN' || cooldownSeconds > 0,
    error,
  };
}

function extraNativeCliRows(snapshot, quota, presentIds) {
  const hidden = new Set(Array.isArray(snapshot?.hidden) ? snapshot.hidden : []);
  const rawAccounts = Array.isArray(quota?.accounts) ? quota.accounts : [];
  return rawAccounts
    .filter(acc => NATIVE_CLI_ID_RE.test(String(acc?.id ?? '')) && !presentIds.has(acc.id) && !hidden.has(acc.id))
    .map(acc => {
      const kind = acc.id.startsWith('claude') ? 'claude' : 'gemini';
      return { id: acc.id, name: acc.id, pool: kind, engine: kind, enabled: true, max_parallel: Number(acc.capacity) || 2 };
    });
}

export function buildPanelViewModel({ snapshot, quota, aliases = {} }) {
  const antigravity = quota?.antigravity ?? [];
  const dailyCost = deriveDailyCost(quota);
  if (!snapshot) {
    const rawAccounts = Array.isArray(quota?.accounts) ? quota.accounts : [];
    const accounts = rawAccounts.map(acc => enrichRow({
      id: acc.id || acc.engine || 'account',
      name: acc.name || acc.id || acc.engine || 'Account',
      pool: acc.pool || acc.engine,
      engine: acc.engine,
      enabled: acc.enabled !== false,
      max_parallel: acc.capacity || 1,
    }, quota, aliases));
    return {
      runMode: accounts.length === 0 ? 'first_run_clean' : 'configured',
      accounts,
      enabledCount: accounts.filter(a => a.enabled !== false).length,
      hidden: [],
      antigravity,
      dailyCost,
    };
  }
  const ws = classifyWorkspaceState({ snapshot, quota });
  const presentIds = new Set(ws.visibleRows.map(r => r.id));
  const extraCli = extraNativeCliRows(snapshot, quota, presentIds);
  const combined = [...ws.visibleRows, ...extraCli];
  const order = Array.isArray(snapshot.order) ? snapshot.order : [];
  const rank = new Map(order.map((id, idx) => [id, idx]));
  const ordered = combined.slice().sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  const accounts = ordered.map(row => enrichRow(row, quota, aliases));
  return {
    runMode: extraCli.length > 0 && ws.mode === 'first_run_clean' ? 'configured' : ws.mode,
    accounts,
    enabledCount: accounts.filter(a => a.enabled !== false).length,
    hidden: Array.isArray(snapshot.hidden) ? snapshot.hidden : [],
    antigravity,
    dailyCost,
  };
}

function updateSettingsStatus(ui, msg) {
  ui.settingsStatus = typeof msg === 'string' ? msg : '';
  const live = globalThis.document?.querySelector?.('.qp-settings-status');
  if (live && live.textContent !== ui.settingsStatus) live.textContent = ui.settingsStatus;
}

function openCoffeeModal(coffeeDialog) {
  const status = coffeeDialog?.querySelector?.('#coffee-status') ?? globalThis.document?.querySelector?.('#coffee-status');
  if (status) status.textContent = '';
  coffeeDialog?.showModal?.();
}

export function buildSettingsTabProps({ ui, locale, t, renderAll, openQuickGuide, openDisclaimer, confirmDialogAction, rawRule, coffeeDialog }) {
  const { extra } = ui;
  return {
    state: {
      locale, localePreference: ui.localePreference, pingResults: ui.pingResults, ruleCustomized: ui.ruleCustomized,
      alertThresholds: ui.phase2?.thresholds ?? null, updateState: ui.phase2?.release ?? null,
      statusMessage: ui.settingsStatus ?? '',
    },
    handlers: {
      onStatusChange: msg => updateSettingsStatus(ui, msg),
      onChangeLocale: pref => { ui.settingsStatus = ''; ui.localePreference = pref; renderAll(); extra.setLocale?.(pref); },
      onPing: async () => {
        const results = await extra.pingWorkers?.();
        ui.pingResults = Array.isArray(results) ? results : [];
        return ui.pingResults;
      },
      onSaveThresholds: next => extra.saveAlertThresholds?.(next),
      onExportBackup: () => extra.exportConfigBackup?.(),
      onPickBackupFile: () => ui.extra.pickBackupFile?.(),
      onPreviewRestore: raw => extra.previewConfigRestore?.(raw),
      onApplyRestore: raw => extra.applyConfigRestore?.(raw),
      onCheckUpdate: async () => (await extra.checkReleaseUpdate?.(true))?.release ?? { ok: false },
      onOpenRelease: st => extra.openReleaseUrl?.(st?.releaseUrl),
      onDismissUpdate: ver => extra.dismissReleaseUpdate?.(ver),
      onOpenGuide: openQuickGuide,
      onCustomizeRule: () => extra.copyAgentPrompt?.('customize_rule'),
      onResetRule: () => confirmDialogAction(t, 'settings.resetRuleBtn', 'settings.resetRuleConfirm', () => extra.resetRule?.()),
      onInstallMissingTools: () => extra.copyAgentPrompt?.('install_cli'),
      onCopyDiagnostics: () => extra.copyDiagnostics?.(),
      onOpenSupport: ({ mode } = {}) => { if (mode === 'vietqr') openCoffeeModal(coffeeDialog); },
      onOpenDisclaimer: openDisclaimer,
      onCleanupRule: () => confirmDialogAction(t, 'settings.cleanupBtn', 'settings.cleanupConfirm', () => extra.cleanupRule?.(), true),
      onEditRawRule: () => void rawRule.open(),
    },
  };
}
