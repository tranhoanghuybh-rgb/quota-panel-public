import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import enDefault, { en } from './i18n/en.mjs';
import extraEnDefault, { extraEn } from './i18n/extra-en.mjs';
import extraViDefault, { extraVi } from './i18n/extra-vi.mjs';
import viDefault, { vi } from './i18n/vi.mjs';
import { classifyApiError, formatFriendlyError } from './providers/errors.mjs';
import {
  LOCALE_PREFERENCES,
  SUPPORTED_LOCALES,
  VIETNAM_TIMEZONES,
  createTranslator,
  detectIncognitoShortcut,
  detectLocalLocale,
  detectSystemLocale,
  formatMessage,
  getDictionary,
  normalizeLocale,
  resolveLocale,
} from './i18n/index.mjs';

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g;

function extractPlaceholders(text) {
  return [...new Set([...text.matchAll(PLACEHOLDER_RE)].map(match => match[1]))].sort();
}

function readJsonRelative(relPath) {
  return JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'));
}

describe('i18n dictionaries (VI/EN parity and copy invariants)', () => {
  it('exports frozen flat string dictionaries with 100% key and placeholder parity', () => {
    assert.strictEqual(viDefault, vi);
    assert.strictEqual(enDefault, en);
    assert.ok(Object.isFrozen(vi));
    assert.ok(Object.isFrozen(en));

    const viKeys = Object.keys(vi).sort();
    const enKeys = Object.keys(en).sort();
    assert.ok(viKeys.length > 0);
    assert.deepEqual(viKeys, enKeys);

    for (const key of viKeys) {
      assert.equal(typeof vi[key], 'string', `vi["${key}"] must be a string`);
      assert.equal(typeof en[key], 'string', `en["${key}"] must be a string`);
      assert.ok(vi[key].trim().length > 0, `vi["${key}"] must be non-empty`);
      assert.ok(en[key].trim().length > 0, `en["${key}"] must be non-empty`);
      assert.deepEqual(
        extractPlaceholders(vi[key]),
        extractPlaceholders(en[key]),
        `placeholder mismatch for key "${key}"`,
      );
    }
  });

  it('enforces required labels, short tab names, and reassuring UX copy', () => {
    assert.equal(vi['tab.quota'], 'Hạn mức');
    assert.equal(vi['tab.accounts'], 'Tài khoản');
    assert.equal(vi['tab.settings'], 'Cài đặt');
    assert.equal(en['tab.quota'], 'Quota');
    assert.equal(en['tab.accounts'], 'Accounts');
    assert.equal(en['tab.settings'], 'Settings');

    for (const key of ['header.quickGuide', 'empty.quickGuide', 'settings.quickGuideBtn', 'guide.title']) {
      assert.equal(vi[key], 'Hướng dẫn nhanh');
      assert.equal(en[key], 'Quick Guide');
      assert.notEqual(vi[key], '?');
      assert.notEqual(en[key], '?');
    }

    assert.equal(vi['empty.addAccount'], '+ Thêm tài khoản / API');
    assert.equal(en['empty.addAccount'], '+ Add account / API');
    assert.match(vi['deleteModal.body'], /chỉ gỡ khỏi Quota Panel, không ảnh hưởng tài khoản thật/i);
    assert.match(en['deleteModal.body'], /only removes it from Quota Panel and does not affect your real account/i);
    assert.ok(vi['login.incognitoTip'].includes('{shortcut}'));
    assert.ok(en['login.incognitoTip'].includes('{shortcut}'));
    assert.ok(vi['addModal.apiCustomHint'].includes('deploy.com'));
    assert.ok(en['addModal.apiCustomHint'].includes('deploy.com'));

    for (const errKey of ['error.401', 'error.402', 'error.429', 'error.5xx', 'error.timeout', 'error.offline', 'error.resting', 'error.cooldown']) {
      assert.ok(Object.hasOwn(vi, errKey), `missing ${errKey} in vi`);
      assert.ok(Object.hasOwn(en, errKey), `missing ${errKey} in en`);
    }

    const phase2Keys = [
      'settings.alertsTitle', 'settings.alertsEnable', 'settings.alertsQuotaLabel',
      'settings.alertsBalanceLabel', 'settings.alertsSaveBtn', 'settings.alertsSaved',
      'settings.backupTitle', 'settings.backupNote', 'settings.backupExportBtn',
      'settings.backupExportDone', 'settings.backupRestoreBtn', 'settings.backupRestorePlaceholder',
      'settings.backupPreviewBtn', 'settings.backupPreviewSummary', 'settings.backupApplyBtn',
      'settings.backupApplied', 'settings.backupAppliedKeysNote', 'settings.backupSkippedNote',
      'settings.backupInvalid',
      'settings.updateTitle', 'settings.updateCheckBtn', 'settings.updateChecking',
      'settings.updateUpToDate', 'settings.updateAvailable', 'settings.updateOpenBtn',
      'settings.updateDismissBtn',
      'addModal.planClaudeHint', 'addModal.planGeminiHint',
    ];
    for (const key of phase2Keys) {
      assert.ok(Object.hasOwn(vi, key), `missing Phase 2 key "${key}" in vi`);
      assert.ok(Object.hasOwn(en, key), `missing Phase 2 key "${key}" in en`);
    }
    assert.match(vi['settings.backupNote'], /0%\s*API Key/i);
    assert.match(en['settings.backupNote'], /0%\s*API keys/i);
    assert.deepEqual(extractPlaceholders(vi['settings.backupPreviewSummary']), ['add', 'keys', 'update']);
    assert.deepEqual(extractPlaceholders(en['settings.backupPreviewSummary']), ['add', 'keys', 'update']);
    assert.deepEqual(extractPlaceholders(vi['settings.updateAvailable']), ['version']);
    assert.deepEqual(extractPlaceholders(en['settings.updateAvailable']), ['version']);
  });
});

