export const CORE_VERSION_KEY = 'quota-panel.coreVersion';
export const WELCOME_SHOWN_KEY = 'quota-panel.welcomeShown';

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_-]{1,40}$/i;
const CONFLICT_REASONS = new Set(['conflict', 'CONFLICT']);
const BUSY_REASONS = new Set(['busy', 'BUSY']);
const CANCELLED_REASONS = new Set(['cancelled', 'CANCELLED']);
const FAILED_STATES = new Set(['damaged', 'unsupported']);

function validateConfig({ installer, stateStore, extensionVersion, now, deployPlaybook }) {
  if (typeof installer?.bridgeStatus !== 'function' || typeof installer?.installBridge !== 'function') {
    throw new TypeError('installer must expose bridgeStatus and installBridge functions');
  }
  if (typeof stateStore?.get !== 'function' || typeof stateStore?.update !== 'function') {
    throw new TypeError('stateStore must expose get and update functions');
  }
  if (typeof extensionVersion !== 'string' || extensionVersion.trim().length === 0) {
    throw new TypeError('extensionVersion must be a non-empty string');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (deployPlaybook !== undefined && typeof deployPlaybook !== 'function') {
    throw new TypeError('deployPlaybook must be a function');
  }
}

function safeNow(now) {
  try {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
  } catch {
    return Date.now();
  }
}

const elapsedMs = (now, startedAt) => Math.max(0, safeNow(now) - startedAt);

function safeErrorReason(error) {
  const code = error?.code;
  return typeof code === 'string' && SAFE_ERROR_CODE_RE.test(code) ? code : 'unexpected-error';
}

const makeOutcome = (action, status, reason, durationMs, extra = {}) => ({
  action, status, reason, reloadRecommended: false, showWelcomeToast: false, durationMs, ...extra,
});

async function evaluatePrecheck(ctx, status, options, startedAt) {
  const { stateStore, extensionVersion, now } = ctx;
  if (status?.state === 'conflict') {
    return { done: makeOutcome('conflict', status, status.reason || 'conflict', elapsedMs(now, startedAt)) };
  }
  if (status?.state === 'installing') {
    return { done: makeOutcome('busy', status, status.reason || 'busy', elapsedMs(now, startedAt)) };
  }
  if (status?.state === 'unsupported') {
    return { done: makeOutcome('failed', status, status.reason || 'UNSUPPORTED', elapsedMs(now, startedAt)) };
  }
  const recordedVersion = await stateStore.get(CORE_VERSION_KEY);
  const isHealthy = status?.installed === true && !FAILED_STATES.has(status?.state);
  if (isHealthy && recordedVersion === extensionVersion) {
    let extra = {};
    if (ctx.deployPlaybook) {
      if (!(await isAuthorized(options, extensionVersion, status, false))) {
        return { done: makeOutcome('cancelled', status, 'cancelled', elapsedMs(now, startedAt)) };
      }
      extra = { playbook: await ctx.deployPlaybook({ status, wasUpgrade: false, extensionVersion }) };
    }
    return { done: makeOutcome('up_to_date', status, null, elapsedMs(now, startedAt), extra) };
  }
  const wasUpgrade = isHealthy ||
    (typeof recordedVersion === 'string' && recordedVersion.length > 0 && recordedVersion !== extensionVersion);
  return { done: null, wasUpgrade, recordedVersion };
}

async function isAuthorized({ silent = true, confirm, confirmed }, extensionVersion, status, wasUpgrade) {
  if (silent === true) return true;
  if (typeof confirm === 'function') return (await confirm({ status, wasUpgrade, extensionVersion })) === true;
  return confirmed === true;
}

async function recordSuccess(ctx, finalStatus, result, precheck, startedAt, extra = {}) {
  const { stateStore, extensionVersion, now } = ctx;
  const { wasUpgrade, recordedVersion } = precheck;
  const welcomeShown = Boolean(await stateStore.get(WELCOME_SHOWN_KEY));
  const showWelcomeToast = !welcomeShown;
  await stateStore.update(CORE_VERSION_KEY, extensionVersion);
  if (showWelcomeToast) {
    try {
      await stateStore.update(WELCOME_SHOWN_KEY, true);
    } catch (error) {
      await Promise.resolve()
        .then(() => stateStore.update(CORE_VERSION_KEY, recordedVersion))
        .catch(() => {});
      throw error;
    }
  }
  return {
    action: wasUpgrade ? 'upgraded' : 'installed',
    status: finalStatus,
    summary: result.summary ?? null,
    reason: null,
    reloadRecommended: wasUpgrade,
    showWelcomeToast,
    durationMs: elapsedMs(now, startedAt),
    ...extra,
  };
}

function isInstallSuccess(result) {
  return (
    result?.exitCode === 0 &&
    !result?.reason &&
    result?.status?.installed !== false &&
    result?.status?.state !== 'conflict' &&
    !FAILED_STATES.has(result?.status?.state)
  );
}

function resolveFailedReason(result) {
  if (result?.reason) return result.reason;
  const hasNonZeroExit = typeof result?.exitCode === 'number' && result.exitCode !== 0;
  if (!hasNonZeroExit && FAILED_STATES.has(result?.status?.state)) {
    return result.status.reason || result.status.state;
  }
  if (!hasNonZeroExit && result?.status?.installed === false && result.status.reason) {
    return result.status.reason;
  }
  return 'install-failed';
}

function interpretNonSuccess(finalStatus, result, durationMs) {
  const reason = result?.reason;
  if (CONFLICT_REASONS.has(reason) || result?.status?.state === 'conflict') {
    return makeOutcome('conflict', finalStatus, reason || result?.status?.reason || 'conflict', durationMs);
  }
  if (BUSY_REASONS.has(reason)) return makeOutcome('busy', finalStatus, reason, durationMs);
  if (CANCELLED_REASONS.has(reason)) return makeOutcome('cancelled', finalStatus, reason, durationMs);
  return makeOutcome('failed', finalStatus, resolveFailedReason(result), durationMs, {
    exitCode: result?.exitCode ?? null,
  });
}

async function runEnsureInstalled(ctx, options, startedAt) {
  const { installer, extensionVersion, now } = ctx;
  const status = await installer.bridgeStatus();
  const precheck = await evaluatePrecheck(ctx, status, options, startedAt);
  if (precheck.done) return precheck.done;
  if (!(await isAuthorized(options, extensionVersion, status, precheck.wasUpgrade))) {
    return makeOutcome('cancelled', status, 'cancelled', elapsedMs(now, startedAt));
  }
  const result = await installer.installBridge();
  const finalStatus = result?.status ?? status;
  if (isInstallSuccess(result)) {
    const extra = ctx.deployPlaybook
      ? { playbook: await ctx.deployPlaybook({ status: finalStatus, wasUpgrade: precheck.wasUpgrade, extensionVersion }) }
      : {};
    return recordSuccess(ctx, finalStatus, result, precheck, startedAt, extra);
  }
  return interpretNonSuccess(finalStatus, result, elapsedMs(now, startedAt));
}

export function createAutoInstaller({
  installer, stateStore, extensionVersion, now = () => Date.now(), deployPlaybook,
} = {}) {
  validateConfig({ installer, stateStore, extensionVersion, now, deployPlaybook });
  const ctx = { installer, stateStore, extensionVersion, now, deployPlaybook };
  let inFlight = false;

  async function ensureInstalled(options = {}) {
    if (inFlight) return makeOutcome('busy', null, 'busy', 0);
    inFlight = true;
    const startedAt = safeNow(now);
    try {
      const normalized = options && typeof options === 'object' ? options : {};
      return await runEnsureInstalled(ctx, normalized, startedAt);
    } catch (error) {
      return makeOutcome('failed', null, safeErrorReason(error), elapsedMs(now, startedAt));
    } finally {
      inFlight = false;
    }
  }

  return { ensureInstalled };
}
