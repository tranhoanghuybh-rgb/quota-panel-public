import { createHash } from 'node:crypto';
import { codexProfileNumber } from './platform.mjs';

export function buildReadOnlySnapshot({ codexProfiles = [], clineFound = false, deepseekConfigured = false } = {}) {
  const codexIds = [...new Set(codexProfiles.map(profile => typeof profile === 'string' ? profile : profile?.id))]
    .filter(id => codexProfileNumber(id) !== null)
    .sort((a, b) => codexProfileNumber(a) - codexProfileNumber(b));
  const rows = codexIds.map(id => ({ id, pool: 'codex', runtimeId: id,
    name: `Codex ${codexProfileNumber(id)}`, metricKind: 'codex', enabled: true }));
  if (clineFound) rows.push({ id: 'cline', pool: 'cline', runtimeId: 'cline',
    name: 'Cline', metricKind: 'cline', enabled: true });
  if (deepseekConfigured === true) rows.push({ id: 'deepseek-official', pool: 'deepseek-official',
    runtimeId: 'deepseek-official', name: 'DeepSeek', metricKind: 'deepseekBalance', enabled: true });
  const snapshot = { version: 2, order: rows.map(row => row.id), rows,
    hidden: [], diagnostics: [], canReadQuota: true, canReadBalance: true,
    canInstall: false, canOrchestrate: false, canWrite: false, canLogin: true };
  const revision = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return { ...snapshot, revision };
}