describe('locale detection, resolution, and dictionary lookup', () => {
  it('exposes frozen preference and supported locale lists', () => {
    assert.deepEqual(LOCALE_PREFERENCES, ['auto', 'vi', 'en']);
    assert.deepEqual(SUPPORTED_LOCALES, ['vi', 'en']);
    assert.ok(Object.isFrozen(LOCALE_PREFERENCES));
    assert.ok(Object.isFrozen(SUPPORTED_LOCALES));
  });

  it('normalizes Vietnamese variants to vi and everything else to en', () => {
    for (const input of ['vi', 'vi-VN', 'vi_VN', 'VI', 'VI-vn', '  vi_VN  ', 'vi-Latn-VN']) {
      assert.equal(normalizeLocale(input), 'vi', `expected vi for ${JSON.stringify(input)}`);
    }
    for (const input of ['en', 'en-US', 'en_GB', 'fr', 'ja-JP', 'zh-CN', 'vivaldi', '', '   ', null, undefined, 42]) {
      assert.equal(normalizeLocale(input), 'en', `expected en for ${JSON.stringify(input)}`);
    }
  });

  it('resolves explicit preference over hostLocale and falls back on auto', () => {
    assert.equal(resolveLocale('auto', 'vi-VN'), 'vi');
    assert.equal(resolveLocale('auto', 'vi_VN'), 'vi');
    assert.equal(resolveLocale('auto', 'en-US'), 'en');
    assert.equal(resolveLocale('auto', 'de-DE'), 'en');
    assert.equal(resolveLocale('vi', 'en-US'), 'vi');
    assert.equal(resolveLocale('en', 'vi-VN'), 'en');
    assert.equal(resolveLocale(undefined, 'vi-VN'), 'vi');
    assert.equal(resolveLocale('unknown', 'vi-VN'), 'vi');
    assert.equal(resolveLocale(), 'en');
  });

  it('returns the matching dictionary from getDictionary', () => {
    assert.strictEqual(getDictionary('vi'), vi);
    assert.strictEqual(getDictionary('vi-VN'), vi);
    assert.strictEqual(getDictionary('en'), en);
    assert.strictEqual(getDictionary('fr-FR'), en);
  });
});

