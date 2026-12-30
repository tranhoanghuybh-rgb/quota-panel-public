import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyWorkspaceState,
  hasExistingUserConfig,
  isPhantomDefaultRow,
} from './first-run.mjs';

const VALID_REVISION = 'a'.repeat(64);

function makeSnapshot(rows, extra = {}) {
  return {
    version: 1,
    revision: VALID_REVISION,
    order: rows.map(row => row.id),
    rows,
    hidden: [],
    diagnostics: [],
    canWrite: true,
    ...extra,
  };
}

const PHANTOM_CLINE = {
  id: 'cline',
  pool: 'cline',
  runtimeId: 'cline',
  name: 'Cline',
  engine: 'cline',
  metricKind: 'cline',
  enabled: true,
};

const PHANTOM_DEEPSEEK = {
  id: 'deepseek-official',
  pool: 'deepseek-official',
  runtimeId: 'deepseek-official',
  name: 'DeepSeek Official',
  engine: 'openai-compatible',
  provider: 'deepseek',
  metricKind: 'deepseekBalance',
  enabled: true,
};

const PHANTOM_CODEX = {
  id: 'codex',
  pool: 'codex',
  runtimeId: 'codex',
  name: 'Codex',
  engine: 'codex',
  metricKind: 'codex',
  enabled: true,
};

test('clean fresh slate hides phantom defaults and classifies as first_run_clean', () => {
  const snapshot = makeSnapshot([PHANTOM_CODEX, PHANTOM_CLINE, PHANTOM_DEEPSEEK]);
  const quota = {
    accounts: [
      { id: 'cline', engine: 'cline', pool: 'cline', status: 'UNAVAILABLE', quota: [] },
      { id: 'codex', engine: 'codex', pool: 'codex', status: 'LOGIN_REQUIRED', quota: [] },
    ],
    cline: { available: false },
    balancesById: { 'deepseek-official': { state: 'missing', asOf: null, balances: [] } },
    credentialStates: { cline: false, 'deepseek-official': false },
  };

  assert.equal(isPhantomDefaultRow(PHANTOM_CLINE, {
    credentialStates: quota.credentialStates,
    balancesById: quota.balancesById,
    clineUsage: null,
    accounts: quota.accounts,
  }), true);
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
    credentialStates: quota.credentialStates,
    balancesById: quota.balancesById,
    accounts: quota.accounts,
  }), true);
  assert.equal(isPhantomDefaultRow(PHANTOM_CODEX, { accounts: quota.accounts }), true);

  const state = classifyWorkspaceState({ snapshot, quota });
  assert.equal(state.mode, 'first_run_clean');
  assert.equal(state.isFirstRun, true);
  assert.deepEqual(state.visibleRows, []);
  assert.deepEqual(state.hiddenPhantomIds, ['codex', 'cline', 'deepseek-official']);
  assert.equal(state.configuredCount, 0);
  assert.equal(state.enabledExternalCount, 0);
  assert.equal(hasExistingUserConfig({ snapshot, quota, priorityOrder: ['codex', 'cline', 'deepseek-official'] }), false);
});

