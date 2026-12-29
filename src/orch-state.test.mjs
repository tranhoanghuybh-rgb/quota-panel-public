import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyManualToggle,
  DEFAULT_ORCH_PREFS,
  normalizeOrchPrefs,
  reconcileOrchestratorState,
} from './orch-state.mjs';

test('fresh 0 accounts stays OFF without triggering banner', () => {
  assert.equal(Object.isFrozen(DEFAULT_ORCH_PREFS), true);
  const res = reconcileOrchestratorState({
    enabledExternalCount: 0,
    ruleState: 'disabled',
    prefs: DEFAULT_ORCH_PREFS,
  });
  assert.equal(res.action, 'none');
  assert.equal(res.showReadyBanner, false);
  assert.deepEqual(res.nextPrefs, {
    manualOverride: null,
    lastEnabledExternalCount: 0,
    readyBannerShown: false,
  });
});

test('0->1 auto-enables with 1-time ready banner, and 1->2 does not re-trigger banner', () => {
  const step1 = reconcileOrchestratorState({
    enabledExternalCount: 1,
    ruleState: 'disabled',
    prefs: DEFAULT_ORCH_PREFS,
  });
  assert.equal(step1.action, 'enable');
  assert.equal(step1.showReadyBanner, true);
  assert.deepEqual(step1.nextPrefs, {
    manualOverride: null,
    lastEnabledExternalCount: 1,
    readyBannerShown: true,
  });

  const step2 = reconcileOrchestratorState({
    enabledExternalCount: 2,
    ruleState: 'enabled',
    prefs: step1.nextPrefs,
  });
  assert.equal(step2.action, 'none');
  assert.equal(step2.showReadyBanner, false);
  assert.deepEqual(step2.nextPrefs, {
    manualOverride: null,
    lastEnabledExternalCount: 2,
    readyBannerShown: true,
  });
});

test('manual OFF stays OFF even when adding another account', () => {
  const afterFirst = reconcileOrchestratorState({
    enabledExternalCount: 1,
    ruleState: 'disabled',
    prefs: DEFAULT_ORCH_PREFS,
  }).nextPrefs;

  const toggledOff = applyManualToggle(afterFirst, false);
  assert.equal(toggledOff.manualOverride, 'off');

  const afterSecond = reconcileOrchestratorState({
    enabledExternalCount: 2,
    ruleState: 'disabled',
    prefs: toggledOff,
  });
  assert.equal(afterSecond.action, 'none');
  assert.equal(afterSecond.showReadyBanner, false);
  assert.equal(afterSecond.nextPrefs.manualOverride, 'off');
  assert.equal(afterSecond.nextPrefs.lastEnabledExternalCount, 2);

  // Also stays OFF on 0->1 when user explicitly forced OFF before adding account 1.
  const preOff = applyManualToggle(DEFAULT_ORCH_PREFS, false);
  const preOffAdd = reconcileOrchestratorState({
    enabledExternalCount: 1,
    ruleState: 'disabled',
    prefs: preOff,
  });
  assert.equal(preOffAdd.action, 'none');
  assert.equal(preOffAdd.showReadyBanner, false);
  assert.equal(preOffAdd.nextPrefs.manualOverride, 'off');
});

test('deleting or disabling last external account (1->0) auto-disables, clears manualOverride, and re-adding auto-enables cleanly', () => {
  const toggledOn = applyManualToggle({
    manualOverride: null,
    lastEnabledExternalCount: 1,
    readyBannerShown: true,
  }, true);
  assert.equal(toggledOn.manualOverride, 'on');

  const droppedToZero = reconcileOrchestratorState({
    enabledExternalCount: 0,
    ruleState: 'enabled',
    prefs: toggledOn,
  });
  assert.equal(droppedToZero.action, 'disable');
  assert.equal(droppedToZero.showReadyBanner, false);
  assert.deepEqual(droppedToZero.nextPrefs, {
    manualOverride: null,
    lastEnabledExternalCount: 0,
    readyBannerShown: true,
  });

  const reAdded = reconcileOrchestratorState({
    enabledExternalCount: 1,
    ruleState: 'disabled',
    prefs: droppedToZero.nextPrefs,
  });
  assert.equal(reAdded.action, 'enable');
  assert.equal(reAdded.showReadyBanner, false);
  assert.deepEqual(reAdded.nextPrefs, {
    manualOverride: null,
    lastEnabledExternalCount: 1,
    readyBannerShown: true,
  });
});

test('1->0 while manually OFF also clears manualOverride so future re-add auto-enables cleanly', () => {
  const manuallyOff = applyManualToggle({
    manualOverride: null,
    lastEnabledExternalCount: 1,
    readyBannerShown: true,
  }, false);

  const droppedToZero = reconcileOrchestratorState({
    enabledExternalCount: 0,
    ruleState: 'disabled',
    prefs: manuallyOff,
  });
  assert.equal(droppedToZero.action, 'none');
  assert.equal(droppedToZero.nextPrefs.manualOverride, null);
  assert.equal(droppedToZero.nextPrefs.lastEnabledExternalCount, 0);

  const reAdded = reconcileOrchestratorState({
    enabledExternalCount: 1,
    ruleState: 'disabled',
    prefs: droppedToZero.nextPrefs,
  });
  assert.equal(reAdded.action, 'enable');
  assert.equal(reAdded.showReadyBanner, false);
});