describe('formatMessage, detectIncognitoShortcut, and createTranslator', () => {
  it('substitutes placeholders safely without regex injection or prototype leaks', () => {
    assert.equal(formatMessage('Hello {name}!', { name: 'World' }), 'Hello World!');
    assert.equal(formatMessage('{pct}% · {count} items', { pct: 0, count: 3 }), '0% · 3 items');
    assert.equal(formatMessage('Keep {unknown} intact', { known: 'yes' }), 'Keep {unknown} intact');
    assert.equal(formatMessage('Nullish {a} {b}', { a: undefined, b: null }), 'Nullish {a} {b}');
    assert.equal(formatMessage('Empty [{v}]', { v: '' }), 'Empty []');
    assert.equal(formatMessage('Special {val}', { val: '$& $$ $1 $\'' }), 'Special $& $$ $1 $\'');
    assert.equal(formatMessage('Proto {toString} {constructor}', {}), 'Proto {toString} {constructor}');
    assert.equal(formatMessage('Plain text', null), 'Plain text');
    assert.equal(formatMessage(null, { a: 1 }), '');
  });

  it('detects platform-specific incognito shortcut', () => {
    assert.equal(detectIncognitoShortcut('darwin'), 'Cmd+Shift+N');
    assert.equal(detectIncognitoShortcut('DARWIN'), 'Cmd+Shift+N');
    assert.equal(detectIncognitoShortcut('linux'), 'Ctrl+Shift+N');
    assert.equal(detectIncognitoShortcut('win32'), 'Ctrl+Shift+N');
    assert.equal(detectIncognitoShortcut('freebsd'), 'Ctrl+Shift+N');
    assert.equal(detectIncognitoShortcut(''), 'Ctrl+Shift+N');
    const expectedCurrent = process.platform === 'darwin' ? 'Cmd+Shift+N' : 'Ctrl+Shift+N';
    assert.equal(detectIncognitoShortcut(), expectedCurrent);
  });

  it('creates a translator with interpolation and graceful fallback', () => {
    const trVi = createTranslator({ preference: 'auto', hostLocale: 'vi-VN' });
    assert.equal(trVi.locale, 'vi');
    assert.equal(trVi.preference, 'auto');
    assert.strictEqual(trVi.dict, vi);
    assert.equal(
      trVi.t('statusBar.ready', { pct: 78, name: 'Acc chính' }),
      'AI: 78% · Acc chính',
    );
    assert.equal(trVi.t('nonexistent.key'), 'nonexistent.key');
    assert.equal(trVi.t('missing.{part}', { part: 'val' }), 'missing.val');
    assert.equal(trVi.t(''), '');

    const trEn = createTranslator({ preference: 'en', hostLocale: 'vi-VN' });
    assert.equal(trEn.locale, 'en');
    assert.equal(trEn.preference, 'en');
    assert.strictEqual(trEn.dict, en);
    assert.match(trEn.t('login.incognitoTip', { shortcut: 'Cmd+Shift+N' }), /Cmd\+Shift\+N/);

    const trDefault = createTranslator(null);
    assert.equal(trDefault.locale, 'en');
    assert.equal(trDefault.preference, 'auto');
  });
});

