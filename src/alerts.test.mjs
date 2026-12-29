import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ALERT_THRESHOLD_BOUNDS,
  createAlertEvaluator,
  DEFAULT_ALERT_THRESHOLDS,
  normalizeAlertThresholds,
} from './alerts.mjs';

describe('DEFAULT_ALERT_THRESHOLDS & normalizeAlertThresholds (SET-03-AC01)', () => {
  it('exposes frozen defaults and bounds and returns defaults for missing or non-object inputs', () => {
    assert.deepEqual(ALERT_THRESHOLD_BOUNDS, {
      minQuotaPercent: 1,
      maxQuotaPercent: 90,
      minBalanceUsd: 0.1,
      maxBalanceUsd: 1000,
    });
    assert.equal(Object.isFrozen(ALERT_THRESHOLD_BOUNDS), true);
    assert.deepEqual(DEFAULT_ALERT_THRESHOLDS, {
      enabled: true,
      lowQuotaPercent: 20,
      lowBalanceUsd: 2,
    });
    assert.equal(Object.isFrozen(DEFAULT_ALERT_THRESHOLDS), true);

    for (const invalid of [undefined, null, 'bad', 42, true, []]) {
      const normalized = normalizeAlertThresholds(invalid);
      assert.deepEqual(normalized, DEFAULT_ALERT_THRESHOLDS);
      assert.equal(Object.isFrozen(normalized), true);
    }
  });

  it('clamps lowQuotaPercent to integer 1..90 and lowBalanceUsd to 0.1..1000 rounded to 2 decimals', () => {
    assert.deepEqual(
      normalizeAlertThresholds({ enabled: false, lowQuotaPercent: 0, lowBalanceUsd: 0 }),
      { enabled: false, lowQuotaPercent: 1, lowBalanceUsd: 0.1 },
    );
    assert.deepEqual(
      normalizeAlertThresholds({ lowQuotaPercent: -50, lowBalanceUsd: -12.5 }),
      { enabled: true, lowQuotaPercent: 1, lowBalanceUsd: 0.1 },
    );
    assert.deepEqual(
      normalizeAlertThresholds({ lowQuotaPercent: 150, lowBalanceUsd: 99999 }),
      { enabled: true, lowQuotaPercent: 90, lowBalanceUsd: 1000 },
    );
    assert.deepEqual(
      normalizeAlertThresholds({ lowQuotaPercent: 15.6, lowBalanceUsd: 2.346 }),
      { enabled: true, lowQuotaPercent: 16, lowBalanceUsd: 2.35 },
    );
    assert.deepEqual(
      normalizeAlertThresholds({ lowQuotaPercent: '35', lowBalanceUsd: '1.234' }),
      { enabled: true, lowQuotaPercent: 35, lowBalanceUsd: 1.23 },
    );
    assert.equal(Object.isFrozen(normalizeAlertThresholds({ lowQuotaPercent: 30 })), true);
  });

  it('falls back to defaults for NaN, Infinity, empty strings, booleans, and null fields', () => {
    assert.deepEqual(
      normalizeAlertThresholds({
        enabled: 'false',
        lowQuotaPercent: Number.NaN,
        lowBalanceUsd: Number.POSITIVE_INFINITY,
      }),
      DEFAULT_ALERT_THRESHOLDS,
    );
    assert.deepEqual(
      normalizeAlertThresholds({
        enabled: 0,
        lowQuotaPercent: null,
        lowBalanceUsd: '',
      }),
      DEFAULT_ALERT_THRESHOLDS,
    );
    assert.deepEqual(
      normalizeAlertThresholds({
        enabled: null,
        lowQuotaPercent: false,
        lowBalanceUsd: 'not-a-number',
      }),
      DEFAULT_ALERT_THRESHOLDS,
    );
  });
});

