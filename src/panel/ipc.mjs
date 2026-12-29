function resolveChannel(type) {
  return type.endsWith('Rule') || type === 'setRuleEnabled' ? 'rule' : 'registry';
}

function resolveHostResponse(pending, data) {
  for (const [channel, request] of pending) {
    if (request.requestId === data.requestId && request.type === data.action) {
      pending.delete(channel);
      request.resolve(data);
      return;
    }
  }
}

function cancelPending(pending) {
  const inflight = [...pending.values()];
  pending.clear();
  for (const request of inflight) request.resolve({ status: 'cancelled' });
}

function sendHostRequest(host, pending, channel, requestId, message) {
  return new Promise((resolve, reject) => {
    pending.set(channel, { requestId, type: message.type, resolve });
    try {
      host.postMessage(message);
    } catch (err) {
      if (pending.get(channel)?.requestId === requestId) pending.delete(channel);
      reject(err);
    }
  });
}

export function createHostIpc(host, targetWindow = globalThis.window) {
  const pending = new Map();
  const handlers = new Set();
  let nextRequestId = 0;

  function requestHost(type, revision = null, payload = {}) {
    const channel = resolveChannel(type);
    pending.get(channel)?.resolve({ status: 'superseded' });
    const requestId = String(++nextRequestId);
    return sendHostRequest(host, pending, channel, requestId, { type, requestId, revision, payload });
  }

  function handleMessage(event) {
    const data = event?.data;
    if (data?.type === 'hostResponse') return resolveHostResponse(pending, data);
    if (!data) return;
    for (const handler of handlers) handler(data);
  }

  function onMessage(handler) {
    handlers.add(handler);
    return () => handlers.delete(handler);
  }

  function dispose() {
    targetWindow?.removeEventListener('message', handleMessage);
    handlers.clear();
    cancelPending(pending);
  }

  targetWindow?.addEventListener('message', handleMessage);
  return { requestHost, post: message => host.postMessage(message), onMessage, dispose };
}
