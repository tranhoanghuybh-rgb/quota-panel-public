import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUBSCRIPTION_PROVIDERS,
  API_PROVIDERS,
  getProviderPreset,
  listApiProviderGroups,
  generatePoolId,
  duplicatePoolTemplate,
} from './providers/catalog.mjs';
import {
  isPrivateOrLocalHost,
  normalizeApiBaseUrl,
} from './providers/normalize.mjs';
import {
  ACTION_I18N_KEYS,
  redactSecrets,
  classifyApiError,
  formatFriendlyError,
} from './providers/errors.mjs';
import { createTranslator, vi, en } from './i18n/index.mjs';

const POOL_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
const RESERVED_NATIVE_IDS = [
  'codex',
  'cline',
  'auto',
  'codex1',
  'codex2',
  'codex-acc2',
  'cline1',
  'cline2',
  'cline-profile-a',
];

function buildSyntheticSecrets() {
  return {
    anthropic: ['sk', 'ant', 'synthetic0123456789'].join('-'),
    openaiProj: ['sk', 'proj', 'synthetic0123456789'].join('-'),
    openrouter: ['sk', 'or', 'v1', 'synthetic01234567890123'].join('-'),
    openaiGeneric: ['sk', 'synthetic01234567890123'].join('-'),
    google: ['AI', 'za', 'SyntheticTestToken012345'].join(''),
    githubPat: ['github', 'pat', 'SyntheticToken0123456789'].join('_'),
    githubToken: ['gh' + 'p', 'SyntheticToken0123456789'].join('_'),
    groq: ['gsk', 'SyntheticToken012345'].join('_'),
    xai: ['xai', 'SyntheticToken012345'].join('-'),
    hf: ['hf', 'SyntheticToken012345'].join('_'),
    pem: [
      ['-----', 'BEGIN ', 'RSA ', 'PRIVATE KEY', '-----'].join(''),
      'MIIEowIBAAKCAQEAsyntheticBodyLine001',
      ['-----', 'END ', 'RSA ', 'PRIVATE KEY', '-----'].join(''),
    ].join('\n'),
  };
}

// ============================================================================
// 1. catalog.mjs
// ============================================================================

test('SUBSCRIPTION_PROVIDERS is frozen with exact 3 providers and valid vi/en i18n keys', () => {
  assert.equal(Object.isFrozen(SUBSCRIPTION_PROVIDERS), true);
  assert.equal(SUBSCRIPTION_PROVIDERS.length, 3);
  assert.deepEqual(
    SUBSCRIPTION_PROVIDERS.map(p => ({
      id: p.id,
      engine: p.engine,
      phase: p.phase,
      comingSoon: p.comingSoon,
    })),
    [
      { id: 'codex', engine: 'codex', phase: 1, comingSoon: false },
      { id: 'claude', engine: 'claude', phase: 2, comingSoon: false },
      { id: 'gemini', engine: 'gemini', phase: 2, comingSoon: false },
    ],
  );

  for (const provider of SUBSCRIPTION_PROVIDERS) {
    assert.equal(Object.isFrozen(provider), true);
    assert.equal(Object.hasOwn(vi, provider.i18nKey), true, `Missing vi key: ${provider.i18nKey}`);
    assert.equal(Object.hasOwn(en, provider.i18nKey), true, `Missing en key: ${provider.i18nKey}`);
    assert.ok(vi[provider.i18nKey].length > 0);
    assert.ok(en[provider.i18nKey].length > 0);
  }
});

test('API_PROVIDERS and listApiProviderGroups define exact frozen groups, flags, and custom preset', () => {
  assert.equal(Object.isFrozen(API_PROVIDERS), true);
  for (const preset of API_PROVIDERS) {
    assert.equal(Object.isFrozen(preset), true);
  }

  const groups = listApiProviderGroups();
  assert.deepEqual(Object.keys(groups).sort(), ['more', 'popular']);
  assert.deepEqual(
    groups.popular.map(p => p.id),
    ['deepseek', 'openrouter', 'openai', 'anthropic', 'gemini', 'custom'],
  );
  assert.deepEqual(
    groups.more.map(p => p.id),
    ['xai', 'groq', 'mistral', 'qwen', 'kimi', 'glm', 'together', 'fireworks', 'siliconflow', 'perplexity'],
  );
  assert.equal(groups.popular.length + groups.more.length, API_PROVIDERS.length);

  // Returned group arrays are defensive copies
  groups.popular.push({ id: 'mutated' });
  groups.more.pop();
  const fresh = listApiProviderGroups();
  assert.equal(fresh.popular.length, 6);
  assert.equal(fresh.more.length, 10);

  // Custom / Reseller preset in popular (Top 6)
  const custom = fresh.popular.find(p => p.id === 'custom');
  assert.ok(custom);
  assert.equal(custom.group, 'popular');
  assert.equal(custom.isCustom, true);
  assert.equal(custom.baseUrl, '');
  assert.equal(custom.placeholderUrl, 'https://api.deploy.com/v1');
  assert.equal(custom.protocol, 'openai');
  assert.match(custom.labelVi, /deploy\.com/i);
  assert.match(custom.labelEn, /deploy\.com/i);
  assert.match(custom.name, /deploy\.com/i);
  assert.match(vi[custom.hintI18nKey], /deploy\.com/i);
  assert.match(en[custom.hintI18nKey], /deploy\.com/i);

  // Every i18nKey/hintI18nKey present on presets exists in vi and en dictionaries
  for (const preset of API_PROVIDERS) {
    if (preset.i18nKey) {
      assert.equal(Object.hasOwn(vi, preset.i18nKey), true, `Missing vi key: ${preset.i18nKey}`);
      assert.equal(Object.hasOwn(en, preset.i18nKey), true, `Missing en key: ${preset.i18nKey}`);
    }
    if (preset.hintI18nKey) {
      assert.equal(Object.hasOwn(vi, preset.hintI18nKey), true, `Missing vi key: ${preset.hintI18nKey}`);
      assert.equal(Object.hasOwn(en, preset.hintI18nKey), true, `Missing en key: ${preset.hintI18nKey}`);
    }
  }

  // Exact capability flags
  assert.deepEqual(
    API_PROVIDERS.filter(p => p.supportsBalance).map(p => p.id),
    ['deepseek', 'openrouter'],
  );
  assert.deepEqual(
    API_PROVIDERS.filter(p => p.protocol === 'anthropic').map(p => p.id),
    ['anthropic'],
  );
  assert.deepEqual(
    API_PROVIDERS.filter(p => p.preservePath).map(p => p.id),
    ['gemini', 'groq', 'qwen', 'glm', 'fireworks', 'perplexity'],
  );
  assert.deepEqual(
    API_PROVIDERS.filter(p => p.isCustom).map(p => p.id),
    ['custom'],
  );
});

