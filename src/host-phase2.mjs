import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { createAlertEvaluator, normalizeAlertThresholds } from './alerts.mjs';
import { exportSafeConfig, isWritablePoolEntry, planConfigRestore, validateBackupPayload } from './config-backup.mjs';
import { handleAddNativeCli } from './native-cli-host.mjs';
import { compareSemver, createReleaseChecker, parseSemver, RELEASE_HTML_PREFIX, RELEASE_STATE_KEY } from './release-check.mjs';

export const ALERT_THRESHOLDS_KEY = 'quota-panel.alertThresholds';
export const LOCALE_KEY = 'quota-panel.locale';
const MAX_BACKUP_FILE_BYTES = 512 * 1024;
const VALID_LOCALES = new Set(['auto', 'vi', 'en']);
const payloadOf = msg => (msg?.payload && typeof msg.payload === 'object' ? msg.payload : msg);
const fmtVer = p => (p ? `${p.major}.${p.minor}.${p.patch}` : null);
const post = (panel, data) => void panel?.postMessage?.(data);
const postPhase2 = (ctx, panel, callId) => post(panel, { type: 'phase2State', ...(callId !== undefined ? { callId } : {}), thresholds: ctx.thresholds, release: ctx.release });
const buildPlan = (ctx, data, snap = ctx.getSnapshot?.() ?? {}) => planConfigRestore(data, {
  existingPools: Array.isArray(snap.rows) ? snap.rows : [],
  existingAliases: ctx.getAliases?.() ?? {},
  existingHidden: Array.isArray(snap.hidden) ? snap.hidden : [],
});

export function isAllowedReleaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith(RELEASE_HTML_PREFIX) || rawUrl.length > 2048 || rawUrl.includes('\\') || /[\s\x00-\x1f\x7f-\x9f]|%(?:2e|2f|5c)/i.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && u.origin === 'https://github.com' && !u.username && !u.password && u.href.startsWith(RELEASE_HTML_PREFIX);
  } catch { return false; }
}

function deriveReleaseView(rawState, currentVersion) {
  const state = rawState && typeof rawState === 'object' && typeof rawState.then !== 'function' ? rawState : null;
  const cur = parseSemver(currentVersion);
  const dis = parseSemver(state?.dismissedVersion);
  const last = state?.lastResult && typeof state.lastResult === 'object' ? state.lastResult : null;
  const latest = last?.ok ? parseSemver(last.latestVersion) : null;
  const releaseUrl = last && isAllowedReleaseUrl(last.releaseUrl) ? last.releaseUrl : null;
  const rawUpdate = Boolean(last?.ok && cur && latest && releaseUrl && compareSemver(latest, cur) > 0);
  const dismissed = Boolean(rawUpdate && dis && compareSemver(latest, dis) <= 0);
  return {
    ok: last ? Boolean(last.ok) : true, hasUpdate: dismissed ? false : rawUpdate, rawHasUpdate: rawUpdate,
    currentVersion: fmtVer(cur) ?? String(currentVersion || ''),
    latestVersion: fmtVer(latest), releaseUrl, checkedAt: typeof last?.checkedAt === 'string' ? last.checkedAt : null,
    dismissed, dismissedVersion: fmtVer(dis), throttled: Boolean(last),
  };
}

async function saveThresholds(ctx, raw) {
  const next = normalizeAlertThresholds(raw);
  await ctx.store?.update?.(ALERT_THRESHOLDS_KEY, next);
  ctx.thresholds = ctx.alertEvaluator.setThresholds(next);
}

