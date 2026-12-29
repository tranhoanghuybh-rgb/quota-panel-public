import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  createSecretStore,
  secretKeyFor,
  validateApiKey,
} from './secret-store.mjs';

const CANARY_KEY = 'test-cred-secret-leak-check-999';

function createMockSecrets(initialEntries = []) {
  const data = new Map(initialEntries);
  const calls = [];
  return {
    data,
    calls,
    async store(key, value) {
      calls.push({ op: 'store', key, value });
      data.set(key, value);
    },
    async get(key) {
      calls.push({ op: 'get', key });
      return data.get(key);
    },
    async delete(key) {
      calls.push({ op: 'delete', key });
      data.delete(key);
    },
  };
}

describe('secretKeyFor', () => {
  test('formats exact poolId@origin key for compatibility and valid pool IDs', () => {
    assert.equal(
      secretKeyFor('deepseek-official', 'https://api.deepseek.com'),
      'deepseek-official@https://api.deepseek.com',
    );
    assert.equal(
      secretKeyFor('openrouter_main', 'https://openrouter.ai'),
      'openrouter_main@https://openrouter.ai',
    );
    assert.equal(
      secretKeyFor('deploy-reseller-1', 'https://reseller.example.com'),
      'deploy-reseller-1@https://reseller.example.com',
    );
    assert.equal(
      secretKeyFor('a', 'https://api.example.com'),
      'a@https://api.example.com',
    );
    assert.equal(
      secretKeyFor('0_pool-9', 'https://api.example.com'),
      '0_pool-9@https://api.example.com',
    );
    const maxPoolId = 'p'.repeat(64);
    assert.equal(
      secretKeyFor(maxPoolId, 'https://api.example.com'),
      `${maxPoolId}@https://api.example.com`,
    );
  });

  test('canonicalizes scheme, uppercase hostnames, default :443 port, and preserves non-default ports', () => {
    assert.equal(
      secretKeyFor('deepseek-official', 'https://API.DEEPSEEK.COM'),
      'deepseek-official@https://api.deepseek.com',
    );
    assert.equal(
      secretKeyFor('deepseek-official', 'HTTPS://Api.DeepSeek.COM'),
      'deepseek-official@https://api.deepseek.com',
    );
    assert.equal(
      secretKeyFor('deepseek-official', 'https://api.deepseek.com:443'),
      'deepseek-official@https://api.deepseek.com',
    );
    assert.equal(
      secretKeyFor('deepseek-official', 'HTTPS://API.DEEPSEEK.COM:443'),
      'deepseek-official@https://api.deepseek.com',
    );
    assert.equal(
      secretKeyFor('deepseek-official', 'https://api.deepseek.com:8443'),
      'deepseek-official@https://api.deepseek.com:8443',
    );
    assert.equal(
      secretKeyFor('deepseek-official', 'HTTPS://API.DEEPSEEK.COM:8443'),
      'deepseek-official@https://api.deepseek.com:8443',
    );
    assert.equal(
      secretKeyFor('pool-v4', 'https://203.0.113.10:8443'),
      'pool-v4@https://203.0.113.10:8443',
    );
    assert.equal(
      secretKeyFor('pool-v6', 'https://[2001:DB8::1]:8443'),
      'pool-v6@https://[2001:db8::1]:8443',
    );
    assert.equal(
      secretKeyFor('pool-v6-pub', 'https://[2001:4860:4860::8888]'),
      'pool-v6-pub@https://[2001:4860:4860::8888]',
    );
    assert.equal(
      secretKeyFor('pool-dom', 'https://mylocalhost.example.com'),
      'pool-dom@https://mylocalhost.example.com',
    );
    assert.equal(
      secretKeyFor('pool-hexdom', 'https://0x.com'),
      'pool-hexdom@https://0x.com',
    );
  });

  test('rejects invalid poolId values', () => {
    const invalidPoolIds = [
      '',
      null,
      undefined,
      123,
      true,
      {},
      ['deepseek-official'],
      Symbol('pool'),
      'Deepseek-official',
      'DEEPSEEK',
      'openRouter_main',
      '-deepseek',
      '_deepseek',
      '-',
      '_',
      'deepseek official',
      ' deepseek',
      'deepseek ',
      'deepseek\t1',
      'deepseek\n1',
      '../etc',
      '../etc/passwd',
      'pool/sub',
      'pool\\sub',
      'pool@host',
      'pool.name',
      'pool:1',
      'a'.repeat(65),
      'a'.repeat(128),
    ];

    for (const poolId of invalidPoolIds) {
      assert.throws(
        () => secretKeyFor(poolId, 'https://api.deepseek.com'),
        /Invalid pool ID/,
        `expected rejection for poolId=${String(poolId)}`,
      );
    }
  });

  test('rejects invalid origin schemes, paths, queries, fragments, userinfo, chars, and ports', () => {
    const invalidOrigins = [
      null,
      undefined,
      123,
      {},
      new URL('https://api.deepseek.com'),
      '',
      '   ',
      'http://api.deepseek.com',
      'http://api.deepseek.com:443',
      'ftp://api.deepseek.com',
      'wss://api.deepseek.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'api.deepseek.com',
      '//api.deepseek.com',
      'https://api.deepseek.com/v1',
      'https://api.deepseek.com/v1/chat',
      'https://api.deepseek.com/',
      'https://api.deepseek.com:8443/',
      'https://api.deepseek.com?foo=1',
      'https://api.deepseek.com/?foo=1',
      'https://api.deepseek.com#bar',
      'https://api.deepseek.com/#bar',
      'https://api.deepseek.com?foo=1#bar',
      'https://user:pass@api.example.com',
      'https://user@api.example.com',
      'https://@api.example.com',
      'https://api.example.com\\path',
      'https:\\\\api.example.com',
      'https://api.example.com\\',
      ' https://api.deepseek.com',
      'https://api.deepseek.com ',
      'https://api.deep seek.com',
      'https://api.deepseek.com\t',
      'https://api.deepseek.com\n',
      'https://api.deepseek.com\r',
      'https://api.deepseek.com\x00',
      'https://api.deepseek.com\x01',
      'https://api.deepseek.com\x1f',
      'https://api.deepseek.com\x7f',
      'https://api.deepseek.com\x85',
      'https://api.deepseek.com:0',
      'https://api.deepseek.com:0000',
      'https://api.deepseek.com:',
      'https://api.deepseek.com:65536',
      'https://api.deepseek.com:abc',
      'https://',
      'https://.example.com',
      'https://example.com.',
      'https://api..example.com',
      'https://-api.example.com',
      'https://api-.example.com',
      `https://${'a'.repeat(64)}.example.com`,
      `https://${Array.from({ length: 45 }, () => 'abcdef').join('.')}`,
      `https://${'a'.repeat(2041)}`,
    ];

    for (const origin of invalidOrigins) {
      assert.throws(
        () => secretKeyFor('deepseek-official', origin),
        /Invalid HTTPS origin/,
        `expected rejection for origin=${JSON.stringify(String(origin))}`,
      );
    }
  });

  test('rejects localhost, loopback, and unspecified IPv4/IPv6 origins', () => {
    const blockedLoopbackOrigins = [
      'https://localhost',
      'https://localhost:8443',
      'https://LOCALHOST',
      'https://sub.localhost',
      'https://a.b.localhost',
      'https://localhost.localdomain',
      'https://sub.localhost.localdomain',
      'https://127.0.0.1',
      'https://127.0.0.1:8443',
      'https://127.2.3.4',
      'https://127.255.255.254',
      'https://0.0.0.0',
      'https://0.1.2.3',
      'https://2130706433',
      'https://0x7f000001',
      'https://127.1',
      'https://[::1]',
      'https://[::1]:8443',
      'https://[::]',
      'https://[0:0:0:0:0:0:0:1]',
      'https://[0000:0000:0000:0000:0000:0000:0000:0001]',
      'https://[0:0:0:0:0:0:0:0]',
      'https://[::ffff:127.0.0.1]',
      'https://[::ffff:127.2.3.4]',
      'https://[::ffff:0.0.0.0]',
      'https://[::ffff:7f00:1]',
      'https://[0:0:0:0:0:ffff:7f00:0001]',
      'https://[::127.0.0.1]',
      'https://[0:0:0:0:ffff:0:7f00:1]',
      'https://[::ffff:203.0.113.5]',
    ];

    for (const origin of blockedLoopbackOrigins) {
      assert.throws(
        () => secretKeyFor('deepseek-official', origin),
        /Invalid HTTPS origin/,
        `expected loopback/unspecified rejection for origin=${origin}`,
      );
    }
  });

  test('rejects private, metadata, SSRF IPv4/IPv6, single-label, and non-canonical numeric origins', () => {
    const blockedSsrfOrigins = [
      'https://169.254.169.254',
      'https://[::ffff:169.254.169.254]',
      'https://10.0.0.1',
      'https://172.16.0.1',
      'https://192.168.1.1',
      'https://100.64.0.1',
      'https://192.0.0.1',
      'https://192.88.99.1',
      'https://198.18.0.1',
      'https://198.19.255.254',
      'https://[::ffff:10.0.0.1]',
      'https://[::ffff:203.0.113.5]',
      'https://[fe80::1]',
      'https://[fc00::1]',
      'https://[64:ff9b::127.0.0.1]',
      'https://[2002:7f00:1::]',
      'https://[2001:0::1]',
      'https://[100::1]',
      'https://box.local',
      'https://svc.internal',
      'https://intranet',
      'https://sub.localhost.localdomain',
      'https://8.8.8.0x',
      'https://127.0.0.0x',
      'https://0x',
      'https://0x08080808',
      'https://0177.0.0.1',
      'https://203.0.113.10.',
      'https://api.deep\u200bseek.com',
    ];

    for (const origin of blockedSsrfOrigins) {
      assert.throws(
        () => secretKeyFor('pool1', origin),
        /Invalid HTTPS origin/,
        `expected SSRF/private rejection for origin=${origin}`,
      );
    }
  });
});

