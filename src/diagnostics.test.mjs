import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PROMPT_KINDS, buildAgentPrompt } from './agent-prompts.mjs';
import { buildSafeDiagnostics, scrubPathsAndSecrets } from './diagnostics.mjs';

function makeSyntheticVectors() {
  const unixHome = ['/', 'ho', 'me/', 'alice'].join('');
  const macHome = ['/', 'Us', 'ers/', 'bob'].join('');
  const winHomeBack = ['C:', '\\Us', 'ers\\', 'Jane Doe'].join('');
  const winHomeSlash = ['C:', '/Us', 'ers/', 'charlie'].join('');
  const jwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiJ1c2VyLTEyMyJ9', 'sigPayload0123456789='].join('.');
  const apiKey = ['sk', 'ant', 'synthetic0123456789abcd'].join('-');
  return { unixHome, macHome, winHomeBack, winHomeSlash, jwt, apiKey };
}

describe('scrubPathsAndSecrets (SET-02-AC01)', () => {
  it('replaces exact homeDir, unix/mac/windows user paths, cookies, csrf, JWT, and secrets', () => {
    const v = makeSyntheticVectors();
    const raw = [
      `Linux path: ${v.unixHome}/.config/agent-bridge/pools.d`,
      `macOS path: ${v.macHome}/.codex/auth.json`,
      `Windows path: ${v.winHomeBack}\\AppData\\Local\\agent-bridge`,
      `Windows slash: ${v.winHomeSlash}/.gemini/config/rules`,
      `Authorization: Bearer test-cred-bearer-001`,
      `Cookie: session=secret-cookie-val; theme=dark`,
      `Set-Cookie: sid=another-secret-val; HttpOnly; Path=/`,
      `X-CSRF-Token: csrf-secret-val-001`,
      `ANTIGRAVITY_CSRF_TOKEN=csrf-env-secret-002`,
      `JWT: ${v.jwt}`,
      `Key: ${v.apiKey}`,
      `Custom: test-cred-custom-777`,
    ].join('\n');

    const scrubbed = scrubPathsAndSecrets(raw, {
      homeDir: v.winHomeBack,
      extraSecrets: ['test-cred-custom-777'],
    });

    assert.equal(scrubbed.includes(v.unixHome), false);
    assert.equal(scrubbed.includes(v.macHome), false);
    assert.equal(scrubbed.includes(v.winHomeBack), false);
    assert.equal(scrubbed.includes(v.winHomeSlash), false);
    assert.equal(scrubbed.includes('alice'), false);
    assert.equal(scrubbed.includes('bob'), false);
    assert.equal(scrubbed.includes('Jane Doe'), false);
    assert.equal(scrubbed.includes('charlie'), false);
    assert.equal(scrubbed.includes('test-cred-bearer-001'), false);
    assert.equal(scrubbed.includes('secret-cookie-val'), false);
    assert.equal(scrubbed.includes('another-secret-val'), false);
    assert.equal(scrubbed.includes('csrf-secret-val-001'), false);
    assert.equal(scrubbed.includes('csrf-env-secret-002'), false);
    assert.equal(scrubbed.includes(v.jwt), false);
    assert.equal(scrubbed.includes(v.apiKey), false);
    assert.equal(scrubbed.includes('test-cred-custom-777'), false);

    assert.match(scrubbed, /~\/\.config\/agent-bridge\/pools\.d/);
    assert.match(scrubbed, /~\/\.codex\/auth\.json/);
    assert.match(scrubbed, /~\\AppData\\Local\\agent-bridge/);
    assert.match(scrubbed, /~\/\.gemini\/config\/rules/);
    assert.match(scrubbed, /Cookie: \[REDACTED\]/);
    assert.match(scrubbed, /Set-Cookie: \[REDACTED\]/);
    assert.match(scrubbed, /X-CSRF-Token: \[REDACTED\]/);
    assert.match(scrubbed, /ANTIGRAVITY_CSRF_TOKEN=\[REDACTED\]/);
  });

  it('handles nullish inputs and JSON-formatted cookies/escaped Windows paths cleanly', () => {
    assert.equal(scrubPathsAndSecrets(null), '');
    assert.equal(scrubPathsAndSecrets(undefined), '');
    const winEsc = ['C:', '\\\\Us', 'ers\\\\', 'dana', '\\\\.codex'].join('');
    const jsonLog = `{"Cookie":"session=super-secret","csrfToken":"tok-999","path":"${winEsc}"}`;
    const scrubbed = scrubPathsAndSecrets(jsonLog);
    assert.equal(scrubbed.includes('super-secret'), false);
    assert.equal(scrubbed.includes('tok-999'), false);
    assert.equal(scrubbed.includes('dana'), false);
    assert.match(scrubbed, /~\\\\\.codex/);
  });

  it('scrubs JSON-escaped and unescaped Unicode multi-word Windows paths via both exact homeDir and WIN_HOME_RE', () => {
    const unicodeHome = ['C:', '\\Us', 'ers\\', 'Nguyễn Văn Mẫu'].join('');
    const jsonPayload = JSON.stringify({
      config: `${unicodeHome}\\.config\\agent-bridge`,
      home: unicodeHome,
    });
    const unescaped = `Path: ${unicodeHome}\\.config\\agent-bridge\nSlash: C:/Users/Nguyễn Văn Mẫu/.config/agent-bridge`;

    const viaExact = scrubPathsAndSecrets(jsonPayload, { homeDir: unicodeHome });
    assert.equal(viaExact.includes('Nguyễn'), false);
    assert.equal(viaExact.includes('Văn'), false);
    assert.equal(viaExact.includes('Mẫu'), false);
    assert.equal(viaExact.includes('uyễn'), false);
    assert.equal(viaExact.includes('"~\\\\.config\\\\agent-bridge"'), true);
    assert.equal(viaExact.includes('"home":"~"'), true);

    const viaRegex = scrubPathsAndSecrets(`${jsonPayload}\n${unescaped}`, { homeDir: '/home/example' });
    assert.equal(viaRegex.includes('Nguyễn'), false);
    assert.equal(viaRegex.includes('Văn'), false);
    assert.equal(viaRegex.includes('Mẫu'), false);
    assert.equal(viaRegex.includes('uyễn'), false);
    assert.equal(viaRegex.includes('"~\\\\.config\\\\agent-bridge"'), true);
    assert.equal(viaRegex.includes('"home":"~"'), true);
    assert.equal(viaRegex.includes('~\\.config\\agent-bridge'), true);
    assert.equal(viaRegex.includes('~/.config/agent-bridge'), true);
  });

  it('scrubs custom/short JSON secret fields and env assignments without breaking non-secret fields', () => {
    const raw = [
      '{"api_key":"custom_secret_token_999","apiKey":"short_k1"}',
      '{"refresh_token":"rt_secret_999","access_token":"at_secret_888"}',
      '{"client_secret":"cs_secret_777","secret":"s123"}',
      '{"max_tokens":16,"key_env":"DEEPSEEK_API_KEY","api_key":""}',
      'DEEPSEEK_API_KEY=sk-secret-abc',
      'OPENAI_API_KEY=custom_env_secret_12345',
      'CUSTOM_SVC_API_KEY=k_short MY_APP_TOKEN=tok_short OAUTH_SECRET=sec_short',
    ].join('\n');

    const scrubbed = scrubPathsAndSecrets(raw, { homeDir: '/home/example' });
    for (const secret of [
      'custom_secret_token_999',
      'short_k1',
      'rt_secret_999',
      'at_secret_888',
      'cs_secret_777',
      's123',
      'sk-secret-abc',
      'custom_env_secret_12345',
      'k_short',
      'tok_short',
      'sec_short',
    ]) {
      assert.equal(scrubbed.includes(secret), false, `secret leaked: ${secret}`);
    }

    assert.equal(scrubbed.includes('{"api_key":"[REDACTED]","apiKey":"[REDACTED]"}'), true);
    assert.equal(scrubbed.includes('{"refresh_token":"[REDACTED]","access_token":"[REDACTED]"}'), true);
    assert.equal(scrubbed.includes('{"client_secret":"[REDACTED]","secret":"[REDACTED]"}'), true);
    assert.equal(scrubbed.includes('{"max_tokens":16,"key_env":"DEEPSEEK_API_KEY","api_key":""}'), true);
    assert.equal(scrubbed.includes('DEEPSEEK_API_KEY=[REDACTED]'), true);
    assert.equal(scrubbed.includes('OPENAI_API_KEY=[REDACTED]'), true);
    assert.equal(scrubbed.includes('CUSTOM_SVC_API_KEY=[REDACTED] MY_APP_TOKEN=[REDACTED] OAUTH_SECRET=[REDACTED]'), true);
  });
});