async function handleExportBackup(ctx, msg, panel) {
  const snap = ctx.getSnapshot?.() ?? {};
  try {
    const exported = exportSafeConfig({
      pools: Array.isArray(snap.rows) ? snap.rows : [], aliases: ctx.getAliases?.() ?? {}, thresholds: ctx.thresholds,
      priority: Array.isArray(snap.order) || Array.isArray(snap.hidden) ? { version: 2, order: snap.order ?? [], hidden: snap.hidden ?? [] } : null,
      locale: ctx.backupLocale(), appVersion: ctx.currentVersion(), now: ctx.now,
    });
    await ctx.vscode?.env?.clipboard?.writeText?.(exported.json);
    if (payloadOf(msg)?.saveToFile !== false && typeof ctx.vscode?.window?.showSaveDialog === 'function') {
      const uri = await ctx.vscode.window.showSaveDialog({ filters: { JSON: ['json'] } });
      if (uri && typeof ctx.vscode?.workspace?.fs?.writeFile === 'function') await ctx.vscode.workspace.fs.writeFile(uri, Buffer.from(exported.json, 'utf8'));
    }
    post(panel, { type: 'backupExported', callId: msg?.callId, ok: true, poolCount: exported.data.pools.length, aliasCount: Object.keys(exported.data.aliases).length, containsSecrets: false });
  } catch { post(panel, { type: 'backupExported', callId: msg?.callId, ok: false, poolCount: 0, aliasCount: 0, containsSecrets: false }); }
}

async function applyPriorityRestore(ctx, priority, current, revision) {
  if (!priority || typeof ctx.savePriorityAction !== 'function') return { current, revision, updated: false };
  const live = new Set((Array.isArray(current?.rows) ? current.rows : []).map(r => r.id).filter(Boolean));
  const curOrder = Array.isArray(current?.order) ? current.order : [];
  const merged = [...new Set([...priority.order, ...curOrder, ...live].filter(id => live.has(id)))];
  if (merged.length === 0) return { current, revision, updated: false };
  const next = (await ctx.savePriorityAction(revision, merged)) ?? current;
  return { current: next, revision: next?.revision ?? revision, updated: true };
}

async function applyRestorePlan(ctx, validated, snapshot) {
  let current = snapshot;
  let revision = current?.revision ?? null;
  const plan = buildPlan(ctx, validated.data, current);
  const applied = {
    poolsAdded: 0, poolsUpdated: 0, poolsSkipped: plan.poolsSkipped.length,
    priorityUpdated: false, aliasesUpdated: 0, thresholdsUpdated: false, localeUpdated: false,
  };
  for (const [list, create] of [[plan.poolsToAdd, true], [plan.poolsToUpdate, false]]) {
    for (const pool of list.filter(isWritablePoolEntry)) {
      current = (await ctx.savePoolAction?.(revision, { ...pool }, { create })) ?? current;
      revision = current?.revision ?? revision;
      applied[create ? 'poolsAdded' : 'poolsUpdated'] += 1;
    }
  }
  const prio = await applyPriorityRestore(ctx, validated.data.priority, current, revision);
  applied.priorityUpdated = prio.updated;
  for (const { cardId, next } of typeof ctx.setAliasAction === 'function' ? plan.aliasesToUpdate : []) {
    await ctx.setAliasAction(cardId, next);
    applied.aliasesUpdated += 1;
  }
  if (validated.data.thresholds) {
    await saveThresholds(ctx, validated.data.thresholds);
    applied.thresholdsUpdated = true;
  }
  const nextLocale = validated.data.locale;
  if (typeof nextLocale === 'string' && VALID_LOCALES.has(nextLocale)) {
    if (typeof ctx.setLocaleAction === 'function') await ctx.setLocaleAction(nextLocale);
    else if (typeof ctx.store?.update === 'function') await ctx.store.update(LOCALE_KEY, nextLocale);
    applied.localeUpdated = true;
    applied.locale = nextLocale;
  }
  return { applied, plan };
}