describe('createAlertEvaluator quota deduplication & lifecycle (SET-03-AC01)', () => {
  it('fires at most once per (cardId, quota, cycleKey) across repeated polls using lowest window', () => {
    const evaluator = createAlertEvaluator({ locale: 'vi' });
    const rows = [{ id: 'codex1', name: 'Codex 1', enabled: true }];
    const aliases = { codex1: 'Tài khoản chính' };

    // Above threshold (remaining 30% and 55%) -> no alert
    const ok = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        status: 'READY',
        quota: [
          { usedPercent: 70, resetsAt: 1735600000 },
          { usedPercent: 45, resetsAt: 1736000000 },
        ],
      }],
      aliases,
    });
    assert.deepEqual(ok, []);

    // Hits exact threshold (remaining 20% on lowest window) -> fires once
    const first = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        status: 'READY',
        quota: [
          { usedPercent: 80, resetsAt: 1735600000 },
          { usedPercent: 45, resetsAt: 1736000000 },
        ],
      }],
      aliases,
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].cardId, 'codex1');
    assert.equal(first[0].displayName, 'Tài khoản chính');
    assert.equal(first[0].kind, 'quota');
    assert.equal(first[0].value, 20);
    assert.equal(first[0].threshold, 20);
    assert.equal(first[0].cycleKey, '1735600000');
    assert.match(first[0].message, /Tài khoản chính/);
    assert.match(first[0].message, /20%/);

    // Subsequent poll in same reset window (even lower remaining 12%) -> suppressed
    const dup = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        status: 'READY',
        quota: [
          { usedPercent: 88, resetsAt: 1735600000 },
          { usedPercent: 50, resetsAt: 1736000000 },
        ],
      }],
      aliases,
    });
    assert.deepEqual(dup, []);
  });

  it('re-triggers when resetsAt advances to a new window or when remaining recovers above threshold', () => {
    const evaluator = createAlertEvaluator({ locale: 'en' });
    const rows = [{ id: 'codex1', name: 'Codex 1', enabled: true }];

    // Cycle 1 fires
    const cycle1 = evaluator.evaluate({
      rows,
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 85, resetsAt: 1735600000 }] }],
    });
    assert.equal(cycle1.length, 1);
    assert.equal(cycle1[0].cycleKey, '1735600000');
    assert.equal(cycle1[0].value, 15);
    assert.match(cycle1[0].message, /Codex 1/);
    assert.match(cycle1[0].message, /15%/);

    // New reset window (resetsAt advances) immediately re-triggers once
    const cycle2 = evaluator.evaluate({
      rows,
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 90, resetsAt: 1735618000 }] }],
    });
    assert.equal(cycle2.length, 1);
    assert.equal(cycle2[0].cycleKey, '1735618000');
    assert.equal(cycle2[0].value, 10);

    // Same new window stays suppressed
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{ id: 'codex1', quota: [{ usedPercent: 95, resetsAt: 1735618000 }] }],
      }),
      [],
    );

    // Remaining rises above threshold -> clears fired state
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{ id: 'codex1', quota: [{ usedPercent: 50, resetsAt: 1735618000 }] }],
      }),
      [],
    );

    // Dropping again in same window re-triggers after recovery
    const afterRecovery = evaluator.evaluate({
      rows,
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 82, resetsAt: 1735618000 }] }],
    });
    assert.equal(afterRecovery.length, 1);
    assert.equal(afterRecovery[0].value, 18);
  });

  it('uses active cycle key when resetsAt is absent and supports reset()', () => {
    const evaluator = createAlertEvaluator({ locale: 'vi' });
    const payload = {
      rows: [{ id: 'codex2', name: 'Codex 2', enabled: true }],
      accounts: [{ id: 'codex2', quota: [{ usedPercent: 92, resetsAt: null }] }],
    };

    const first = evaluator.evaluate(payload);
    assert.equal(first.length, 1);
    assert.equal(first[0].cycleKey, 'active');
    assert.equal(first[0].value, 8);

    assert.deepEqual(evaluator.evaluate(payload), []);

    evaluator.reset();
    const afterReset = evaluator.evaluate(payload);
    assert.equal(afterReset.length, 1);
    assert.equal(afterReset[0].cycleKey, 'active');
  });

  it('deduplicates 2 alternating lowest windows without re-firing and clears per-window on recovery', () => {
    const evaluator = createAlertEvaluator({ locale: 'en' });
    const rows = [{ id: 'codex1', name: 'Codex 1', enabled: true }];

    // Poll 1: 5h window ('1000') is lowest at 10%, weekly ('2000') at 15% -> fires '1000'
    const poll1 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 10, resetsAt: '1000' },
          { remainingPercent: 15, resetsAt: '2000' },
        ],
      }],
    });
    assert.equal(poll1.length, 1);
    assert.equal(poll1[0].cycleKey, '1000');

    // Poll 2: weekly ('2000') becomes lowest at 12%, 5h ('1000') at 18% -> fires '2000'
    const poll2 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 18, resetsAt: '1000' },
          { remainingPercent: 12, resetsAt: '2000' },
        ],
      }],
    });
    assert.equal(poll2.length, 1);
    assert.equal(poll2[0].cycleKey, '2000');

    // Poll 3: 5h ('1000') becomes lowest again at 8% -> MUST NOT re-fire '1000'
    const poll3 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 8, resetsAt: '1000' },
          { remainingPercent: 12, resetsAt: '2000' },
        ],
      }],
    });
    assert.deepEqual(poll3, []);

    // Poll 4: 5h ('1000') recovers above threshold (50%), weekly ('2000') remains low (12%) -> clears '1000' only
    const poll4 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 50, resetsAt: '1000' },
          { remainingPercent: 12, resetsAt: '2000' },
        ],
      }],
    });
    assert.deepEqual(poll4, []);

    // Poll 5: 5h ('1000') drops back below threshold (9%) -> re-fires '1000' after recovery
    const poll5 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 9, resetsAt: '1000' },
          { remainingPercent: 12, resetsAt: '2000' },
        ],
      }],
    });
    assert.equal(poll5.length, 1);
    assert.equal(poll5[0].cycleKey, '1000');

    // Poll 6: both recover above threshold -> clears entire card fired set
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{
          id: 'codex1',
          quota: [
            { remainingPercent: 60, resetsAt: '1000' },
            { remainingPercent: 55, resetsAt: '2000' },
          ],
        }],
      }),
      [],
    );

    // Poll 7: weekly ('2000') drops below threshold again -> re-fires
    const poll7 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 15, resetsAt: '1000' },
          { remainingPercent: 11, resetsAt: '2000' },
        ],
      }],
    });
    assert.equal(poll7.length, 1);
    assert.equal(poll7[0].cycleKey, '2000');
  });

  it('caps fired quota cycle history per card with FIFO eviction and avoids clearing shared active key', () => {
    const evaluator = createAlertEvaluator({ locale: 'en' });
    const rows = [{ id: 'codex1', name: 'Codex 1', enabled: true }];

    // Shared cycleKey ('active') with one window above limit and one below limit must not re-fire
    const mixed1 = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        quota: [
          { remainingPercent: 60, resetsAt: null },
          { remainingPercent: 10, resetsAt: null },
        ],
      }],
    });
    assert.equal(mixed1.length, 1);
    assert.equal(mixed1[0].cycleKey, 'active');
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{
          id: 'codex1',
          quota: [
            { remainingPercent: 60, resetsAt: null },
            { remainingPercent: 10, resetsAt: null },
          ],
        }],
      }),
      [],
    );

    evaluator.reset();
    // Fire 17 distinct cycle keys without recovery; oldest ('c1') is evicted by 16-entry FIFO cap
    for (let i = 1; i <= 17; i += 1) {
      const res = evaluator.evaluate({
        rows,
        accounts: [{ id: 'codex1', quota: [{ remainingPercent: 10, resetsAt: `c${i}` }] }],
      });
      assert.equal(res.length, 1);
      assert.equal(res[0].cycleKey, `c${i}`);
    }
    // Most recent ('c17') is still tracked and suppressed
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{ id: 'codex1', quota: [{ remainingPercent: 10, resetsAt: 'c17' }] }],
      }),
      [],
    );
    // Evicted oldest ('c1') can fire again
    const reFiredOldest = evaluator.evaluate({
      rows,
      accounts: [{ id: 'codex1', quota: [{ remainingPercent: 10, resetsAt: 'c1' }] }],
    });
    assert.equal(reFiredOldest.length, 1);
    assert.equal(reFiredOldest[0].cycleKey, 'c1');
  });
});

