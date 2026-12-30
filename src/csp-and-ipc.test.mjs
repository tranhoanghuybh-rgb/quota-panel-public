import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createActionRegistry, formatActionError, hasFields, prepareWindowsActionArgs,
  renderWebviewHtml, validateActionMessage,
} from './host-actions.mjs';
import { createHostIpc } from './panel/ipc.mjs';
import {
  balanceAmount, isCline, node, remainingForWindow, resetCountdown, statusSummary, syncNode,
} from './panel/formatters.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const VALID_REV = 'a'.repeat(64);

test('host-actions: hasFields enforces exact own keys on plain objects', () => {
  assert.equal(hasFields({ a: 1, b: 2 }, ['a', 'b']), true);
  assert.equal(hasFields({ a: 1 }, ['a', 'b']), false);
  assert.equal(hasFields({ a: 1, b: 2, c: 3 }, ['a', 'b']), false);
  assert.equal(hasFields(null, []), false);
  assert.equal(hasFields([], []), false);
  assert.equal(hasFields('str', []), false);
  assert.equal(hasFields({}, []), true);
});

test('host-actions: validateActionMessage checks requestId, revision, fields, and payload', () => {
  const actions = createActionRegistry({
    readRule: () => 'r', saveRule: () => 's', setRuleEnabled: () => 'e',
    savePriority: () => 'p', savePool: () => 'sp', restoreCard: () => 'rc', deletePool: () => 'dp',
  });

  assert.equal(validateActionMessage({ type: 'unknown' }, actions), null);

  for (const badId of [null, 123, '', 'bad id', 'a;b', 'x'.repeat(81)]) {
    const res = validateActionMessage({ type: 'readRule', requestId: badId, revision: null, payload: {} }, actions);
    assert.equal(res.valid, false);
    assert.equal(res.drop, true);
  }

  const okRead = validateActionMessage({ type: 'readRule', requestId: 'req_1-ok', revision: null, payload: {} }, actions);
  assert.equal(okRead.valid, true);
  assert.equal(okRead.drop, false);

  const badReadRev = validateActionMessage({ type: 'readRule', requestId: 'r2', revision: VALID_REV, payload: {} }, actions);
  assert.equal(badReadRev.valid, false);
  assert.equal(badReadRev.drop, false);

  const extraTopField = validateActionMessage({
    type: 'setRuleEnabled', requestId: 'r3', revision: VALID_REV, payload: { enabled: true }, extra: 1,
  }, actions);
  assert.equal(extraTopField.valid, false);
  assert.equal(extraTopField.drop, false);

  const badHexRev = validateActionMessage({
    type: 'setRuleEnabled', requestId: 'r4', revision: 'A'.repeat(64), payload: { enabled: true },
  }, actions);
  assert.equal(badHexRev.valid, false);

  const extraPayloadField = validateActionMessage({
    type: 'setRuleEnabled', requestId: 'r5', revision: VALID_REV, payload: { enabled: true, extra: 1 },
  }, actions);
  assert.equal(extraPayloadField.valid, false);

  const okToggle = validateActionMessage({
    type: 'setRuleEnabled', requestId: 'r6', revision: VALID_REV, payload: { enabled: false },
  }, actions);
  assert.equal(okToggle.valid, true);

  const okPriority = validateActionMessage({
    type: 'savePriority', requestId: 'r7', revision: VALID_REV, payload: { order: ['codex1', 'cline'] },
  }, actions);
  assert.equal(okPriority.valid, true);

  const badPriority = validateActionMessage({
    type: 'savePriority', requestId: 'r8', revision: VALID_REV, payload: { order: ['codex1', 2] },
  }, actions);
  assert.equal(badPriority.valid, false);
});

test('host-actions: prepareWindowsActionArgs handles toggle expansion, whitelist, and conflict', () => {
  assert.deepEqual(prepareWindowsActionArgs('readRule', null, {}, null), {});

  const snapshot = {
    revision: VALID_REV,
    rows: [{
      id: 'deepseek-official', name: 'DeepSeek', engine: 'openai-compatible', provider: 'deepseek',
      model: 'deepseek-flash', base_url: 'https://api.deepseek.com', key_env: 'DEEPSEEK_API_KEY',
      max_parallel: 2, enabled: false, extra_ignored: 'drop-me',
    }],
  };

  const toggled = prepareWindowsActionArgs('savePool', VALID_REV, {
    pool: { id: 'deepseek-official', enabled: true }, create: false,
  }, snapshot);
  assert.equal(toggled.revision, VALID_REV);
  assert.equal(toggled.pool.version, 1);
  assert.equal(toggled.pool.enabled, true);
  assert.equal(toggled.pool.name, 'DeepSeek');
  assert.equal(Object.hasOwn(toggled.pool, 'extra_ignored'), false);

  assert.throws(
    () => prepareWindowsActionArgs('savePool', 'b'.repeat(64), {
      pool: { id: 'deepseek-official', enabled: true }, create: false,
    }, snapshot),
    err => err.code === 'CONFLICT',
  );

  assert.throws(
    () => prepareWindowsActionArgs('savePool', VALID_REV, {
      pool: { id: 'missing-id', enabled: true }, create: false,
    }, snapshot),
    /không hợp lệ/,
  );

  const errResp = formatActionError(Object.assign(new Error(), { code: 'CONFLICT' }), {
    isWindows: true, readOnlyMessage: 'RO',
  });
  assert.equal(errResp.status, 'conflict');
});

