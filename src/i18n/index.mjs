import { en } from './en.mjs';
import { vi } from './vi.mjs';

export const LOCALE_PREFERENCES = Object.freeze(['auto', 'vi', 'en']);
export const SUPPORTED_LOCALES = Object.freeze(['vi', 'en']);

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g;
const VI_LOCALE_RE = /^vi(?:$|[-_])/i;
const EN_LOCALE_RE = /^en(?:$|[-_])/i;

function defaultPlatform() {
  if (typeof process !== 'undefined' && typeof process?.platform === 'string') {
    return process.platform;
  }
  if (typeof navigator !== 'undefined') {
    const info = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
    if (/mac/i.test(info)) return 'darwin';
  }
  return 'linux';
}

function normalizePreference(raw) {
  if (typeof raw !== 'string') return 'auto';
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'auto') return 'auto';
  if (VI_LOCALE_RE.test(cleaned)) return 'vi';
  if (EN_LOCALE_RE.test(cleaned)) return 'en';
  return 'auto';
}

export function normalizeLocale(raw) {
  if (typeof raw !== 'string') return 'en';
  return VI_LOCALE_RE.test(raw.trim()) ? 'vi' : 'en';
}

export function resolveLocale(preference = 'auto', hostLocale = 'en') {
  const pref = normalizePreference(preference);
  if (pref === 'vi' || pref === 'en') return pref;
  return normalizeLocale(hostLocale);
}

export function detectIncognitoShortcut(platform = defaultPlatform()) {
  return typeof platform === 'string' && platform.trim().toLowerCase() === 'darwin'
    ? 'Cmd+Shift+N'
    : 'Ctrl+Shift+N';
}

export function formatMessage(template, params = {}) {
  if (typeof template !== 'string') {
    return template == null ? '' : String(template);
  }
  if (!params || typeof params !== 'object') {
    return template;
  }
  return template.replace(PLACEHOLDER_RE, (match, name) => {
    if (!Object.hasOwn(params, name)) return match;
    const value = params[name];
    return value === undefined || value === null ? match : String(value);
  });
}

export function getDictionary(locale) {
  return normalizeLocale(locale) === 'vi' ? vi : en;
}

export function createTranslator(options = {}) {
  const { preference = 'auto', hostLocale = 'en' } = options ?? {};
  const normalizedPreference = normalizePreference(preference);
  const locale = resolveLocale(normalizedPreference, hostLocale);
  const dict = getDictionary(locale);

  function t(key, params = {}) {
    if (typeof key !== 'string' || !key) return '';
    const template = Object.hasOwn(dict, key)
      ? dict[key]
      : (Object.hasOwn(en, key) ? en[key] : key);
    return formatMessage(template, params);
  }

  return Object.freeze({
    locale,
    preference: normalizedPreference,
    dict,
    t,
  });
}

export { VIETNAM_TIMEZONES, detectLocalLocale, detectSystemLocale } from './detect.mjs';
export { vi, en };
