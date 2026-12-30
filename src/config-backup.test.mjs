import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  BACKUP_SCHEMA_VERSION,
  MAX_BACKUP_BYTES,
  containsPotentialSecret,
  exportSafeConfig,
  isWritablePoolEntry,
  planConfigRestore,
  validateBackupPayload,
} from './config-backup.mjs';

function makeSyntheticSecrets() {
  return {
    antKey: ['sk', 'ant', 'synthetic0123456789abcd'].join('-'),
    projKey: ['sk', 'proj', 'synthetic0123456789abcd'].join('-'),
    ghToken: ['gh' + 'p', 'synthetic0123456789abcdef'].join('_'),
    jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiJ1c2VyLTEyMyJ9', 'sigPayload0123456789='].join('.'),
    pem: ['-----' + 'BEGIN RSA ' + 'PRIVATE KEY' + '-----', 'MIIEfakeBody', '-----' + 'END RSA ' + 'PRIVATE KEY' + '-----'].join('\n'),
    awsKey: ['AK', 'IA', '0123456789ABCDEF'].join(''),
  };
}

function samplePool(overrides = {}) {
  return {
    version: 1,
    id: 'deepseek-official',
    name: 'DeepSeek',
    engine: 'openai-compatible',
    provider: 'deepseek',
    model: 'deepseek-chat',
    base_url: 'https://api.deepseek.com/v1',
    key_env: 'DEEPSEEK_API_KEY',
    max_parallel: 4,
    enabled: true,
    ...overrides,
  };
}

describe('config-backup constants & containsPotentialSecret (SET-04-AC01)', () => {
  it('exports expected schema version and size cap constants', () => {
    assert.equal(BACKUP_SCHEMA_VERSION, 1);
    assert.equal(MAX_BACKUP_BYTES, 512 * 1024);
  });

  it('detects provider keys, JWT, PEM, Bearer, cookies, query secrets, and secret JSON fields', () => {
    const s = makeSyntheticSecrets();
    const vectors = [
      s.antKey,
      s.projKey,
      s.ghToken,
      s.jwt,
      s.pem,
      s.awsKey,
      'Bearer test-cred-bearer-001',
      'https://user:pass@api.openai.com/v1',
      'https://api.deepseek.com/v1?api_key=test-cred-001',
      'https://api.deepseek.com/v1?secret=test-cred-002',
      'https://api.deepseek.com/v1?client_secret=test-cred-008',
      'https://api.deepseek.com/v1?refresh_token=test-cred-009',
      'https://api.deepseek.com/v1?access_token=test-cred-010',
      'https://api.deepseek.com/v1?passwd=test-cred-011',
      'https://api.deepseek.com/v1?password=test-cred-012',
      'https://api.deepseek.com/v1?pwd=test-cred-013',
      'https://api.deepseek.com/v1?auth=test-cred-014',
      'https://api.deepseek.com/v1?credential=test-cred-015',
      'https://api.deepseek.com/v1?session_id=test-cred-016',
      'https://api.deepseek.com/v1?token=test-cred-017',
      'https://api.deepseek.com/v1?key=test-cred-018',
      'Authorization: Bearer test-cred-003',
      'x-api-key: test-cred-004',
      'Cookie: session=test-cred-005',
      '{"apiKey":"test-cred-006"}',
      '{"password":"test-cred-007"}',
      '{"headers":{"X-Custom":"val"}}',
    ];
    for (const vec of vectors) {
      assert.equal(containsPotentialSecret(vec), true, `should detect secret in: ${vec}`);
    }
  });

  it('does not false-positive on safe backup JSON, env var names, or normal text', () => {
    assert.equal(containsPotentialSecret(''), false);
    assert.equal(containsPotentialSecret(null), false);
    assert.equal(containsPotentialSecret('  at home'), false);
    assert.equal(containsPotentialSecret('Contains [REDACTED] marker'), false);
    const safeJson = JSON.stringify({
      schemaVersion: 1,
      containsSecrets: false,
      data: { pools: [samplePool()] },
    });
    assert.equal(containsPotentialSecret(safeJson), false);
  });
});

