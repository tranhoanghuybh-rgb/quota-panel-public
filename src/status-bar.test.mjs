import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createFailoverTracker } from './failover.mjs';
import { formatStatusBar } from './status-bar.mjs';

describe('formatStatusBar (QUOTA-03-AC01)', () => {
  it('returns compact clean first-run text when there are 0 external accounts', () => {
    const res = formatStatusBar({ isFirstRun: true, locale: 'vi' });
    assert.equal(res.text, '$(dashboard) Quota');
    assert.equal(res.command, 'quota-panel.accounts.focus');
    assert.equal(res.severity, 'normal');
    assert.match(res.tooltip, /Bấm để mở Quota Panel/);

    const resEn = formatStatusBar({ accounts: [], snapshot: { rows: [] }, locale: 'en' });
    assert.equal(resEn.text, '$(dashboard) Quota');
    assert.equal(resEn.severity, 'normal');
    assert.match(resEn.tooltip, /Click to open Quota Panel/);

    // Default POSIX snapshot containing enabled phantom codex/cline rows must still show "Quota".
    const phantomPosix = formatStatusBar({
      accounts: [],
      snapshot: {
        order: ['codex', 'cline', 'deepseek-official'],
        rows: [
          { id: 'codex', name: 'Codex', pool: 'codex', engine: 'codex', enabled: true },
          { id: 'cline', name: 'Cline', pool: 'cline', engine: 'cline', enabled: true },
          { id: 'deepseek-official', name: 'DeepSeek', pool: 'deepseek-official', engine: 'openai-compatible', enabled: false },
        ],
      },
      quota: { accounts: [], cline: { usage: null }, balancesById: {}, credentialStates: { 'deepseek-official': false } },
      locale: 'en',
    });
    assert.equal(phantomPosix.text, '$(dashboard) Quota');
    assert.equal(phantomPosix.severity, 'normal');
  });

  it('formats active healthy account with remaining percent and resolved alias', () => {
    const res = formatStatusBar({
      accounts: [
        { id: 'codex1', engine: 'codex1', status: 'READY', quota: [{ usedPercent: 22 }, { usedPercent: 10 }] },
      ],
      snapshot: {
        order: ['codex1'],
        rows: [{ id: 'codex1', name: 'Codex 1', enabled: true }],
      },
      aliases: { codex1: 'Acc chính' },
      locale: 'vi',
      orchestratorOn: true,
    });

    assert.equal(res.text, '$(dashboard) AI: 78% · Acc chính');
    assert.equal(res.command, 'quota-panel.accounts.focus');
    assert.equal(res.severity, 'normal');
    assert.match(res.tooltip, /Acc chính/);
    assert.match(res.tooltip, /78%/);
    assert.match(res.tooltip, /Bấm để mở Quota Panel/);

    const enSingle = formatStatusBar({
      accounts: [{ id: 'codex1', engine: 'codex1', status: 'READY', quota: [{ usedPercent: 22 }] }],
      snapshot: { order: ['codex1'], rows: [{ id: 'codex1', name: 'Codex 1', enabled: true }] },
      locale: 'en',
      orchestratorOn: true,
    });
    assert.match(enSingle.tooltip, /Routing tasks for 1 account/);
    assert.doesNotMatch(enSingle.tooltip, /1 accounts/);

    const enPlural = formatStatusBar({
      accounts: [
        { id: 'codex1', engine: 'codex1', status: 'READY', quota: [{ usedPercent: 22 }] },
        { id: 'codex2', engine: 'codex2', status: 'READY', quota: [{ usedPercent: 10 }] },
      ],
      snapshot: {
        order: ['codex1', 'codex2'],
        rows: [
          { id: 'codex1', name: 'Codex 1', enabled: true },
          { id: 'codex2', name: 'Codex 2', enabled: true },
        ],
      },
      locale: 'en',
      orchestratorOn: true,
    });
    assert.match(enPlural.tooltip, /Routing tasks across 2 accounts/);
  });

  it('safely truncates long aliases (including Unicode/surrogate pairs) to <= 16 chars', () => {
    const longAlias = 'Tài khoản công việc 🚀 cực kỳ dài luôn';
    const res = formatStatusBar({
      accounts: [{ id: 'codex1', status: 'READY', quota: [{ usedPercent: 35 }] }],
      aliases: { codex1: longAlias },
      locale: 'vi',
    });

    const match = res.text.match(/^\$\(dashboard\) AI: 65% · (.+)$/);
    assert.ok(match, `unexpected text: ${res.text}`);
    const displayPart = match[1];
    assert.ok(Array.from(displayPart).length <= 16);
    assert.ok(displayPart.endsWith('…'));
    assert.equal(displayPart.isWellFormed(), true);
  });

  it('formats healthy Cloud API account without quota percentage', () => {
    const res = formatStatusBar({
      snapshot: {
        order: ['deepseek-main'],
        rows: [{ id: 'deepseek-main', name: 'DeepSeek', enabled: true, status: 'READY' }],
      },
      aliases: { 'deepseek-main': 'DS Chính' },
      locale: 'en',
    });

    assert.equal(res.text, '$(dashboard) AI · DS Chính');
    assert.equal(res.severity, 'normal');
    assert.match(res.tooltip, /Click to open Quota Panel/);
  });

  it('respects snapshot priority order and ignores disabled rows', () => {
    const res = formatStatusBar({
      accounts: [
        { id: 'codex1', status: 'READY', quota: [{ usedPercent: 10 }] },
        { id: 'codex2', status: 'READY', quota: [{ usedPercent: 40 }] },
      ],
      snapshot: {
        order: ['codex1', 'codex2'],
        rows: [
          { id: 'codex1', name: 'Codex 1', enabled: false },
          { id: 'codex2', name: 'Codex 2', enabled: true },
        ],
      },
      aliases: { codex2: 'Backup 2' },
      locale: 'vi',
    });

    assert.equal(res.text, '$(dashboard) AI: 60% · Backup 2');
    assert.equal(res.severity, 'normal');
  });

  it('shows off state when configured accounts exist but all are disabled', () => {
    const resVi = formatStatusBar({
      snapshot: { rows: [{ id: 'codex1', enabled: false }] },
      locale: 'vi',
    });
    assert.equal(resVi.text, '$(dashboard) AI: Đang tắt');
    assert.equal(resVi.severity, 'normal');

    const resEn = formatStatusBar({
      snapshot: { rows: [{ id: 'codex1', enabled: false }] },
      locale: 'en',
    });
    assert.equal(resEn.text, '$(dashboard) AI: Off');
    assert.equal(resEn.severity, 'normal');
  });

  it('returns warning state when all enabled accounts are resting or in cooldown', () => {
    const accounts = [
      { id: 'codex1', status: 'COOLDOWN', quota: [{ usedPercent: 100 }] },
      { id: 'codex2', status: 'RESTING', quota: [{ usedPercent: 100 }] },
    ];
    const resVi = formatStatusBar({ accounts, locale: 'vi' });
    assert.equal(resVi.text, '$(clock) AI · Tạm nghỉ');
    assert.equal(resVi.severity, 'warning');

    const resEn = formatStatusBar({ accounts, locale: 'en' });
    assert.equal(resEn.text, '$(clock) AI · Resting');
    assert.equal(resEn.severity, 'warning');
  });

  it('returns error state when bridge is unavailable or all accounts need attention', () => {
    const bridgeDownVi = formatStatusBar({ workerReady: false, isWindows: true, locale: 'vi' });
    assert.equal(bridgeDownVi.text, '$(warning) AI · Cần kiểm tra');
    assert.equal(bridgeDownVi.severity, 'error');
    assert.match(bridgeDownVi.tooltip, /Windows/);

    const nullAccEn = formatStatusBar({ accounts: null, locale: 'en' });
    assert.equal(nullAccEn.text, '$(warning) AI · Check');
    assert.equal(nullAccEn.severity, 'error');

    const authErrEn = formatStatusBar({
      accounts: [{ id: 'deepseek-1', status: 'UNAUTHORIZED' }],
      locale: 'en',
    });
    assert.equal(authErrEn.text, '$(warning) AI · Check');
    assert.equal(authErrEn.severity, 'error');
  });

  it('caps tooltip account list cleanly when more than 5 accounts exist', () => {
    const accounts = Array.from({ length: 7 }, (_, i) => ({
      id: `codex${i + 1}`,
      status: 'READY',
      quota: [{ usedPercent: 20 }],
    }));
    const res = formatStatusBar({ accounts, locale: 'en' });
    assert.match(res.tooltip, /\+2/);
  });

  it('uses localized human status labels in tooltip with zero raw uppercase enum codes', () => {
    const rawEnumRe = /\b(?:READY|BUSY|COOLDOWN|RESTING|UNAUTHORIZED|LOGIN_REQUIRED|UNAVAILABLE|DISCONNECTED|ERROR)\b/;
    const accounts = [
      { id: 'codex1', status: 'READY', quota: [{ usedPercent: 20 }] },
      { id: 'codex2', status: 'BUSY', quota: [{ usedPercent: 40 }] },
      { id: 'codex3', status: 'COOLDOWN', quota: [{ usedPercent: 100 }] },
      { id: 'ds1', engine: 'openai-compatible', status: 'UNAUTHORIZED' },
      { id: 'or1', engine: 'openai-compatible', status: 'UNAVAILABLE' },
    ];
    const viRes = formatStatusBar({ accounts, locale: 'vi' });
    assert.equal(rawEnumRe.test(viRes.tooltip), false, `VI tooltip leaked raw enum: ${viRes.tooltip}`);
    assert.match(viRes.tooltip, /Sẵn sàng/);
    assert.match(viRes.tooltip, /Đang chạy/);
    assert.match(viRes.tooltip, /Tạm nghỉ/);
    assert.match(viRes.tooltip, /Cần đăng nhập/);
    assert.match(viRes.tooltip, /Cần kiểm tra/);

    const enRes = formatStatusBar({ accounts, locale: 'en' });
    assert.equal(rawEnumRe.test(enRes.tooltip), false, `EN tooltip leaked raw enum: ${enRes.tooltip}`);
    assert.match(enRes.tooltip, /Ready/);
    assert.match(enRes.tooltip, /Active/);
    assert.match(enRes.tooltip, /Resting/);
    assert.match(enRes.tooltip, /Sign-in needed/);
    assert.match(enRes.tooltip, /Needs attention/);

    // Friendly offline/first-run summaries without raw Worker Bridge / external-accounts jargon.
    const offlineEn = formatStatusBar({ workerReady: false, locale: 'en' });
    assert.doesNotMatch(offlineEn.tooltip, /Worker Bridge unavailable/);
    const emptyEn = formatStatusBar({ isFirstRun: true, locale: 'en' });
    assert.doesNotMatch(emptyEn.tooltip, /No external accounts yet/);
  });

  it('detects broken API keys, auth errors, and payment failures without flagging native rows', () => {
    const missingKey = formatStatusBar({
      snapshot: {
        order: ['deepseek-1'],
        rows: [{ id: 'deepseek-1', name: 'DeepSeek', engine: 'openai-compatible', provider: 'deepseek', enabled: true, status: 'READY' }],
      },
      quota: { credentialStates: { 'deepseek-1': false }, balancesById: {} },
      locale: 'en',
    });
    assert.equal(missingKey.severity, 'error');
    assert.equal(missingKey.text, '$(warning) AI · Check');
    assert.match(missingKey.tooltip, /Sign-in needed/);
    assert.doesNotMatch(missingKey.tooltip, /\bUNAUTHORIZED\b/);

    const authBal = formatStatusBar({
      snapshot: {
        order: ['or-1'],
        rows: [{ id: 'or-1', name: 'OpenRouter', engine: 'openai-compatible', enabled: true, status: 'READY' }],
      },
      quota: { credentialStates: { 'or-1': true }, balancesById: { 'or-1': { state: 'auth' } } },
      locale: 'vi',
    });
    assert.equal(authBal.severity, 'error');
    assert.match(authBal.tooltip, /Cần đăng nhập/);

    const paymentBal = formatStatusBar({
      snapshot: {
        order: ['or-2'],
        rows: [{ id: 'or-2', name: 'OpenRouter Pay', engine: 'openai-compatible', enabled: true, status: 'READY' }],
      },
      quota: { credentialStates: { 'or-2': true }, balancesById: { 'or-2': { state: 'invalid', reason: 'payment' } } },
      locale: 'en',
    });
    assert.equal(paymentBal.severity, 'error');

    const nativeRow = formatStatusBar({
      accounts: [{ id: 'codex1', status: 'READY', quota: [{ usedPercent: 10 }] }],
      snapshot: {
        order: ['codex1'],
        rows: [{ id: 'codex1', name: 'Codex 1', engine: 'codex', enabled: true }],
      },
      quota: { credentialStates: { codex1: false }, balancesById: {} },
      locale: 'en',
    });
    assert.equal(nativeRow.severity, 'normal');
    assert.equal(nativeRow.text, '$(dashboard) AI: 90% · Codex 1');
  });

  it('merges extra native CLI accounts (claude1/gemini1) not in snapshot.rows while respecting snapshot.hidden', () => {
    const merged = formatStatusBar({
      accounts: [
        { id: 'claude1', engine: 'claude', pool: 'claude', status: 'READY' },
        { id: 'gemini1', engine: 'gemini', pool: 'gemini', status: 'COOLDOWN' },
        { id: 'gemini2', engine: 'gemini', pool: 'gemini', status: 'READY' },
      ],
      snapshot: {
        order: ['codex', 'cline'],
        rows: [
          { id: 'codex', name: 'Codex', pool: 'codex', engine: 'codex', enabled: true },
          { id: 'cline', name: 'Cline', pool: 'cline', engine: 'cline', enabled: true },
        ],
        hidden: ['gemini2'],
      },
      aliases: { claude1: 'Claude Work', gemini1: 'Gemini Lab' },
      locale: 'en',
    });
    assert.equal(merged.severity, 'normal');
    assert.equal(merged.text, '$(dashboard) AI · Claude Work');
    assert.match(merged.tooltip, /Claude Work: Ready/);
    assert.match(merged.tooltip, /Gemini Lab: Resting/);
    assert.doesNotMatch(merged.tooltip, /gemini2/);
  });
});

