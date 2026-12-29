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

  it('throws RangeError for unsupported prompt kind', () => {
    assert.throws(() => buildAgentPrompt('unknown_kind'), RangeError);
  });
});