test('conflict and missing rule states are never mutated blindly', () => {
  for (const ruleState of ['conflict', 'missing', null, undefined]) {
    const onAdd = reconcileOrchestratorState({
      enabledExternalCount: 1,
      ruleState,
      prefs: DEFAULT_ORCH_PREFS,
    });
    assert.equal(onAdd.action, 'none');
    assert.equal(onAdd.showReadyBanner, false);
    assert.deepEqual(onAdd.nextPrefs, {
      manualOverride: null,
      lastEnabledExternalCount: 0,
      readyBannerShown: false,
    });

    const onRemove = reconcileOrchestratorState({
      enabledExternalCount: 0,
      ruleState,
      prefs: { manualOverride: 'on', lastEnabledExternalCount: 2, readyBannerShown: true },
    });
    assert.equal(onRemove.action, 'none');
    assert.equal(onRemove.showReadyBanner, false);
    assert.deepEqual(onRemove.nextPrefs, {
      manualOverride: 'on',
      lastEnabledExternalCount: 2,
      readyBannerShown: true,
    });
  }
});

test('0->1 during async rule install (missing or undefined) auto-enables with banner once ruleState becomes disabled', () => {
  for (const transientState of ['missing', undefined]) {
    const pending = reconcileOrchestratorState({
      enabledExternalCount: 1,
      ruleState: transientState,
      prefs: DEFAULT_ORCH_PREFS,
    });
    assert.equal(pending.action, 'none');
    assert.equal(pending.showReadyBanner, false);
    assert.deepEqual(pending.nextPrefs, {
      manualOverride: null,
      lastEnabledExternalCount: 0,
      readyBannerShown: false,
    });

    const installed = reconcileOrchestratorState({
      enabledExternalCount: 1,
      ruleState: 'disabled',
      prefs: pending.nextPrefs,
    });
    assert.equal(installed.action, 'enable');
    assert.equal(installed.showReadyBanner, true);
    assert.deepEqual(installed.nextPrefs, {
      manualOverride: null,
      lastEnabledExternalCount: 1,
      readyBannerShown: true,
    });
  }
});

test('1->0 during missing or conflict ruleState disables when enabled and clears manualOverride once resolved', () => {
  for (const transientState of ['missing', 'conflict']) {
    const pendingEnabled = reconcileOrchestratorState({
      enabledExternalCount: 0,
      ruleState: transientState,
      prefs: { manualOverride: 'on', lastEnabledExternalCount: 1, readyBannerShown: true },
    });
    assert.equal(pendingEnabled.action, 'none');
    assert.equal(pendingEnabled.showReadyBanner, false);
    assert.deepEqual(pendingEnabled.nextPrefs, {
      manualOverride: 'on',
      lastEnabledExternalCount: 1,
      readyBannerShown: true,
    });

    const resolvedEnabled = reconcileOrchestratorState({
      enabledExternalCount: 0,
      ruleState: 'enabled',
      prefs: pendingEnabled.nextPrefs,
    });
    assert.equal(resolvedEnabled.action, 'disable');
    assert.equal(resolvedEnabled.showReadyBanner, false);
    assert.deepEqual(resolvedEnabled.nextPrefs, {
      manualOverride: null,
      lastEnabledExternalCount: 0,
      readyBannerShown: true,
    });

    const pendingDisabled = reconcileOrchestratorState({
      enabledExternalCount: 0,
      ruleState: transientState,
      prefs: { manualOverride: 'off', lastEnabledExternalCount: 1, readyBannerShown: true },
    });
    assert.equal(pendingDisabled.action, 'none');
    assert.equal(pendingDisabled.showReadyBanner, false);
    assert.deepEqual(pendingDisabled.nextPrefs, {
      manualOverride: 'off',
      lastEnabledExternalCount: 1,
      readyBannerShown: true,
    });

    const resolvedDisabled = reconcileOrchestratorState({
      enabledExternalCount: 0,
      ruleState: 'disabled',
      prefs: pendingDisabled.nextPrefs,
    });
    assert.equal(resolvedDisabled.action, 'none');
    assert.equal(resolvedDisabled.showReadyBanner, false);
    assert.deepEqual(resolvedDisabled.nextPrefs, {
      manualOverride: null,
      lastEnabledExternalCount: 0,
      readyBannerShown: true,
    });
  }
});

test('normalizeOrchPrefs defends against malformed persisted JSON and clones safely', () => {
  for (const invalid of [null, undefined, 'bad', 123, [], { manualOverride: 'auto', lastEnabledExternalCount: -5, readyBannerShown: 'yes' }]) {
    assert.deepEqual(normalizeOrchPrefs(invalid), {
      manualOverride: null,
      lastEnabledExternalCount: 0,
      readyBannerShown: false,
    });
  }

  const valid = { manualOverride: 'off', lastEnabledExternalCount: 3, readyBannerShown: true, extra: 'ignored' };
  const normalized = normalizeOrchPrefs(valid);
  assert.deepEqual(normalized, {
    manualOverride: 'off',
    lastEnabledExternalCount: 3,
    readyBannerShown: true,
  });
  assert.notEqual(normalized, valid);
  assert.equal(Object.hasOwn(normalized, 'extra'), false);

  const nanInput = { manualOverride: 'on', lastEnabledExternalCount: 1.5, readyBannerShown: true };
  assert.deepEqual(normalizeOrchPrefs(nanInput), {
    manualOverride: 'on',
    lastEnabledExternalCount: 0,
    readyBannerShown: true,
  });
});
