import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlatform } from './platform.mjs';

test('Windows uses native AgentBridge and profile paths with spaces', () => {
  const profile = String.raw`C:\Users\Test User`;
  const local = String.raw`D:\Local App Data`;
  const platform = createPlatform({
    platform: 'win32',
    env: { UserProfile: profile, LocalAppData: local },
  });

  assert.equal(platform.agentBridgeRoot(), String.raw`D:\Local App Data\AgentBridge`);
  assert.equal(platform.agentBridgeVersionsDir(), String.raw`D:\Local App Data\AgentBridge\versions`);
  assert.equal(platform.agentBridgeCurrentJson(), String.raw`D:\Local App Data\AgentBridge\current.json`);
  assert.equal(platform.agentBridgeLaunchPy(), String.raw`D:\Local App Data\AgentBridge\launch.py`);
  assert.equal(platform.agentBridgeStateDir(), String.raw`D:\Local App Data\AgentBridge\state`);
  assert.equal(platform.configDir(), String.raw`C:\Users\Test User\.config\agent-bridge`);
  assert.equal(platform.ruleActivePath(),
    String.raw`C:\Users\Test User\.gemini\config\rules\worker-orchestrator.md`);
  assert.equal(platform.ruleDisabledPath(),
    String.raw`C:\Users\Test User\.config\agent-bridge\rule.disabled.md`);
});

test('Windows keeps profile paths available without LOCALAPPDATA', () => {
  const platform = createPlatform({
    platform: 'win32', homeDir: () => String.raw`C:\Users\Fallback`, env: {},
  });

  assert.equal(platform.agentBridgeRoot(), undefined);
  assert.equal(platform.agentBridgeVersionsDir(), undefined);
  assert.equal(platform.agentBridgeCurrentJson(), undefined);
  assert.equal(platform.agentBridgeLaunchPy(), undefined);
  assert.equal(platform.agentBridgeStateDir(), undefined);
  assert.equal(platform.configDir(), String.raw`C:\Users\Fallback\.config\agent-bridge`);
});

test('Windows capabilities use independent readiness and write flags', () => {
  const defaults = {
    canReadQuota: true, canReadBalance: true, canLogin: true, canInstall: true,
    canOrchestrate: false, canWrite: false, canToggleRule: true,
  };
  const options = { platform: 'win32', env: {} };
  assert.deepEqual(createPlatform(options).capabilities(), defaults);
  assert.deepEqual(createPlatform({ ...options, orchestratorReady: true }).capabilities(),
    { ...defaults, canOrchestrate: true });
  assert.deepEqual(createPlatform({ ...options, writable: true }).capabilities(),
    { ...defaults, canWrite: true });
});

test('Linux and macOS preserve capability defaults and home paths', () => {
  for (const platform of ['linux', 'darwin']) {
    const paths = createPlatform({
      platform, homeDir: () => '/home/test', env: { USERPROFILE: 'ignored' },
    });
    assert.deepEqual(paths.capabilities(), {
      canReadQuota: true, canReadBalance: true, canLogin: true, canInstall: true,
      canOrchestrate: true,
    });
    assert.equal(paths.clineDataDir(), '/home/test/.cline/data');
    assert.equal(paths.antigravityDaemonDir(), '/home/test/.gemini/antigravity/daemon');
  }
});
