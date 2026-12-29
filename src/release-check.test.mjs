import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_CHECK_INTERVAL_MS,
  MAX_RELEASE_BYTES,
  RELEASE_API_URL,
  RELEASE_HTML_PREFIX,
  RELEASE_STATE_KEY,
  checkLatestRelease,
  compareSemver,
  createReleaseChecker,
  parseSemver,
} from './release-check.mjs';

function makeStreamBody(chunks, onCancel = () => {}) {
  let idx = 0;
  return {
    getReader() {
      return {
        async read() {
          if (idx >= chunks.length) return { done: true, value: undefined };
          const value = chunks[idx];
          idx += 1;
          return { done: false, value };
        },
        async cancel() {
          onCancel();
        },
        releaseLock() {},
      };
    },
    async cancel() {
      onCancel();
    },
  };
}

function makeJsonResponse(payload, { status = 200, headers = {} } = {}) {
  const bytes = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  return {
    status,
    headers: new Headers(headers),
    body: makeStreamBody([bytes]),
  };
}

function createMockStore() {
  const map = new Map();
  return {
    map,
    get(key) {
      return map.get(key);
    },
    async update(key, value) {
      map.set(key, value);
    },
  };
}

describe('parseSemver & compareSemver (SET-04-AC02)', () => {
  it('parses strict X.Y.Z tags with optional lowercase v prefix', () => {
    assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3 });
    assert.deepEqual(parseSemver('v0.0.0'), { major: 0, minor: 0, patch: 0 });
    assert.deepEqual(parseSemver('v12.34.56'), { major: 12, minor: 34, patch: 56 });
  });

  it('returns null for prereleases, build metadata, leading zeros, and malformed tags', () => {
    const invalid = [
      '1.2.3-alpha.1', 'v1.2.3-beta', '1.2.3-rc.1', '1.2.3+build.9',
      '01.2.3', '1.02.3', '1.2.03', '1.2', '1.2.3.4', 'V1.2.3', 'vv1.2.3',
      ' 1.2.3 ', '', null, undefined, 123, '99999999999999999999.0.0',
    ];
    for (const raw of invalid) {
      assert.equal(parseSemver(raw), null, `expected null for ${String(raw)}`);
    }
  });

  it('compares semver strings and parsed objects accurately', () => {
    assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
    assert.equal(compareSemver('v2.0.0', '1.99.99'), 1);
    assert.equal(compareSemver('1.2.3', 'v1.2.3'), 0);
    assert.equal(compareSemver('1.2.2', '1.2.3'), -1);
    assert.equal(compareSemver({ major: 1, minor: 3, patch: 0 }, { major: 1, minor: 2, patch: 9 }), 1);
    assert.throws(() => compareSemver('1.2.0-beta.1', '1.2.0'), TypeError);
    assert.throws(() => compareSemver('1.2.0', 'invalid'), TypeError);
  });
});

