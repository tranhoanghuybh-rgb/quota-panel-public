const TOKENS_PER_MILLION = 1_000_000;
const FALLBACK_PROVIDER = 'openai-compatible';
const COMPACT_UNITS = [
  [1_000, 'k', '1M'],
  [1_000_000, 'M', '1B'],
  [1_000_000_000, 'B', null],
];

const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const normKey = v => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const validRate = v => (Number.isFinite(v) && v >= 0 ? v : null);
const validTokens = v => (Number.isFinite(v) && v > 0 ? v : 0);
const MAX_DATE_MS = 8.64e15;
const isOutsideDay = (day, ts) => Boolean(day && (!Number.isFinite(ts) || ts < day.start || ts >= day.end));

const defineProp = (target, key, value) => Object.defineProperty(target, key, {
  value, enumerable: true, writable: true, configurable: true,
});

function normalizePriceEntry(entry) {
  if (!isPlainObject(entry)) return null;
  const cacheMiss = validRate(entry.cacheMiss);
  const cacheHit = validRate(entry.cacheHit);
  const cacheWrite = entry.cacheWrite == null ? cacheMiss : (validRate(entry.cacheWrite) ?? Number.NaN);
  const output = validRate(entry.output);
  if (cacheMiss === null && cacheHit === null && validRate(cacheWrite) === null && output === null) return null;
  return { cacheMiss, cacheHit, cacheWrite, output, inputIncludesCache: entry.inputIncludesCache === true };
}

const copyPriceEntry = entry => (isPlainObject(entry) ? {
  cacheMiss: entry.cacheMiss ?? null,
  cacheHit: entry.cacheHit ?? null,
  cacheWrite: entry.cacheWrite ?? null,
  output: entry.output ?? null,
  inputIncludesCache: entry.inputIncludesCache === true,
} : null);

function readTableEntry(table, providerKey, modelKey) {
  if (!Object.hasOwn(table, providerKey)) return null;
  const bucket = table[providerKey];
  return isPlainObject(bucket) && Object.hasOwn(bucket, modelKey) ? copyPriceEntry(bucket[modelKey]) : null;
}

function splitTokenBuckets(usage, inputIncludesCache) {
  const inputTokens = validTokens(usage?.inputTokens);
  const cachedInputTokens = validTokens(usage?.cachedInputTokens ?? usage?.cacheReadTokens);
  const cacheWriteTokens = validTokens(usage?.cacheWriteTokens);
  const outputTokens = validTokens(usage?.outputTokens);
  if (!inputIncludesCache) {
    return { uncachedInput: inputTokens, billedCacheRead: cachedInputTokens, billedCacheWrite: cacheWriteTokens, outputTokens };
  }
  const afterRead = Math.max(0, inputTokens - cachedInputTokens);
  const includedWrite = Math.min(afterRead, cacheWriteTokens);
  return { uncachedInput: afterRead - includedWrite, billedCacheRead: cachedInputTokens, billedCacheWrite: includedWrite, outputTokens };
}

function localDayWindow(now) {
  if (!Number.isFinite(now) || Math.abs(now) > MAX_DATE_MS) return null;
  const start = new Date(now);
  if (Number.isNaN(start.getTime())) return null;
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const startMs = start.getTime();
  const endMs = end.getTime();
  return Number.isFinite(startMs) && Number.isFinite(endMs) ? { start: startMs, end: endMs } : null;
}

function formatCompactTokens(tokens) {
  const n = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (n < 1_000) return String(n);
  for (const [div, suffix, next] of COMPACT_UNITS) {
    const val = n / div;
    if (next && val >= 1_000) continue;
    const scaled = val < 100 ? Math.round(val * 10) / 10 : Math.round(val);
    return next && scaled >= 1_000 ? next : `${scaled}${suffix}`;
  }
  return `${Math.round(n / 1_000_000_000)}B`;
}

function formatUsdPart(summary) {
  if (!Number.isFinite(summary.totalUsd) || summary.totalUsd < 0) return null;
  const hasPriced = Number.isFinite(summary.pricedEntries) && summary.pricedEntries > 0;
  if (!hasPriced && summary.pricedEntries !== undefined) return null;
  return summary.totalUsd > 0 && summary.totalUsd < 0.01 ? '<$0.01' : `~$${summary.totalUsd.toFixed(2)}`;
}