describe('createAlertEvaluator USD balance alerts (SET-03-AC01)', () => {
  it('alerts once for DeepSeek and OpenRouter USD balances below threshold until topped up', () => {
    const evaluator = createAlertEvaluator({
      thresholds: { enabled: true, lowQuotaPercent: 20, lowBalanceUsd: 2.5 },
      locale: 'en',
    });
    const rows = [
      { id: 'deepseek-official', name: 'DeepSeek', enabled: true },
      { id: 'openrouter-main', name: 'OpenRouter', enabled: true },
    ];
    const aliases = {
      'deepseek-official': 'Main DeepSeek',
      'openrouter-main': 'Team OpenRouter',
    };

    // DeepSeek at exact threshold (2.50 -> NOT < 2.5), OpenRouter below (1.20 < 2.5)
    const poll1 = evaluator.evaluate({
      rows,
      aliases,
      balancesById: {
        'deepseek-official': {
          state: 'ok',
          balances: [
            { currency: 'CNY', total: '0.50' },
            { currency: 'USD', total: '2.50' },
          ],
        },
        'openrouter-main': {
          state: 'ok',
          currency: 'USD',
          remaining: 1.2,
          balances: [{ currency: 'USD', total: '1.2000', granted: '5.0000', used: '3.8000' }],
        },
      },
    });
    assert.equal(poll1.length, 1);
    assert.equal(poll1[0].cardId, 'openrouter-main');
    assert.equal(poll1[0].displayName, 'Team OpenRouter');
    assert.equal(poll1[0].kind, 'balance');
    assert.equal(poll1[0].value, 1.2);
    assert.equal(poll1[0].threshold, 2.5);
    assert.equal(poll1[0].cycleKey, 'balance');
    assert.match(poll1[0].message, /Team OpenRouter/);
    assert.match(poll1[0].message, /\$1\.20/);
    assert.match(poll1[0].message, /\$2\.50/);

    // Next poll: DeepSeek drops to 1.85 -> fires; OpenRouter still low (0.90) -> deduped
    const poll2 = evaluator.evaluate({
      rows,
      aliases,
      balancesById: {
        'deepseek-official': {
          state: 'ok',
          balances: [{ currency: 'USD', total: '1.85' }],
        },
        'openrouter-main': {
          state: 'ok',
          currency: 'USD',
          remaining: 0.9,
          balances: [{ currency: 'USD', total: '0.9000' }],
        },
      },
    });
    assert.equal(poll2.length, 1);
    assert.equal(poll2[0].cardId, 'deepseek-official');
    assert.equal(poll2[0].displayName, 'Main DeepSeek');
    assert.equal(poll2[0].value, 1.85);

    // OpenRouter tops up to 10.00 -> clears state; DeepSeek still low -> suppressed
    const poll3 = evaluator.evaluate({
      rows,
      aliases,
      balancesById: {
        'deepseek-official': {
          state: 'ok',
          balances: [{ currency: 'USD', total: '1.50' }],
        },
        'openrouter-main': {
          state: 'ok',
          currency: 'USD',
          remaining: 10,
          balances: [{ currency: 'USD', total: '10.0000' }],
        },
      },
    });
    assert.deepEqual(poll3, []);

    // OpenRouter drops below threshold again -> re-triggers
    const poll4 = evaluator.evaluate({
      rows,
      aliases,
      balancesById: {
        'deepseek-official': {
          state: 'ok',
          balances: [{ currency: 'USD', total: '1.50' }],
        },
        'openrouter-main': {
          state: 'ok',
          currency: 'USD',
          remaining: 0.75,
          balances: [{ currency: 'USD', total: '0.7500' }],
        },
      },
    });
    assert.equal(poll4.length, 1);
    assert.equal(poll4[0].cardId, 'openrouter-main');
    assert.equal(poll4[0].value, 0.75);
  });

  it('ignores non-ok balance states and non-USD currencies', () => {
    const evaluator = createAlertEvaluator({ locale: 'vi' });
    const alerts = evaluator.evaluate({
      rows: [
        { id: 'ds-stale', name: 'DS Stale', enabled: true },
        { id: 'ds-auth', name: 'DS Auth', enabled: true },
        { id: 'ds-cny', name: 'DS CNY', enabled: true },
      ],
      balancesById: {
        'ds-stale': { state: 'stale', balances: [{ currency: 'USD', total: '0.10' }] },
        'ds-auth': { state: 'auth', balances: [{ currency: 'USD', total: '0.00' }] },
        'ds-cny': { state: 'ok', balances: [{ currency: 'CNY', total: '0.50' }] },
      },
    });
    assert.deepEqual(alerts, []);
  });
});

