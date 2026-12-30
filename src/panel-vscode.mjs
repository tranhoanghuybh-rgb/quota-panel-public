import { setupManagement, setupPanel, showQuota } from './panel.mjs';
import { createHostIpc } from './panel/ipc.mjs';

const CALL_TIMEOUT_MS = 30_000;
const RESOLVED_TYPES = new Set([
  'probeResult', 'saveApiResult', 'backupExported', 'backupFilePicked',
  'backupPreview', 'backupApplied', 'releaseUrlOpened', 'nativeCliAccountResult',
]);

const host = acquireVsCodeApi();
const ipc = createHostIpc(host, window);
const pendingCalls = new Map();
let nextCallId = 0;
let finishLogin;

const loginLink = document.querySelector('#login-link');
const loginUrl = document.querySelector('#login-url');
const loginMessage = document.querySelector('#login-message');

function callHost(type, payload = {}) {
  const callId = `c${++nextCallId}`;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (!pendingCalls.has(callId)) return;
      pendingCalls.delete(callId);
      resolve({ ok: false, reason: 'timeout' });
    }, CALL_TIMEOUT_MS);
    timer?.unref?.();
    pendingCalls.set(callId, { resolve, timer });
    try {
      ipc.post({ type, callId, ...payload });
    } catch {
      pendingCalls.delete(callId);
      clearTimeout(timer);
      resolve({ ok: false, reason: 'post_failed' });
    }
  });
}

function resolveCall(callId, value) {
  if (!callId || !pendingCalls.has(callId)) return false;
  const entry = pendingCalls.get(callId);
  pendingCalls.delete(callId);
  clearTimeout(entry.timer);
  entry.resolve(value);
  return true;
}

document.querySelector('#open-login')?.addEventListener('click', () => {
  const url = loginUrl?.value?.trim();
  if (url && /^https:\/\//i.test(url)) ipc.post({ type: 'openExternalLogin', url });
  else ipc.post({ type: 'openLoginUrl' });
});
document.querySelector('#copy-login')?.addEventListener('click', () => {
  ipc.post({ type: 'copyLoginUrl' });
});

export function requestHost(type, revision = null, payload = {}) {
  return ipc.requestHost(type, revision, payload);
}

const management = setupManagement(requestHost, {
  requestRefresh: () => ipc.post({ type: 'ready' }),
  setLocale: preference => ipc.post({ type: 'setLocale', preference }),
  setAlias: (id, alias) => callHost('setAlias', { id, alias }),
  probeApiModels: payload => callHost('probeApiModels', payload),
  saveApiWithSecret: payload => callHost('saveApiWithSecret', payload),
  pingWorkers: () => callHost('pingWorkers'),
  copyDiagnostics: () => callHost('copyDiagnostics'),
  copyAgentPrompt: (kind, missingTools = []) => callHost('copyAgentPrompt', { kind, missingTools }),
  cleanupRule: () => callHost('cleanupRule'),
  resetRule: () => callHost('resetRule'),
  dismissReadyBanner: () => ipc.post({ type: 'dismissReadyBanner' }),
  dismissToolsBanner: () => ipc.post({ type: 'dismissToolsBanner' }),
  purgeNativeProfile: id => callHost('purgeNativeProfile', { id }),
  addNativeCliAccount: (provider, account) => callHost('addNativeCliAccount', { payload: { provider, ...(account ? { account } : {}) } }),
  saveAlertThresholds: thresholds => callHost('saveAlertThresholds', { payload: { thresholds } }),
  exportConfigBackup: () => callHost('exportConfigBackup', { payload: {} }),
  pickBackupFile: () => callHost('pickBackupFile', { payload: {} }),
  previewConfigRestore: rawText => callHost('previewConfigRestore', { payload: { rawText } }),
  applyConfigRestore: rawText => callHost('applyConfigRestore', { payload: { rawText } }),
  checkReleaseUpdate: (force = true) => callHost('checkReleaseUpdate', { payload: { force } }),
  dismissReleaseUpdate: version => callHost('dismissReleaseUpdate', { payload: { version } }),
  openReleaseUrl: url => callHost('openReleaseUrl', { payload: { url } }),
  openSupportUrl: () => callHost('openSupportUrl'),
});

function handleQuotaMessage(data) {
  const capabilities = data.snapshot ?? {};
  const { canLogin = true } = capabilities;
  const addBtn = document.querySelector('#add');
  if (addBtn) addBtn.hidden = !canLogin;
  const deepseek = document.querySelector('#configure-deepseek');
  if (deepseek) deepseek.hidden = capabilities.canReadBalance === false;
  window.dispatchEvent(new Event('quota-capabilities'));
  showQuota(capabilities.canReadQuota === false ? { ...data.quota, accounts: [] } : data.quota, { deferRender: true });
  management.update(data.snapshot, data.quota, data.sequence);
}

ipc.onMessage(data => {
  if (data.type === 'quota') return handleQuotaMessage(data);
  if (data.type === 'locale') return management.setLocaleState(data);
  if (data.type === 'aliases') return management.setAliases(data.aliases);
  if (data.type === 'missingTools') return management.setMissingTools(data.missingTools, Boolean(data.dismissed));
  if (data.type === 'readyBanner') return management.setReadyBanner(data.show);
  if (data.type === 'ruleUpdated') return management.setRuleUpdated(data);
  if (data.type === 'profilePurged') {
    resolveCall(data.callId, data);
    if (data.ok) ipc.post({ type: 'ready' });
    return;
  }
  if (data.type === 'phase2State') {
    const wasCall = resolveCall(data.callId, data);
    management.setPhase2State(data, { silent: wasCall });
    return;
  }
  if (RESOLVED_TYPES.has(data.type)) {
    return void resolveCall(data.callId, data.type === 'probeResult' ? data.result : data);
  }
  if (data.type === 'pingResults') {
    const wasCall = resolveCall(data.callId, data.results);
    management.setPingResults(data.results, { silent: wasCall });
    return;
  }
  if (data.type === 'hostNotice') {
    resolveCall(data.callId, data);
    management.showNotice(data);
    return;
  }
  if (data.type === 'loginUrl') {
    if (loginUrl) loginUrl.value = data.url ?? '';
    if (!data.url && loginLink?.contains(document.activeElement)) {
      (document.querySelector('.qp-add-btn') || document.querySelector('#qp-tab-accounts'))?.focus?.();
    }
    if (loginLink) loginLink.hidden = !data.url;
    return;
  }
  if (data.type === 'loginActionResult' && loginMessage) {
    loginMessage.textContent = data.message;
    return;
  }
  if (data.type === 'addResult') {
    finishLogin?.(data.message);
    finishLogin = undefined;
  }
});

setupPanel(() => new Promise(resolve => {
  finishLogin = resolve;
  ipc.post({ type: 'addAccount' });
}), t => t('panel.choosingBrowser'));
ipc.post({ type: 'ready' });
