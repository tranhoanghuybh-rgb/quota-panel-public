import { registryRequest } from './pools.mjs';

const cardId = /^[a-z0-9][a-z0-9_-]*$/;
const metricKinds = new Set(['codex', 'cline', 'deepseekBalance', 'unsupported']);

function validCardId(id) {
  return typeof id === 'string' && cardId.test(id);
}

export async function readSnapshot({ platform = process.platform, workerClient } = {}) {
  try {
    const action = platform === 'win32' ? 'priorityRead' : 'snapshot';
    const { version, revision, order, rows, hidden, diagnostics, canWrite } =
      await registryRequest({ action }, { platform, workerClient });
    if (version !== 1 || typeof revision !== 'string' || !revision ||
        !Array.isArray(rows) || !Array.isArray(hidden) || hidden.some(id => !validCardId(id)) ||
        !Array.isArray(diagnostics) || typeof canWrite !== 'boolean') {
      throw new Error('Invalid registry snapshot');
    }
    const cards = rows.map(row => {
      const { id, metricKind = 'unsupported' } = row;
      if (!validCardId(id) || !metricKinds.has(metricKind) ||
          (metricKind === 'deepseekBalance' && id !== 'deepseek-official')) {
        throw new Error('Invalid registry card');
      }
      return { ...row, metricKind };
    });
    validateOrder(order, cards.map(row => row.id));
    return { version, revision, order, rows: cards, hidden, diagnostics, canWrite };
  } catch {
    return {
      version: null,
      revision: null,
      order: [],
      rows: [],
      hidden: [],
      diagnostics: ['Pool registry snapshot v1 is unavailable. Pool editing is disabled.'],
      canWrite: false,
    };
  }
}

export function validateOrder(order, cardIds) {
  if (!Array.isArray(order) || !Array.isArray(cardIds) || order.length !== cardIds.length) {
    throw new Error('Priority must include every pool ID exactly once');
  }
  const remaining = new Set(cardIds);
  for (const id of order) {
    if (typeof id !== 'string' || !id || !remaining.delete(id)) {
      throw new Error('Priority must include every pool ID exactly once');
    }
  }
  return order;
}

export function movePool(order, id, index) {
  validateOrder(order, order);
  const from = order.indexOf(id);
  if (from < 0) throw new Error('Unknown pool ID');
  if (!Number.isInteger(index) || index < 0 || index >= order.length) {
    throw new RangeError('Invalid pool position');
  }
  const next = [...order];
  next.splice(from, 1);
  next.splice(index, 0, id);
  return next;
}

export function savePriority(revision, order, backend) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw new Error('Invalid registry request');
  }
  validateOrder(order, order);
  return registryRequest({ action: 'priority', revision, order }, backend);
}