test('v1.0.3 upgrade preserves codex1, configured deepseek-official key, and cline usage', () => {
  const codex1 = {
    id: 'codex1',
    pool: 'codex',
    runtimeId: 'codex1',
    name: 'Codex 1',
    engine: 'codex',
    metricKind: 'codex',
    enabled: true,
  };
  const snapshot = makeSnapshot([codex1, PHANTOM_CLINE, PHANTOM_DEEPSEEK]);
  const quota = {
    accounts: [
      { id: 'codex1', engine: 'codex1', pool: 'codex', status: 'READY', quota: [{ slot: 1, usedPercent: 20 }] },
    ],
    cline: {
      usage: {
        today: { inputTokens: 1200, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedUsd: 0.02, unpriced: false },
        total: { inputTokens: 5000, outputTokens: 1500, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedUsd: 0.08, unpriced: false },
      },
      balance: [],
    },
    balancesById: {
      'deepseek-official': {
        state: 'ok',
        asOf: '2026-01-01T00:00:00.000Z',
        isAvailable: true,
        balances: [{ currency: 'USD', total: '12.50', granted: '0', toppedUp: '12.50' }],
      },
    },
    credentialStates: { 'deepseek-official': true },
  };

  assert.equal(isPhantomDefaultRow(codex1, { accounts: [] }), false);
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, { credentialStates: quota.credentialStates }), false);
  assert.equal(isPhantomDefaultRow(PHANTOM_CLINE, { clineUsage: quota.cline.usage }), false);

  const state = classifyWorkspaceState({ snapshot, quota });
  assert.equal(state.mode, 'configured');
  assert.equal(state.isFirstRun, false);
  assert.deepEqual(state.visibleRows.map(row => row.id), ['codex1', 'cline', 'deepseek-official']);
  assert.deepEqual(state.hiddenPhantomIds, []);
  assert.equal(state.configuredCount, 3);
  assert.equal(state.enabledExternalCount, 3);
  assert.equal(hasExistingUserConfig({ snapshot, quota }), true);
});

test('user-added custom API stays visible while unconfigured phantom defaults stay hidden', () => {
  const customApi = {
    id: 'deploy-deepseek',
    pool: 'deploy-deepseek',
    runtimeId: 'deploy-deepseek',
    name: 'Deploy DeepSeek',
    engine: 'openai-compatible',
    provider: 'deepseek',
    metricKind: 'unsupported',
    enabled: true,
  };
  const disabledApi = {
    id: 'backup-openai',
    pool: 'backup-openai',
    runtimeId: 'backup-openai',
    name: 'Backup OpenAI',
    engine: 'openai-compatible',
    provider: 'openai',
    metricKind: 'unsupported',
    enabled: false,
  };
  const snapshot = makeSnapshot([customApi, disabledApi, PHANTOM_CLINE, PHANTOM_DEEPSEEK]);
  const quota = {
    accounts: [],
    cline: { available: false },
    balancesById: { 'deepseek-official': { state: 'missing' } },
    credentialStates: { 'deepseek-official': false, 'deploy-deepseek': true },
  };

  const state = classifyWorkspaceState({ snapshot, quota });
  assert.equal(state.mode, 'configured');
  assert.equal(state.isFirstRun, false);
  assert.deepEqual(state.visibleRows.map(row => row.id), ['deploy-deepseek', 'backup-openai']);
  assert.deepEqual(state.hiddenPhantomIds, ['cline', 'deepseek-official']);
  assert.equal(state.configuredCount, 2);
  assert.equal(state.enabledExternalCount, 1);
  assert.equal(hasExistingUserConfig({ priorityOrder: ['deploy-deepseek', 'cline'] }), true);
});

test('customPoolIds, active runtime accounts, and verified resources prevent phantom classification', () => {
  assert.equal(isPhantomDefaultRow(PHANTOM_CLINE, { customPoolIds: new Set(['cline']) }), false);
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, { customPoolIds: ['deepseek-official'] }), false);
  assert.equal(isPhantomDefaultRow(PHANTOM_CLINE, {
    accounts: [{ id: 'cline', engine: 'cline', status: 'BUSY' }],
  }), false);
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
    accounts: [{ id: 'deepseek-official', status: 'COOLDOWN' }],
  }), false);
  assert.equal(isPhantomDefaultRow({
    ...PHANTOM_CODEX,
    resources: [{ id: 'codex1', verified: true }],
  }), false);
  assert.equal(isPhantomDefaultRow(PHANTOM_CODEX, {
    accounts: [{ id: 'codex1', pool: 'codex', status: 'READY' }],
  }), false);
});

