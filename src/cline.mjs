import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { clineDataDir, isWindows, pathApi } from './platform.mjs';

const { dirname, join, resolve } = pathApi;

let usageCache;

const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const emptyTotals = () => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedUsd: null,
  unpriced: false,
});

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

function estimate(tokens, price) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = tokens;
  const includedCacheWrite = price?.inputIncludesCache ? Math.min(inputTokens, cacheWriteTokens) : 0;
  const buckets = [
    [inputTokens - includedCacheWrite, price?.cacheMiss],
    [cacheReadTokens, price?.cacheHit],
    [price?.inputIncludesCache ? includedCacheWrite : cacheWriteTokens, price?.cacheWrite ?? price?.cacheMiss],
    [outputTokens, price?.output],
  ];
  let estimatedUsd = null;
  let unpriced = false;
  for (const [quantity, rate] of buckets) {
    if (!quantity) continue;
    if (!Number.isFinite(rate) || rate < 0) {
      unpriced = true;
      continue;
    }
    estimatedUsd = (estimatedUsd ?? 0) + quantity * rate / 1_000_000;
  }
  return { estimatedUsd, unpriced };
}

function addUsage(totals, tokens, { estimatedUsd, unpriced }) {
  for (const field of tokenFields) totals[field] += tokens[field];
  totals.unpriced ||= unpriced;
  if (estimatedUsd !== null) totals.estimatedUsd = (totals.estimatedUsd ?? 0) + estimatedUsd;
}

// Cline subtracts reasoning from output before persisting message metrics.
// Telemetry has no message ID, so consume each matching usage tuple at most once.
function usageKey(sessionId, model, input, output, read, write) {
  return JSON.stringify([sessionId, model, input, output, read, write]);
}

async function readReasoning(path) {
  const reasoning = new Map();
  const stream = createReadStream(path, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.includes('task.tokens')) continue;
      let entry;
      try { entry = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { continue; }
      const p = entry?.properties;
      if (entry?.event !== 'task.tokens' || !p?.ulid || !p.model || !count(p.reasoningTokenCount)) continue;
      const key = usageKey(p.ulid, p.model, p.tokensIn, p.tokensOut, p.cacheReadTokens, p.cacheWriteTokens ?? 0);
      // Conflicting matches are ambiguous. Repeated identical events count once.
      if (!reasoning.has(key)) reasoning.set(key, p.reasoningTokenCount);
      else if (reasoning.get(key) !== p.reasoningTokenCount) reasoning.set(key, 0);
    }
  } catch {
    // Telemetry may be disabled or rotated. Session metrics still work.
  } finally {
    stream.destroy();
  }
  return reasoning;
}

function lookupPrice(prices, provider, modelId) {
  if (!prices || typeof prices !== 'object' || !modelId) return undefined;
  const direct = provider ? prices[provider]?.[modelId] : undefined;
  if (direct) return direct;
  if (provider !== 'openai' && provider !== 'openai-compatible') return undefined;
  for (const [key, models] of Object.entries(prices)) {
    if (key === provider || !models || typeof models !== 'object') continue;
    if (Object.hasOwn(models, modelId)) return models[modelId];
  }
  return undefined;
}

async function sessionFiles(sessions) {
  const files = [];
  // Unlike glob, readdir reports an inaccessible sessions tree.
  for (const directory of await readdir(sessions, { withFileTypes: true })) {
    if (!directory.isDirectory() || directory.name.startsWith('.')) continue;
    let entries;
    try {
      entries = await readdir(join(sessions, directory.name), { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.name.endsWith('.messages.json')) continue;
      if (entry.isFile() || (!isWindows && entry.isSymbolicLink())) files.push(join(directory.name, entry.name));
    }
  }
  return files.sort();
}

async function fileVersion(path) {
  try {
    const info = await (isWindows ? lstat : stat)(path, { bigint: true });
    if (!info.isFile()) return null;
    const { mtimeNs, ctimeNs, size, ino } = info;
    return [mtimeNs, ctimeNs, size, ino].join(':');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'ELOOP') return null;
    throw error;
  }
}

async function logFileVersion(path) {
  try {
    if (isWindows && !(await lstat(dirname(path))).isDirectory()) return null;
    return await fileVersion(path);
  } catch {
    return null;
  }
}

export async function readUsage(prices, sessions = join(clineDataDir(), 'sessions'), now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const root = resolve(sessions);
  if (isWindows && resolve(await realpath(root)).toLowerCase() !== root.toLowerCase()) {
    throw new Error('Không đọc thư mục sessions qua liên kết.');
  }
  const log = join(root, '..', 'logs', 'cline.log');
  const files = await sessionFiles(root);
  const versions = [];
  for (const file of files) versions.push(await fileVersion(join(root, file)));
  const logVersion = await logFileVersion(log);
  const cacheKey = JSON.stringify([root, +start, +end, prices, files, versions, logVersion]);
  if (usageCache?.key === cacheKey) return structuredClone(usageCache.usage);

  const total = emptyTotals();
  const today = emptyTotals();
  const seen = new Set();
  const reasoning = logVersion === null ? new Map() : await readReasoning(log);

  for (const [index, file] of files.entries()) {
    if (versions[index] === null) continue;
    let contents;
    try {
      contents = await readFile(join(root, file), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'ELOOP') continue;
      throw error;
    }
    let session;
    try { session = JSON.parse(contents.replace(/^\uFEFF/, '')); } catch { continue; }
    const messages = Array.isArray(session) ? session : session?.messages;
    if (!Array.isArray(messages)) continue;
    const sessionId = session.sessionId ?? dirname(file);
    for (const [index, message] of messages.entries()) {
      if (!message?.metrics) continue;
      const tokens = Object.fromEntries(tokenFields.map(field => [field, count(message.metrics[field])]));
      if (!tokenFields.some(field => tokens[field] > 0)) continue;
      const key = JSON.stringify([sessionId, message.id ?? index]);
      if (seen.has(key)) continue;
      seen.add(key);
      tokens.inputTokens = Math.max(0, tokens.inputTokens - tokens.cacheReadTokens);
      const usage = usageKey(sessionId, message.modelInfo?.id, tokens.inputTokens,
        tokens.outputTokens, tokens.cacheReadTokens, tokens.cacheWriteTokens);
      tokens.outputTokens += reasoning.get(usage) ?? 0;
      reasoning.delete(usage);
      const price = lookupPrice(prices, message.modelInfo?.provider, message.modelInfo?.id);
      const cost = estimate(tokens, price);
      addUsage(total, tokens, cost);
      if (Number.isFinite(message.ts) && message.ts >= start.getTime() && message.ts < end.getTime()) {
        addUsage(today, tokens, cost);
      }
    }
  }
  const usage = { today, total };
  usageCache = { key: cacheKey, usage };
  return structuredClone(usage);
}

export async function readCline() {
  const config = await readJson(new URL('../quota.config.json', import.meta.url));
  const usage = await readUsage(config?.pricesUsdPerMillion).catch(() => null);
  if (!usage) return { available: false };
  return { usage, balance: [] };
}
