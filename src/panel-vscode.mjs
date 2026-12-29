import { setupManagement, setupPanel, showQuota } from './panel.mjs';
import { createHostIpc } from './panel/ipc.mjs';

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
    pendingCalls.set(callId, resolve);
    ipc.post({ type, callId, ...payload });
  });
}

function resolveCall(callId, value) {
  if (!callId || !pendingCalls.has(callId)) return false;
  const resolve = pendingCalls.get(callId);
  pendingCalls.delete(callId);
  resolve(value);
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
});

ipc.onMessage(data => {
  if (data.type === 'quota') {
    const capabilities = data.snapshot ?? {};
    const { canLogin = true } = capabilities;
    const addBtn = document.querySelector('#add');
    if (addBtn) addBtn.hidden = !canLogin;
    const deepseek = document.querySelector('#configure-deepseek');
    if (deepseek) deepseek.hidden = capabilities.canReadBalance === false;
    window.dispatchEvent(new Event('quota-capabilities'));
    showQuota(capabilities.canReadQuota === false ? { ...data.quota, accounts: [] } : data.quota);
    management.update(data.snapshot, data.quota, data.sequence);
    return;
  }
  if (data.type === 'locale') return management.setLocaleState(data);
  if (data.type === 'aliases') return management.setAliases(data.aliases);
  if (data.type === 'readyBanner') return management.setReadyBanner(data.show);
  if (data.type === 'ruleUpdated') return management.setRuleUpdated(data);
  if (data.type === 'probeResult') return void resolveCall(data.callId, data.result);
  if (data.type === 'saveApiResult') return void resolveCall(data.callId, data);
  if (data.type === 'pingResults') {
    resolveCall(data.callId, data.results);
    management.setPingResults(data.results);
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
      document.querySelector('#add')?.focus();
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
}), 'Đang chọn trình duyệt…');
ipc.post({ type: 'ready' });