test('offline, null, or unavailable snapshot is degraded_offline and never misclassified as first run', () => {
  const priorityOfflineFallback = {
    version: null,
    revision: null,
    order: [],
    rows: [],
    hidden: [],
    diagnostics: ['Pool registry snapshot v1 is unavailable. Pool editing is disabled.'],
    canWrite: false,
  };

  for (const snapshot of [null, undefined, {}, { rows: null }, priorityOfflineFallback]) {
    const state = classifyWorkspaceState({ snapshot });
    assert.equal(state.mode, 'degraded_offline');
    assert.equal(state.isFirstRun, false);
    assert.deepEqual(state.visibleRows, []);
    assert.equal(state.configuredCount, 0);
    assert.equal(state.enabledExternalCount, 0);
  }

  const bridgeFailedState = classifyWorkspaceState({
    snapshot: makeSnapshot([PHANTOM_CLINE]),
    quota: { accounts: null, cline: null },
  });
  assert.equal(bridgeFailedState.mode, 'degraded_offline');
  assert.equal(bridgeFailedState.isFirstRun, false);
});

test('hadConfiguredAccounts and hidden user cards prevent regressing into first_run_clean', () => {
  const emptySnapshot = makeSnapshot([]);
  const withPrior = classifyWorkspaceState({
    snapshot: emptySnapshot,
    quota: { accounts: [] },
    hadConfiguredAccounts: true,
  });
  assert.equal(withPrior.mode, 'configured');
  assert.equal(withPrior.isFirstRun, false);

  const hiddenCodexSnapshot = makeSnapshot([], { hidden: ['codex1'] });
  const withHidden = classifyWorkspaceState({ snapshot: hiddenCodexSnapshot, quota: { accounts: [] } });
  assert.equal(withHidden.mode, 'configured');
  assert.equal(withHidden.isFirstRun, false);
  assert.equal(hasExistingUserConfig({ snapshot: hiddenCodexSnapshot }), true);
});

test('Windows loading unconfigured deepseek-official is treated as phantom first_run_clean', () => {
  const snapshot = makeSnapshot([PHANTOM_DEEPSEEK]);
  const quota = {
    accounts: [],
    cline: { available: false },
    balancesById: { 'deepseek-official': { state: 'loading', asOf: null } },
    credentialStates: { 'deepseek-official': null },
  };

  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
    credentialStates: quota.credentialStates,
    balancesById: quota.balancesById,
    accounts: quota.accounts,
  }), true);

  const state = classifyWorkspaceState({ snapshot, quota });
  assert.equal(state.mode, 'first_run_clean');
  assert.equal(state.isFirstRun, true);
  assert.deepEqual(state.visibleRows, []);
  assert.deepEqual(state.hiddenPhantomIds, ['deepseek-official']);
  assert.equal(hasExistingUserConfig({ snapshot, quota }), false);
});

test('disabled unconfigured deepseek-official across OSes stays phantom first_run_clean', () => {
  const snapshot = makeSnapshot([PHANTOM_DEEPSEEK]);
  const disabledPayloads = [
    { state: 'disabled' },
    { state: 'disabled', asOf: null, isAvailable: null, balances: [] },
  ];
  const credVariants = [
    { 'deepseek-official': false },
    { 'deepseek-official': null },
    {},
  ];

  for (const payload of disabledPayloads) {
    for (const credentialStates of credVariants) {
      const quota = {
        accounts: [],
        cline: { available: false },
        balancesById: { 'deepseek-official': payload },
        credentialStates,
      };

      assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
        credentialStates: quota.credentialStates,
        balancesById: quota.balancesById,
        accounts: quota.accounts,
      }), true);

      const state = classifyWorkspaceState({ snapshot, quota });
      assert.equal(state.mode, 'first_run_clean');
      assert.equal(state.isFirstRun, true);
      assert.deepEqual(state.visibleRows, []);
      assert.equal(hasExistingUserConfig({ snapshot, quota }), false);
    }
  }
});

