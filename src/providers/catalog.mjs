const POOL_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
const POOL_ID_MAX_LEN = 48;
const POOL_NAME_MAX_LEN = 80;
const RESERVED_POOL_ID_RE = /^(?:codex|cline|auto|codex(?:-acc)?[0-9]+|cline[0-9]+|cline-.*)$/;

function makeMorePreset(id, name, baseUrl, preservePath) {
  return Object.freeze({
    id,
    group: 'more',
    name,
    baseUrl,
    protocol: 'openai',
    supportsBalance: false,
    preservePath,
    isCustom: false,
    placeholderUrl: baseUrl,
  });
}

export const SUBSCRIPTION_PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'codex', name: 'ChatGPT Plus / Pro', i18nKey: 'addModal.planChatgpt',
    engine: 'codex', phase: 1, comingSoon: false,
  }),
  Object.freeze({
    id: 'claude', name: 'Claude Pro / Max', i18nKey: 'addModal.planClaude',
    hintI18nKey: 'addModal.planClaudeHint',
    engine: 'claude', phase: 2, comingSoon: false,
  }),
  Object.freeze({
    id: 'gemini', name: 'Gemini CLI', i18nKey: 'addModal.planGemini',
    hintI18nKey: 'addModal.planGeminiHint',
    engine: 'gemini', phase: 2, comingSoon: false,
  }),
]);

export const API_PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'deepseek', group: 'popular', name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1', protocol: 'openai',
    supportsBalance: true, preservePath: false, isCustom: false,
    placeholderUrl: 'https://api.deepseek.com/v1', i18nKey: 'addModal.apiDeepseek',
  }),
  Object.freeze({
    id: 'openrouter', group: 'popular', name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1', protocol: 'openai',
    supportsBalance: true, preservePath: false, isCustom: false,
    placeholderUrl: 'https://openrouter.ai/api/v1', i18nKey: 'addModal.apiOpenrouter',
  }),
  Object.freeze({
    id: 'openai', group: 'popular', name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1', protocol: 'openai',
    supportsBalance: false, preservePath: false, isCustom: false,
    placeholderUrl: 'https://api.openai.com/v1', i18nKey: 'addModal.apiOpenai',
  }),
  Object.freeze({
    id: 'anthropic', group: 'popular', name: 'Anthropic (Claude)',
    baseUrl: 'https://api.anthropic.com/v1', protocol: 'anthropic',
    supportsBalance: false, preservePath: false, isCustom: false,
    placeholderUrl: 'https://api.anthropic.com/v1', i18nKey: 'addModal.apiAnthropic',
  }),
  Object.freeze({
    id: 'gemini', group: 'popular', name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', protocol: 'openai',
    supportsBalance: false, preservePath: true, isCustom: false,
    placeholderUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', i18nKey: 'addModal.apiGemini',
  }),
  Object.freeze({
    id: 'custom', group: 'popular',
    name: 'Third-party / Custom URL (e.g. deploy.com)',
    labelVi: 'Trang trung gian / URL riêng (vd: deploy.com)',
    labelEn: 'Third-party / Custom URL (e.g. deploy.com)',
    baseUrl: '', protocol: 'openai',
    supportsBalance: false, preservePath: false, isCustom: true,
    placeholderUrl: 'https://api.deploy.com/v1',
    i18nKey: 'addModal.apiCustom', hintI18nKey: 'addModal.apiCustomHint',
  }),
  makeMorePreset('xai', 'xAI', 'https://api.x.ai/v1', false),
  makeMorePreset('groq', 'Groq', 'https://api.groq.com/openai/v1', true),
  makeMorePreset('mistral', 'Mistral', 'https://api.mistral.ai/v1', false),
  makeMorePreset('qwen', 'Qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', true),
  makeMorePreset('kimi', 'Kimi', 'https://api.moonshot.cn/v1', false),
  makeMorePreset('glm', 'GLM', 'https://open.bigmodel.cn/api/paas/v4', true),
  makeMorePreset('together', 'Together', 'https://api.together.xyz/v1', false),
  makeMorePreset('fireworks', 'Fireworks', 'https://api.fireworks.ai/inference/v1', true),
  makeMorePreset('siliconflow', 'SiliconFlow', 'https://api.siliconflow.cn/v1', false),
  makeMorePreset('perplexity', 'Perplexity', 'https://api.perplexity.ai', true),
]);