describe('smart local auto-locale detection (detectLocalLocale & detectSystemLocale)', () => {
  it('exposes frozen VIETNAM_TIMEZONES constant', () => {
    assert.deepEqual(VIETNAM_TIMEZONES, ['Asia/Ho_Chi_Minh', 'Asia/Saigon']);
    assert.ok(Object.isFrozen(VIETNAM_TIMEZONES));
  });

  it('detects Vietnamese from Vietnam timezones when IDE language is English or empty', () => {
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', timeZone: 'Asia/Saigon' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', timeZone: 'Asia/Ho_Chi_Minh' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en-US', timeZone: 'Asia/Ho_Chi_Minh' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en_GB', timeZone: 'Asia/Saigon' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: '', timeZone: 'Asia/Ho_Chi_Minh' }), 'vi');
    assert.equal(detectLocalLocale({ timeZone: 'Asia/Saigon' }), 'vi');
  });

  it('returns en for English IDE in non-Vietnam timezone with non-Vietnamese OS locale', () => {
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', timeZone: 'America/New_York' }), 'en');
    assert.equal(
      detectLocalLocale({
        vscodeLanguage: 'en-US',
        env: { LANG: 'en_US.UTF-8', LC_ALL: 'C.UTF-8' },
        intlLocale: 'en-US',
        timeZone: 'Europe/London',
      }),
      'en',
    );
  });

  it('never forces Vietnamese on non-English foreign IDE languages even in Vietnam timezone', () => {
    for (const lang of ['ja', 'ja-JP', 'zh-cn', 'zh-TW', 'ko', 'fr', 'de', 'es', 'vivaldi']) {
      assert.equal(
        detectLocalLocale({
          vscodeLanguage: lang,
          env: { LANG: 'vi_VN.UTF-8', LC_ALL: 'vi_VN.UTF-8' },
          intlLocale: 'vi-VN',
          timeZone: 'Asia/Saigon',
        }),
        'en',
        `expected en for foreign IDE language "${lang}"`,
      );
    }
  });

  it('detects Vietnamese from OS env variables, Intl locale, or explicit vi IDE language', () => {
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', env: { LANG: 'vi_VN.UTF-8' }, timeZone: 'UTC' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', env: { LC_ALL: 'vi_VN.UTF-8' }, timeZone: 'UTC' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', env: { LC_MESSAGES: 'vi' }, timeZone: 'UTC' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', intlLocale: 'vi-VN', timeZone: 'UTC' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'vi', timeZone: 'UTC' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'vi-VN', timeZone: 'America/New_York' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'vi_VN', timeZone: 'Europe/Paris' }), 'vi');
  });

  it('handles case-insensitivity, whitespace, and malformed/empty inputs safely', () => {
    assert.equal(detectLocalLocale({ vscodeLanguage: '  VI-vn  ', timeZone: 'UTC' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: '  EN-us  ', timeZone: '  ASIA/HO_CHI_MINH  ' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'EN', timeZone: 'asia/saigon' }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', env: { LANG: '  VI_vn.UTF-8 ' } }), 'vi');
    assert.equal(detectLocalLocale({ vscodeLanguage: 'en', env: { LANG: 'vivaldi' }, timeZone: 'UTC' }), 'en');
    assert.equal(detectLocalLocale(), 'en');
    assert.equal(detectLocalLocale(null), 'en');
    assert.equal(detectLocalLocale({ vscodeLanguage: 123, env: null, intlLocale: null, timeZone: null }), 'en');
  });

  it('detectSystemLocale respects explicit IDE language overrides and returns a supported locale', () => {
    assert.equal(detectSystemLocale('vi'), 'vi');
    assert.equal(detectSystemLocale('vi-VN'), 'vi');
    assert.equal(detectSystemLocale('ja'), 'en');
    assert.equal(detectSystemLocale('zh-cn'), 'en');
    assert.ok(SUPPORTED_LOCALES.includes(detectSystemLocale('en')));
    assert.ok(SUPPORTED_LOCALES.includes(detectSystemLocale()));
  });
});

