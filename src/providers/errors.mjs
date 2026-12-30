const REDACTED = '[REDACTED]';

const PEM_START = '-----' + 'BEGIN [A-Z0-9 ]*' + 'PRIVATE KEY' + '-----';
const PEM_END = '-----' + 'END [A-Z0-9 ]*' + 'PRIVATE KEY' + '-----';
const PEM_KEY_RE = new RegExp(PEM_START + '[\\s\\S]*?(?:' + PEM_END + '|$)', 'g');

const PY_TRACEBACK_RE = /Traceback \(most recent call last\):[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*(?:\r?\n)?/gi;
const PY_FILE_FRAME_RE = /(?:^|\r?\n)[ \t]+File[ \t]+"[^"\r\n]+",[ \t]+line[ \t]+\d+[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/g;
const JS_STACK_LINE_RE = /\r?\n[ \t]+at[ \t]+[^\r\n]*/g;
const JS_STACK_HEAD_RE = /^[ \t]+at[ \t]+[^\r\n]*(?:\r?\n)?/gm;

const HEADER_SECRET_RE = /(?<![?&])\b(x-api-key|api-key|authorization)['"]?[ \t]*[:=][ \t]*(?:(bearer)[ \t]+)?(?:(?:basic|token|apikey)[ \t]+)?(?:'[^'\r\n]+'|"[^"\r\n]+"|(?:[^\s&'",;)}\]\[]|\[REDACTED\])+)/gi;
const BEARER_RE = /\bbearer[ \t]+(?:[^\s'",;)}\]\[]|\[REDACTED\])+/gi;
const QUERY_SECRET_RE = /(^|[?&\s,;({['"])(x-api-key|api[_-]?key|apikey|access_token|token)=(?:'[^'\r\n]+'|"[^"\r\n]+"|(?:[^\s&#'",;)}\]\[]|\[REDACTED\])+)/gi;
const URL_KEY_PARAM_RE = /([?&])(key)=(?:'[^'\r\n]+'|"[^"\r\n]+"|(?:[^\s&#'",;)}\]\[]|\[REDACTED\])+)/gi;
const URL_USERINFO_RE = /(https?:\/\/)([^/\s@"'<>?#]+)@/gi;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g;

const KEY_SHAPE_RES = [
  new RegExp('\\b' + 'sk' + '-ant-[A-Za-z0-9_-]{8,}', 'g'),
  new RegExp('\\b' + 'sk' + '-proj-[A-Za-z0-9_-]{8,}', 'g'),
  new RegExp('\\b' + 'sk' + '-or-v1-[A-Za-z0-9_-]{8,}', 'g'),
  new RegExp('\\b' + 'sk' + '-[A-Za-z0-9_-]{16,}', 'g'),
  new RegExp('\\b' + 'AI' + 'za[0-9A-Za-z_-]{8,}', 'g'),
  new RegExp('\\b' + 'github' + '_pat_[A-Za-z0-9_]{8,}', 'g'),
  new RegExp('\\b' + 'gh' + '[pousr]_[A-Za-z0-9_]{8,}', 'g'),
  new RegExp('\\b' + 'gsk' + '_[A-Za-z0-9_-]{8,}', 'g'),
  new RegExp('\\b' + 'xai' + '-[A-Za-z0-9_-]{8,}', 'g'),
  new RegExp('\\b' + 'hf' + '_[A-Za-z0-9_-]{8,}', 'g'),
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
];

const URL_ERROR_CODES = new Set(['LOCAL_HOST_BLOCKED', 'INSECURE_HTTP', 'INVALID_URL', 'EMPTY_URL']);

const DIRECT_RULES = [
  { status: 401, code: 'AUTH', out: { code: 'AUTH', severity: 'error', i18nKey: 'err.auth', action: 'editKey' } },
  { status: 402, code: 'PAYMENT', out: { code: 'PAYMENT', severity: 'error', i18nKey: 'err.payment', action: 'checkBilling' } },
  { status: 403, code: 'FORBIDDEN', out: { code: 'FORBIDDEN', severity: 'error', i18nKey: 'err.forbidden', action: 'editKey' } },
];

const CODE_I18N_MAP = Object.freeze(Object.assign(Object.create(null), {
  LOCAL_HOST_BLOCKED: 'apiForm.localBlocked',
  INSECURE_HTTP: 'apiForm.insecureHttp',
}));

const WAVE1A_I18N_MAP = Object.freeze(Object.assign(Object.create(null), {
  'err.auth': 'error.401',
  'err.payment': 'error.402',
  'err.forbidden': 'error.403',
  'err.rateLimit': 'error.429',
  'err.server': 'error.5xx',
  'err.timeout': 'error.timeout',
  'err.invalidUrl': 'apiForm.invalidUrl',
  'err.network': 'error.offline',
}));

const FORBIDDEN_VI = 'API Key không có quyền truy cập dịch vụ này. Hãy kiểm tra lại key.';
const FORBIDDEN_EN = 'This API key does not have permission to access this endpoint.';

const FALLBACK_MESSAGES = Object.freeze(Object.assign(Object.create(null), {
  AUTH: 'Your API key or sign-in expired. Please update it to continue.',
  PAYMENT: 'Out of credit or billing limit reached. Add balance to continue.',
  FORBIDDEN: FORBIDDEN_EN,
  RATE_LIMIT: 'Temporary usage limit reached. This account is resting automatically.',
  SERVER: 'The provider is busy right now. Please try again in a few minutes.',
  TIMEOUT: 'The request took too long. Check your connection and try again.',
  LOCAL_HOST_BLOCKED: 'Local or private network URLs are not allowed. Use a public HTTPS endpoint.',
  INSECURE_HTTP: 'Unencrypted HTTP URLs are not allowed. Use a URL starting with https://.',
  INVALID_URL: 'Enter a valid URL starting with https://.',
  EMPTY_URL: 'Please enter a server URL starting with https://.',
  CONFLICT: 'Settings were updated elsewhere. Reload and save again.',
  SAVE_FAILED: 'Something went wrong. Please try again.',
  READ_ONLY: 'Something went wrong. Please try again.',
  UNKNOWN: 'Something went wrong. Please try again.',
  NETWORK: 'No internet connection. Check your Wi-Fi or network cable.',
}));

export const ACTION_I18N_KEYS = Object.freeze({
  editKey: 'error.actionUpdateKey',
  checkBilling: 'error.actionTopUp',
  retry: 'error.actionRetry',
});

function toInputString(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  if (input instanceof Error) return typeof input.message === 'string' ? input.message : '';
  try { return String(input); } catch { return ''; }
}

function stripStackTraces(text) {
  let out = text.replace(PY_TRACEBACK_RE, '').replace(PY_FILE_FRAME_RE, '');
  out = out.replace(JS_STACK_LINE_RE, '').replace(JS_STACK_HEAD_RE, '');
  return out === text ? out : out.trim();
}

function scrubPatterns(text) {
  let out = text.replace(PEM_KEY_RE, REDACTED).replace(URL_USERINFO_RE, `$1${REDACTED}@`);
  out = out.replace(HEADER_SECRET_RE, (_, header, bearer) => (
    bearer ? `${header}: Bearer ${REDACTED}` : `${header}: ${REDACTED}`
  ));
  out = out.replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(QUERY_SECRET_RE, `$1$2=${REDACTED}`)
    .replace(URL_KEY_PARAM_RE, `$1$2=${REDACTED}`);
  for (const re of KEY_SHAPE_RES) out = out.replace(re, REDACTED);
  return out;
}

function scrubExtraSecrets(text, extraSecrets) {
  if (!Array.isArray(extraSecrets) || extraSecrets.length === 0) return text;
  const secrets = [...new Set(extraSecrets.filter(s => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  let parts = text.split(REDACTED);
  for (const secret of secrets) parts = parts.flatMap(part => part.split(secret));
  return parts.join(REDACTED);
}

export function redactSecrets(text, extraSecrets = []) {
  try {
    const raw = toInputString(text);
    return raw ? scrubExtraSecrets(scrubPatterns(stripStackTraces(raw)), extraSecrets) : '';
  } catch {
    return '';
  }
}

const normalizeRetryAfter = ms => (Number.isFinite(ms) && ms >= 0 ? ms : undefined);
const isRateLimit = (status, code) => status === 429 || code === 'RATE_LIMIT' || code === 'QUOTA';
const isServerError = (status, code) => (Number.isFinite(status) && status >= 500) || code === 'SERVER';

function matchDirectRule(status, code) {
  for (const rule of DIRECT_RULES) {
    if (status === rule.status || code === rule.code) return { ...rule.out };
  }
  return null;
}

export function classifyApiError(input = {}) {
  const { status, code, retryAfterMs, exitCode } = input && typeof input === 'object' ? input : {};
  if (exitCode === 78) return { code: 'EXIT_78', severity: 'silent', i18nKey: null, action: null };
  const direct = matchDirectRule(status, code);
  if (direct) return direct;
  if (isRateLimit(status, code)) {
    return { code: 'RATE_LIMIT', severity: 'resting', i18nKey: 'err.rateLimit', action: null, retryAfterMs: normalizeRetryAfter(retryAfterMs) };
  }
  if (isServerError(status, code)) return { code: 'SERVER', severity: 'error', i18nKey: 'err.server', action: 'retry' };
  if (code === 'TIMEOUT') return { code: 'TIMEOUT', severity: 'error', i18nKey: 'err.timeout', action: 'retry' };
  if (code === 'CONFLICT') return { code: 'CONFLICT', severity: 'error', i18nKey: 'error.conflict', action: 'retry' };
  if (code === 'SAVE_FAILED' || code === 'READ_ONLY' || code === 'UNKNOWN') {
    return { code, severity: 'error', i18nKey: 'error.unknown', action: null };
  }
  if (URL_ERROR_CODES.has(code)) return { code, severity: 'error', i18nKey: 'err.invalidUrl', action: 'editUrl' };
  return { code: 'NETWORK', severity: 'error', i18nKey: 'err.network', action: 'retry' };
}

function tryTranslate(t, key, params) {
  if (typeof t !== 'function' || !key) return '';
  try {
    const value = t(key, params);
    return typeof value === 'string' && value.length > 0 && value !== key ? value : '';
  } catch {
    return '';
  }
}

function interpolate(template, params) {
  return template.replace(PLACEHOLDER_RE, (match, key) => (
    Object.hasOwn(params, key) && params[key] != null ? String(params[key]) : match
  ));
}

function resolveTranslatedText(classified, t, params) {
  const direct = tryTranslate(t, classified.i18nKey, params);
  if (direct) return direct;
  if (classified.i18nKey === 'err.invalidUrl' && Object.hasOwn(CODE_I18N_MAP, classified.code)) {
    const specific = tryTranslate(t, CODE_I18N_MAP[classified.code], params);
    if (specific) return specific;
  }
  const wave1aKey = Object.hasOwn(WAVE1A_I18N_MAP, classified.i18nKey) ? WAVE1A_I18N_MAP[classified.i18nKey] : '';
  const mapped = tryTranslate(t, wave1aKey, params);
  if (mapped) return mapped;
  if (classified.i18nKey === 'err.forbidden' && typeof t === 'function') {
    return tryTranslate(t, 'common.cancel') === 'Hủy' ? FORBIDDEN_VI : FORBIDDEN_EN;
  }
  const fallback = Object.hasOwn(FALLBACK_MESSAGES, classified.code) ? FALLBACK_MESSAGES[classified.code] : 'Something went wrong. Please try again.';
  return interpolate(fallback, params);
}

export function formatFriendlyError(classified, t, params = {}) {
  if (!classified || typeof classified !== 'object') return '';
  if (classified.severity === 'silent' || classified.code === 'EXIT_78' || typeof classified.i18nKey !== 'string' || !classified.i18nKey) {
    return '';
  }
  const safeParams = params && typeof params === 'object' ? params : {};
  const extraSecrets = Array.isArray(safeParams.extraSecrets) ? safeParams.extraSecrets : [];
  return redactSecrets(resolveTranslatedText(classified, t, safeParams), extraSecrets);
}