describe('validateApiKey', () => {
  test('accepts printable ASCII keys, trims surrounding whitespace, and honors 1..4096 length boundaries', () => {
    assert.equal(validateApiKey('test-cred-alpha-001'), 'test-cred-alpha-001');
    assert.equal(validateApiKey('  test-cred-alpha-001  '), 'test-cred-alpha-001');
    assert.equal(validateApiKey('\t\r\n test-cred-beta-002 \r\n\t'), 'test-cred-beta-002');

    const allPrintableAscii = Array.from(
      { length: 0x7e - 0x21 + 1 },
      (_, i) => String.fromCharCode(0x21 + i),
    ).join('');
    assert.equal(validateApiKey(allPrintableAscii), allPrintableAscii);

    assert.equal(validateApiKey('x'), 'x');
    assert.equal(validateApiKey('  x  '), 'x');

    const maxLenKey = 'k'.repeat(4096);
    assert.equal(validateApiKey(maxLenKey), maxLenKey);
    assert.equal(validateApiKey(`  ${maxLenKey}\n`), maxLenKey);
  });

  test('rejects non-string inputs with TypeError', () => {
    const nonStrings = [
      null,
      undefined,
      0,
      12345,
      true,
      false,
      {},
      ['test-cred-alpha-001'],
      Buffer.from('test-cred-alpha-001', 'utf8'),
      Symbol('cred'),
    ];

    for (const value of nonStrings) {
      assert.throws(
        () => validateApiKey(value),
        TypeError,
        `expected TypeError for ${typeof value}`,
      );
    }
  });

  test('rejects empty, whitespace-only, overlong (4097), whitespace/control-char, and non-ASCII keys', () => {
    const invalidRange = [
      '',
      ' ',
      '    ',
      '\t\r\n ',
      'k'.repeat(4097),
      `  ${'k'.repeat(4097)}  `,
    ];
    for (const value of invalidRange) {
      assert.throws(
        () => validateApiKey(value),
        /API key length is out of range/,
        `expected length rejection for len=${value.length}`,
      );
    }

    const invalidChars = [
      'test-cred alpha-001',
      'test-cred\talpha-001',
      'test-cred\nalpha-001',
      'test-cred\ralpha-001',
      'test-cred\r\nalpha-001',
      'test-cred\x0balpha-001',
      'test-cred\x0calpha-001',
      'test-cred\x00alpha-001',
      '\x00test-cred-alpha-001',
      'test-cred-alpha-001\x00',
      'test-cred\x7falpha-001',
      'test-cred-alpha-001\x7f',
      'test-cred\x01alpha-001',
      'test-cred\x07alpha-001',
      'test-cred\x08alpha-001',
      'test-cred\x1balpha-001',
      'test-cred\x1falpha-001',
      'test-cred-é-001',
      'test-cred-🔑-001',
      'test-cred-\u00a0-001',
      'test-cred-\u200b-001',
      'test-cred-日本語-001',
    ];
    for (const value of invalidChars) {
      assert.throws(
        () => validateApiKey(value),
        /API key contains invalid characters/,
        `expected invalid char rejection for ${JSON.stringify(value)}`,
      );
    }
  });

  test('never includes raw or trimmed API key material in thrown Error messages', () => {
    const leakyInvalidSamples = [
      CANARY_KEY.padEnd(4097, 'x'),
      `  ${CANARY_KEY} extra  `,
      `${CANARY_KEY}\textra`,
      `${CANARY_KEY}\nextra`,
      `${CANARY_KEY}\rextra`,
      `${CANARY_KEY}\x00extra`,
      `${CANARY_KEY}\x7fextra`,
      `${CANARY_KEY}\x01extra`,
      `${CANARY_KEY}\x1fextra`,
      `${CANARY_KEY}-é`,
      `${CANARY_KEY}-🔑`,
    ];

    for (const sample of leakyInvalidSamples) {
      let caught = null;
      try {
        validateApiKey(sample);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error, `expected Error for sample=${JSON.stringify(sample)}`);
      assert.equal(caught.message.includes(CANARY_KEY), false);
      assert.equal(caught.message.includes(sample), false);
      assert.equal(caught.message.includes(sample.trim()), false);
      assert.equal(String(caught).includes(CANARY_KEY), false);
    }
  });
});