describe('extended UI/dialog dictionaries (extra-vi & extra-en parity)', () => {
  it('exports frozen extra dictionaries merged into vi and en with 100% key and placeholder parity', () => {
    assert.strictEqual(extraViDefault, extraVi);
    assert.strictEqual(extraEnDefault, extraEn);
    assert.ok(Object.isFrozen(extraVi));
    assert.ok(Object.isFrozen(extraEn));

    const extraViKeys = Object.keys(extraVi).sort();
    const extraEnKeys = Object.keys(extraEn).sort();
    assert.equal(extraViKeys.length, 162);
    assert.deepEqual(extraViKeys, extraEnKeys);

    for (const key of extraViKeys) {
      assert.equal(typeof extraVi[key], 'string', `extraVi["${key}"] must be a string`);
      assert.equal(typeof extraEn[key], 'string', `extraEn["${key}"] must be a string`);
      assert.ok(extraVi[key].trim().length > 0, `extraVi["${key}"] must be non-empty`);
      assert.ok(extraEn[key].trim().length > 0, `extraEn["${key}"] must be non-empty`);
      assert.equal(vi[key], extraVi[key], `vi["${key}"] must match extraVi`);
      assert.equal(en[key], extraEn[key], `en["${key}"] must match extraEn`);
      assert.deepEqual(
        extractPlaceholders(extraVi[key]),
        extractPlaceholders(extraEn[key]),
        `placeholder mismatch for extra key "${key}"`,
      );
    }

    assert.deepEqual(extractPlaceholders(vi['bridge.installedCounts']), ['backedUp', 'installed']);
    assert.deepEqual(extractPlaceholders(vi['dialog.saveApiOrigin']), ['id', 'origin']);
    assert.deepEqual(extractPlaceholders(vi['dialog.clineTitle']), ['field']);
    assert.deepEqual(extractPlaceholders(vi['dialog.profileTitle']), ['browser']);
    assert.deepEqual(extractPlaceholders(vi['dialog.codexRestore']), ['id']);

    const uxPolishKeys = [
      'header.orchStatusOnOne', 'quota.restingShort', 'quota.antigravityUnavailable',
      'quota.showDetails', 'quota.hideDetails', 'quota.window5h', 'quota.windowWeekly',
      'quota.resetAt', 'quota.todayTokens', 'quota.tokenToday', 'quota.tokenTotal',
      'quota.tokenInput', 'quota.tokenOutput', 'quota.tokenCacheRead', 'quota.tokenCacheWrite',
      'quota.tokenEstCost', 'quota.balTotal', 'quota.balUsed', 'quota.balRemaining',
      'quota.balToppedUp', 'quota.balGranted', 'quota.updatedLabel', 'quota.modelLabel',
      'quota.providerLabel', 'quota.noTokenStats', 'empty.installToolsBtn',
      'tools.missingBanner', 'tools.missingTag', 'tools.askInstallBtn', 'tools.copiedInline',
      'addModal.planChatgptHint', 'addModal.soon', 'apiForm.localBlocked', 'apiForm.insecureHttp',
      'apiForm.modelsFilterHint', 'apiForm.modelsNoMatch', 'apiForm.keySavedPlaceholder',
      'apiForm.parallelHint', 'accounts.renameHint', 'accounts.readOnlyHint',
      'settings.assistantTitle', 'settings.customizeRuleCopied', 'settings.editRawRuleBtn',
      'settings.backupPickFileBtn', 'settings.backupEmpty', 'settings.alertsRangeHint',
      'settings.supportIntlNote', 'settings.lastChecked',
    ];
    for (const key of uxPolishKeys) {
      assert.ok(Object.hasOwn(extraVi, key), `missing UX polish key "${key}" in extraVi`);
      assert.ok(Object.hasOwn(extraEn, key), `missing UX polish key "${key}" in extraEn`);
    }
    assert.deepEqual(extractPlaceholders(vi['quota.resetAt']), ['time']);
    assert.deepEqual(extractPlaceholders(vi['quota.todayTokens']), ['tokens']);
    assert.deepEqual(extractPlaceholders(vi['tools.missingBanner']), ['tools']);
    assert.deepEqual(extractPlaceholders(vi['tools.copiedInline']), ['shortcut']);
    assert.deepEqual(extractPlaceholders(vi['apiForm.modelsFilterHint']), ['shown', 'total']);
    assert.deepEqual(extractPlaceholders(vi['settings.lastChecked']), ['time']);

    const guidedAndPurgeKeys = [
      'accounts.hiddenGroup', 'accounts.purgeBtn', 'accounts.purgeTitle',
      'accounts.purgeBody', 'accounts.purgePrimaryNote', 'accounts.purgeDone',
      'accounts.purgeFailed', 'deleteModal.hideBtn', 'deleteModal.purgeBtn',
      'tools.dismissBanner', 'tools.setupBtnFull',
    ];
    for (const key of guidedAndPurgeKeys) {
      assert.ok(Object.hasOwn(extraVi, key), `missing key "${key}" in extraVi`);
      assert.ok(Object.hasOwn(extraEn, key), `missing key "${key}" in extraEn`);
    }
    assert.deepEqual(extractPlaceholders(vi['accounts.hiddenGroup']), ['count']);
    assert.deepEqual(extractPlaceholders(vi['accounts.purgeTitle']), ['name']);
    assert.deepEqual(extractPlaceholders(vi['accounts.purgeBody']), ['name']);
    assert.deepEqual(extractPlaceholders(vi['accounts.purgeDone']), ['name']);
    assert.match(vi['accounts.purgeBody'], /KHÔNG bị ảnh hưởng/);
    assert.match(en['accounts.purgeBody'], /NOT affected/);
    assert.equal(vi['tools.setupBtnFull'], '✨ Nhờ Antigravity thiết lập A–Z');
    assert.equal(en['tools.setupBtnFull'], '✨ Guided A–Z setup with Antigravity');

    const disclaimerKeys = [
      'settings.disclaimerBtn',
      'disclaimer.title',
      'disclaimer.item1',
      'disclaimer.item2',
      'disclaimer.item3',
      'disclaimer.item4',
      'disclaimer.item5',
      'disclaimer.close',
    ];
    for (const key of disclaimerKeys) {
      assert.ok(Object.hasOwn(vi, key), `missing disclaimer key "${key}" in vi`);
      assert.ok(Object.hasOwn(en, key), `missing disclaimer key "${key}" in en`);
    }

    const kofiKeys = [
      'coffee.tabVn',
      'coffee.tabIntl',
      'coffee.kofiDesc',
      'coffee.kofiOpenBtn',
      'coffee.kofiCopyBtn',
      'coffee.kofiOpened',
    ];
    for (const key of kofiKeys) {
      assert.ok(Object.hasOwn(vi, key), `missing Ko-fi key "${key}" in vi`);
      assert.ok(Object.hasOwn(en, key), `missing Ko-fi key "${key}" in en`);
    }
    assert.match(en['settings.supportIntlNote'], /source-available/i);
    assert.doesNotMatch(en['settings.supportIntlNote'], /open-source/i);
    assert.match(vi['settings.supportIntlNote'], /mã nguồn công khai/i);
    assert.doesNotMatch(vi['settings.supportIntlNote'], /mã nguồn mở/i);

    assert.equal(vi['quota.running'], 'Đang chạy {count} việc');
    assert.equal(vi['accounts.delete'], 'Gỡ');
    assert.equal(vi['addModal.planGemini'], 'Gemini (Google)');
    assert.equal(en['addModal.planGemini'], 'Gemini (Google)');
    assert.match(en['login.duplicateWarn'], /as "\{existing\}"/);
    assert.equal(vi['settings.ruleSection'], 'Quy tắc chia việc AI');
    assert.equal(en['settings.ruleSection'], 'AI routing rules');
    assert.equal(vi['rule.summary'], 'Quy tắc chia việc toàn máy');
    assert.equal(vi['rule.editBtn'], 'Sửa quy tắc');
    assert.equal(vi['dialog.apiKeyTitle'], 'API Key');
    assert.equal(vi['dialog.clineMaxParallel'], 'Số việc chạy song song');
    assert.match(vi['bridge.desc'], /^Tiện ích/);
    assert.match(en['bridge.confirmPosix'], /Worker Orchestrator/);
    assert.match(vi['dialog.deepseekError'], /bộ nhớ bảo mật của ứng dụng/);

    const trVi = createTranslator({ preference: 'vi' }).t;
    const trEn = createTranslator({ preference: 'en' }).t;
    const localBlocked = classifyApiError({ code: 'LOCAL_HOST_BLOCKED' });
    const insecureHttp = classifyApiError({ code: 'INSECURE_HTTP' });
    assert.equal(localBlocked.code, 'LOCAL_HOST_BLOCKED');
    assert.equal(insecureHttp.code, 'INSECURE_HTTP');
    assert.equal(formatFriendlyError(localBlocked, trVi), vi['apiForm.localBlocked']);
    assert.equal(formatFriendlyError(localBlocked, trEn), en['apiForm.localBlocked']);
    assert.equal(formatFriendlyError(insecureHttp, trVi), vi['apiForm.insecureHttp']);
    assert.equal(formatFriendlyError(insecureHttp, trEn), en['apiForm.insecureHttp']);
    assert.equal(formatFriendlyError(classifyApiError({ code: 'INVALID_URL' }), trVi), vi['apiForm.invalidUrl']);
    assert.equal(formatFriendlyError(classifyApiError({ code: 'INVALID_URL' }), trEn), en['apiForm.invalidUrl']);
  });
});