test('API_PROVIDERS excludes all local LLM providers and every non-custom baseUrl normalizes cleanly', () => {
  const forbiddenRe = /\b(?:ollama|lmstudio|vllm|localhost)\b/i;

  for (const preset of API_PROVIDERS) {
    const fields = [
      preset.id,
      preset.name,
      preset.baseUrl,
      preset.placeholderUrl,
      preset.labelVi || '',
      preset.labelEn || '',
    ];
    for (const value of fields) {
      assert.equal(
        forbiddenRe.test(value),
        false,
        `Unexpected local LLM reference in preset "${preset.id}": ${value}`,
      );
    }

    if (preset.id === 'custom') {
      assert.equal(preset.baseUrl, '');
      continue;
    }

    const normalized = normalizeApiBaseUrl(preset.baseUrl, { providerId: preset.id });
    assert.equal(normalized.ok, true, `Preset "${preset.id}" baseUrl failed normalization: ${normalized.errorCode}`);
    assert.equal(normalized.baseUrl, preset.baseUrl);
    assert.equal(normalized.protocol, preset.protocol);
    assert.equal(normalized.modelsUrl, `${preset.baseUrl}/models`);
    assert.equal(
      normalized.chatUrl,
      preset.protocol === 'anthropic'
        ? `${preset.baseUrl}/messages`
        : `${preset.baseUrl}/chat/completions`,
    );
  }
});

test('getProviderPreset performs case-insensitive trim lookup and rejects invalid or prototype keys', () => {
  assert.equal(getProviderPreset('deepseek')?.id, 'deepseek');
  assert.equal(getProviderPreset('  DeepSeek  ')?.id, 'deepseek');
  assert.equal(getProviderPreset('\tOPENROUTER\n')?.id, 'openrouter');
  assert.equal(getProviderPreset('Anthropic')?.protocol, 'anthropic');
  assert.equal(getProviderPreset('  PERPLEXITY ')?.preservePath, true);
  assert.equal(getProviderPreset('Custom')?.isCustom, true);

  for (const bad of [
    'toString',
    'constructor',
    '__proto__',
    'valueOf',
    'hasOwnProperty',
    'unknown',
    'ollama',
    '',
    '   ',
    null,
    undefined,
    123,
    {},
    [],
  ]) {
    assert.equal(getProviderPreset(bad), null, `Expected null for ${String(bad)}`);
  }
});

test('generatePoolId produces valid schema-safe IDs, handles edge inputs, and avoids all collisions and reserved IDs', () => {
  const edgeInputs = [
    'deepseek',
    'OpenRouter',
    '  My_Custom / Provider!!  ',
    '123-provider',
    '42',
    '',
    '   ',
    '!!!@@@###',
    null,
    undefined,
    999,
    'a'.repeat(75),
    'super-long-reseller-provider-name-exceeding-sixty-four-characters-total',
    'codex' + '-'.repeat(60),
    'cline-' + 'x'.repeat(60),
  ];

  for (const input of edgeInputs) {
    const id = generatePoolId(input);
    assert.match(id, POOL_ID_RE, `Invalid generated id "${id}" for input "${String(input)}"`);
    assert.ok(id.length <= 48);
  }

  assert.equal(generatePoolId('deepseek'), 'deepseek');
  assert.equal(generatePoolId('OpenAI_Prod!!'), 'openai-prod');
  assert.equal(generatePoolId('123api'), 'api-123api');
  assert.equal(generatePoolId(''), 'api');

  // Array & Set collision checks (case-insensitive)
  assert.equal(generatePoolId('deepseek', ['DeepSeek']), 'deepseek-2');
  assert.equal(generatePoolId('deepseek', new Set(['DEEPSEEK', 'deepseek-2', '  DeepSeek-3 '])), 'deepseek-4');
  // Non-iterable or string existingIds safely ignored
  assert.equal(generatePoolId('deepseek', 'deepseek'), 'deepseek');
  assert.equal(generatePoolId('deepseek', null), 'deepseek');
  assert.equal(generatePoolId('deepseek', [null, 42, '', 'deepseek']), 'deepseek-2');

  // Long provider ID with many collisions up to 3-digit suffix stays <= 48 chars and valid
  const longProvider = 'very-long-third-party-gateway-provider-name-exceeding-sixty-chars';
  const accumulated = new Set();
  for (let i = 0; i < 115; i += 1) {
    const next = generatePoolId(longProvider, accumulated);
    assert.match(next, POOL_ID_RE);
    assert.equal(accumulated.has(next), false);
    accumulated.add(next);
  }
  assert.equal(accumulated.size, 115);

  // Reserved native IDs are never returned, even across uppercase or subsequent collisions
  for (const reserved of RESERVED_NATIVE_IDS) {
    const first = generatePoolId(reserved);
    assert.match(first, POOL_ID_RE);
    assert.notEqual(first, reserved);
    assert.equal(RESERVED_NATIVE_IDS.includes(first), false);

    const upper = generatePoolId(reserved.toUpperCase());
    assert.match(upper, POOL_ID_RE);
    assert.equal(RESERVED_NATIVE_IDS.includes(upper), false);

    const second = generatePoolId(reserved, [first]);
    assert.match(second, POOL_ID_RE);
    assert.notEqual(second, first);
    assert.equal(RESERVED_NATIVE_IDS.includes(second), false);
  }
});