describe('createSecretStore', () => {
  test('rejects null, missing, or incomplete vsCodeSecrets backends', () => {
    const noop = async () => undefined;
    const invalidBackends = [
      null,
      undefined,
      'secrets',
      42,
      true,
      [],
      {},
      { get: noop, delete: noop },
      { store: noop, delete: noop },
      { store: noop, get: noop },
      { store: 'not-a-fn', get: noop, delete: noop },
      { store: noop, get: null, delete: noop },
      { store: noop, get: noop, delete: 123 },
    ];

    for (const backend of invalidBackends) {
      assert.throws(
        () => createSecretStore(backend),
        TypeError,
        'expected TypeError for invalid secret backend',
      );
    }
  });

  test('executes full CRUD lifecycle using canonical poolId@origin keys and trimmed values', async () => {
    const backend = createMockSecrets();
    const store = createSecretStore(backend);

    const poolId = 'deepseek-official';
    const origin = 'https://api.deepseek.com';
    const expectedKey = 'deepseek-official@https://api.deepseek.com';

    assert.equal(await store.has(poolId, origin), false);
    assert.equal(await store.get(poolId, origin), null);

    await store.store(poolId, 'HTTPS://API.DEEPSEEK.COM:443', '  test-cred-alpha-001 \t\n');
    assert.equal(backend.data.get(expectedKey), 'test-cred-alpha-001');
    assert.deepEqual(
      backend.calls.at(-1),
      { op: 'store', key: expectedKey, value: 'test-cred-alpha-001' },
    );

    assert.equal(await store.has(poolId, origin), true);
    assert.equal(await store.get(poolId, origin), 'test-cred-alpha-001');
    assert.equal(await store.get(poolId, 'https://API.DEEPSEEK.COM:443'), 'test-cred-alpha-001');

    // Overwrite updates value under the same exact key
    await store.store(poolId, origin, '  test-cred-beta-002  ');
    assert.equal(backend.data.get(expectedKey), 'test-cred-beta-002');
    assert.equal(await store.get(poolId, origin), 'test-cred-beta-002');

    // Isolate sibling pools and non-default ports
    await store.store('openrouter_main', 'https://openrouter.ai', 'test-cred-gamma-003');
    await store.store(poolId, 'https://api.deepseek.com:8443', 'test-cred-delta-004');
    assert.equal(backend.data.get('openrouter_main@https://openrouter.ai'), 'test-cred-gamma-003');
    assert.equal(backend.data.get('deepseek-official@https://api.deepseek.com:8443'), 'test-cred-delta-004');

    // Remove deletes exact key without affecting other entries
    await store.remove(poolId, origin);
    assert.deepEqual(backend.calls.at(-1), { op: 'delete', key: expectedKey });
    assert.equal(backend.data.has(expectedKey), false);
    assert.equal(await store.has(poolId, origin), false);
    assert.equal(await store.get(poolId, origin), null);

    assert.equal(await store.get('openrouter_main', 'https://openrouter.ai'), 'test-cred-gamma-003');
    assert.equal(await store.get(poolId, 'https://api.deepseek.com:8443'), 'test-cred-delta-004');
  });

  test('validates poolId, origin, and API key before invoking underlying storage', async () => {
    const backend = createMockSecrets();
    const store = createSecretStore(backend);

    await assert.rejects(
      () => store.store('INVALID', 'https://api.deepseek.com', 'test-cred-alpha-001'),
      /Invalid pool ID/,
    );
    await assert.rejects(
      () => store.store('deepseek-official', 'http://api.deepseek.com', 'test-cred-alpha-001'),
      /Invalid HTTPS origin/,
    );
    await assert.rejects(
      () => store.store('deepseek-official', 'https://localhost', 'test-cred-alpha-001'),
      /Invalid HTTPS origin/,
    );
    await assert.rejects(
      () => store.store('deepseek-official', 'https://api.deepseek.com', `${CANARY_KEY} bad`),
      err => {
        assert.match(err.message, /API key contains invalid characters/);
        assert.equal(err.message.includes(CANARY_KEY), false);
        return true;
      },
    );
    await assert.rejects(
      () => store.get('../etc', 'https://api.deepseek.com'),
      /Invalid pool ID/,
    );
    await assert.rejects(
      () => store.has('deepseek-official', 'https://127.0.0.1'),
      /Invalid HTTPS origin/,
    );
    await assert.rejects(
      () => store.remove('deepseek-official', 'https://api.deepseek.com/v1'),
      /Invalid HTTPS origin/,
    );

    assert.equal(backend.calls.length, 0);
  });

  test('returns null from get (and false from has) on missing, empty, or corrupted stored values', async () => {
    const poolId = 'deepseek-official';
    const origin = 'https://api.deepseek.com';
    const key = 'deepseek-official@https://api.deepseek.com';

    const corruptedValues = [
      undefined,
      null,
      '',
      '   \t\r\n  ',
      'corrupted key with space',
      'corrupted\tkey',
      'corrupted\nkey',
      'corrupted\rkey',
      'corrupted\x00key',
      'corrupted\x01key',
      'corrupted\x1fkey',
      'corrupted\x7fkey',
      'corrupted-é-key',
      'corrupted-🔑-key',
      'x'.repeat(4097),
      12345,
      { raw: 'test-cred-alpha-001' },
    ];

    for (const storedValue of corruptedValues) {
      const backend = createMockSecrets([[key, storedValue]]);
      const store = createSecretStore(backend);

      assert.equal(
        await store.get(poolId, origin),
        null,
        `expected get() === null for stored value=${JSON.stringify(storedValue)}`,
      );
      assert.equal(
        await store.has(poolId, origin),
        false,
        `expected has() === false for stored value=${JSON.stringify(storedValue)}`,
      );
    }

    // Valid stored value with surrounding whitespace is trimmed on read
    const paddedBackend = createMockSecrets([[key, '  test-cred-alpha-001\n']]);
    const paddedStore = createSecretStore(paddedBackend);
    assert.equal(await paddedStore.get(poolId, origin), 'test-cred-alpha-001');
    assert.equal(await paddedStore.has(poolId, origin), true);
  });

  test('sanitizes backend errors from store, get, has, and remove so raw API keys never leak', async () => {
    const poolId = 'deepseek-official';
    const origin = 'https://api.deepseek.com';

    const modes = [
      {
        name: 'async rejection',
        makeFail: detail => async () => {
          throw new Error(`${detail}: ${CANARY_KEY}`);
        },
      },
      {
        name: 'synchronous throw',
        makeFail: detail => () => {
          throw new Error(`${detail}: ${CANARY_KEY}`);
        },
      },
    ];

    for (const { name, makeFail } of modes) {
      const store = createSecretStore({
        store: makeFail('keychain store error'),
        get: makeFail('keychain get error'),
        delete: makeFail('keychain delete error'),
      });

      const assertSanitized = (expectedMessage, op) => err => {
        assert.ok(err instanceof Error, `${name}/${op}: expected Error`);
        assert.equal(err.message, expectedMessage, `${name}/${op}: unexpected error message`);
        assert.equal(err.message.includes(CANARY_KEY), false, `${name}/${op}: key leaked in message`);
        assert.equal(String(err).includes(CANARY_KEY), false, `${name}/${op}: key leaked in string`);
        assert.equal(err.cause, undefined, `${name}/${op}: raw error must not be attached as cause`);
        return true;
      };

      await assert.rejects(
        () => store.store(poolId, origin, CANARY_KEY),
        assertSanitized('Failed to store API credential', 'store'),
      );
      await assert.rejects(
        () => store.get(poolId, origin),
        assertSanitized('Failed to read API credential', 'get'),
      );
      await assert.rejects(
        () => store.has(poolId, origin),
        assertSanitized('Failed to read API credential', 'has'),
      );
      await assert.rejects(
        () => store.remove(poolId, origin),
        assertSanitized('Failed to remove API credential', 'remove'),
      );
    }
  });
});
