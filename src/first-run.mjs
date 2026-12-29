const BUILTIN_DEFAULT_IDS = new Set(['cline', 'deepseek-official', 'codex']);
const ACTIVE_RUNTIME_STATUSES = new Set(['READY', 'BUSY', 'COOLDOWN']);

function toIdSet(values) {
  if (values instanceof Set) return values;
  if (Array.isArray(values)) return new Set(values);
  return new Set();
}

function isNonDefaultId(id) {
  return typeof id === 'string' && id.length > 0 && !BUILTIN_DEFAULT_IDS.has(id);
}

function hasVerifiedResource(row) {
  return Array.isArray(row?.resources) && row.resources.some(item => item?.verified === true);
}

function hasClineUsage(clineUsage) {
  if (!clineUsage) return false;
  if (typeof clineUsage !== 'object') return Boolean(clineUsage);
  if (Object.hasOwn(clineUsage, 'usage')) return Boolean(clineUsage.usage);
  return clineUsage.available !== false;
}

function hasActiveBalance(id, balancesById, credentialStates) {
  const balance = balancesById?.[id];
  if (!balance || typeof balance !== 'object' || !balance.state) return false;
  if (balance.state === 'missing' || balance.state === 'loading') return false;
  const hasBalances = Array.isArray(balance.balances) && balance.balances.length > 0;
  if (balance.state === 'disabled') return hasBalances;
  if (balance.state === 'stale' && balance.reason === 'revision') return hasBalances;
  if (credentialStates?.[id] === false && balance.state !== 'ok' && !hasBalances) return false;
  return true;
}

function isActiveAccount(account) {
  return ACTIVE_RUNTIME_STATUSES.has(account?.status) ||
    (Array.isArray(account?.quota) && account.quota.length > 0);
}

function matchesAccount(id, account) {
  if (!account || typeof account !== 'object') return false;
  const target = id.toLowerCase();
  const accountId = typeof account.id === 'string' ? account.id.toLowerCase() : '';
  const engine = typeof account.engine === 'string' ? account.engine.toLowerCase() : '';
  if (accountId === target || engine === target) return true;
  return target === 'codex' && typeof account.pool === 'string' && account.pool.toLowerCase() === 'codex';
}

function hasActiveAccount(id, accounts) {
  if (!Array.isArray(accounts)) return false;
  return accounts.some(account => matchesAccount(id, account) && isActiveAccount(account));
}

function isDegradedSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.rows)) return true;
  return snapshot.version === null && snapshot.revision === null;
}

function hasRealHiddenCards(snapshot) {
  return Array.isArray(snapshot?.hidden) && snapshot.hidden.some(isNonDefaultId);
}

function isEnabledExternalRow(row) {
  return row.enabled !== false && row.id !== 'antigravity' && row.pool !== 'antigravity';
}

function extractQuotaContext(quota, customPoolIds) {
  return {
    credentialStates: quota?.credentialStates ?? {},
    balancesById: quota?.balancesById ?? {},
    clineUsage: quota?.cline?.usage ?? quota?.clineUsage ?? null,
    accounts: Array.isArray(quota?.accounts) ? quota.accounts : [],
    customPoolIds: toIdSet(customPoolIds),
  };
}

function degradedResult(hiddenPhantomIds = []) {
  return {
    mode: 'degraded_offline',
    visibleRows: [],
    hiddenPhantomIds,
    configuredCount: 0,
    enabledExternalCount: 0,
    isFirstRun: false,
  };
}

function hasAnyRealAccount(accounts) {
  if (!Array.isArray(accounts)) return false;
  return accounts.some(account => {
    if (!account || typeof account !== 'object') return false;
    const identity = typeof account.id === 'string' && account.id ? account.id : account.engine;
    return isNonDefaultId(identity) || isActiveAccount(account);
  });
}

function hasAnyActiveBalance(balancesById, credentialStates) {
  if (!balancesById || typeof balancesById !== 'object') return false;
  return Object.keys(balancesById).some(id => hasActiveBalance(id, balancesById, credentialStates));
}

export function isPhantomDefaultRow(row, {
  credentialStates = {},
  balancesById = {},
  clineUsage = null,
  accounts = [],
  customPoolIds = new Set(),
} = {}) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) return false;
  const { id } = row;
  if (!BUILTIN_DEFAULT_IDS.has(id)) return false;
  if (toIdSet(customPoolIds).has(id)) return false;
  if (credentialStates?.[id] === true) return false;
  if (hasActiveBalance(id, balancesById, credentialStates)) return false;
  if (hasActiveAccount(id, accounts)) return false;
  if (id === 'cline' && hasClineUsage(clineUsage)) return false;
  if (hasVerifiedResource(row)) return false;
  return true;
}

export function classifyWorkspaceState({
  snapshot,
  quota,
  customPoolIds,
  hadConfiguredAccounts = false,
} = {}) {
  if (isDegradedSnapshot(snapshot)) return degradedResult();
  const context = extractQuotaContext(quota, customPoolIds);
  const visibleRows = [];
  const hiddenPhantomIds = [];
  for (const row of snapshot.rows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
    if (isPhantomDefaultRow(row, context)) hiddenPhantomIds.push(row.id);
    else visibleRows.push(row);
  }
  if (visibleRows.length === 0 && quota?.accounts === null) return degradedResult(hiddenPhantomIds);
  const configuredCount = visibleRows.length;
  const enabledExternalCount = visibleRows.filter(isEnabledExternalRow).length;
  const isConfigured = configuredCount > 0 || hadConfiguredAccounts || hasRealHiddenCards(snapshot);
  const mode = isConfigured ? 'configured' : 'first_run_clean';
  return {
    mode,
    visibleRows,
    hiddenPhantomIds,
    configuredCount,
    enabledExternalCount,
    isFirstRun: mode === 'first_run_clean',
  };
}

export function hasExistingUserConfig({
  snapshot,
  quota,
  credentialStates = {},
  priorityOrder = [],
} = {}) {
  const mergedCredentials = { ...quota?.credentialStates, ...credentialStates };
  if (Object.values(mergedCredentials).some(value => value === true)) return true;
  const clineUsage = quota?.cline?.usage ?? quota?.clineUsage ?? null;
  if (hasClineUsage(clineUsage)) return true;
  if (hasAnyActiveBalance(quota?.balancesById, mergedCredentials)) return true;
  if (hasAnyRealAccount(quota?.accounts)) return true;
  if (hasRealHiddenCards(snapshot)) return true;
  if (Array.isArray(priorityOrder) && priorityOrder.some(isNonDefaultId)) return true;
  if (!Array.isArray(snapshot?.rows)) return false;
  const context = {
    credentialStates: mergedCredentials,
    balancesById: quota?.balancesById ?? {},
    clineUsage,
    accounts: Array.isArray(quota?.accounts) ? quota.accounts : [],
  };
  return snapshot.rows.some(row => row && typeof row.id === 'string' && !isPhantomDefaultRow(row, context));
}