describe('checkLatestRelease (SET-04-AC02)', () => {
  it('sends zero-telemetry request headers, redirect:error, and AbortSignal timeout', async () => {
    let capturedUrl = null;
    let capturedInit = null;
    const fixedNow = () => Date.UTC(2026, 5, 1, 10, 0, 0);

    const result = await checkLatestRelease({
      currentVersion: '1.1.0',
      timeoutMs: 3000,
      now: fixedNow,
      fetchImpl: async (url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return makeJsonResponse({
          tag_name: 'v1.2.0',
          draft: false,
          prerelease: false,
          html_url: `${RELEASE_HTML_PREFIX}tag/v1.2.0`,
        });
      },
    });

    assert.equal(capturedUrl, RELEASE_API_URL);
    assert.equal(capturedUrl.includes('?'), false);
    assert.equal(capturedInit.method, 'GET');
    assert.equal(capturedInit.redirect, 'error');
    assert.ok(capturedInit.signal instanceof AbortSignal);
    assert.deepEqual(Object.keys(capturedInit.headers).sort(), ['Accept', 'User-Agent']);
    assert.equal(capturedInit.headers.Accept, 'application/vnd.github+json');
    assert.equal(capturedInit.headers['User-Agent'], 'quota-panel-update-check');

    assert.deepEqual(result, {
      ok: true,
      hasUpdate: true,
      currentVersion: '1.1.0',
      latestVersion: '1.2.0',
      releaseUrl: `${RELEASE_HTML_PREFIX}tag/v1.2.0`,
      checkedAt: '2026-06-01T10:00:00.000Z',
    });
  });

  it('reports hasUpdate:false when remote version is equal or older', async () => {
    const fetchSame = async () => makeJsonResponse({
      tag_name: 'v1.2.0',
      draft: false,
      prerelease: false,
      html_url: `${RELEASE_HTML_PREFIX}tag/v1.2.0`,
    });
    const same = await checkLatestRelease({ currentVersion: '1.2.0', fetchImpl: fetchSame });
    assert.equal(same.ok, true);
    assert.equal(same.hasUpdate, false);
    assert.equal(same.latestVersion, '1.2.0');

    const older = await checkLatestRelease({ currentVersion: '1.3.0', fetchImpl: fetchSame });
    assert.equal(older.ok, true);
    assert.equal(older.hasUpdate, false);
  });

  it('ignores draft, prerelease, and non-semver release tags', async () => {
    const cases = [
      { tag_name: 'v2.0.0', draft: true, prerelease: false, html_url: `${RELEASE_HTML_PREFIX}tag/v2.0.0` },
      { tag_name: 'v2.0.0', draft: false, prerelease: true, html_url: `${RELEASE_HTML_PREFIX}tag/v2.0.0` },
      { tag_name: 'v2.0.0-rc.1', draft: false, prerelease: false, html_url: `${RELEASE_HTML_PREFIX}tag/v2.0.0-rc.1` },
      { tag_name: 'nightly', draft: false, prerelease: false, html_url: `${RELEASE_HTML_PREFIX}tag/nightly` },
    ];
    for (const payload of cases) {
      const res = await checkLatestRelease({
        currentVersion: '1.1.0',
        fetchImpl: async () => makeJsonResponse(payload),
      });
      assert.equal(res.ok, true);
      assert.equal(res.hasUpdate, false);
      assert.equal(res.latestVersion, null);
      assert.equal(res.releaseUrl, null);
    }
  });

  it('rejects untrusted or traversal html_url values with soft failure', async () => {
    const badUrls = [
      'https://evil.example.com/releases/tag/v2.0.0',
      'http://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v2.0.0',
      `${RELEASE_HTML_PREFIX}../../../other-owner/other-repo/releases/tag/v2.0.0`,
      'https://user:pass@github.com/tranhoanghuybh-rgb/quota-panel-public/releases/tag/v2.0.0',
      '',
      null,
    ];
    for (const htmlUrl of badUrls) {
      const res = await checkLatestRelease({
        currentVersion: '1.1.0',
        fetchImpl: async () => makeJsonResponse({ tag_name: 'v2.0.0', draft: false, prerelease: false, html_url: htmlUrl }),
      });
      assert.equal(res.ok, false, `should reject html_url: ${String(htmlUrl)}`);
      assert.equal(res.hasUpdate, false);
      assert.equal(res.releaseUrl, null);
    }
  });

  it('soft-degrades on network error, timeout, 403/429/500, malformed JSON, and invalid currentVersion', async () => {
    assert.equal((await checkLatestRelease({ currentVersion: '1.1.0-beta.1', fetchImpl: async () => { throw new Error('must not call'); } })).ok, false);

    for (const status of [302, 403, 404, 429, 500]) {
      let cancelled = false;
      const res = await checkLatestRelease({
        currentVersion: '1.1.0',
        fetchImpl: async () => ({ status, headers: new Headers(), body: makeStreamBody([], () => { cancelled = true; }) }),
      });
      assert.equal(res.ok, false);
      assert.equal(res.hasUpdate, false);
      assert.equal(cancelled, true);
    }

    const netErr = await checkLatestRelease({
      currentVersion: '1.1.0',
      fetchImpl: async () => { throw new TypeError('network offline'); },
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.hasUpdate, false);

    const badJson = await checkLatestRelease({
      currentVersion: '1.1.0',
      fetchImpl: async () => makeJsonResponse('not-valid-json'),
    });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.hasUpdate, false);
  });

  it('enforces 128 KiB body cap via Content-Length, streaming chunks, and text() fallback', async () => {
    assert.equal(MAX_RELEASE_BYTES, 128 * 1024);

    let cancelledByHeader = false;
    const headerTooBig = await checkLatestRelease({
      currentVersion: '1.1.0',
      fetchImpl: async () => ({
        status: 200,
        headers: { 'Content-Length': String(MAX_RELEASE_BYTES + 1) },
        body: makeStreamBody([Buffer.from('{}')], () => { cancelledByHeader = true; }),
      }),
    });
    assert.equal(headerTooBig.ok, false);
    assert.equal(cancelledByHeader, true);

    let cancelledStream = false;
    const chunkA = Buffer.alloc(70 * 1024, 97);
    const chunkB = Buffer.alloc(70 * 1024, 98);
    const streamTooBig = await checkLatestRelease({
      currentVersion: '1.1.0',
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers(),
        body: makeStreamBody([chunkA, chunkB], () => { cancelledStream = true; }),
      }),
    });
    assert.equal(streamTooBig.ok, false);
    assert.equal(cancelledStream, true);

    const textFallbackTooBig = await checkLatestRelease({
      currentVersion: '1.1.0',
      fetchImpl: async () => ({
        status: 200,
        headers: {},
        text: async () => 'x'.repeat(MAX_RELEASE_BYTES + 10),
      }),
    });
    assert.equal(textFallbackTooBig.ok, false);
  });
});