describe('exportSafeConfig (SET-04-AC01)', () => {
  it('produces valid empty backup with defaults when called with no args', () => {
    const fixed = new Date('2026-06-01T12:00:00.000Z');
    const out = exportSafeConfig({ now: fixed });
    assert.equal(out.schemaVersion, 1);
    assert.equal(out.appVersion, '1.2.0');
    assert.equal(out.exportedAt, '2026-06-01T12:00:00.000Z');
    assert.equal(out.containsSecrets, false);
    assert.deepEqual(out.data, {
      pools: [],
      priority: null,
      aliases: {},
      thresholds: null,
      locale: 'auto',
    });
    const validated = validateBackupPayload(out.json);
    assert.equal(validated.ok, true);
    assert.deepEqual(validated.data, out.data);
  });

  it('whitelists safe pool fields and strips all secret-like fields from inputs', () => {
    const s = makeSyntheticSecrets();
    const exported = exportSafeConfig({
      pools: [
        {
          ...samplePool(),
          apiKey: s.antKey,
          secret: 'test-cred-secret',
          token: s.jwt,
          credential: 'test-cred-001',
          password: 'test-cred-password',
          cookie: 'session=test-cred-cookie',
          headers: { Authorization: `Bearer ${s.projKey}`, 'x-api-key': s.ghToken },
          Authorization: `Bearer ${s.antKey}`,
          'x-api-key': s.projKey,
          extraUnknown: 'drop-me',
        },
        {
          version: 1,
          id: 'codex',
          name: 'Codex',
          engine: 'codex',
          provider: 'codex',
          model: null,
          base_url: null,
          key_env: null,
          max_parallel: 4,
          enabled: true,
        },
      ],
      priority: {
        version: 1,
        order: ['codex', 'deepseek-official', 'codex', '../invalid'],
        hidden: ['cline', 'cline'],
        apiKey: s.antKey,
        cookie: 'bad',
      },
      aliases: {
        codex: '  Work   Codex\tAccount  ',
        'deepseek-official': 'DeepSeek Main',
        apiKey: 'should-be-dropped',
        '../bad': 'dropped',
        empty: '   ',
      },
      thresholds: {
        enabled: true,
        lowQuotaPercent: 15,
        lowBalanceUsd: 3.5,
        token: s.jwt,
      },
      locale: 'vi',
      appVersion: '1.2.0',
      now: new Date('2026-06-15T00:00:00.000Z'),
    });

    assert.equal(exported.containsSecrets, false);
    assert.equal(exported.data.pools.length, 2);
    assert.deepEqual(Object.keys(exported.data.pools[0]).sort(), [
      'base_url', 'enabled', 'engine', 'id', 'key_env',
      'max_parallel', 'model', 'name', 'provider', 'version',
    ]);
    assert.deepEqual(exported.data.priority, {
      version: 2,
      order: ['codex', 'deepseek-official'],
      hidden: ['cline'],
    });
    assert.deepEqual(exported.data.aliases, {
      codex: 'Work Codex Account',
      'deepseek-official': 'DeepSeek Main',
    });
    assert.deepEqual(exported.data.thresholds, {
      enabled: true,
      lowQuotaPercent: 15,
      lowBalanceUsd: 3.5,
    });
    assert.equal(exported.data.locale, 'vi');

    for (const secretText of [s.antKey, s.projKey, s.ghToken, s.jwt, 'test-cred-secret', 'test-cred-password', 'test-cred-cookie', 'drop-me']) {
      assert.equal(exported.json.includes(secretText), false, `exported JSON leaked: ${secretText}`);
    }

    const roundTrip = validateBackupPayload(exported.json);
    assert.equal(roundTrip.ok, true);
    assert.deepEqual(roundTrip.data, exported.data);
    assert.deepEqual(roundTrip.preview, {
      poolCount: 2,
      aliasCount: 2,
      hiddenCount: 1,
      hasPriority: true,
      hasThresholds: true,
      locale: 'vi',
      poolsSummary: [
        { id: 'deepseek-official', name: 'DeepSeek', engine: 'openai-compatible', provider: 'deepseek', enabled: true },
        { id: 'codex', name: 'Codex', engine: 'codex', provider: 'codex', enabled: true },
      ],
    });
  });

  it('refuses export when a secret pattern is smuggled into a whitelisted field', () => {
    const s = makeSyntheticSecrets();
    assert.throws(
      () => exportSafeConfig({ pools: [samplePool({ name: `Key ${s.antKey}` })] }),
      err => err?.code === 'SECRET_DETECTED',
    );
    assert.throws(
      () => exportSafeConfig({ aliases: { codex: `Bearer test-cred-leak-001` } }),
      err => err?.code === 'SECRET_DETECTED',
    );
    assert.throws(
      () => exportSafeConfig({ pools: [samplePool({ base_url: 'https://user:pass@api.deepseek.com/v1' })] }),
      err => err?.code === 'SECRET_DETECTED',
    );
    assert.throws(
      () => exportSafeConfig({ pools: [samplePool({ model: s.jwt })] }),
      err => err?.code === 'SECRET_DETECTED',
    );
  });

  it('normalizes invalid locale, thresholds, and non-env key_env safely', () => {
    const exported = exportSafeConfig({
      pools: [samplePool({ key_env: 'not-valid-env', max_parallel: 999 })],
      thresholds: { enabled: 1, lowQuotaPercent: 500, lowBalanceUsd: -10 },
      locale: 'fr-FR',
    });
    assert.equal(exported.data.pools[0].key_env, null);
    assert.equal(exported.data.pools[0].max_parallel, 4);
    assert.deepEqual(exported.data.thresholds, { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 });
    assert.equal(exported.data.locale, 'auto');
    assert.equal(validateBackupPayload(exported.json).ok, true);
  });

  it('rejects secret-bearing query params in base_url even on local/http URLs and sanitizes non-public URLs', () => {
    const secretUrls = [
      'https://api.deepseek.com/v1?client_secret=test-cred-001',
      'https://api.deepseek.com/v1?refresh_token=test-cred-002',
      'https://api.deepseek.com/v1?passwd=test-cred-003',
      'https://api.deepseek.com/v1?auth=test-cred-004',
      'http://127.0.0.1:8080/v1?client_secret=test-cred-005',
      'https://localhost/v1?session_id=test-cred-006',
    ];
    for (const badUrl of secretUrls) {
      assert.throws(
        () => exportSafeConfig({ pools: [samplePool({ base_url: badUrl })] }),
        err => err?.code === 'SECRET_DETECTED',
        `expected SECRET_DETECTED for base_url: ${badUrl}`,
      );
    }

    const exported = exportSafeConfig({
      pools: [
        samplePool({ id: 'local-http', base_url: 'http://127.0.0.1:8080/v1' }),
        samplePool({ id: 'local-https', base_url: 'https://localhost/v1' }),
        samplePool({ id: 'with-query', base_url: 'https://api.deepseek.com/v1?page=1' }),
      ],
    });
    assert.deepEqual(
      exported.data.pools.map(p => ({ id: p.id, base_url: p.base_url })),
      [
        { id: 'local-http', base_url: null },
        { id: 'local-https', base_url: null },
        { id: 'with-query', base_url: null },
      ],
    );
    const roundTrip = validateBackupPayload(exported.json);
    assert.equal(roundTrip.ok, true);
    assert.deepEqual(roundTrip.data, exported.data);
  });

  it('strips all control characters from pool name and model and passes round-trip', () => {
    const exported = exportSafeConfig({
      pools: [samplePool({ name: '\u0000foo\u0007bar', model: '\u0000deepseek\u0007-chat\u200B' })],
    });
    assert.equal(exported.data.pools[0].name, 'foobar');
    assert.equal(exported.data.pools[0].model, 'deepseek-chat');
    const roundTrip = validateBackupPayload(exported.json);
    assert.equal(roundTrip.ok, true);
    assert.deepEqual(roundTrip.data, exported.data);
  });

  it('drops prototype-pollution keys and IDs in exportSafeConfig and passes round-trip', () => {
    const aliases = JSON.parse('{"__proto__":"evil","constructor":"BadCtor","prototype":"BadProto","codex":"Safe Codex"}');
    const exported = exportSafeConfig({
      pools: [
        samplePool({ id: 'constructor' }),
        samplePool({ id: 'prototype' }),
        samplePool({ id: 'safe-pool', provider: 'prototype' }),
      ],
      priority: {
        version: 2,
        order: ['constructor', 'prototype', '__proto__', 'safe-pool'],
        hidden: ['prototype', 'constructor', 'codex'],
      },
      aliases,
    });
    assert.deepEqual(exported.data.pools.map(p => ({ id: p.id, provider: p.provider })), [
      { id: 'safe-pool', provider: 'custom' },
    ]);
    assert.deepEqual(exported.data.priority, {
      version: 2,
      order: ['safe-pool'],
      hidden: ['codex'],
    });
    assert.deepEqual(exported.data.aliases, { codex: 'Safe Codex' });
    assert.equal(Object.hasOwn(exported.data.aliases, 'constructor'), false);
    assert.equal(Object.hasOwn(exported.data.aliases, 'prototype'), false);
    const roundTrip = validateBackupPayload(exported.json);
    assert.equal(roundTrip.ok, true);
    assert.deepEqual(roundTrip.data, exported.data);
  });

  it('rejects null/empty/boolean threshold coercion to 0 and aligns bounds with alerts.mjs', () => {
    const emptyCoerce = exportSafeConfig({
      thresholds: { enabled: true, lowQuotaPercent: null, lowBalanceUsd: '' },
    });
    assert.deepEqual(emptyCoerce.data.thresholds, { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 });
    assert.equal(validateBackupPayload(emptyCoerce.json).ok, true);

    const boolAndSpace = exportSafeConfig({
      thresholds: { enabled: false, lowQuotaPercent: '   ', lowBalanceUsd: false },
    });
    assert.deepEqual(boolAndSpace.data.thresholds, { enabled: false, lowQuotaPercent: 20, lowBalanceUsd: 2 });
    assert.equal(validateBackupPayload(boolAndSpace.json).ok, true);

    const outOfRange = exportSafeConfig({
      thresholds: { enabled: true, lowQuotaPercent: 91, lowBalanceUsd: 0.05 },
    });
    assert.deepEqual(outOfRange.data.thresholds, { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2 });
    assert.equal(validateBackupPayload(outOfRange.json).ok, true);

    const floatQuotaAndRounding = exportSafeConfig({
      thresholds: { enabled: true, lowQuotaPercent: 15.5, lowBalanceUsd: '1.236' },
    });
    assert.deepEqual(floatQuotaAndRounding.data.thresholds, { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 1.24 });
    assert.equal(validateBackupPayload(floatQuotaAndRounding.json).ok, true);
  });
});