const API_PRESET_MAP = new Map(API_PROVIDERS.map(preset => [preset.id, preset]));
const POPULAR_PROVIDERS = API_PROVIDERS.filter(preset => preset.group === 'popular');
const MORE_PROVIDERS = API_PROVIDERS.filter(preset => preset.group === 'more');

export function getProviderPreset(id) {
  if (typeof id !== 'string') return null;
  const key = id.trim().toLowerCase();
  return key ? (API_PRESET_MAP.get(key) ?? null) : null;
}

export function listApiProviderGroups() {
  return {
    popular: [...POPULAR_PROVIDERS],
    more: [...MORE_PROVIDERS],
  };
}

function toUsedIdSet(existingIds) {
  const used = new Set();
  if (!existingIds || typeof existingIds === 'string' || typeof existingIds[Symbol.iterator] !== 'function') {
    return used;
  }
  for (const item of existingIds) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (normalized) used.add(normalized);
  }
  return used;
}

function sanitizeBasePoolId(providerId) {
  const raw = typeof providerId === 'string' ? providerId : '';
  let slug = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) return 'api';
  if (!/^[a-z]/.test(slug) || RESERVED_POOL_ID_RE.test(slug)) {
    slug = `api-${slug}`;
  }
  let base = slug.slice(0, POOL_ID_MAX_LEN).replace(/-+$/g, '') || 'api';
  if (RESERVED_POOL_ID_RE.test(base)) {
    base = `api-${base}`.slice(0, POOL_ID_MAX_LEN).replace(/-+$/g, '');
  }
  return base;
}

export function generatePoolId(providerId, existingIds = []) {
  const used = toUsedIdSet(existingIds);
  const base = sanitizeBasePoolId(providerId);
  if (!used.has(base) && !RESERVED_POOL_ID_RE.test(base)) return base;
  let n = 2;
  for (;;) {
    const suffix = `-${n}`;
    const maxPrefixLen = POOL_ID_MAX_LEN - suffix.length;
    const prefix = base.slice(0, maxPrefixLen).replace(/-+$/g, '') || 'api';
    const candidate = `${prefix}${suffix}`;
    if (!used.has(candidate) && !RESERVED_POOL_ID_RE.test(candidate)) return candidate;
    n += 1;
  }
}

function formatCopyName(pool, provider, copySuffix) {
  const rawName = typeof pool?.name === 'string' ? pool.name.trim() : '';
  const baseName = rawName || getProviderPreset(provider)?.name || 'API Account';
  const cleanSuffix = typeof copySuffix === 'string' && copySuffix.trim() ? copySuffix.trim() : 'copy';
  const tag = ` (${cleanSuffix})`;
  if (tag.length >= POOL_NAME_MAX_LEN) {
    return `(${cleanSuffix.slice(0, POOL_NAME_MAX_LEN - 2).trimEnd()})`;
  }
  const maxBase = POOL_NAME_MAX_LEN - tag.length;
  const trimmedBase = baseName.length <= maxBase ? baseName : baseName.slice(0, maxBase).trimEnd();
  return `${trimmedBase}${tag}`.trim();
}

function clampMaxParallel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 4;
  return Math.min(64, Math.max(1, Math.trunc(value)));
}

function normalizeProviderId(value) {
  if (typeof value !== 'string') return 'custom';
  const normalized = value.trim().toLowerCase();
  return POOL_ID_RE.test(normalized) ? normalized : 'custom';
}

export function duplicatePoolTemplate(pool, existingIds = [], options = {}) {
  const provider = normalizeProviderId(pool?.provider);
  const mergedExisting = toUsedIdSet(existingIds);
  if (typeof pool?.id === 'string' && pool.id.trim()) {
    mergedExisting.add(pool.id.trim().toLowerCase());
  }
  const rawBase = pool?.base_url ?? pool?.baseUrl;
  const baseUrl = typeof rawBase === 'string' && rawBase.trim() ? rawBase.trim() : null;
  const model = typeof pool?.model === 'string' && pool.model.trim() ? pool.model.trim() : null;
  return {
    version: 1,
    id: generatePoolId(provider, mergedExisting),
    name: formatCopyName(pool, provider, options?.copySuffix),
    engine: 'openai-compatible',
    provider,
    model,
    base_url: baseUrl,
    key_env: null,
    max_parallel: clampMaxParallel(pool?.max_parallel),
    enabled: typeof pool?.enabled === 'boolean' ? pool.enabled : true,
  };
}
