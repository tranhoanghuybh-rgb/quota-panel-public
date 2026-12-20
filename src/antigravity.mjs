import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { antigravityDaemonDir, isWindows, pathApi } from './platform.mjs';

const { join } = pathApi;

async function isSessionHub(pid) {
  // On Linux each IDE window starts its own agy child from the extension host.
  if (process.platform !== 'linux') return false;
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    return Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]) === process.pid;
  } catch { return false; }
}

async function readHub(path) {
  try {
    if (isWindows && !(await lstat(path)).isFile()) return null;
    const { pid, httpPort, csrfToken } = JSON.parse(await readFile(path, 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) ||
        httpPort < 1 || httpPort > 65535 || typeof csrfToken !== 'string' || !csrfToken) return null;
    try { process.kill(pid, 0); } catch (error) {
      if (error.code !== 'EPERM') return null;
    }
    return { httpPort, csrfToken, session: await isSessionHub(pid), mtime: (await stat(path)).mtimeMs };
  } catch { return null; } // A daemon may be writing or removing this file.
}

async function queryWindowsHub(httpPort, method, body, headers, signal, normalize) {
  // Use a direct connection even when the host configures a global HTTP proxy.
  const response = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: httpPort, agent: false, signal, headers,
      method: 'POST', path: `/exa.language_server_pb.LanguageServerService/${method}`,
    }, resolve);
    req.once('error', reject);
    req.end(body);
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    return { error: `Hub trả về HTTP ${response.statusCode}.` };
  }
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return normalize(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

async function queryHub({ httpPort, csrfToken }, method, body, normalize) {
  const signal = AbortSignal.timeout(3000);
  const headers = { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'X-Codeium-Csrf-Token': csrfToken };
  try {
    if (isWindows) return await queryWindowsHub(httpPort, method, body, headers, signal, normalize);
    const response = await fetch(`http://127.0.0.1:${httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST', redirect: 'error', signal, body, headers,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `Hub trả về HTTP ${response.status}.` };
    }
    return normalize(await response.json());
  } catch (error) {
    if (signal.aborted) return { error: 'Hub không phản hồi sau 3 giây.' };
    return { error: error instanceof SyntaxError ? 'Hub trả về JSON không hợp lệ.' : 'Không kết nối được với hub.' };
  }
}

async function readFromHubs(method, body, normalize, directory = antigravityDaemonDir()) {
  let files;
  try {
    if (isWindows && !(await lstat(directory)).isDirectory()) {
      return { error: 'Không đọc được thư mục daemon.' };
    }
    files = (await readdir(directory)).filter(name => /^hub_.*\.json$/.test(name));
  } catch (error) {
    return { error: error.code === 'ENOENT' ? 'Không tìm thấy thư mục daemon.' : 'Không đọc được thư mục daemon.' };
  }
  if (!files.length) return { error: 'Chưa tìm thấy hub Antigravity.' };
  const hubs = (await Promise.all(files.map(name => readHub(join(directory, name))))).filter(Boolean);
  if (isWindows && hubs.length > 1) return { error: 'Chưa xác định được hub Antigravity cho cửa sổ này.' };
  let failure;
  for (const hub of hubs.sort((a, b) => b.session - a.session || b.mtime - a.mtime)) {
    const result = await queryHub(hub, method, body, normalize);
    if (Array.isArray(result)) return result;
    failure ??= result;
  }
  return failure ?? { error: 'Không có hub hợp lệ đang chạy.' };
}

function normalizePools(data) {
  const groups = data?.response?.groups;
  const pools = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (typeof group?.displayName !== 'string' || !group.displayName || !Array.isArray(group.buckets)) continue;
    const windows = ['weekly', '5h'].map(window => {
      const bucket = group.buckets.find(entry => entry?.window === window);
      const fraction = bucket?.remainingFraction;
      const resetTime = bucket?.resetTime;
      return {
        window,
        remaining: Number.isFinite(fraction) ? Math.round(Math.max(0, Math.min(1, fraction)) * 100) : null,
        resetTime: typeof resetTime === 'string' && Number.isFinite(Date.parse(resetTime)) ? resetTime : null,
      };
    });
    if (windows.some(entry => entry.remaining !== null || entry.resetTime)) {
      pools.push({ label: group.displayName, windows });
    }
  }
  return pools.length ? pools : { error: 'Hub chưa có hạn mức theo nhóm.' };
}

export function readAntigravityPools(directory) {
  return readFromHubs('RetrieveUserQuotaSummary', '{"forceRefresh":true}', normalizePools, directory);
}

export function readAntigravity(directory) {
  return readFromHubs('GetUserStatus', '{}', data => {
    const models = data?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
    if (!Array.isArray(models) || !models.length || models.some(model => !model?.label)) {
      return { error: 'Hub chưa có danh sách model hợp lệ.' };
    }
    return models.map(({ label, quotaInfo }) => ({
      label: String(label),
      remaining: Number.isFinite(quotaInfo?.remainingFraction)
        ? Math.max(0, Math.min(100, quotaInfo.remainingFraction * 100)) : null,
      resetTime: quotaInfo?.resetTime ?? null,
    }));
  }, directory);
}

export async function readAntigravityQuota(directory) {
  const models = await readAntigravity(directory);
  return Array.isArray(models) ? models.map(({ label, remaining, resetTime }) => ({
    label, remainingPercent: remaining ?? 'N/A', resetTime: resetTime ?? 'N/A',
  })) : 'N/A';
}