describe('validateBackupPayload (SET-04-AC01)', () => {
  it('rejects empty, non-string, oversized, and malformed JSON inputs', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}]) {
      const res = validateBackupPayload(bad);
      assert.equal(res.ok, false);
      assert.ok(res.errors.length > 0);
      assert.equal(res.data, null);
      assert.equal(res.preview, null);
    }

    const huge = `{"schemaVersion":1,"data":{"pools":[],"pad":"${'a'.repeat(MAX_BACKUP_BYTES)}"}}`;
    assert.equal(validateBackupPayload(huge).ok, false);
    assert.equal(validateBackupPayload('{invalid json').ok, false);
    assert.equal(validateBackupPayload('[]').ok, false);
  });

  it('rejects prototype-pollution keys at any nesting depth without polluting Object.prototype', () => {
    const payloads = [
      '{"schemaVersion":1,"__proto__":{"polluted":true},"data":{"pools":[]}}',
      '{"schemaVersion":1,"data":{"pools":[],"constructor":{"prototype":{"polluted":true}}}}',
      '{"schemaVersion":1,"data":{"pools":[],"aliases":{"__proto__":"evil"}}}',
      '{"schemaVersion":1,"data":{"pools":[{"version":1,"id":"p1","name":"P1","engine":"codex","provider":"codex","model":null,"base_url":null,"key_env":null,"max_parallel":4,"enabled":true,"prototype":{}}]}}',
    ];
    for (const raw of payloads) {
      const res = validateBackupPayload(raw);
      assert.equal(res.ok, false, `should reject proto pollution: ${raw}`);
      assert.match(res.errors[0], /prototype-pollution/i);
    }
    assert.equal(({}).polluted, undefined);
  });

  it('rejects wrong schemaVersion, containsSecrets:true, and any secret-like keys or values', () => {
    const s = makeSyntheticSecrets();
    const base = exportSafeConfig({ pools: [samplePool()] });
    const parsed = JSON.parse(base.json);

    assert.equal(validateBackupPayload(JSON.stringify({ ...parsed, schemaVersion: 2 })).ok, false);
    assert.equal(validateBackupPayload(JSON.stringify({ ...parsed, containsSecrets: true })).ok, false);

    for (const secretKey of ['apiKey', 'secret', 'token', 'credential', 'password', 'cookie', 'headers', 'Authorization', 'x-api-key']) {
      const mutated = structuredClone(parsed);
      mutated.data.pools[0][secretKey] = 'test-cred-001';
      const res = validateBackupPayload(JSON.stringify(mutated));
      assert.equal(res.ok, false, `should reject secret key: ${secretKey}`);
    }

    const withSecretValue = structuredClone(parsed);
    withSecretValue.data.pools[0].name = `Pool ${s.projKey}`;
    assert.equal(validateBackupPayload(JSON.stringify(withSecretValue)).ok, false);
  });

  it('rejects invalid pool IDs, duplicate pool IDs, non-HTTPS URLs, and private/local base_url hosts', () => {
    const base = JSON.parse(exportSafeConfig({ pools: [samplePool()] }).json);

    for (const badId of ['../evil', 'BadUpper', '1starts-num', 'has space', 'under_score', '', 'constructor', 'prototype']) {
      const m = structuredClone(base);
      m.data.pools[0].id = badId;
      assert.equal(validateBackupPayload(JSON.stringify(m)).ok, false, `should reject pool id: ${badId}`);
    }

    for (const badProv of ['constructor', 'prototype']) {
      const m = structuredClone(base);
      m.data.pools[0].provider = badProv;
      assert.equal(validateBackupPayload(JSON.stringify(m)).ok, false, `should reject pool provider: ${badProv}`);
    }

    const dup = structuredClone(base);
    dup.data.pools.push(samplePool());
    assert.equal(validateBackupPayload(JSON.stringify(dup)).ok, false);

    const badUrls = [
      'http://api.deepseek.com/v1',
      'ftp://api.deepseek.com/v1',
      'api.deepseek.com/v1',
      'https://localhost/v1',
      'https://127.0.0.1/v1',
      'https://10.0.0.1/v1',
      'https://172.16.0.1/v1',
      'https://192.168.1.5/v1',
      'https://169.254.169.254/latest',
      'https://[::1]/v1',
      'https://[fe80::1]/v1',
      'https://printer.local/v1',
      'https://db.internal/v1',
      'https://0x7f000001/v1',
      'https://api.deepseek.com/v1/%2e%2e/admin',
      'https://api.deepseek.com/v1?api_key=test-cred-001',
      'https://user:pass@api.deepseek.com/v1',
    ];
    for (const badUrl of badUrls) {
      const m = structuredClone(base);
      m.data.pools[0].base_url = badUrl;
      assert.equal(validateBackupPayload(JSON.stringify(m)).ok, false, `should reject base_url: ${badUrl}`);
    }
  });

  it('rejects invalid priority, aliases, thresholds, and locale; accepts UTF-8 BOM', () => {
    const valid = exportSafeConfig({
      pools: [samplePool()],
      priority: { version: 2, order: ['deepseek-official'], hidden: [] },
      aliases: { 'deepseek-official': 'Main DS' },
      thresholds: { enabled: true, lowQuotaPercent: 25, lowBalanceUsd: 10 },
      locale: 'en',
    });
    assert.equal(validateBackupPayload(`\uFEFF${valid.json}`).ok, true);

    const parsed = JSON.parse(valid.json);
    const badPriority = structuredClone(parsed);
    badPriority.data.priority.version = 1;
    assert.equal(validateBackupPayload(JSON.stringify(badPriority)).ok, false);

    const badDupOrder = structuredClone(parsed);
    badDupOrder.data.priority.order = ['deepseek-official', 'deepseek-official'];
    assert.equal(validateBackupPayload(JSON.stringify(badDupOrder)).ok, false);

    const badThresholds = structuredClone(parsed);
    badThresholds.data.thresholds.lowQuotaPercent = 120;
    assert.equal(validateBackupPayload(JSON.stringify(badThresholds)).ok, false);

    for (const invalidThreshold of [
      { enabled: true, lowQuotaPercent: 0, lowBalanceUsd: 2 },
      { enabled: true, lowQuotaPercent: 91, lowBalanceUsd: 2 },
      { enabled: true, lowQuotaPercent: 15.5, lowBalanceUsd: 2 },
      { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 0.05 },
      { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 1001 },
    ]) {
      const m = structuredClone(parsed);
      m.data.thresholds = invalidThreshold;
      assert.equal(validateBackupPayload(JSON.stringify(m)).ok, false, `should reject thresholds: ${JSON.stringify(invalidThreshold)}`);
    }

    for (const validThreshold of [
      { enabled: true, lowQuotaPercent: 1, lowBalanceUsd: 0.1 },
      { enabled: false, lowQuotaPercent: 90, lowBalanceUsd: 1000 },
    ]) {
      const m = structuredClone(parsed);
      m.data.thresholds = validThreshold;
      assert.equal(validateBackupPayload(JSON.stringify(m)).ok, true, `should accept boundary thresholds: ${JSON.stringify(validThreshold)}`);
    }

    for (const badKey of ['constructor', 'prototype']) {
      const badOrder = structuredClone(parsed);
      badOrder.data.priority.order = [badKey];
      assert.equal(validateBackupPayload(JSON.stringify(badOrder)).ok, false);

      const badHidden = structuredClone(parsed);
      badHidden.data.priority.hidden = [badKey];
      assert.equal(validateBackupPayload(JSON.stringify(badHidden)).ok, false);
    }

    const badLocale = structuredClone(parsed);
    badLocale.data.locale = 'ja';
    assert.equal(validateBackupPayload(JSON.stringify(badLocale)).ok, false);

    const badAlias = structuredClone(parsed);
    badAlias.data.aliases['deepseek-official'] = 'x'.repeat(60);
    assert.equal(validateBackupPayload(JSON.stringify(badAlias)).ok, false);
  });
});