export function loadPricingTable(configObj) {
  const raw = configObj?.pricesUsdPerMillion;
  const table = {};
  if (!isPlainObject(raw)) return table;
  for (const [provider, models] of Object.entries(raw)) {
    const pKey = normKey(provider);
    if (!pKey || !isPlainObject(models)) continue;
    const bucket = Object.hasOwn(table, pKey) ? table[pKey] : {};
    let count = Object.keys(bucket).length;
    for (const [model, entry] of Object.entries(models)) {
      const mKey = normKey(model);
      const normalized = mKey ? normalizePriceEntry(entry) : null;
      if (!normalized) continue;
      defineProp(bucket, mKey, normalized);
      count += 1;
    }
    if (count > 0 && !Object.hasOwn(table, pKey)) defineProp(table, pKey, bucket);
  }
  return table;
}

export function lookupModelPricing(table, query = {}) {
  if (!isPlainObject(table)) return null;
  const { provider, model } = isPlainObject(query) ? query : {};
  const normModel = normKey(model);
  if (!normModel) return null;
  const normProvider = normKey(provider);
  const direct = normProvider ? readTableEntry(table, normProvider, normModel) : null;
  if (direct) return direct;
  const fallback = readTableEntry(table, FALLBACK_PROVIDER, normModel);
  if (fallback || normProvider) return fallback;
  for (const key of Object.keys(table).sort()) {
    const found = readTableEntry(table, key, normModel);
    if (found) return found;
  }
  return null;
}

export function estimateUsageCostUsd(usage, pricing) {
  if (!isPlainObject(pricing)) return null;
  const b = splitTokenBuckets(usage, pricing.inputIncludesCache === true);
  if (b.uncachedInput + b.billedCacheRead + b.billedCacheWrite + b.outputTokens === 0) return 0;
  const buckets = [
    [b.uncachedInput, pricing.cacheMiss],
    [b.billedCacheRead, pricing.cacheHit],
    [b.billedCacheWrite, pricing.cacheWrite == null ? pricing.cacheMiss : pricing.cacheWrite],
    [b.outputTokens, pricing.output],
  ];
  let totalUsd = 0;
  let priced = false;
  for (const [qty, rate] of buckets) {
    if (qty <= 0 || !Number.isFinite(rate) || rate < 0) continue;
    totalUsd += (qty * rate) / TOKENS_PER_MILLION;
    priced = true;
  }
  return priced && Number.isFinite(totalUsd) && totalUsd >= 0 ? totalUsd : null;
}

function resolveDayFilter(opts) {
  if (opts == null || opts.now === undefined) return { active: false, day: null };
  return { active: true, day: localDayWindow(opts.now) };
}

function addEntryToSummary(summary, entry, pricingTable) {
  const model = typeof entry.model === 'string' && entry.model.trim() ? entry.model : entry.modelId;
  const pricing = lookupModelPricing(pricingTable, { provider: entry.provider, model });
  const b = splitTokenBuckets(entry, pricing?.inputIncludesCache === true);
  const entryTokens = b.uncachedInput + b.billedCacheRead + b.billedCacheWrite + b.outputTokens;
  if (entryTokens === 0) return;
  summary.totalTokens += entryTokens;
  const cost = estimateUsageCostUsd(entry, pricing);
  if (cost !== null && Number.isFinite(cost)) {
    summary.totalUsd += cost;
    summary.pricedEntries += 1;
  } else summary.unpricedEntries += 1;
}

export function summarizeDailyUsage(entries, pricingTable, opts = {}) {
  const summary = { totalUsd: 0, totalTokens: 0, pricedEntries: 0, unpricedEntries: 0, hasUsage: false };
  if (!Array.isArray(entries) || entries.length === 0) return summary;
  const { active, day } = resolveDayFilter(opts);
  if (active && !day) return summary;
  for (const entry of entries) {
    if (isPlainObject(entry) && !isOutsideDay(day, entry.ts)) addEntryToSummary(summary, entry, pricingTable);
  }
  summary.hasUsage = summary.totalTokens > 0 || summary.totalUsd > 0;
  return summary;
}

export function formatDailyCostSummary(summary, locale = 'vi') {
  if (!isPlainObject(summary) || !summary.hasUsage) return '';
  const isEn = typeof locale === 'string' && /^en(?:$|[-_])/i.test(locale.trim());
  const prefix = isEn ? 'Today:' : 'Hôm nay:';
  const totalTokens = validTokens(summary.totalTokens);
  const roundedTokens = Math.round(totalTokens);
  const tokenWord = isEn ? (roundedTokens === 1 ? 'token' : 'tokens') : 'token';
  const tokensPart = `${formatCompactTokens(totalTokens)} ${tokenWord}`;
  const usdPart = formatUsdPart(summary);
  return usdPart ? `${prefix} ${usdPart} · ${tokensPart}` : `${prefix} ${tokensPart}`;
}