test('balance positive guards preserve configured deepseek-official rows', () => {
  const snapshot = makeSnapshot([PHANTOM_DEEPSEEK]);

  // Configured key while still loading.
  const loadingConfiguredQuota = {
    accounts: [],
    cline: { available: false },
    balancesById: { 'deepseek-official': { state: 'loading', asOf: null } },
    credentialStates: { 'deepseek-official': true },
  };
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
    credentialStates: loadingConfiguredQuota.credentialStates,
    balancesById: loadingConfiguredQuota.balancesById,
  }), false);
  const loadingState = classifyWorkspaceState({ snapshot, quota: loadingConfiguredQuota });
  assert.equal(loadingState.mode, 'configured');
  assert.equal(loadingState.isFirstRun, false);
  assert.deepEqual(loadingState.visibleRows.map(row => row.id), ['deepseek-official']);
  assert.equal(hasExistingUserConfig({ snapshot, quota: loadingConfiguredQuota }), true);

  // Disabled state WITH non-empty balances.
  const disabledWithBalancesQuota = {
    accounts: [],
    cline: { available: false },
    balancesById: {
      'deepseek-official': {
        state: 'disabled',
        asOf: '2026-01-01T00:00:00.000Z',
        isAvailable: false,
        balances: [{ currency: 'USD', total: '4.50', granted: '0', toppedUp: '4.50' }],
      },
    },
    credentialStates: { 'deepseek-official': false },
  };
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
    credentialStates: disabledWithBalancesQuota.credentialStates,
    balancesById: disabledWithBalancesQuota.balancesById,
  }), false);
  const disabledBalState = classifyWorkspaceState({ snapshot, quota: disabledWithBalancesQuota });
  assert.equal(disabledBalState.mode, 'configured');
  assert.equal(disabledBalState.isFirstRun, false);
  assert.deepEqual(disabledBalState.visibleRows.map(row => row.id), ['deepseek-official']);
  assert.equal(hasExistingUserConfig({ snapshot, quota: disabledWithBalancesQuota }), true);

  // Windows unknown credential state (null) with expired real key ('auth').
  const windowsAuthQuota = {
    accounts: [],
    cline: { available: false },
    balancesById: { 'deepseek-official': { state: 'auth', asOf: null, balances: [] } },
    credentialStates: { 'deepseek-official': null },
  };
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, {
    credentialStates: windowsAuthQuota.credentialStates,
    balancesById: windowsAuthQuota.balancesById,
  }), false);
  const authState = classifyWorkspaceState({ snapshot, quota: windowsAuthQuota });
  assert.equal(authState.mode, 'configured');
  assert.equal(authState.isFirstRun, false);
  assert.deepEqual(authState.visibleRows.map(row => row.id), ['deepseek-official']);
  assert.equal(hasExistingUserConfig({ snapshot, quota: windowsAuthQuota }), true);
});

test('stale revision balance and explicit false-credential non-ok balance follow balance presence', () => {
  const snapshot = makeSnapshot([PHANTOM_DEEPSEEK]);

  const emptyStaleRevision = {
    accounts: [],
    balancesById: { 'deepseek-official': { state: 'stale', reason: 'revision', balances: [] } },
    credentialStates: { 'deepseek-official': null },
  };
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, emptyStaleRevision), true);
  assert.equal(classifyWorkspaceState({ snapshot, quota: emptyStaleRevision }).mode, 'first_run_clean');
  assert.equal(hasExistingUserConfig({ snapshot, quota: emptyStaleRevision }), false);

  const populatedStaleRevision = {
    accounts: [],
    balancesById: {
      'deepseek-official': {
        state: 'stale',
        reason: 'revision',
        balances: [{ currency: 'USD', total: '1.00' }],
      },
    },
    credentialStates: { 'deepseek-official': false },
  };
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, populatedStaleRevision), false);
  assert.equal(classifyWorkspaceState({ snapshot, quota: populatedStaleRevision }).mode, 'configured');
  assert.equal(hasExistingUserConfig({ snapshot, quota: populatedStaleRevision }), true);

  const unconfiguredAuthError = {
    accounts: [],
    balancesById: { 'deepseek-official': { state: 'auth', balances: [] } },
    credentialStates: { 'deepseek-official': false },
  };
  assert.equal(isPhantomDefaultRow(PHANTOM_DEEPSEEK, unconfiguredAuthError), true);
  assert.equal(classifyWorkspaceState({ snapshot, quota: unconfiguredAuthError }).mode, 'first_run_clean');
  assert.equal(hasExistingUserConfig({ snapshot, quota: unconfiguredAuthError }), false);
});