async function handleApplyRestore(ctx, msg, panel) {
  const validated = validateBackupPayload(payloadOf(msg)?.rawText ?? '');
  if (!validated.ok) {
    return post(panel, {
      type: 'backupApplied', callId: msg?.callId, ok: false, reason: 'validation_failed',
      errors: validated.errors, applied: null, apiPoolsNeedingKey: [], skippedPools: [],
    });
  }
  try {
    const { applied, plan } = await applyRestorePlan(ctx, validated, ctx.getSnapshot?.() ?? {});
    post(panel, {
      type: 'backupApplied', callId: msg?.callId, ok: true, applied,
      apiPoolsNeedingKey: plan.apiPoolsNeedingKey, skippedPools: plan.poolsSkipped,
    });
    if (applied.thresholdsUpdated) postPhase2(ctx, panel);
    if (applied.localeUpdated && typeof ctx.setLocaleAction !== 'function') {
      post(panel, { type: 'locale', preference: applied.locale, locale: applied.locale === 'auto' ? ctx.locale() : applied.locale });
    }
  } catch (error) {
    const message = error?.message || 'Restore failed';
    post(panel, {
      type: 'backupApplied', callId: msg?.callId, ok: false, reason: 'runtime_failed',
      message, errors: [message], applied: null, apiPoolsNeedingKey: [], skippedPools: [],
    });
  }
}

async function handlePickBackupFile(ctx, msg, panel) {
  try {
    const uris = await ctx.vscode?.window?.showOpenDialog?.({ canSelectMany: false, filters: { JSON: ['json'] } });
    if (!Array.isArray(uris) || !uris[0]) {
      return post(panel, { type: 'backupFilePicked', callId: msg?.callId, ok: false, cancelled: true });
    }
    const bytes = await ctx.vscode?.workspace?.fs?.readFile?.(uris[0]);
    if (!bytes || typeof bytes.byteLength !== 'number' || bytes.byteLength > MAX_BACKUP_FILE_BYTES) {
      return post(panel, { type: 'backupFilePicked', callId: msg?.callId, ok: false, reason: 'too_large' });
    }
    const rawText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
    post(panel, { type: 'backupFilePicked', callId: msg?.callId, ok: true, rawText });
  } catch {
    post(panel, { type: 'backupFilePicked', callId: msg?.callId, ok: false, reason: 'read_failed' });
  }
}

async function runReleaseCheck(ctx, { force = false, panel = null, callId } = {}) {
  const res = await ctx.releaseChecker.check({ force: Boolean(force) });
  const cur = parseSemver(res?.currentVersion ?? ctx.currentVersion());
  const latest = res?.ok ? parseSemver(res?.latestVersion) : null;
  const rawHasUpdate = Boolean(res?.ok && cur && latest && isAllowedReleaseUrl(res?.releaseUrl) && compareSemver(latest, cur) > 0);
  ctx.release = { ...res, rawHasUpdate, dismissedVersion: (await ctx.releaseChecker.getState()).dismissedVersion };
  const target = typeof panel === 'function' ? panel() : panel;
  if (target) postPhase2(ctx, target, callId);
  return { ...ctx.release };
}

const MESSAGE_DISPATCH = new Map([
  ['addNativeCliAccount', (ctx, msg, panel) => handleAddNativeCli(ctx, msg, panel, { payloadOf, post })],
  ['exportConfigBackup', handleExportBackup],
  ['pickBackupFile', handlePickBackupFile],
  ['applyConfigRestore', handleApplyRestore],
  ['saveAlertThresholds', async (ctx, msg, panel) => {
    try {
      await saveThresholds(ctx, payloadOf(msg)?.thresholds);
      postPhase2(ctx, panel, msg?.callId);
    } catch {
      post(panel, { type: 'phase2State', callId: msg?.callId, ok: false, thresholds: ctx.thresholds, release: ctx.release });
    }
  }],
  ['previewConfigRestore', (ctx, msg, panel) => {
    const v = validateBackupPayload(payloadOf(msg)?.rawText ?? '');
    post(panel, { type: 'backupPreview', callId: msg?.callId, ok: v.ok, errors: v.errors, preview: v.preview, plan: v.ok ? buildPlan(ctx, v.data) : null });
  }],
  ['checkReleaseUpdate', (ctx, msg, panel) => runReleaseCheck(ctx, { force: payloadOf(msg)?.force, panel, callId: msg?.callId })],
  ['dismissReleaseUpdate', async (ctx, msg, panel) => {
    await ctx.releaseChecker.dismissVersion(payloadOf(msg)?.version);
    ctx.release = deriveReleaseView(await ctx.releaseChecker.getState(), ctx.currentVersion());
    postPhase2(ctx, panel, msg?.callId);
  }],
  ['openReleaseUrl', async (ctx, msg, panel) => {
    const url = payloadOf(msg)?.url;
    const ok = Boolean(isAllowedReleaseUrl(url) && ctx.vscode?.env?.openExternal && ctx.vscode?.Uri?.parse);
    if (ok) await ctx.vscode.env.openExternal(ctx.vscode.Uri.parse(url));
    post(panel, ok ? { type: 'releaseUrlOpened', callId: msg?.callId, ok: true, url } : { type: 'releaseUrlOpened', callId: msg?.callId, ok: false, reason: 'invalid_url' });
  }],
]);

