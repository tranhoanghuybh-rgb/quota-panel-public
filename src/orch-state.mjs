const VALID_OVERRIDES = new Set(['on', 'off']);

export const DEFAULT_ORCH_PREFS = Object.freeze({
  manualOverride: null,
  lastEnabledExternalCount: 0,
  readyBannerShown: false,
});

function sanitizeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function normalizeOrchPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ORCH_PREFS };
  }
  const manualOverride = VALID_OVERRIDES.has(raw.manualOverride) ? raw.manualOverride : null;
  return {
    manualOverride,
    lastEnabledExternalCount: sanitizeCount(raw.lastEnabledExternalCount),
    readyBannerShown: raw.readyBannerShown === true,
  };
}

export function applyManualToggle(prefs = DEFAULT_ORCH_PREFS, enabled = false) {
  const current = normalizeOrchPrefs(prefs);
  return {
    ...current,
    manualOverride: enabled ? 'on' : 'off',
  };
}

function outcome(action, showReadyBanner, nextPrefs) {
  return { action, showReadyBanner, nextPrefs };
}

export function reconcileOrchestratorState({
  enabledExternalCount = 0,
  ruleState,
  prefs = DEFAULT_ORCH_PREFS,
} = {}) {
  const current = normalizeOrchPrefs(prefs);
  const count = sanitizeCount(enabledExternalCount);
  if (ruleState !== 'enabled' && ruleState !== 'disabled') {
    return outcome('none', false, { ...current });
  }
  if (count === 0) {
    const shouldDisable = ruleState === 'enabled';
    const resetOverride = shouldDisable || current.lastEnabledExternalCount > 0;
    return outcome(shouldDisable ? 'disable' : 'none', false, {
      ...current,
      manualOverride: resetOverride ? null : current.manualOverride,
      lastEnabledExternalCount: 0,
    });
  }
  if (current.lastEnabledExternalCount === 0 && current.manualOverride !== 'off') {
    return outcome(ruleState === 'disabled' ? 'enable' : 'none', !current.readyBannerShown, {
      ...current,
      lastEnabledExternalCount: count,
      readyBannerShown: true,
    });
  }
  return outcome('none', false, { ...current, lastEnabledExternalCount: count });
}