describe('VS Code NLS files and package.json manifest', () => {
  it('keeps package.nls.json and package.nls.vi.json in 100% parity with required keys', () => {
    const nlsEn = readJsonRelative('../package.nls.json');
    const nlsVi = readJsonRelative('../package.nls.vi.json');
    const requiredKeys = [
      'displayName',
      'description',
      'viewContainer.title',
      'view.accounts.name',
      'command.configureDeepSeek.title',
      'command.configureCline.title',
      'command.openQuickGuide.title',
    ];

    assert.deepEqual(Object.keys(nlsEn).sort(), Object.keys(nlsVi).sort());
    for (const key of requiredKeys) {
      assert.equal(typeof nlsEn[key], 'string', `missing ${key} in package.nls.json`);
      assert.equal(typeof nlsVi[key], 'string', `missing ${key} in package.nls.vi.json`);
      assert.ok(nlsEn[key].trim().length > 0);
      assert.ok(nlsVi[key].trim().length > 0);
      assert.deepEqual(extractPlaceholders(nlsEn[key]), extractPlaceholders(nlsVi[key]));
    }
    assert.match(nlsEn['command.openQuickGuide.title'], /Quick Guide/);
    assert.match(nlsVi['command.openQuickGuide.title'], /Hướng dẫn nhanh/);
    for (const cmdKey of [
      'command.configureDeepSeek.title',
      'command.configureCline.title',
      'command.openQuickGuide.title',
    ]) {
      assert.ok(
        nlsVi[cmdKey].startsWith('Quota tài khoản:') && nlsVi[cmdKey].startsWith(`${nlsVi.displayName}:`),
        `${cmdKey} in package.nls.vi.json must use "Quota tài khoản:" prefix consistent with displayName`,
      );
    }
  });

  it('wires NLS placeholders, files list, and dual extensionKind in package.json', () => {
    const pkg = readJsonRelative('../package.json');
    const nlsEn = readJsonRelative('../package.nls.json');
    const nlsVi = readJsonRelative('../package.nls.vi.json');

    assert.equal(
      pkg.version,
      '1.2.0',
      `expected package.json version 1.2.0, got ${pkg.version}`,
    );
    assert.ok(Array.isArray(pkg.extensionKind));
    assert.ok(pkg.extensionKind.includes('ui'));
    assert.ok(pkg.extensionKind.includes('workspace'));

    assert.equal(pkg.displayName, '%displayName%');
    assert.equal(pkg.description, '%description%');
    assert.equal(pkg.contributes.viewsContainers.activitybar[0].title, '%viewContainer.title%');
    assert.equal(pkg.contributes.views['quota-panel'][0].name, '%view.accounts.name%');
    assert.ok(pkg.files.includes('package.nls.json'));
    assert.ok(pkg.files.includes('package.nls.vi.json'));

    const pkgText = JSON.stringify(pkg);
    for (const match of pkgText.matchAll(/%([a-zA-Z0-9_.-]+)%/g)) {
      const key = match[1];
      assert.ok(Object.hasOwn(nlsEn, key), `package.json references missing EN NLS key "${key}"`);
      assert.ok(Object.hasOwn(nlsVi, key), `package.json references missing VI NLS key "${key}"`);
    }
  });
});