function createPhase2Context(deps) {
  const isWin = Boolean(deps.platform?.isWindows ?? deps.platform?.platform === 'win32');
  const currentVersion = () => String(deps.getCurrentVersion?.() ?? deps.context?.extension?.packageJSON?.version ?? '1.2.0');
  const lang = () => String(deps.getLocale?.() ?? deps.vscode?.env?.language ?? 'en').trim().toLowerCase();
  const locale = () => (lang().startsWith('vi') ? 'vi' : 'en');
  const store = deps.context?.globalState;
  const thresholds = normalizeAlertThresholds(store?.get?.(ALERT_THRESHOLDS_KEY));
  return {
    ...deps, isWin, store, currentVersion, locale, thresholds, filesystem: deps.filesystem ?? fs,
    pendingCliTerminals: new Map(), terminalCloseSub: null,
    platformName: typeof deps.platform?.platform === 'string' ? deps.platform.platform : (isWin ? 'win32' : process.platform),
    backupLocale: () => {
      const pref = String(deps.getLocalePreference?.() ?? '').trim().toLowerCase();
      return VALID_LOCALES.has(pref) ? pref : (lang() === 'auto' ? 'auto' : locale());
    },
    home: () => (typeof deps.platform?.homeDir === 'function' ? deps.platform.homeDir() : homedir()),
    env: () => deps.env ?? deps.platform?.safeEnv?.() ?? process.env,
    alertEvaluator: createAlertEvaluator({ thresholds, locale: locale() }),
    releaseChecker: createReleaseChecker({ currentVersion: currentVersion(), stateStore: store, fetchImpl: deps.fetchImpl, now: deps.now }),
    release: deriveReleaseView(store?.get?.(RELEASE_STATE_KEY), currentVersion()),
  };
}

export function createPhase2HostController(deps = {}) {
  const ctx = createPhase2Context(deps);
  return {
    async handlePhase2Message(message, panel) {
      const handler = MESSAGE_DISPATCH.get(message?.type);
      if (!handler) return false;
      await handler(ctx, message, panel);
      return true;
    },
    evaluateAlertsAndNotify(input = {}) {
      ctx.alertEvaluator.setLocale(ctx.locale());
      const alerts = ctx.alertEvaluator.evaluate({
        rows: input.rows ?? ctx.getSnapshot?.()?.rows ?? [], accounts: input.accounts ?? [], balancesById: input.balancesById ?? {},
        aliases: input.aliases ?? ctx.getAliases?.() ?? {}, credentialStates: input.credentialStates ?? {}, clineUsage: input.clineUsage ?? null,
      });
      for (const alert of alerts) if (alert?.message) void ctx.vscode?.window?.showWarningMessage?.(alert.message);
      return alerts;
    },
    checkReleaseOnStartup(panel = null) {
      if (!ctx.store && typeof deps.fetchImpl !== 'function') return Promise.resolve({ ...ctx.release });
      return runReleaseCheck(ctx, { force: false, panel }).catch(() => ({ ...ctx.release }));
    },
    getPhase2State: () => ({ thresholds: ctx.thresholds, release: { ...ctx.release } }),
    dispose() {
      ctx.terminalCloseSub?.dispose?.();
      ctx.terminalCloseSub = null;
      ctx.pendingCliTerminals.clear();
    },
  };
}