describe('createAlertEvaluator controls, filtering & locale formatting (SET-03-AC01)', () => {
  it('returns [] when alerts are disabled and respects setThresholds/getThresholds', () => {
    const evaluator = createAlertEvaluator({
      thresholds: { enabled: false, lowQuotaPercent: 25, lowBalanceUsd: 3 },
    });
    assert.deepEqual(evaluator.getThresholds(), {
      enabled: false,
      lowQuotaPercent: 25,
      lowBalanceUsd: 3,
    });

    const input = {
      rows: [{ id: 'codex1', name: 'Codex 1', enabled: true }],
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 95, resetsAt: 1735600000 }] }],
    };
    assert.deepEqual(evaluator.evaluate(input), []);

    evaluator.setThresholds({ enabled: true, lowQuotaPercent: 10, lowBalanceUsd: 1.5 });
    assert.deepEqual(evaluator.getThresholds(), {
      enabled: true,
      lowQuotaPercent: 10,
      lowBalanceUsd: 1.5,
    });
    const alerts = evaluator.evaluate(input);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].value, 5);
    assert.equal(alerts[0].threshold, 10);
  });

  it('ignores disabled rows and phantom default rows', () => {
    const evaluator = createAlertEvaluator({ locale: 'vi' });
    const alerts = evaluator.evaluate({
      rows: [
        { id: 'codex', name: 'Codex', pool: 'codex', enabled: true },
        { id: 'cline', name: 'Cline', pool: 'cline', enabled: true },
        { id: 'deepseek-official', name: 'DeepSeek', pool: 'deepseek-official', enabled: true },
        { id: 'codex-off', name: 'Codex Disabled', enabled: false },
        { id: 'ds-off', name: 'DS Disabled', enabled: false },
      ],
      accounts: [
        { id: 'codex-off', status: 'READY', quota: [{ usedPercent: 98, resetsAt: 1735600000 }] },
      ],
      balancesById: {
        'deepseek-official': { state: 'missing', balances: [] },
        'ds-off': { state: 'ok', balances: [{ currency: 'USD', total: '0.20' }] },
      },
      credentialStates: {
        'deepseek-official': false,
      },
      clineUsage: null,
    });
    assert.deepEqual(alerts, []);
  });

  it('skips hidden rows even when enabled and quota or balance is below threshold', () => {
    const evaluator = createAlertEvaluator({ locale: 'en' });
    const hiddenRowsAlerts = evaluator.evaluate({
      rows: [
        { id: 'codex-hidden', name: 'Codex Hidden', enabled: true, hidden: true },
        { id: 'ds-hidden', name: 'DS Hidden', hidden: true },
        { id: 'codex-visible', name: 'Codex Visible', enabled: true, hidden: false },
      ],
      accounts: [
        { id: 'codex-hidden', status: 'READY', quota: [{ usedPercent: 98, resetsAt: '1000' }] },
        { id: 'codex-visible', status: 'READY', quota: [{ usedPercent: 90, resetsAt: '1000' }] },
      ],
      balancesById: {
        'ds-hidden': { state: 'ok', balances: [{ currency: 'USD', total: '0.10' }] },
      },
    });
    assert.equal(hiddenRowsAlerts.length, 1);
    assert.equal(hiddenRowsAlerts[0].cardId, 'codex-visible');

    // Fallback rows (no explicit rows array) also preserve and respect acc.hidden
    const fallbackEvaluator = createAlertEvaluator({ locale: 'en' });
    const fallbackAlerts = fallbackEvaluator.evaluate({
      accounts: [
        { id: 'codex-hidden', name: 'Hidden Acc', enabled: true, hidden: true, quota: [{ usedPercent: 99, resetsAt: '1000' }] },
        { id: 'codex-shown', name: 'Shown Acc', enabled: true, quota: [{ usedPercent: 95, resetsAt: '1000' }] },
      ],
      balancesById: {
        'codex-hidden': { state: 'ok', balances: [{ currency: 'USD', total: '0.05' }] },
      },
    });
    assert.equal(fallbackAlerts.length, 1);
    assert.equal(fallbackAlerts[0].cardId, 'codex-shown');
  });

  it('formats concise VI and EN messages with alias fallback and switches locale cleanly', () => {
    const evaluator = createAlertEvaluator({ locale: 'vi-VN' });
    const viAlerts = evaluator.evaluate({
      rows: [
        { id: 'codex1', name: 'Codex 1', enabled: true },
        { id: 'ds1', name: 'DeepSeek API', enabled: true },
      ],
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 85, resetsAt: 1735600000 }] }],
      balancesById: {
        ds1: { state: 'ok', balances: [{ currency: 'USD', total: '0.80' }] },
      },
      aliases: { codex1: 'Gói Pro', ds1: '   ' },
    });
    assert.equal(viAlerts.length, 2);
    assert.equal(viAlerts[0].displayName, 'Gói Pro');
    assert.match(viAlerts[0].message, /Gói Pro/);
    assert.match(viAlerts[0].message, /hạn mức/);
    assert.match(viAlerts[0].message, /15%/);
    assert.equal(viAlerts[1].displayName, 'DeepSeek API');
    assert.match(viAlerts[1].message, /Số dư/);
    assert.match(viAlerts[1].message, /\$0\.80/);

    evaluator.setLocale('en-US');
    evaluator.reset();
    const enAlerts = evaluator.evaluate({
      rows: [
        { id: 'codex1', name: 'Codex 1', enabled: true },
        { id: 'ds1', name: 'DeepSeek API', enabled: true },
      ],
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 85, resetsAt: 1735600000 }] }],
      balancesById: {
        ds1: { state: 'ok', balances: [{ currency: 'USD', total: '0.80' }] },
      },
      aliases: { codex1: 'Pro Plan' },
    });
    assert.equal(enAlerts.length, 2);
    assert.match(enAlerts[0].message, /Pro Plan/);
    assert.match(enAlerts[0].message, /15% left/);
    assert.match(enAlerts[1].message, /DeepSeek API/);
    assert.match(enAlerts[1].message, /\$0\.80 left/);
  });

  it('works cleanly when called without snapshot rows and handles negative USD balance safely', () => {
    const evaluator = createAlertEvaluator({ locale: 'en' });
    const alerts = evaluator.evaluate({
      accounts: [
        { id: 'codex1', name: 'Codex 1', status: 'READY', quota: [{ usedPercent: 90, resetsAt: 1735600000 }] },
        { id: 'codex2', name: 'Codex 2', enabled: false, status: 'READY', quota: [{ usedPercent: 99, resetsAt: 1735600000 }] },
      ],
      balancesById: {
        'deepseek-custom': { state: 'ok', balances: [{ currency: 'USD', total: '-0.25' }] },
      },
    });
    assert.equal(alerts.length, 2);
    assert.equal(alerts[0].cardId, 'codex1');
    assert.equal(alerts[1].cardId, 'deepseek-custom');
    assert.equal(alerts[1].value, -0.25);
    assert.match(alerts[1].message, /-\$0\.25/);
  });

  it('handles null/empty inputs, ISO resetsAt strings, active codex row, and transient glitches without re-spamming', () => {
    const evaluator = createAlertEvaluator(null);
    assert.deepEqual(evaluator.evaluate(), []);
    assert.deepEqual(evaluator.evaluate(null), []);

    // Active built-in codex row matched to runtime codex1 account (not phantom)
    const rows = [
      { id: 'codex', name: 'Codex', pool: 'codex', enabled: true },
      { id: 'deepseek-official', name: 'DeepSeek', pool: 'deepseek-official', enabled: true },
    ];
    const first = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        pool: 'codex',
        status: 'READY',
        quota: [
          { usedPercent: -5, resetsAt: '2026-12-30T10:00:00Z' },
          { remainingPercent: 14, resetsAt: '2026-12-30T10:00:00Z' },
        ],
      }],
      balancesById: {
        'deepseek-official': { state: 'ok', balances: [{ currency: 'USD', total: '1.10' }] },
      },
      credentialStates: { 'deepseek-official': true },
    });
    assert.equal(first.length, 2);
    assert.equal(first[0].cardId, 'codex');
    assert.equal(first[0].value, 14);
    assert.equal(first[0].cycleKey, '2026-12-30T10:00:00Z');
    assert.equal(first[1].cardId, 'deepseek-official');
    assert.equal(first[1].value, 1.1);

    // Transient poll failure (empty quota + offline balance) must NOT clear fired state
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{ id: 'codex1', pool: 'codex', status: 'READY', quota: [] }],
        balancesById: {
          'deepseek-official': { state: 'offline', balances: [] },
        },
        credentialStates: { 'deepseek-official': true },
      }),
      [],
    );

    // Next poll back to same cycle/low balance stays suppressed
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{
          id: 'codex1',
          pool: 'codex',
          status: 'READY',
          quota: [{ remainingPercent: 12, resetsAt: '2026-12-30T10:00:00Z' }],
        }],
        balancesById: {
          'deepseek-official': { state: 'ok', balances: [{ currency: 'USD', total: '1.05' }] },
        },
        credentialStates: { 'deepseek-official': true },
      }),
      [],
    );

    // ISO resetsAt advancing re-triggers quota while balance stays deduped
    const nextIso = evaluator.evaluate({
      rows,
      accounts: [{
        id: 'codex1',
        pool: 'codex',
        status: 'READY',
        quota: [{ remainingPercent: 15, resetsAt: '2026-12-30T15:00:00Z' }],
      }],
      balancesById: {
        'deepseek-official': { state: 'ok', balances: [{ currency: 'USD', total: '1.05' }] },
      },
      credentialStates: { 'deepseek-official': true },
    });
    assert.equal(nextIso.length, 1);
    assert.equal(nextIso[0].cardId, 'codex');
    assert.equal(nextIso[0].cycleKey, '2026-12-30T15:00:00Z');
  });

  it('clears fired quota state when threshold is lowered below current remaining and re-fires on drop', () => {
    const evaluator = createAlertEvaluator({ thresholds: { lowQuotaPercent: 20 }, locale: 'en' });
    const rows = [{ id: 'codex1', name: 'Codex 1', enabled: true }];

    const first = evaluator.evaluate({
      rows,
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 85, resetsAt: 1735600000 }] }],
    });
    assert.equal(first.length, 1);

    // Lower threshold to 10%: remaining 15% > 10% clears fired state
    evaluator.setThresholds({ lowQuotaPercent: 10 });
    assert.deepEqual(
      evaluator.evaluate({
        rows,
        accounts: [{ id: 'codex1', quota: [{ usedPercent: 85, resetsAt: 1735600000 }] }],
      }),
      [],
    );

    // Now drops to 8% <= 10%: fires once with new threshold
    const second = evaluator.evaluate({
      rows,
      accounts: [{ id: 'codex1', quota: [{ usedPercent: 92, resetsAt: 1735600000 }] }],
    });
    assert.equal(second.length, 1);
    assert.equal(second[0].value, 8);
    assert.equal(second[0].threshold, 10);
  });
});