describe('createFailoverTracker (ORCH-04-AC02)', () => {
  it('returns null (silent) when lastExitCode === 78 even during cooldown failover', () => {
    const tracker = createFailoverTracker({ locale: 'vi' });
    const res = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'COOLDOWN' },
        { id: 'codex2', status: 'READY' },
      ],
      lastExitCode: 78,
    });
    assert.equal(res, null);
  });

  it('notifies exactly once per failover event and suppresses duplicate polls', () => {
    const tracker = createFailoverTracker({ locale: 'vi' });
    const aliases = { codex1: 'Acc chính', codex2: 'Acc phụ' };
    const snapshot = {
      order: ['codex1', 'codex2'],
      rows: [
        { id: 'codex1', name: 'Codex 1', enabled: true },
        { id: 'codex2', name: 'Codex 2', enabled: true },
      ],
    };

    const healthy = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'READY', quota: [{ usedPercent: 40 }] },
        { id: 'codex2', status: 'READY', quota: [{ usedPercent: 10 }] },
      ],
      snapshot,
      aliases,
    });
    assert.deepEqual(healthy, { notified: false, message: null });

    const first = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'COOLDOWN', quota: [{ usedPercent: 100 }] },
        { id: 'codex2', status: 'READY', quota: [{ usedPercent: 10 }] },
      ],
      snapshot,
      aliases,
    });
    assert.equal(first.notified, true);
    assert.equal(first.fromId, 'codex1');
    assert.equal(first.toId, 'codex2');
    assert.match(first.message, /Acc phụ/);
    assert.match(first.message, /Acc chính/);

    const second = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'COOLDOWN', quota: [{ usedPercent: 100 }] },
        { id: 'codex2', status: 'READY', quota: [{ usedPercent: 15 }] },
      ],
      snapshot,
      aliases,
    });
    assert.deepEqual(second, { notified: false, message: null });
  });

  it('resets when primary recovers and notifies again on a new failover or backup switch', () => {
    const tracker = createFailoverTracker({ locale: 'en' });
    const aliases = { codex1: 'Primary', codex2: 'Backup A', codex3: 'Backup B' };

    const failoverA = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'UNAVAILABLE' },
        { id: 'codex2', status: 'READY' },
        { id: 'codex3', status: 'READY' },
      ],
      aliases,
    });
    assert.equal(failoverA.notified, true);
    assert.equal(failoverA.toId, 'codex2');
    assert.match(failoverA.message, /Switched to Backup A because Primary/);

    const failoverB = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'UNAVAILABLE' },
        { id: 'codex2', status: 'COOLDOWN' },
        { id: 'codex3', status: 'READY' },
      ],
      aliases,
    });
    assert.equal(failoverB.notified, true);
    assert.equal(failoverB.fromId, 'codex1');
    assert.equal(failoverB.toId, 'codex3');
    assert.match(failoverB.message, /Backup B/);

    const recovered = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'READY', quota: [{ usedPercent: 10 }] },
        { id: 'codex2', status: 'READY', quota: [{ usedPercent: 10 }] },
        { id: 'codex3', status: 'READY', quota: [{ usedPercent: 10 }] },
      ],
      aliases,
    });
    assert.deepEqual(recovered, { notified: false, message: null });

    const secondOutage = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'READY', quota: [{ usedPercent: 100 }] },
        { id: 'codex2', status: 'READY', quota: [{ usedPercent: 20 }] },
      ],
      aliases,
    });
    assert.equal(secondOutage.notified, true);
    assert.equal(secondOutage.fromId, 'codex1');
    assert.equal(secondOutage.toId, 'codex2');
  });

  it('does not notify when primary is BUSY or when no backup is READY', () => {
    const tracker = createFailoverTracker({ locale: 'en' });
    const busyRes = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'BUSY' },
        { id: 'codex2', status: 'READY' },
      ],
    });
    assert.deepEqual(busyRes, { notified: false, message: null });

    const allDown = tracker.observe({
      accounts: [
        { id: 'codex1', status: 'COOLDOWN' },
        { id: 'codex2', status: 'UNAVAILABLE' },
      ],
    });
    assert.deepEqual(allDown, { notified: false, message: null });
  });

  it('supports manual reset and ignores antigravity built-in rows', () => {
    const tracker = createFailoverTracker({ locale: 'vi' });
    const snapshot = {
      order: ['antigravity', 'codex1', 'codex2'],
      rows: [
        { id: 'antigravity', pool: 'antigravity', enabled: true },
        { id: 'codex1', enabled: true },
        { id: 'codex2', enabled: true },
      ],
    };
    const accounts = [
      { id: 'codex1', status: 'COOLDOWN' },
      { id: 'codex2', status: 'READY' },
    ];
    const first = tracker.observe({ accounts, snapshot });
    assert.equal(first.notified, true);
    assert.equal(first.fromId, 'codex1');
    assert.equal(first.toId, 'codex2');

    assert.equal(tracker.observe({ accounts, snapshot }).notified, false);
    tracker.reset();
    assert.equal(tracker.observe({ accounts, snapshot }).notified, true);
  });

  it('keeps gemini API pool isolated from gemini1 CLI cooldown/error status in Status Bar', () => {
    const snapshot = {
      order: ['gemini'],
      rows: [
        { id: 'gemini', name: 'Gemini API', engine: 'openai-compatible', provider: 'gemini', enabled: true },
      ],
      hidden: [],
    };
    const accounts = [
      { id: 'gemini1', engine: 'gemini', status: 'COOLDOWN', quota: [] },
    ];
    const quota = { accounts, credentialStates: { gemini: true } };
    const res = formatStatusBar({ accounts, snapshot, quota, locale: 'en', orchestratorOn: true });
    assert.equal(res.severity, 'normal');
    assert.equal(res.text, '$(dashboard) AI · Gemini API');
    assert.match(res.tooltip, /Gemini API: Ready/);
    assert.match(res.tooltip, /gemini1: Resting/);
  });
});