describe('buildSafeDiagnostics (SET-02-AC01)', () => {
  it('outputs compact Markdown with only allowlisted pool fields and 0% secret leakage', () => {
    const v = makeSyntheticVectors();
    const report = buildSafeDiagnostics({
      version: '1.1.0',
      platform: 'linux',
      arch: 'x64',
      nodeVersion: 'v22.12.0',
      locale: 'vi',
      bridgeStatus: {
        installed: true,
        state: 'ready',
        reason: `Loaded from ${v.unixHome}/.local/bin`,
        ruleState: 'enabled',
        cookie: 'Cookie: secret-bridge-cookie',
        token: v.jwt,
      },
      snapshot: {
        rows: [
          {
            id: 'codex1',
            engine: 'codex1',
            provider: 'codex',
            enabled: true,
            status: 'READY',
            home: `${v.unixHome}/.codex`,
            headers: { Authorization: `Bearer ${v.apiKey}` },
          },
          {
            id: 'deepseek-main',
            engine: 'openai-compatible',
            provider: 'deepseek',
            enabled: false,
            status: 'DISABLED',
            apiKey: 'test-cred-pool-888',
            base_url: 'https://api.deepseek.com/v1?api_key=test-cred-query-999',
          },
        ],
      },
      aliases: { codex1: `Personal ${v.apiKey}` },
      extraSecrets: ['test-cred-pool-888', 'test-cred-query-999'],
      homeDir: v.unixHome,
    });

    assert.match(report, /## Quota Panel Safe Diagnostics/);
    assert.match(report, /- Version: 1\.1\.0/);
    assert.match(report, /- OS \/ Arch: linux \/ x64/);
    assert.match(report, /- Node: v22\.12\.0/);
    assert.match(report, /- Rule State: enabled/);
    assert.match(report, /\| codex1 \| codex1 \| codex \| true \| READY \|/);
    assert.match(report, /\| deepseek-main \| openai-compatible \| deepseek \| false \| DISABLED \|/);

    for (const forbidden of [
      v.unixHome,
      v.jwt,
      v.apiKey,
      'secret-bridge-cookie',
      'test-cred-pool-888',
      'test-cred-query-999',
      'alice',
      'api.deepseek.com',
    ]) {
      assert.equal(report.includes(forbidden), false, `diagnostics leaked: ${forbidden}`);
    }
  });

  it('handles empty snapshot and missing bridgeStatus gracefully', () => {
    const report = buildSafeDiagnostics({ version: '1.1.0', locale: 'en' });
    assert.match(report, /- Bridge: unknown/);
    assert.match(report, /- Rule State: unknown/);
    assert.match(report, /\(none\)/);
  });

  it('scrubs long scalar reasons BEFORE 120-char truncation so offset secrets/paths never leak', () => {
    const secret = 'tok_enterprise_long_reason_secret_9876543210';
    const report = buildSafeDiagnostics({
      version: '1.1.0',
      bridgeStatus: {
        installed: true,
        state: 'error',
        reason: `${'x'.repeat(105)} C:\\Users\\Nguyễn Văn Mẫu\\.config ${secret}`,
      },
      extraSecrets: [secret],
    });
    assert.equal(report.includes('Nguyễn'), false);
    assert.equal(report.includes('Văn'), false);
    assert.equal(report.includes('tok_enterprise'), false);
  });
});

describe('buildAgentPrompt (SET-01-AC01)', () => {
  it('supports all 4 prompt kinds in both vi and en with 0% secrets and scrubbed paths', () => {
    const v = makeSyntheticVectors();
    assert.deepEqual(PROMPT_KINDS, ['install_cli', 'customize_rule', 'merge_rule', 'diagnose']);

    for (const kind of PROMPT_KINDS) {
      for (const locale of ['vi', 'en']) {
        const prompt = buildAgentPrompt(kind, {
          locale,
          platform: 'darwin',
          missingTools: ['codex', 'python3'],
          diagnostics: `Path: ${v.macHome}/.codex\nAuthorization: Bearer test-cred-prompt-001\nJWT: ${v.jwt}`,
          rulePath: `${v.macHome}/.gemini/config/rules/worker-orchestrator.md`,
          homeDir: v.macHome,
          extraSecrets: ['test-cred-prompt-001'],
        });

        assert.equal(typeof prompt, 'string');
        assert.ok(prompt.length > 40);
        assert.equal(prompt.includes(v.macHome), false);
        assert.equal(prompt.includes('bob'), false);
        assert.equal(prompt.includes('test-cred-prompt-001'), false);
        assert.equal(prompt.includes(v.jwt), false);
      }
    }

    const viInstall = buildAgentPrompt('install_cli', {
      locale: 'vi',
      platform: 'win32',
      missingTools: ['codex', 'cline'],
    });
    assert.match(viInstall, /Windows/);
    assert.match(viInstall, /codex, cline/);

    const enCustomize = buildAgentPrompt('customize_rule', {
      locale: 'en',
      rulePath: `${v.unixHome}/.gemini/config/rules/worker-orchestrator.md`,
      homeDir: v.unixHome,
    });
    assert.match(enCustomize, /~\/\.gemini\/config\/rules\/worker-orchestrator\.md/);
    assert.match(enCustomize, /backup/i);

    const enDiagnose = buildAgentPrompt('diagnose', {
      locale: 'en',
      platform: 'linux',
      diagnostics: '## Quota Panel Safe Diagnostics\n- Version: 1.1.0',
    });
    assert.match(enDiagnose, /Linux/);
    assert.match(enDiagnose, /```markdown/);
  });

  it('builds 4-phase guided A-Z install_cli prompt in vi and en with repo URL, OS/IDE detection, 1-turn choices, and 0% secret leakage', () => {
    const v = makeSyntheticVectors();
    const defaultRepo = 'https://github.com/tranhoanghuybh-rgb/quota-panel-public';

    const viPrompt = buildAgentPrompt('install_cli', {
      locale: 'vi',
      platform: 'win32',
      missingTools: ['codex', 'claude'],
      appVersion: '1.2.0',
      existingAccounts: 3,
    });
    assert.match(viPrompt, /Windows/);
    assert.match(viPrompt, /Antigravity IDE/);
    assert.match(viPrompt, /v1\.2\.0/);
    assert.match(viPrompt, /Tài khoản hiện có: 3/);
    assert.ok(viPrompt.includes(defaultRepo));
    assert.match(viPrompt, /docs\/specs\/install-agent\.md/);
    assert.match(viPrompt, /codex, claude/);
    assert.match(viPrompt, /Giai đoạn 1/);
    assert.match(viPrompt, /Giai đoạn 2/);
    assert.match(viPrompt, /Giai đoạn 3/);
    assert.match(viPrompt, /Giai đoạn 4/);
    assert.match(viPrompt, /~\/\.codex\*/);
    assert.match(viPrompt, /~\/\.claude\*/);
    assert.match(viPrompt, /~\/\.config\/agent-bridge\/gemini-profiles\/acc\*/);
    assert.match(viPrompt, /~\/\.cline\*/);
    assert.match(viPrompt, /1\).*ChatGPT Plus\/Pro.*Claude Pro\/Max.*Gemini.*deploy\.com/);
    assert.match(viPrompt, /2\).*\(A\).*\(B\).*\(C\)/);
    assert.match(viPrompt, /3\).*\(A\).*\(B\)/);
    assert.match(viPrompt, /--version/);
    assert.match(viPrompt, /Reload Window/);

    const enPrompt = buildAgentPrompt('install_cli', {
      locale: 'en',
      platform: 'darwin',
      ideName: 'Antigravity IDE',
      appVersion: 'v1.2.0',
      existingAccounts: 2,
      missingTools: ['gemini'],
    });
    assert.match(enPrompt, /macOS/);
    assert.match(enPrompt, /Antigravity IDE/);
    assert.match(enPrompt, /Quota Panel v1\.2\.0/);
    assert.equal(enPrompt.includes('vv1.2.0'), false);
    assert.match(enPrompt, /Existing accounts: 2/);
    assert.ok(enPrompt.includes(defaultRepo));
    assert.match(enPrompt, /docs\/specs\/install-agent\.md/);
    assert.match(enPrompt, /Phase 1/);
    assert.match(enPrompt, /Phase 2/);
    assert.match(enPrompt, /Phase 3/);
    assert.match(enPrompt, /Phase 4/);
    assert.match(enPrompt, /~\/\.config\/agent-bridge\/gemini-profiles\/acc\*/);
    assert.match(enPrompt, /1\).*ChatGPT Plus\/Pro.*Claude Pro\/Max.*Gemini.*deploy\.com/);
    assert.match(enPrompt, /2\).*\(A\).*Keep & connect.*\(B\).*incognito.*\(C\)/i);
    assert.match(enPrompt, /3\).*\(A\).*\(B\)/);
    assert.match(enPrompt, /Reload Window/);

    const zeroAcct = buildAgentPrompt('install_cli', { locale: 'en', platform: 'linux', existingAccounts: 0 });
    assert.equal(zeroAcct.includes('Existing accounts'), false);
    assert.match(zeroAcct, /Linux/);

    const scrubbed = buildAgentPrompt('install_cli', {
      locale: 'en',
      platform: 'linux',
      repoUrl: `https://user:${v.apiKey}@github.com/org/repo`,
      ideName: `Antigravity ${v.unixHome}/ide ${v.jwt}`,
      appVersion: `1.2.0-${v.apiKey}`,
      missingTools: [`codex-${v.unixHome}`, `Authorization: Bearer test-cred-install-001`],
      homeDir: v.unixHome,
      extraSecrets: ['test-cred-install-001'],
    });
    for (const forbidden of [v.unixHome, v.apiKey, v.jwt, 'alice', 'test-cred-install-001']) {
      assert.equal(scrubbed.includes(forbidden), false, `install_cli prompt leaked: ${forbidden}`);
    }
  });

  it('throws RangeError for unsupported prompt kind', () => {
    assert.throws(() => buildAgentPrompt('unknown_kind'), RangeError);
  });
});