test('host-actions: renderWebviewHtml enforces CSP img-src data:, random nonce, and Windows DeepSeek link', () => {
  const tpl = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-__QUOTA_NONCE__'; style-src 'nonce-__QUOTA_NONCE__'">
<style nonce="__QUOTA_NONCE__">body{}</style><button id="add">Add</button><script nonce="__QUOTA_NONCE__"></script>`;

  const win1 = renderWebviewHtml(tpl, { isWindows: true, configureDeepSeekCommand: 'quota-panel.configureDeepSeek' });
  const win2 = renderWebviewHtml(tpl, { isWindows: true, configureDeepSeekCommand: 'quota-panel.configureDeepSeek' });
  assert.ok(win1.includes("default-src 'none'; img-src data:;"));
  assert.equal(win1.includes('__QUOTA_NONCE__'), false);
  assert.match(win1, /nonce="[a-zA-Z0-9+/]{24}"/);
  assert.ok(win1.includes('href="command:quota-panel.configureDeepSeek"'));
  assert.notEqual(win1, win2);

  const linux = renderWebviewHtml(tpl, { isWindows: false });
  assert.ok(linux.includes("default-src 'none'; img-src data:;"));
  assert.equal(linux.includes('__QUOTA_NONCE__'), false);
  assert.equal(linux.includes('configure-deepseek'), false);
});

test('panel/ipc: channels isolate rule vs registry, supersede on same channel, and match hostResponse', async () => {
  const posted = [];
  const win = new EventTarget();
  const host = { postMessage: msg => posted.push(msg) };
  const ipc = createHostIpc(host, win);
  const nonHostMessages = [];
  const unsub = ipc.onMessage(data => nonHostMessages.push(data));

  const emit = data => win.dispatchEvent(new MessageEvent('message', { data }));

  const ruleReq1 = ipc.requestHost('readRule', null, {});
  const regReq1 = ipc.requestHost('savePriority', VALID_REV, { order: ['codex1'] });
  assert.equal(posted.length, 2);
  assert.equal(posted[0].requestId, '1');
  assert.equal(posted[1].requestId, '2');

  // Second rule request supersedes ruleReq1, leaving regReq1 pending.
  const ruleReq2 = ipc.requestHost('setRuleEnabled', VALID_REV, { enabled: true });
  assert.deepEqual(await ruleReq1, { status: 'superseded' });

  // Mismatched requestId or action must be ignored and NOT forwarded to onMessage.
  emit({ type: 'hostResponse', action: 'setRuleEnabled', requestId: '999', status: 'ok' });
  emit({ type: 'hostResponse', action: 'wrongAction', requestId: '3', status: 'ok' });
  assert.equal(nonHostMessages.length, 0);

  // Matching responses resolve their respective channels.
  emit({ type: 'hostResponse', action: 'savePriority', requestId: '2', status: 'ok', sequence: 5 });
  emit({ type: 'hostResponse', action: 'setRuleEnabled', requestId: '3', status: 'ok', result: { state: 'enabled' } });
  assert.deepEqual(await regReq1, { type: 'hostResponse', action: 'savePriority', requestId: '2', status: 'ok', sequence: 5 });
  assert.deepEqual(await ruleReq2, { type: 'hostResponse', action: 'setRuleEnabled', requestId: '3', status: 'ok', result: { state: 'enabled' } });
  assert.equal(nonHostMessages.length, 0);

  // Regular messages flow to onMessage and stop after unsubscribe.
  emit({ type: 'loginActionResult', message: 'Copied' });
  assert.deepEqual(nonHostMessages, [{ type: 'loginActionResult', message: 'Copied' }]);
  unsub();
  emit({ type: 'loginActionResult', message: 'Ignored' });
  assert.equal(nonHostMessages.length, 1);

  ipc.post({ type: 'ready' });
  assert.deepEqual(posted.at(-1), { type: 'ready' });
  ipc.dispose();
});

test('panel/ipc: dispose cancels in-flight requests across rule and registry channels', async () => {
  const win = new EventTarget();
  const host = { postMessage: () => {} };
  const ipc = createHostIpc(host, win);

  const ruleReq = ipc.requestHost('readRule', null, {});
  const regReq = ipc.requestHost('savePriority', VALID_REV, { order: ['codex1'] });

  ipc.dispose();
  assert.deepEqual(await Promise.all([ruleReq, regReq]), [
    { status: 'cancelled' },
    { status: 'cancelled' },
  ]);
});

test('panel/ipc: synchronous postMessage throw rejects and cleans pending state', async () => {
  const posted = [];
  const win = new EventTarget();
  let shouldThrow = true;
  const host = {
    postMessage: msg => {
      if (shouldThrow) throw new Error('postMessage failed');
      posted.push(msg);
    },
  };
  const ipc = createHostIpc(host, win);
  const emit = data => win.dispatchEvent(new MessageEvent('message', { data }));

  await assert.rejects(
    ipc.requestHost('savePriority', VALID_REV, { order: ['codex1'] }),
    /postMessage failed/,
  );

  // Subsequent request on the same channel works cleanly with no stale pending state.
  shouldThrow = false;
  const nextReq = ipc.requestHost('savePriority', VALID_REV, { order: ['codex2'] });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].requestId, '2');

  // Stale response for failed requestId '1' must be ignored; matching '2' resolves cleanly.
  emit({ type: 'hostResponse', action: 'savePriority', requestId: '1', status: 'ok', stale: true });
  emit({ type: 'hostResponse', action: 'savePriority', requestId: '2', status: 'ok', sequence: 9 });
  assert.deepEqual(await nextReq, {
    type: 'hostResponse', action: 'savePriority', requestId: '2', status: 'ok', sequence: 9,
  });
  ipc.dispose();
});

test('panel/formatters: remainingForWindow, resetCountdown, isCline, statusSummary, and balanceAmount', () => {
  assert.equal(remainingForWindow([
    { status: 'READY', quota: [{ windowMinutes: 300, usedPercent: 25 }, { windowMinutes: 10080, usedPercent: 40 }] },
    { status: 'READY', quota: [{ windowMinutes: 300, usedPercent: 80 }] },
    { status: 'COOLDOWN', quota: [{ windowMinutes: 300, usedPercent: 100 }] },
  ], 300), 20);
  assert.equal(remainingForWindow([{ status: 'READY', quota: [{ windowMinutes: 300, usedPercent: 150 }] }], 300), 0);
  assert.equal(remainingForWindow([{ status: 'COOLDOWN', quota: [{ windowMinutes: 300, usedPercent: 10 }] }], 300), null);

  assert.equal(resetCountdown(0), 'Đến giờ đặt lại');
  assert.equal(resetCountdown(30), 'Đặt lại sau <1 phút');
  assert.equal(resetCountdown(120), 'Đặt lại sau 2 phút');
  assert.equal(resetCountdown(3600), 'Đặt lại sau 1 giờ');
  assert.equal(resetCountdown(3900), 'Đặt lại sau 1 giờ 5 phút');
  assert.equal(resetCountdown(86400), 'Đặt lại sau 1 ngày');
  assert.equal(resetCountdown(93600), 'Đặt lại sau 1 ngày 2 giờ');

  assert.equal(isCline('cline'), true);
  assert.equal(isCline('Cline-2'), true);
  assert.equal(isCline('cline_10'), true);
  assert.equal(isCline('codex1'), false);
  assert.equal(isCline(null), false);

  assert.deepEqual(statusSummary({ enabled: true }, 'READY', false), { text: 'Sẵn sàng', tone: 'ready' });
  assert.deepEqual(statusSummary({ enabled: true }, undefined, true), { text: 'Thiếu khóa', tone: 'bad' });
  assert.deepEqual(statusSummary({ enabled: false }, 'READY', true), { text: 'Thiếu khóa', tone: 'off' });
  assert.deepEqual(statusSummary({ enabled: true, reason: 'missing API key' }, undefined, false), { text: 'Thiếu key', tone: 'bad' });
  assert.equal(balanceAmount('12345.67'), '12.345,67');

  const fakeDoc = {
    createElement: tag => ({ tag, textContent: '', className: '' }),
  };
  assert.deepEqual(node('span', 'ok', 'badge', fakeDoc), { tag: 'span', textContent: 'ok', className: 'badge' });
  assert.equal(typeof syncNode, 'function');
});

test('build outputs: dist/panel.html and dist/panel-vscode.html inline CSS, enforce CSP, and have zero CDNs or inline handlers', async t => {
  const outDir = await mkdtemp(join(tmpdir(), 'quota-panel-csp-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const buildUrl = new URL('./build.mjs', import.meta.url).href;
  const outDirUrl = pathToFileURL(outDir).href.replace(/\/?$/, '/');
  const loader = [
    'let targetUrl, tmpDistUrl;',
    'export function initialize(data) { ({ targetUrl, tmpDistUrl } = data); }',
    'export async function load(url, context, nextLoad) {',
    "  const match = process.platform === 'win32' ? url.toLowerCase() === targetUrl.toLowerCase() : url === targetUrl;",
    '  if (match) {',
    '    const res = await nextLoad(url, context);',
    "    const raw = Buffer.isBuffer(res.source) ? res.source.toString('utf8') : String(res.source);",
    '    const distLine = "const dist = new URL(\'../dist/\', import.meta.url);";',
    "    const entryMarker = 'await mkdir(dist, { recursive: true });';",
    '    if (!raw.includes(distLine) || !raw.includes(entryMarker)) {',
    "      throw new Error('Unexpected src/build.mjs layout for isolated panel build');",
    '    }',
    '    const idx = raw.indexOf(entryMarker);',
    "    const source = raw.slice(0, idx).replace(distLine, 'const dist = new URL(' + JSON.stringify(tmpDistUrl) + ');')",
    "      + 'await mkdir(dist, { recursive: true });\\n'",
    "      + \"await buildPanel('./panel-mcp.mjs', 'panel.html');\\n\"",
    "      + \"await buildPanel('./panel-vscode.mjs', 'panel-vscode.html', '__QUOTA_NONCE__');\\n\";",
    "    return { format: 'module', source, shortCircuit: true };",
    '  }',
    '  return nextLoad(url, context);',
    '}',
  ].join('\n');
  const runner = [
    "import { register } from 'node:module';",
    `register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), {`,
    `  data: { targetUrl: ${JSON.stringify(buildUrl)}, tmpDistUrl: ${JSON.stringify(outDirUrl)} },`,
    '});',
    `await import(${JSON.stringify(buildUrl)});`,
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', runner], { cwd: REPO_ROOT });

  const mcpHtml = await readFile(join(outDir, 'panel.html'), 'utf8');
  const vsHtml = await readFile(join(outDir, 'panel-vscode.html'), 'utf8');

  for (const [name, content] of [['panel.html', mcpHtml], ['panel-vscode.html', vsHtml]]) {
    assert.ok(content.includes('--vscode-foreground'), `${name} should inline styles.css`);
    assert.ok(content.includes('#coffee-dialog'), `${name} should include coffee dialog styles`);
    assert.ok(content.includes('@media (max-width: 544px)'), `${name} should preserve 544px breakpoint`);
    assert.match(
      content,
      /@media\s*\(min-width:\s*545px\)\s*\{[^}]*#pool-list\s+\.pool-quota\s*\{[^}]*justify-content:\s*flex-end\b/,
      `${name} should include @media (min-width: 545px) flex-end rule on #pool-list .pool-quota`,
    );
    assert.equal(
      content.includes('@media (max-width: 360px)'),
      false,
      `${name} should not include redundant @media (max-width: 360px) block`,
    );
    assert.equal(content.includes('/* panel-styles */'), false, `${name} must replace panel-styles placeholder`);
    assert.equal(content.includes('/* vscode-login-style */'), false, `${name} must replace vscode-login-style placeholder`);
    assert.equal(content.includes('<!-- panel-script -->'), false, `${name} must replace panel-script placeholder`);
    assert.doesNotMatch(content, /(?:pool-add|rule-details|bridge-install)[^{]*\{[^}]*display:\s*none\s*!important/, `${name} must not force display:none !important`);

    const withoutScript = content.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    assert.doesNotMatch(withoutScript, /\son[a-z]+\s*=/i, `${name} must have zero inline event handlers`);
    assert.doesNotMatch(withoutScript, /https?:\/\//i, `${name} markup and CSS must have zero external URLs/CDNs`);
    assert.doesNotMatch(content, /<script[^>]+src=/i, `${name} must not load external scripts`);
    assert.doesNotMatch(content, /<link[^>]+href=/i, `${name} must not load external stylesheets`);
  }

  assert.ok(vsHtml.includes("default-src 'none'; script-src 'nonce-__QUOTA_NONCE__'; style-src 'nonce-__QUOTA_NONCE__'"));
  assert.ok(vsHtml.includes('<style nonce="__QUOTA_NONCE__">'));
  assert.ok(vsHtml.includes('<script type="module" nonce="__QUOTA_NONCE__">'));

  const rendered = renderWebviewHtml(vsHtml, { isWindows: true });
  assert.ok(rendered.includes("default-src 'none'; img-src data:;"));
  assert.equal(rendered.includes('__QUOTA_NONCE__'), false);
  assert.match(rendered, /nonce="[a-zA-Z0-9+/]{24}"/);
});