test('duplicatePoolTemplate produces exact schema-v1 keys, unique ID, clamped suffix name, and strips all credentials', () => {
  const sourcePool = {
    version: 1,
    id: 'deepseek',
    name: 'DeepSeek Main',
    engine: 'openai-compatible',
    provider: 'deepseek',
    model: 'deepseek-chat',
    base_url: 'https://api.deepseek.com/v1',
    key_env: 'DEEPSEEK_API_KEY',
    max_parallel: 6,
    enabled: true,
    apiKey: 'test-cred-alpha-001',
    api_key: 'test-cred-beta-002',
    token: 'test-cred-gamma-003',
    secret: 'test-cred-delta-004',
    credential: 'test-cred-epsilon-005',
    headers: { Authorization: 'Bearer test-cred-alpha-001' },
  };

  const dup = duplicatePoolTemplate(sourcePool, ['deepseek-2']);

  assert.deepEqual(
    Object.keys(dup).sort(),
    ['base_url', 'enabled', 'engine', 'id', 'key_env', 'max_parallel', 'model', 'name', 'provider', 'version'],
  );
  assert.equal(dup.version, 1);
  assert.equal(dup.engine, 'openai-compatible');
  assert.equal(dup.provider, 'deepseek');
  assert.equal(dup.id, 'deepseek-3');
  assert.notEqual(dup.id, sourcePool.id);
  assert.match(dup.id, POOL_ID_RE);
  assert.equal(dup.name, 'DeepSeek Main (copy)');
  assert.equal(dup.model, 'deepseek-chat');
  assert.equal(dup.base_url, 'https://api.deepseek.com/v1');
  assert.equal(dup.key_env, null);
  assert.equal(dup.max_parallel, 6);
  assert.equal(dup.enabled, true);

  // Zero credentials leaked anywhere in the duplicated template
  const serialized = JSON.stringify(dup);
  for (const leak of [
    'test-cred-alpha-001',
    'test-cred-beta-002',
    'test-cred-gamma-003',
    'test-cred-delta-004',
    'test-cred-epsilon-005',
    'DEEPSEEK_API_KEY',
    'apiKey',
    'api_key',
    'headers',
    'credential',
  ]) {
    assert.equal(serialized.includes(leak), false, `Credential field/value leaked: ${leak}`);
  }

  // Custom copySuffix (Vietnamese) + Set existingIds + camelCase baseUrl + disabled flag
  const dupVi = duplicatePoolTemplate(
    {
      id: 'custom-gateway',
      name: 'Deploy Gateway',
      provider: 'custom',
      baseUrl: 'https://api.deploy.com/v1',
      model: '  gpt-4o-mini  ',
      max_parallel: 99,
      enabled: false,
    },
    new Set(['custom', 'CUSTOM-2']),
    { copySuffix: 'bản sao' },
  );
  assert.equal(dupVi.id, 'custom-3');
  assert.equal(dupVi.name, 'Deploy Gateway (bản sao)');
  assert.equal(dupVi.base_url, 'https://api.deploy.com/v1');
  assert.equal(dupVi.model, 'gpt-4o-mini');
  assert.equal(dupVi.max_parallel, 64);
  assert.equal(dupVi.enabled, false);
  assert.equal(dupVi.key_env, null);

  // Long name clamping to <= 80 chars while preserving suffix
  const longName = 'A'.repeat(95);
  const clampedEn = duplicatePoolTemplate({ id: 'openai', name: longName, provider: 'openai' });
  assert.ok(clampedEn.name.length <= 80);
  assert.equal(clampedEn.name.endsWith(' (copy)'), true);

  const clampedVi = duplicatePoolTemplate(
    { id: 'openai', name: longName, provider: 'openai' },
    [],
    { copySuffix: 'bản sao' },
  );
  assert.ok(clampedVi.name.length <= 80);
  assert.equal(clampedVi.name.endsWith(' (bản sao)'), true);

  // Fallback defaults for invalid provider, missing name, and out-of-range max_parallel
  const fallbackLow = duplicatePoolTemplate({ provider: 'INVALID PROVIDER!', max_parallel: 0 });
  assert.equal(fallbackLow.provider, 'custom');
  assert.equal(fallbackLow.max_parallel, 1);
  assert.equal(fallbackLow.enabled, true);
  assert.equal(fallbackLow.base_url, null);
  assert.equal(fallbackLow.model, null);
  assert.equal(fallbackLow.name.endsWith(' (copy)'), true);

  const fallbackNan = duplicatePoolTemplate({ provider: 'deepseek', max_parallel: Number.NaN });
  assert.equal(fallbackNan.max_parallel, 4);
  assert.equal(fallbackNan.name, 'DeepSeek (copy)');
});

// ============================================================================
// 2. normalize.mjs
// ============================================================================

test('isPrivateOrLocalHost blocks local/private domains, IPv4, alternate numeric IPs, and private/invalid IPv6', () => {
  const blocked = [
    // Local domains & suffixes
    'localhost',
    'LOCALHOST',
    'localhost.',
    'localhost.localdomain',
    'sub.localhost',
    'box.local',
    'svc.internal',
    'local',
    'internal',
    // Private & special IPv4
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.255',
    '224.0.0.1',
    '255.255.255.255',
    // Decimal, hex, octal, and shortened numeric IPv4 forms
    '2130706433',
    '0x7f000001',
    '0x7f.0.0.1',
    '0x08080808',
    '0177.0.0.1',
    '010.0.0.1',
    '127.1',
    '10.1',
    '192.168.1',
    // IPv6 loopback, unspecified, ULA, link-local, mapped, zone ID, invalid
    '::1',
    '[::1]',
    '::',
    '0:0:0:0:0:0:0:1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'febf::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '0:0:0:0:0:ffff:7f00:1',
    'fe80::1%eth0',
    'not::valid::ipv6',
    // Malformed / empty / non-string
    '',
    '   ',
    null,
    undefined,
    12345,
    '[1.1.1.1]',
    'a[b]c',
    'api.deploy\n.com',
    'api.deploy\x00.com',
  ];

  for (const host of blocked) {
    assert.equal(
      isPrivateOrLocalHost(host),
      true,
      `Expected isPrivateOrLocalHost(${JSON.stringify(host)}) to be true`,
    );
  }
});

test('isPrivateOrLocalHost allows public hostnames, public IPv4 boundary addresses, and public IPv6', () => {
  const allowed = [
    'api.deploy.com',
    'api.deepseek.com',
    '1.1.1.1',
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '2001:4860:4860::8888',
    '[2001:4860:4860::8888]',
  ];

  for (const host of allowed) {
    assert.equal(
      isPrivateOrLocalHost(host),
      false,
      `Expected isPrivateOrLocalHost(${JSON.stringify(host)}) to be false`,
    );
  }
});

