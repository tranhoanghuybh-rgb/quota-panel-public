export const VIETNAM_TIMEZONES = Object.freeze(['Asia/Ho_Chi_Minh', 'Asia/Saigon']);

const VI_LOCALE_RE = /^vi(?:$|[-_])/i;
const EN_LOCALE_RE = /^en(?:$|[-_])/i;
const VI_TIMEZONE_RE = /^asia\/(?:ho_chi_minh|saigon)$/i;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function detectLocalLocale(options = {}) {
  const {
    vscodeLanguage = '',
    env = {},
    intlLocale = '',
    timeZone = '',
  } = options ?? {};

  const ideLang = cleanString(vscodeLanguage);
  if (ideLang) {
    if (VI_LOCALE_RE.test(ideLang)) return 'vi';
    if (!EN_LOCALE_RE.test(ideLang)) return 'en';
  }

  const candidates = [env?.LC_ALL, env?.LC_MESSAGES, env?.LANG, intlLocale];
  for (const candidate of candidates) {
    const cleaned = cleanString(candidate);
    if (cleaned && VI_LOCALE_RE.test(cleaned)) return 'vi';
  }

  if (VI_TIMEZONE_RE.test(cleanString(timeZone))) return 'vi';
  return 'en';
}

export function detectSystemLocale(vscodeLanguage = '') {
  let intlLocale = '';
  let timeZone = '';
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions();
    intlLocale = cleanString(resolved?.locale);
    timeZone = cleanString(resolved?.timeZone);
  } catch {
    // Ignore unavailable Intl runtime metadata.
  }
  const env = typeof process !== 'undefined' && process?.env ? process.env : {};
  return detectLocalLocale({ vscodeLanguage, env, intlLocale, timeZone });
}
