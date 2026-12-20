import { setupPanel, showQuota, setupManagement } from './panel.mjs';

const host = acquireVsCodeApi();
let finishLogin;
const loginLink = document.querySelector('#login-link');
const loginUrl = document.querySelector('#login-url');
const loginMessage = document.querySelector('#login-message');

document.querySelector('#open-login').addEventListener('click', () => {
  host.postMessage({ type: 'openLoginUrl' });
});
document.querySelector('#copy-login').addEventListener('click', () => {
  host.postMessage({ type: 'copyLoginUrl' });
});

const restoreList = document.createElement('div');
document.querySelector('#pool-list').after(restoreList);
let latestSnapshot;

function showHiddenCards(snapshot) {
  restoreList.replaceChildren();
  for (const id of snapshot?.hidden ?? []) {
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.textContent = `Hiện lại ${id}`;
    restore.disabled = !snapshot.canWrite;
    restore.addEventListener('click', async () => {
      restore.disabled = true;
      const result = await requestHost('restoreCard', snapshot.revision, { id });
      if (result.status !== 'ok' && latestSnapshot === snapshot) {
        restore.disabled = false;
        loginMessage.textContent = result.message ?? '';
      }
    });
    restoreList.append(restore);
  }
}

const pending = new Map();
let nextRequestId = 0;

export function requestHost(type, revision = null, payload = {}) {
  const channel = type.endsWith('Rule') || type === 'setRuleEnabled' ? 'rule' : 'registry';
  pending.get(channel)?.resolve({ status: 'superseded' });
  const requestId = String(++nextRequestId);
  return new Promise(resolve => {
    pending.set(channel, { requestId, type, resolve });
    host.postMessage({ type, requestId, revision, payload });
  });
}

window.addEventListener('message', ({ data }) => {
  if (data?.type === 'hostResponse') {
    for (const [channel, request] of pending) {
      if (request.requestId === data.requestId && request.type === data.action) {
        pending.delete(channel);
        request.resolve(data);
        break;
      }
    }
    return;
  }
  if (data.type === 'quota') {
    const capabilities = data.snapshot ?? {};
    const { canLogin = true } = capabilities;
    document.querySelector('#add').hidden = !canLogin;
    const deepseek = document.querySelector('#configure-deepseek');
    if (deepseek) deepseek.hidden = capabilities.canReadBalance === false;
    window.dispatchEvent(new Event('quota-capabilities'));
    showQuota(capabilities.canReadQuota === false ? { ...data.quota, accounts: [] } : data.quota);
    management.update(data.snapshot, data.quota, data.sequence);
    if (latestSnapshot?.revision !== data.snapshot?.revision || latestSnapshot?.canWrite !== data.snapshot?.canWrite) {
      latestSnapshot = data.snapshot;
      showHiddenCards(latestSnapshot);
    }
  }
  if (data.type === 'loginUrl') {
    loginUrl.value = data.url ?? '';
    if (!data.url && loginLink.contains(document.activeElement)) {
      document.querySelector('#add').focus();
    }
    loginLink.hidden = !data.url;
  }
  if (data.type === 'loginActionResult') loginMessage.textContent = data.message;
  if (data.type === 'addResult') {
    finishLogin?.(data.message);
    finishLogin = undefined;
  }
});

const management = setupManagement(requestHost);
setupPanel(() => new Promise(resolve => {
  finishLogin = resolve;
  host.postMessage({ type: 'addAccount' });
}), 'Đang chọn trình duyệt…');
host.postMessage({ type: 'ready' });