test('normalizeApiBaseUrl handles empty input, bare hosts, path stripping, preservePath, and protocol detection', () => {
  // Empty / whitespace / non-string -> EMPTY_URL
  for (const empty of ['', '   ', '\t\n', null, undefined, 42, {}]) {
    assert.deepEqual(normalizeApiBaseUrl(empty), { ok: false, errorCode: 'EMPTY_URL' });
  }

  // Bare host prepends https:// and appends /v1 when path is root
  assert.deepEqual(normalizeApiBaseUrl('api.deploy.com'), {
    ok: true,
    baseUrl: 'https://api.deploy.com/v1',
    origin: 'https://api.deploy.com',
    protocol: 'openai',
    modelsUrl: 'https://api.deploy.com/v1/models',
    chatUrl: 'https://api.deploy.com/v1/chat/completions',
  });

  assert.deepEqual(normalizeApiBaseUrl('api.deploy.com:8443'), {
    ok: true,
    baseUrl: 'https://api.deploy.com:8443/v1',
    origin: 'https://api.deploy.com:8443',
    protocol: 'openai',
    modelsUrl: 'https://api.deploy.com:8443/v1/models',
    chatUrl: 'https://api.deploy.com:8443/v1/chat/completions',
  });

  assert.deepEqual(normalizeApiBaseUrl('openrouter.ai/api/v1'), {
    ok: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    origin: 'https://openrouter.ai',
    protocol: 'openai',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
  });

  // Trailing endpoint suffixes and slashes stripped cleanly
  assert.equal(
    normalizeApiBaseUrl('  https://api.deploy.com/v1/chat/completions///  ').baseUrl,
    'https://api.deploy.com/v1',
  );
  assert.equal(
    normalizeApiBaseUrl('https://api.deploy.com/v1/models/').baseUrl,
    'https://api.deploy.com/v1',
  );
  assert.equal(
    normalizeApiBaseUrl('https://api.deploy.com/v1/messages').baseUrl,
    'https://api.deploy.com/v1',
  );
  assert.equal(
    normalizeApiBaseUrl('https://api.deploy.com/chat/completions').baseUrl,
    'https://api.deploy.com/v1',
  );

  // preservePath handling across presets
  const perplexity = normalizeApiBaseUrl('https://api.perplexity.ai/chat/completions', { providerId: 'perplexity' });
  assert.equal(perplexity.ok, true);
  assert.equal(perplexity.baseUrl, 'https://api.perplexity.ai');
  assert.equal(perplexity.modelsUrl, 'https://api.perplexity.ai/models');
  assert.equal(perplexity.chatUrl, 'https://api.perplexity.ai/chat/completions');

  const gemini = normalizeApiBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', { providerId: 'gemini' });
  assert.equal(gemini.ok, true);
  assert.equal(gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');

  const deepseek = normalizeApiBaseUrl('https://api.deepseek.com/', { providerId: 'deepseek' });
  assert.equal(deepseek.ok, true);
  assert.equal(deepseek.baseUrl, 'https://api.deepseek.com/v1');

  // Protocol detection: providerId === 'anthropic' OR hostname === 'api.anthropic.com'
  const anthropicByHost = normalizeApiBaseUrl('https://api.anthropic.com/v1/messages');
  assert.equal(anthropicByHost.ok, true);
  assert.equal(anthropicByHost.protocol, 'anthropic');
  assert.equal(anthropicByHost.baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(anthropicByHost.chatUrl, 'https://api.anthropic.com/v1/messages');
  assert.equal(anthropicByHost.modelsUrl, 'https://api.anthropic.com/v1/models');

  const anthropicByProvider = normalizeApiBaseUrl('https://proxy.deploy.com/v1', { providerId: '  Anthropic ' });
  assert.equal(anthropicByProvider.ok, true);
  assert.equal(anthropicByProvider.protocol, 'anthropic');
  assert.equal(anthropicByProvider.chatUrl, 'https://proxy.deploy.com/v1/messages');

  // Public IPv6 literal with HTTPS is allowed
  const publicIpv6 = normalizeApiBaseUrl('https://[2001:4860:4860::8888]/v1');
  assert.equal(publicIpv6.ok, true);
  assert.equal(publicIpv6.baseUrl, 'https://[2001:4860:4860::8888]/v1');
});

test('normalizeApiBaseUrl strictly rejects insecure HTTP, invalid URLs, path traversal, and SSRF targets', () => {
  for (const httpUrl of [
    'http://api.deploy.com',
    'HTTP://api.deploy.com/v1',
    'http:api.deploy.com',
    'HTTP:api.deploy.com/v1',
  ]) {
    assert.deepEqual(
      normalizeApiBaseUrl(httpUrl),
      { ok: false, errorCode: 'INSECURE_HTTP' },
      `Expected INSECURE_HTTP for ${httpUrl}`,
    );
  }

  for (const invalidUrl of [
    'ftp://api.deploy.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@api.deploy.com/v1',
    'https://user@api.deploy.com/v1',
    'https://api.deploy.com/v1?x=1',
    'https://api.deploy.com/v1#frag',
    'https://api.deploy.com\\v1',
    'https://api.deploy.com/v1 extra',
    'https://api.deploy.com/v1\tbar',
    'https://api.deploy.com/v1\x00bar',
    'https://api.deploy.com/v1/../admin',
    'https://api.deploy.com/v1/./admin',
    'https://api.deploy.com/v1/%2e%2e/admin',
    'https://api.deploy.com/v1/%252e%252e/admin',
    'https://api.deploy.com/v1/%ZZ',
    'https://api.deploy.com/v1/%5cadmin',
    'https://api.deploy.com:0/v1',
    'https://api.deploy.com:70000/v1',
    'https://api.deploy.com:/v1',
    'https://api.deploy.com:abc/v1',
    'https://intranet/v1',
    'intranet/v1',
    '/relative/path',
    'https://[2001:4860:4860::8888/v1',
  ]) {
    assert.deepEqual(
      normalizeApiBaseUrl(invalidUrl),
      { ok: false, errorCode: 'INVALID_URL' },
      `Expected INVALID_URL for ${JSON.stringify(invalidUrl)}`,
    );
  }

  for (const ssrfUrl of [
    'https://localhost/v1',
    'localhost:11434',
    'https://127.0.0.1/v1',
    'https://192.168.1.5/v1',
    'https://10.0.0.1/v1',
    'https://169.254.169.254/latest',
    'https://100.64.0.1/v1',
    'https://0177.0.0.1/v1',
    'https://2130706433/v1',
    'https://0x7f000001/v1',
    'https://0x08080808/v1',
    'https://[::1]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://[fc00::1]/v1',
    'https://[fe80::1]/v1',
    'https://api.internal/v1',
    'https://host.local/v1',
  ]) {
    assert.deepEqual(
      normalizeApiBaseUrl(ssrfUrl),
      { ok: false, errorCode: 'LOCAL_HOST_BLOCKED' },
      `Expected LOCAL_HOST_BLOCKED for ${ssrfUrl}`,
    );
  }
});

// ============================================================================
// 3. errors.mjs
// ============================================================================

test('redactSecrets scrubs headers, bearer tokens, query params, synthetic key shapes, PEM blocks, extraSecrets, and stack traces', () => {
  // Bearer & header forms
  assert.equal(redactSecrets('Bearer test-cred-alpha-001'), 'Bearer [REDACTED]');
  assert.equal(redactSecrets('x-api-key: test-cred-beta-002'), 'x-api-key: [REDACTED]');
  assert.equal(
    redactSecrets('Authorization: Bearer test-cred-alpha-001'),
    'Authorization: Bearer [REDACTED]',
  );

  const jsonHeaderOut = redactSecrets('{"x-api-key": "test-cred-gamma-003", "ok": true}');
  assert.equal(jsonHeaderOut.includes('test-cred-gamma-003'), false);
  assert.match(jsonHeaderOut, /\[REDACTED\]/);

  // Query parameters (preserving unrelated params)
  const queryOut = redactSecrets(
    'GET https://api.deploy.com/v1/models?api_key=test-cred-alpha-001&limit=10&access_token=test-cred-beta-002&token=test-cred-gamma-003',
  );
  assert.equal(queryOut.includes('test-cred-alpha-001'), false);
  assert.equal(queryOut.includes('test-cred-beta-002'), false);
  assert.equal(queryOut.includes('test-cred-gamma-003'), false);
  assert.equal(queryOut.includes('api_key=[REDACTED]'), true);
  assert.equal(queryOut.includes('access_token=[REDACTED]'), true);
  assert.equal(queryOut.includes('token=[REDACTED]'), true);
  assert.equal(queryOut.includes('limit=10'), true);

  // Dynamically-constructed synthetic key shapes & PEM private key block
  const synthetic = buildSyntheticSecrets();
  for (const [label, secretVal] of Object.entries(synthetic)) {
    const out = redactSecrets(`Request failed with ${secretVal} at gateway`);
    assert.equal(out.includes(secretVal), false, `Failed to redact ${label}`);
    assert.equal(out.includes('[REDACTED]'), true, `Missing [REDACTED] for ${label}`);
  }
  assert.equal(redactSecrets(synthetic.pem), '[REDACTED]');

  // extraSecrets: longest-first replacement & never corrupts [REDACTED]
  const extraOut = redactSecrets(
    'Using test-cred-alpha-001 and Bearer test-cred-beta-002 with REDACTED marker',
    ['test-cred', 'test-cred-alpha-001', 'REDACTED', 'RED', '[', ']', '', null],
  );
  assert.equal(extraOut.includes('test-cred-alpha-001'), false);
  assert.equal(extraOut.includes('-alpha-001'), false);
  assert.equal(extraOut.includes('test-cred-beta-002'), false);
  assert.equal(extraOut.includes('[[REDACTED]]'), false);
  assert.equal(extraOut, 'Using [REDACTED] and Bearer [REDACTED] with [REDACTED] marker');

  // JS stack traces stripped
  const jsTrace = [
    'Error: Gateway failed with Bearer test-cred-alpha-001',
    '    at fetchModels (/opt/app/providers/client.mjs:42:11)',
    '    at async run (/opt/app/index.mjs:10:5)',
  ].join('\n');
  const jsOut = redactSecrets(jsTrace);
  assert.equal(jsOut, 'Error: Gateway failed with Bearer [REDACTED]');
  assert.equal(jsOut.includes('fetchModels'), false);

  // Python tracebacks stripped
  const pyTrace = [
    'Traceback (most recent call last):',
    '  File "/srv/app/worker.py", line 18, in main',
    '    call_api(key="test-cred-beta-002")',
    'RuntimeError: x-api-key: test-cred-beta-002 rejected',
  ].join('\n');
  const pyOut = redactSecrets(pyTrace);
  assert.equal(pyOut.includes('Traceback'), false);
  assert.equal(pyOut.includes('worker.py'), false);
  assert.equal(pyOut.includes('test-cred-beta-002'), false);
  assert.equal(pyOut, 'RuntimeError: x-api-key: [REDACTED] rejected');

  // Safe handling of Error instances, null, undefined, empty, throwing toString
  const err = new Error('Unauthorized Bearer test-cred-gamma-003');
  assert.equal(redactSecrets(err), 'Unauthorized Bearer [REDACTED]');
  assert.equal(redactSecrets(null), '');
  assert.equal(redactSecrets(undefined), '');
  assert.equal(redactSecrets(''), '');
  assert.equal(
    redactSecrets({
      toString() {
        throw new Error('unstringifiable');
      },
    }),
    '',
  );
});

test('classifyApiError maps all status codes, error codes, exitCode 78, and retryAfterMs boundaries', () => {
  // exitCode 78 -> silent (takes precedence over HTTP status)
  assert.deepEqual(classifyApiError({ exitCode: 78 }), {
    code: 'EXIT_78',
    severity: 'silent',
    i18nKey: null,
    action: null,
  });
  assert.deepEqual(classifyApiError({ exitCode: 78, status: 401 }), {
    code: 'EXIT_78',
    severity: 'silent',
    i18nKey: null,
    action: null,
  });

  // 401 / AUTH
  const authExpected = { code: 'AUTH', severity: 'error', i18nKey: 'err.auth', action: 'editKey' };
  assert.deepEqual(classifyApiError({ status: 401 }), authExpected);
  assert.deepEqual(classifyApiError({ code: 'AUTH' }), authExpected);

  // 402 / PAYMENT
  const paymentExpected = { code: 'PAYMENT', severity: 'error', i18nKey: 'err.payment', action: 'checkBilling' };
  assert.deepEqual(classifyApiError({ status: 402 }), paymentExpected);
  assert.deepEqual(classifyApiError({ code: 'PAYMENT' }), paymentExpected);

  // 403 / FORBIDDEN
  const forbiddenExpected = { code: 'FORBIDDEN', severity: 'error', i18nKey: 'err.forbidden', action: 'editKey' };
  assert.deepEqual(classifyApiError({ status: 403 }), forbiddenExpected);
  assert.deepEqual(classifyApiError({ code: 'FORBIDDEN' }), forbiddenExpected);

  // 429 / RATE_LIMIT / QUOTA with & without retryAfterMs + invalid bounds
  assert.deepEqual(classifyApiError({ status: 429, retryAfterMs: 30000 }), {
    code: 'RATE_LIMIT',
    severity: 'resting',
    i18nKey: 'err.rateLimit',
    action: null,
    retryAfterMs: 30000,
  });
  assert.deepEqual(classifyApiError({ code: 'RATE_LIMIT', retryAfterMs: 0 }), {
    code: 'RATE_LIMIT',
    severity: 'resting',
    i18nKey: 'err.rateLimit',
    action: null,
    retryAfterMs: 0,
  });
  assert.deepEqual(classifyApiError({ code: 'QUOTA' }), {
    code: 'RATE_LIMIT',
    severity: 'resting',
    i18nKey: 'err.rateLimit',
    action: null,
    retryAfterMs: undefined,
  });
  assert.equal(classifyApiError({ status: 429, retryAfterMs: -100 }).retryAfterMs, undefined);
  assert.equal(classifyApiError({ status: 429, retryAfterMs: Number.NaN }).retryAfterMs, undefined);
  assert.equal(classifyApiError({ status: 429, retryAfterMs: Number.POSITIVE_INFINITY }).retryAfterMs, undefined);

  // 500 / 503 / SERVER
  const serverExpected = { code: 'SERVER', severity: 'error', i18nKey: 'err.server', action: 'retry' };
  assert.deepEqual(classifyApiError({ status: 500 }), serverExpected);
  assert.deepEqual(classifyApiError({ status: 503 }), serverExpected);
  assert.deepEqual(classifyApiError({ code: 'SERVER' }), serverExpected);

  // TIMEOUT
  assert.deepEqual(classifyApiError({ code: 'TIMEOUT' }), {
    code: 'TIMEOUT',
    severity: 'error',
    i18nKey: 'err.timeout',
    action: 'retry',
  });

  // URL error codes
  for (const urlCode of ['LOCAL_HOST_BLOCKED', 'INSECURE_HTTP', 'INVALID_URL', 'EMPTY_URL']) {
    assert.deepEqual(classifyApiError({ code: urlCode }), {
      code: urlCode,
      severity: 'error',
      i18nKey: 'err.invalidUrl',
      action: 'editUrl',
    });
  }

  // Default NETWORK (404, unknown code, empty/null/undefined input)
  const networkExpected = { code: 'NETWORK', severity: 'error', i18nKey: 'err.network', action: 'retry' };
  assert.deepEqual(classifyApiError({ status: 404 }), networkExpected);
  assert.deepEqual(classifyApiError({ code: 'ECONNRESET' }), networkExpected);
  assert.deepEqual(classifyApiError({}), networkExpected);
  assert.deepEqual(classifyApiError(), networkExpected);
  assert.deepEqual(classifyApiError(null), networkExpected);

  // ACTION_I18N_KEYS frozen and mapped to valid vi/en dictionary entries
  assert.equal(Object.isFrozen(ACTION_I18N_KEYS), true);
  for (const key of Object.values(ACTION_I18N_KEYS)) {
    assert.equal(Object.hasOwn(vi, key), true);
    assert.equal(Object.hasOwn(en, key), true);
  }
});

test('formatFriendlyError integrates with Wave 1A VI/EN translators, custom t, safe fallbacks, and secret redaction', () => {
  const tVi = createTranslator({ preference: 'vi' }).t;
  const tEn = createTranslator({ preference: 'en' }).t;

  // Silent / EXIT_78 / null -> ''
  assert.equal(formatFriendlyError(classifyApiError({ exitCode: 78 }), tVi), '');
  assert.equal(formatFriendlyError(classifyApiError({ exitCode: 78 }), tEn), '');
  assert.equal(formatFriendlyError({ code: 'CUSTOM', severity: 'silent', i18nKey: 'err.auth' }, tEn), '');
  assert.equal(formatFriendlyError({ code: 'AUTH', severity: 'error', i18nKey: null }, tEn), '');
  assert.equal(formatFriendlyError(null, tEn), '');
  assert.equal(formatFriendlyError(undefined, tVi), '');

  // All classified error classes produce proper localized VI and EN strings
  const allCases = [
    { input: { status: 401 }, expectedVi: vi['error.401'], expectedEn: en['error.401'] },
    { input: { status: 402 }, expectedVi: vi['error.402'], expectedEn: en['error.402'] },
    { input: { status: 429 }, expectedVi: vi['error.429'], expectedEn: en['error.429'] },
    { input: { status: 503 }, expectedVi: vi['error.5xx'], expectedEn: en['error.5xx'] },
    { input: { code: 'TIMEOUT' }, expectedVi: vi['error.timeout'], expectedEn: en['error.timeout'] },
    { input: { code: 'LOCAL_HOST_BLOCKED' }, expectedVi: vi['apiForm.localBlocked'], expectedEn: en['apiForm.localBlocked'] },
    { input: { code: 'INSECURE_HTTP' }, expectedVi: vi['apiForm.insecureHttp'], expectedEn: en['apiForm.insecureHttp'] },
    { input: { code: 'INVALID_URL' }, expectedVi: vi['apiForm.invalidUrl'], expectedEn: en['apiForm.invalidUrl'] },
    { input: { code: 'EMPTY_URL' }, expectedVi: vi['apiForm.invalidUrl'], expectedEn: en['apiForm.invalidUrl'] },
    { input: {}, expectedVi: vi['error.offline'], expectedEn: en['error.offline'] },
  ];

  for (const { input, expectedVi, expectedEn } of allCases) {
    const classified = classifyApiError(input);
    assert.equal(formatFriendlyError(classified, tVi), expectedVi);
    assert.equal(formatFriendlyError(classified, tEn), expectedEn);
  }

  // FORBIDDEN localized in VI and EN via Wave 1A translators
  const forbidden = classifyApiError({ status: 403 });
  const forbiddenVi = formatFriendlyError(forbidden, tVi);
  const forbiddenEn = formatFriendlyError(forbidden, tEn);
  assert.ok(forbiddenVi.length > 0 && !forbiddenVi.startsWith('err.'));
  assert.ok(forbiddenEn.length > 0 && !forbiddenEn.startsWith('err.'));
  assert.notEqual(forbiddenVi, forbiddenEn);
  assert.match(forbiddenVi, /không có quyền/i);
  assert.match(forbiddenEn, /permission/i);

  // Prefers custom t when t defines err.* keys directly
  const customDict = {
    'err.auth': 'Custom auth failure for {provider}',
    'err.forbidden': 'Custom forbidden for {provider}',
    'err.invalidUrl': 'Custom invalid URL',
  };
  const customT = (key, params = {}) => {
    const tpl = customDict[key];
    if (!tpl) return key;
    return tpl.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
  };
  assert.equal(
    formatFriendlyError(classifyApiError({ status: 401 }), customT, { provider: 'DeepSeek' }),
    'Custom auth failure for DeepSeek',
  );
  assert.equal(
    formatFriendlyError(classifyApiError({ status: 403 }), customT, { provider: 'OpenRouter' }),
    'Custom forbidden for OpenRouter',
  );
  assert.equal(
    formatFriendlyError(classifyApiError({ code: 'INVALID_URL' }), customT),
    'Custom invalid URL',
  );

  // Missing t or throwing t falls back cleanly without throwing
  const throwingT = () => {
    throw new Error('translator unavailable');
  };
  for (const input of [
    { status: 401 },
    { status: 402 },
    { status: 403 },
    { status: 429 },
    { status: 500 },
    { code: 'TIMEOUT' },
    { code: 'LOCAL_HOST_BLOCKED' },
    { code: 'INSECURE_HTTP' },
    { code: 'INVALID_URL' },
    { code: 'EMPTY_URL' },
    {},
  ]) {
    const classified = classifyApiError(input);
    const noTranslator = formatFriendlyError(classified, undefined);
    const brokenTranslator = formatFriendlyError(classified, throwingT);
    assert.ok(noTranslator.length > 10, `Expected non-empty fallback for ${classified.code}`);
    assert.equal(brokenTranslator, noTranslator);
    assert.equal(noTranslator.startsWith('err.'), false);
  }
  assert.equal(
    formatFriendlyError({ code: 'UNMAPPED_CODE', severity: 'error', i18nKey: 'err.customUnknown' }, undefined),
    'Something went wrong. Please try again.',
  );

  // Redacts secrets in translated output (extraSecrets + Bearer + x-api-key + synthetic key shape)
  const synthetic = buildSyntheticSecrets();
  const leakT = (key, params = {}) => (
    key === 'err.auth'
      ? `Rejected ${params.detail} with ${params.header} and ${params.rawSecret}`
      : key
  );
  const formattedLeak = formatFriendlyError(
    classifyApiError({ status: 401 }),
    leakT,
    {
      detail: `Bearer test-cred-alpha-001 ${synthetic.anthropic}`,
      header: 'x-api-key: test-cred-beta-002',
      rawSecret: 'test-cred-gamma-003',
      extraSecrets: ['test-cred-gamma-003'],
    },
  );
  assert.equal(formattedLeak.includes('test-cred-alpha-001'), false);
  assert.equal(formattedLeak.includes('test-cred-beta-002'), false);
  assert.equal(formattedLeak.includes('test-cred-gamma-003'), false);
  assert.equal(formattedLeak.includes(synthetic.anthropic), false);
  assert.equal(
    formattedLeak,
    'Rejected Bearer [REDACTED] [REDACTED] with x-api-key: [REDACTED] and [REDACTED]',
  );

  // Regression: prototype-property keys ('toString', 'constructor', '__proto__') never crash or leak functions
  for (const protoKey of ['toString', 'constructor', '__proto__']) {
    assert.equal(
      formatFriendlyError({ code: protoKey, severity: 'error', i18nKey: 'err.unmapped' }, undefined),
      'Something went wrong. Please try again.',
    );
    assert.equal(
      formatFriendlyError({ code: 'AUTH', severity: 'error', i18nKey: protoKey }, tEn),
      'Your API key or sign-in expired. Please update it to continue.',
    );
  }
});

test('review regressions: exact 15 preset baseUrls, duplicatePoolTemplate(null), URL parity & IPv6 SSRF prefixes', () => {
  const expectedUrls = {
    deepseek: 'https://api.deepseek.com/v1',
    openrouter: 'https://openrouter.ai/api/v1',
    openai: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
    xai: 'https://api.x.ai/v1',
    groq: 'https://api.groq.com/openai/v1',
    mistral: 'https://api.mistral.ai/v1',
    qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    kimi: 'https://api.moonshot.cn/v1',
    glm: 'https://open.bigmodel.cn/api/paas/v4',
    together: 'https://api.together.xyz/v1',
    fireworks: 'https://api.fireworks.ai/inference/v1',
    siliconflow: 'https://api.siliconflow.cn/v1',
    perplexity: 'https://api.perplexity.ai',
  };
  for (const [id, expectedUrl] of Object.entries(expectedUrls)) {
    assert.equal(getProviderPreset(id)?.baseUrl, expectedUrl, `baseUrl mismatch for ${id}`);
  }

  const fromNull = duplicatePoolTemplate(null);
  assert.equal(fromNull.version, 1);
  assert.equal(fromNull.engine, 'openai-compatible');
  assert.equal(fromNull.provider, 'custom');
  assert.equal(fromNull.key_env, null);
  assert.equal(fromNull.base_url, null);
  assert.equal(fromNull.model, null);
  assert.equal(fromNull.max_parallel, 4);
  assert.equal(fromNull.enabled, true);
  assert.match(fromNull.id, /^[a-z][a-z0-9-]{0,47}$/);

  // bridge_pools.py URL parity: reject decoded spaces (%20) and URLs > 2048 chars
  assert.deepEqual(normalizeApiBaseUrl('https://api.deploy.com/v1/my%20path'), { ok: false, errorCode: 'INVALID_URL' });
  const overLimit = `https://api.deploy.com/${'a'.repeat(2030)}`;
  assert.deepEqual(normalizeApiBaseUrl(overLimit), { ok: false, errorCode: 'INVALID_URL' });
  const atLimitWithoutV1 = `https://api.deploy.com/${'a'.repeat(2025)}`;
  assert.equal(atLimitWithoutV1.length, 2048);
  assert.equal(normalizeApiBaseUrl(atLimitWithoutV1).ok, true);

  // Additional IPv6 SSRF prefixes: multicast, site-local, IPv4-translated, NAT64
  for (const blockedV6 of [
    'ff02::1',
    'ff0e::1',
    'fec0::1',
    '::ffff:0:127.0.0.1',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::1',
  ]) {
    assert.equal(isPrivateOrLocalHost(blockedV6), true, `expected ${blockedV6} blocked`);
    assert.deepEqual(normalizeApiBaseUrl(`https://[${blockedV6}]/v1`), { ok: false, errorCode: 'LOCAL_HOST_BLOCKED' });
  }
});

test('v1.1 security regressions: IPv6 6to4/Teredo/Discard/0000::/8, 0x numeric bypass, RFC6890, C1/Cf, redaction, catalog', () => {
  // BLOCKER-1(a): IPv6 6to4, Teredo, Discard-Only, and 0000::/8 blocked; public IPv6 allowed
  for (const blockedV6 of [
    '2002::1',
    '2002:7f00:1::',
    '2002:c0a8:101::1',
    '2001:0::1',
    '2001:0000:4136:e378::1',
    '0100::1',
    '100::1',
    '00ff::1',
    '::ffff:203.0.113.5',
    '::127.0.0.1',
  ]) {
    assert.equal(isPrivateOrLocalHost(blockedV6), true, `expected IPv6 ${blockedV6} blocked`);
    assert.deepEqual(normalizeApiBaseUrl(`https://[${blockedV6}]/v1`), { ok: false, errorCode: 'LOCAL_HOST_BLOCKED' });
  }
  for (const allowedV6 of ['2001:4860:4860::8888', '2001:db8::1', '0100:0:0:1::1']) {
    assert.equal(isPrivateOrLocalHost(allowedV6), false, `expected IPv6 ${allowedV6} allowed`);
    assert.equal(normalizeApiBaseUrl(`https://[${allowedV6}]/v1`).ok, true);
  }

  // BLOCKER-1(b): .localhost.localdomain suffix blocked
  for (const localDomain of ['sub.localhost.localdomain', 'a.b.localhost.localdomain', 'sub.localhost.localdomain.']) {
    assert.equal(isPrivateOrLocalHost(localDomain), true, `expected ${localDomain} blocked`);
    assert.deepEqual(normalizeApiBaseUrl(`https://${localDomain}/v1`), { ok: false, errorCode: 'LOCAL_HOST_BLOCKED' });
  }

  // BLOCKER-1(c): bare 0x numeric label bypasses blocked before WHATWG URL canonicalization; 0x.com allowed
  for (const hexBypass of ['0x', '127.0.0.0x', '10.0.0.0x', '169.254.0x', '8.8.8.0x', '8.8.8.0X', '8.8.8.0x.']) {
    assert.equal(isPrivateOrLocalHost(hexBypass), true, `expected ${hexBypass} blocked`);
    assert.deepEqual(normalizeApiBaseUrl(`https://${hexBypass}/v1`), { ok: false, errorCode: 'LOCAL_HOST_BLOCKED' });
  }
  assert.equal(isPrivateOrLocalHost('0x.com'), false);
  assert.equal(normalizeApiBaseUrl('https://0x.com/v1').ok, true);

  // MINOR-5(a): RFC 6890 IPv4 ranges blocked (203.0.113.0/24 stays allowed); C1 & Unicode Cf rejected
  for (const rfc6890Ip of ['192.0.0.0', '192.0.0.1', '192.0.0.255', '192.88.99.1', '198.18.0.1', '198.19.255.254']) {
    assert.equal(isPrivateOrLocalHost(rfc6890Ip), true, `expected RFC 6890 ${rfc6890Ip} blocked`);
    assert.deepEqual(normalizeApiBaseUrl(`https://${rfc6890Ip}/v1`), { ok: false, errorCode: 'LOCAL_HOST_BLOCKED' });
  }
  for (const publicIp of ['192.0.1.1', '192.88.98.1', '192.88.100.1', '198.17.255.255', '198.20.0.1', '203.0.113.10']) {
    assert.equal(isPrivateOrLocalHost(publicIp), false, `expected public ${publicIp} allowed`);
    assert.equal(normalizeApiBaseUrl(`https://${publicIp}/v1`).ok, true);
  }
  for (const badCharUrl of [
    'https://api.deploy.com/v1/\u0080test',
    'https://api.deploy.com/v1/\u0085test',
    'https://api.deploy.com/v1/\u009ftest',
    'https://api.deploy.com/v1/%c2%85test',
    'https://api.deploy.com/v1/\u200btest',
    'https://api.deploy.com/v1/\u202etest',
    'https://api.deploy.com/v1/%e2%80%8btest',
    'https://api.deploy.com/v1/%e2%80%aetest',
    '\ufeffhttps://api.deploy.com/v1',
  ]) {
    assert.deepEqual(normalizeApiBaseUrl(badCharUrl), { ok: false, errorCode: 'INVALID_URL' }, `expected INVALID_URL for ${JSON.stringify(badCharUrl)}`);
  }
  assert.equal(isPrivateOrLocalHost('api.deploy\u0085.com'), true);
  assert.equal(isPrivateOrLocalHost('api.deploy\u200b.com'), true);

  // MINOR-5(e): redactSecrets handles bare 3-segment JWTs, URL userinfo, and ?key= / ?api-key= params
  const syntheticJwt = [
    ['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''),
    ['eyJ', 'zdWIiOiJ1c2VyMTIzIn0'].join(''),
    'SyntheticSig0123456789',
  ].join('.');
  assert.equal(redactSecrets(`Rejected token ${syntheticJwt} at edge`), 'Rejected token [REDACTED] at edge');

  assert.equal(
    redactSecrets('Connect https://alice:secret-pass-01@api.deploy.com/v1 failed'),
    'Connect https://[REDACTED]@api.deploy.com/v1 failed',
  );
  assert.equal(
    redactSecrets('Connect http://cred-token-01@api.deploy.com/v1 failed'),
    'Connect http://[REDACTED]@api.deploy.com/v1 failed',
  );
  assert.equal(
    redactSecrets('See https://api.deploy.com?email=admin@deploy.com and https://api.deploy.com/users/admin@deploy.com'),
    'See https://api.deploy.com?email=admin@deploy.com and https://api.deploy.com/users/admin@deploy.com',
  );

  const qsRedacted = redactSecrets(
    'GET https://api.deploy.com/v1/models?key=cred-a&api-key=cred-b&api_key=cred-c&apikey=cred-d&token=cred-e&access_token=cred-f&limit=10',
  );
  assert.equal(
    qsRedacted,
    'GET https://api.deploy.com/v1/models?key=[REDACTED]&api-key=[REDACTED]&api_key=[REDACTED]&apikey=[REDACTED]&token=[REDACTED]&access_token=[REDACTED]&limit=10',
  );
  assert.equal(
    redactSecrets('GET https://api.deploy.com/v1/models?model=gpt&key=cred-z#section'),
    'GET https://api.deploy.com/v1/models?model=gpt&key=[REDACTED]#section',
  );

  // MINOR-6(c): duplicatePoolTemplate normalizes pool.provider and formatCopyName keeps closing ')'
  const dupNorm = duplicatePoolTemplate({ id: 'deepseek', provider: '  DeepSeek  ', name: 'Main' });
  assert.equal(dupNorm.provider, 'deepseek');
  assert.equal(dupNorm.id, 'deepseek-2');

  const dupUpper = duplicatePoolTemplate({ id: 'openrouter', provider: 'OPENROUTER', name: '' });
  assert.equal(dupUpper.provider, 'openrouter');
  assert.equal(dupUpper.name, 'OpenRouter (copy)');

  for (const longSuffix of ['x'.repeat(77), 'x'.repeat(78), 'x'.repeat(79), 'x'.repeat(95), `${'a'.repeat(77)} ${'b'.repeat(10)}`]) {
    const dupLong = duplicatePoolTemplate({ id: 'openai', provider: 'openai', name: 'Main' }, [], { copySuffix: longSuffix });
    assert.ok(dupLong.name.length <= 80, `name exceeded 80 chars: ${dupLong.name.length}`);
    assert.equal(dupLong.name.startsWith('('), true, `expected '(' prefix for ${dupLong.name}`);
    assert.equal(dupLong.name.endsWith(')'), true, `expected closing ')' preserved for ${dupLong.name}`);
  }
});