describe('planConfigRestore (SET-04-AC01)', () => {
  it('computes non-destructive diff, skips non-writable native/unsupported pools, and flags writable API pools needing keys', () => {
    const nativeCodex = {
      version: 1, id: 'codex', name: 'Codex', engine: 'codex', provider: 'codex',
      model: null, base_url: null, key_env: null, max_parallel: 4, enabled: true,
    };
    const nativeClaude = {
      version: 1, id: 'claude1', name: 'Claude 1', engine: 'claude', provider: 'claude',
      model: null, base_url: null, key_env: null, max_parallel: 2, enabled: true,
    };
    const nativeGemini = {
      version: 1, id: 'gemini1', name: 'Gemini 1', engine: 'gemini', provider: 'gemini',
      model: null, base_url: null, key_env: null, max_parallel: 2, enabled: true,
    };
    const unsupportedAnthropic = samplePool({
      id: 'anthropic-legacy', name: 'Anthropic Legacy', engine: 'anthropic', provider: 'anthropic',
      base_url: 'https://api.anthropic.com/v1', key_env: null,
    });
    const unchangedApi = samplePool({
      id: 'openai-main', name: 'OpenAI Main', provider: 'openai',
      model: 'gpt-4o', base_url: 'https://api.openai.com/v1', key_env: null,
    });
    const deepseekUpdated = samplePool({ max_parallel: 8 });
    const openrouterNew = samplePool({
      id: 'openrouter-main', name: 'OpenRouter', provider: 'openrouter',
      model: 'openai/gpt-4o-mini', base_url: 'https://openrouter.ai/api/v1', key_env: null,
    });

    const exported = exportSafeConfig({
      pools: [nativeCodex, nativeClaude, nativeGemini, unsupportedAnthropic, unchangedApi, deepseekUpdated, openrouterNew],
      aliases: { codex: 'Personal Codex', claude1: 'Work Claude', 'openrouter-main': 'OR Pool' },
    });
    const validated = validateBackupPayload(exported.json);
    assert.equal(validated.ok, true);

    const existingPools = [
      { ...nativeCodex, status: 'READY', reason: null },
      { ...unchangedApi, status: 'READY', reason: null },
      samplePool({ max_parallel: 4 }),
      samplePool({ id: 'local-only-pool', name: 'Local Only' }),
    ];
    const existingAliases = { codex: 'Personal Codex', 'local-only-pool': 'Keep Me' };

    const plan = planConfigRestore(validated.data, { existingPools, existingAliases });
    assert.deepEqual(plan.poolsToAdd.map(p => p.id), ['openrouter-main']);
    assert.deepEqual(plan.poolsToUpdate.map(p => p.id), ['deepseek-official']);
    assert.deepEqual(plan.poolsUnchanged.map(p => p.id), ['openai-main']);
    assert.deepEqual(plan.poolsSkipped.map(p => p.id), ['codex', 'claude1', 'gemini1', 'anthropic-legacy']);
    assert.deepEqual(plan.aliasesToUpdate, [
      { cardId: 'claude1', previous: null, next: 'Work Claude' },
      { cardId: 'openrouter-main', previous: null, next: 'OR Pool' },
    ]);
    assert.deepEqual(plan.apiPoolsNeedingKey, [
      { id: 'openrouter-main', name: 'OpenRouter', provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1' },
      { id: 'deepseek-official', name: 'DeepSeek', provider: 'deepseek', base_url: 'https://api.deepseek.com/v1' },
      { id: 'openai-main', name: 'OpenAI Main', provider: 'openai', base_url: 'https://api.openai.com/v1' },
    ]);

    // Also supports passing full validateBackupPayload result directly
    const planFromEnvelope = planConfigRestore(validated, { existingPools, existingAliases });
    assert.deepEqual(planFromEnvelope, plan);

    // Existing hidden writable pool routes to poolsToUpdate (create=false), not poolsToAdd
    const hiddenPlan = planConfigRestore(validated.data, {
      existingPools: [],
      existingHidden: ['deepseek-official'],
    });
    assert.deepEqual(hiddenPlan.poolsToUpdate.map(p => p.id), ['deepseek-official']);
    assert.equal(hiddenPlan.poolsToAdd.some(p => p.id === 'deepseek-official'), false);

    // Direct isWritablePoolEntry validation matches POSIX & Windows registries
    assert.equal(isWritablePoolEntry(openrouterNew), true);
    assert.equal(isWritablePoolEntry(deepseekUpdated), true);
    assert.equal(isWritablePoolEntry(nativeCodex), false);
    assert.equal(isWritablePoolEntry(nativeClaude), false);
    assert.equal(isWritablePoolEntry(nativeGemini), false);
    assert.equal(isWritablePoolEntry(unsupportedAnthropic), false);
    assert.equal(isWritablePoolEntry(samplePool({ id: 'codex1' })), false);
    assert.equal(isWritablePoolEntry(samplePool({ id: 'claude2' })), false);
    assert.equal(isWritablePoolEntry(samplePool({ id: 'gemini1' })), false);
    assert.equal(isWritablePoolEntry(samplePool({ id: 'cline2' })), false);
    assert.equal(isWritablePoolEntry(samplePool({ id: 'custom-env', provider: 'custom', base_url: 'https://api.example.com/v1', key_env: 'CUSTOM_KEY' })), false);
  });
});