describe('createReleaseChecker (SET-04-AC02)', () => {
  it('throttles network checks to intervalMs unless force:true', async () => {
    assert.equal(DEFAULT_CHECK_INTERVAL_MS, 24 * 60 * 60 * 1000);
    let clock = Date.UTC(2026, 5, 1, 0, 0, 0);
    let calls = 0;
    const store = createMockStore();

    const checker = createReleaseChecker({
      currentVersion: '1.1.0',
      stateStore: store,
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        return makeJsonResponse({
          tag_name: 'v1.2.0',
          draft: false,
          prerelease: false,
          html_url: `${RELEASE_HTML_PREFIX}tag/v1.2.0`,
        });
      },
    });

    const first = await checker.check();
    assert.equal(calls, 1);
    assert.equal(first.ok, true);
    assert.equal(first.hasUpdate, true);
    assert.equal(first.throttled, false);

    clock += 30_000;
    const second = await checker.check();
    assert.equal(calls, 1);
    assert.equal(second.throttled, true);
    assert.equal(second.hasUpdate, true);

    const forced = await checker.check({ force: true });
    assert.equal(calls, 2);
    assert.equal(forced.throttled, false);

    clock += 60_001;
    const afterInterval = await checker.check();
    assert.equal(calls, 3);
    assert.equal(afterInterval.throttled, false);
  });

  it('suppresses dismissed versions permanently while notifying on newer versions', async () => {
    let clock = Date.UTC(2026, 5, 1, 0, 0, 0);
    let remoteTag = 'v1.2.0';
    const store = createMockStore();

    const makeChecker = () => createReleaseChecker({
      currentVersion: '1.1.0',
      stateStore: store,
      now: () => clock,
      intervalMs: 10_000,
      fetchImpl: async () => makeJsonResponse({
        tag_name: remoteTag,
        draft: false,
        prerelease: false,
        html_url: `${RELEASE_HTML_PREFIX}tag/${remoteTag}`,
      }),
    });

    const checker1 = makeChecker();
    const initial = await checker1.check();
    assert.equal(initial.hasUpdate, true);
    assert.equal(initial.latestVersion, '1.2.0');

    assert.equal(await checker1.dismissVersion('invalid-tag'), false);
    assert.equal(await checker1.dismissVersion('v1.2.0'), true);
    // Dismissing an older version must not downgrade dismissal of 1.2.0
    assert.equal(await checker1.dismissVersion('1.1.5'), true);

    // Cached/throttled check hides dismissed 1.2.0
    const cachedAfterDismiss = await checker1.check();
    assert.equal(cachedAfterDismiss.hasUpdate, false);
    assert.equal(cachedAfterDismiss.dismissed, true);
    assert.equal(cachedAfterDismiss.throttled, true);

    // Fresh checker instance reading same persisted stateStore still hides 1.2.0
    clock += 20_000;
    const checker2 = makeChecker();
    const freshSame = await checker2.check();
    assert.equal(freshSame.ok, true);
    assert.equal(freshSame.hasUpdate, false);
    assert.equal(freshSame.dismissed, true);
    assert.equal(freshSame.latestVersion, '1.2.0');

    // Newer public release 1.2.1 notifies again!
    remoteTag = 'v1.2.1';
    clock += 20_000;
    const newer = await checker2.check();
    assert.equal(newer.ok, true);
    assert.equal(newer.hasUpdate, true);
    assert.equal(newer.dismissed, false);
    assert.equal(newer.latestVersion, '1.2.1');
  });

  it('throttles even after soft failure and tolerates broken stateStore', async () => {
    let calls = 0;
    const failingStore = {
      get: () => { throw new Error('store read fail'); },
      update: () => Promise.reject(new Error('store write fail')),
    };
    const checkerNoStore = createReleaseChecker({
      currentVersion: '1.1.0',
      stateStore: failingStore,
      fetchImpl: async () => {
        calls += 1;
        return makeJsonResponse({ tag_name: 'v1.2.0', draft: false, prerelease: false, html_url: `${RELEASE_HTML_PREFIX}tag/v1.2.0` });
      },
    });
    const res = await checkerNoStore.check();
    assert.equal(res.ok, true);
    assert.equal(res.hasUpdate, true);
    assert.equal(calls, 1);

    let failCalls = 0;
    let clock = 1_000_000;
    const checkerFail = createReleaseChecker({
      currentVersion: '1.1.0',
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        failCalls += 1;
        throw new Error('offline');
      },
    });
    assert.equal((await checkerFail.check()).ok, false);
    clock += 5_000;
    const second = await checkerFail.check();
    assert.equal(second.ok, false);
    assert.equal(second.throttled, true);
    assert.equal(failCalls, 1);
  });

  it('recomputes hasUpdate immediately when currentVersion upgrades within throttle window', async () => {
    let clock = Date.UTC(2026, 5, 1, 0, 0, 0);
    let calls = 0;
    const store = createMockStore();

    // Case 1: Upgrade 1.1.0 -> 1.2.0 when cached latest is 1.2.0 -> hasUpdate immediately becomes false
    const oldChecker = createReleaseChecker({
      currentVersion: '1.1.0',
      stateStore: store,
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        return makeJsonResponse({
          tag_name: 'v1.2.0',
          draft: false,
          prerelease: false,
          html_url: `${RELEASE_HTML_PREFIX}tag/v1.2.0`,
        });
      },
    });
    const beforeUpgrade = await oldChecker.check();
    assert.equal(beforeUpgrade.hasUpdate, true);
    assert.equal(beforeUpgrade.currentVersion, '1.1.0');
    assert.equal(calls, 1);

    clock += 5_000;
    const upgradedSameChecker = createReleaseChecker({
      currentVersion: '1.2.0',
      stateStore: store,
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('should stay throttled');
      },
    });
    const afterUpgradeSame = await upgradedSameChecker.check();
    assert.equal(calls, 1);
    assert.equal(afterUpgradeSame.ok, true);
    assert.equal(afterUpgradeSame.throttled, true);
    assert.equal(afterUpgradeSame.hasUpdate, false);
    assert.equal(afterUpgradeSame.currentVersion, '1.2.0');
    assert.equal(afterUpgradeSame.latestVersion, '1.2.0');

    // Invalid currentVersion must not serve stale ok:true from cache
    const invalidVerChecker = createReleaseChecker({
      currentVersion: 'bad-ver',
      stateStore: store,
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('should stay throttled');
      },
    });
    const invalidCached = await invalidVerChecker.check();
    assert.equal(calls, 1);
    assert.equal(invalidCached.ok, false);
    assert.equal(invalidCached.hasUpdate, false);
    assert.equal(invalidCached.throttled, true);

    // Case 2: Upgrade 1.1.0 -> 1.2.0 when cached latest is 1.3.0 -> still reports hasUpdate: true
    const store2 = createMockStore();
    let calls2 = 0;
    const checker130 = createReleaseChecker({
      currentVersion: '1.1.0',
      stateStore: store2,
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        calls2 += 1;
        return makeJsonResponse({
          tag_name: 'v1.3.0',
          draft: false,
          prerelease: false,
          html_url: `${RELEASE_HTML_PREFIX}tag/v1.3.0`,
        });
      },
    });
    assert.equal((await checker130.check()).hasUpdate, true);

    clock += 5_000;
    const upgradedOlderThanLatest = createReleaseChecker({
      currentVersion: '1.2.0',
      stateStore: store2,
      now: () => clock,
      intervalMs: 60_000,
      fetchImpl: async () => {
        calls2 += 1;
        throw new Error('should stay throttled');
      },
    });
    const afterUpgradeBehind = await upgradedOlderThanLatest.check();
    assert.equal(calls2, 1);
    assert.equal(afterUpgradeBehind.ok, true);
    assert.equal(afterUpgradeBehind.throttled, true);
    assert.equal(afterUpgradeBehind.hasUpdate, true);
    assert.equal(afterUpgradeBehind.currentVersion, '1.2.0');
    assert.equal(afterUpgradeBehind.latestVersion, '1.3.0');
  });

  it('recovers cleanly from corrupted persisted stateStore without throwing TypeError', async () => {
    const clock = Date.UTC(2026, 5, 1, 0, 0, 0);
    const validUrl = `${RELEASE_HTML_PREFIX}tag/v1.2.0`;
    const corruptStates = [
      {
        lastCheckedAt: clock,
        lastResult: { ok: true, hasUpdate: true, currentVersion: '1.1.0', latestVersion: 'bad-ver', releaseUrl: validUrl, checkedAt: '2026-06-01T00:00:00.000Z' },
        dismissedVersion: '1.2.0',
      },
      {
        lastCheckedAt: clock,
        lastResult: { ok: true, hasUpdate: true, currentVersion: '1.1.0', latestVersion: '1.2.0', releaseUrl: 'https://evil.example.com/releases/tag/v1.2.0', checkedAt: '2026-06-01T00:00:00.000Z' },
        dismissedVersion: null,
      },
      {
        lastCheckedAt: clock,
        lastResult: { ok: true, hasUpdate: false, currentVersion: '1.1.0', latestVersion: null, releaseUrl: validUrl, checkedAt: '2026-06-01T00:00:00.000Z' },
        dismissedVersion: null,
      },
      {
        lastCheckedAt: clock,
        lastResult: 'not-an-object',
        dismissedVersion: 'bad-dismissed',
      },
      {
        lastCheckedAt: clock,
        lastResult: ['array-not-object'],
        dismissedVersion: 42,
      },
      {
        lastCheckedAt: clock,
        lastResult: { ok: 'yes', hasUpdate: false, currentVersion: '1.1.0', latestVersion: null, releaseUrl: null, checkedAt: '2026-06-01T00:00:00.000Z' },
        dismissedVersion: null,
      },
      {
        lastCheckedAt: clock,
        lastResult: { ok: true, hasUpdate: false, currentVersion: '1.1.0', latestVersion: null, releaseUrl: null, checkedAt: 12345 },
        dismissedVersion: null,
      },
    ];

    for (const badState of corruptStates) {
      const store = createMockStore();
      await store.update(RELEASE_STATE_KEY, badState);
      let fetchCalls = 0;
      const checker = createReleaseChecker({
        currentVersion: '1.1.0',
        stateStore: store,
        now: () => clock + 1000,
        intervalMs: 60_000,
        fetchImpl: async () => {
          fetchCalls += 1;
          return makeJsonResponse({ tag_name: 'v1.2.0', draft: false, prerelease: false, html_url: validUrl });
        },
      });
      const state = await checker.getState();
      assert.equal(state.lastResult, null);

      const res = await checker.check();
      assert.equal(fetchCalls, 1);
      assert.equal(res.ok, true);
      assert.equal(res.throttled, false);
      assert.equal(res.latestVersion, '1.2.0');
      if (badState.dismissedVersion === '1.2.0') {
        assert.equal(res.hasUpdate, false);
        assert.equal(res.dismissed, true);
      } else {
        assert.equal(res.hasUpdate, true);
        assert.equal(res.dismissed, false);
      }
    }

    // Valid cached lastResult with corrupted dismissedVersion stays throttled without throwing
    const storeBadDismiss = createMockStore();
    await storeBadDismiss.update(RELEASE_STATE_KEY, {
      lastCheckedAt: clock,
      lastResult: { ok: true, hasUpdate: true, currentVersion: '1.1.0', latestVersion: '1.2.0', releaseUrl: validUrl, checkedAt: '2026-06-01T00:00:00.000Z' },
      dismissedVersion: 'not-semver',
    });
    const checkerBadDismiss = createReleaseChecker({
      currentVersion: '1.1.0',
      stateStore: storeBadDismiss,
      now: () => clock + 1000,
      intervalMs: 60_000,
      fetchImpl: async () => { throw new Error('should stay throttled'); },
    });
    const cachedRes = await checkerBadDismiss.check();
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.hasUpdate, true);
    assert.equal(cachedRes.dismissed, false);
    assert.equal(cachedRes.throttled, true);
  });
});
