import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { resolveNativeCliLaunch } from './native-cli-launch.mjs';
import { generatePoolId } from './providers/catalog.mjs';

function findOnPath(name, env, isWin) {
  const pathKey = Object.keys(env || {}).find(k => k.toUpperCase() === 'PATH');
  const dirs = String(pathKey ? env[pathKey] : '').split(isWin ? ';' : ':').map(d => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const joinPath = isWin ? win32.join : posix.join;
  for (const dir of dirs) {
    for (const file of isWin ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]) {
      const full = joinPath(dir, file);
      try { if (!isWin) accessSync(full, fsConstants.X_OK); if (statSync(full).isFile()) return full; } catch {}
    }
  }
  return null;
}

export function detectMissingCliTools(ctx) {
  const missing = [];
  try {
    const env = ctx.platform?.safeEnv?.() ?? process.env;
    const home = ctx.paths?.home ?? homedir();
    const codex = ctx.platform?.resolveCodexBinary?.();
    const codexCmd = typeof codex === 'string' ? codex : codex?.command;
    if (!(codexCmd && (ctx.isWindows || posix.isAbsolute(codexCmd)))) missing.push('codex');
    for (const tool of ['claude', 'gemini']) {
      const cmd = ctx.isWindows ? tool : (env?.[`${tool.toUpperCase()}_BIN_OVERRIDE`] || findOnPath(tool, env, false) || tool);
      if (!resolveNativeCliLaunch({ provider: tool, command: cmd, args: [], home, isWin: ctx.isWindows, env })) missing.push(tool);
    }
    const winNpm = ctx.isWindows ? `${env?.APPDATA ?? ''}\\npm;${home}\\AppData\\Roaming\\npm` : '';
    if (!findOnPath('cline', env, ctx.isWindows) && !(winNpm && findOnPath('cline', { PATH: winNpm }, true))) missing.push('cline');
  } catch {}
  return missing;
}

export function hasValidQuota(account) {
  return Array.isArray(account?.quota)
    && account.quota.some(w => Number.isFinite(w?.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100);
}

export function isHealthyWindowsCodex(account, row = null) {
  if (!account || account.status !== null) return false;
  const eng = String(account.engine ?? row?.engine ?? '').toLowerCase();
  const pool = String(account.pool ?? row?.pool ?? '').toLowerCase();
  return (eng === 'codex' || pool === 'codex' || /^codex[1-9]\d*$/.test(eng)) && hasValidQuota(account);
}

export function buildPoolSchema(raw, norm, create, existingIds, prevRow = null) {
  const provider = typeof raw?.provider === 'string' && raw.provider.trim() ? raw.provider.trim().toLowerCase() : 'custom';
  const rawId = typeof raw?.id === 'string' ? raw.id.trim() : '';
  const id = (!create && rawId) || rawId || generatePoolId(provider, existingIds);
  const p = Number(raw?.max_parallel ?? raw?.maxParallel ?? 4);
  const enabled = typeof raw?.enabled === 'boolean'
    ? raw.enabled
    : (!create && prevRow?.enabled === false ? false : true);
  return {
    version: 1, id, name: String(raw?.name ?? id).trim() || id, engine: 'openai-compatible', provider,
    model: typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    base_url: norm.baseUrl, key_env: null,
    max_parallel: Number.isInteger(p) && p >= 1 && p <= 64 ? p : 4, enabled,
  };
}

export function pingNativeRow(row, accounts, t) {
  const target = String(row.id || '').toLowerCase();
  const hit = (accounts || []).find(a => String(a?.id ?? a?.engine ?? '').toLowerCase() === target);
  if (!hit) {
    return {
      ok: false, latencyMs: 1, status: 'error', errorCode: 'AUTH',
      message: typeof t === 'function' ? t('accounts.statusNeedsLogin') : 'Not connected',
    };
  }
  const st = isHealthyWindowsCodex(hit, row) ? 'READY' : String(hit.status || '').toUpperCase();
  if (st === 'READY' || st === 'BUSY') return { ok: true, latencyMs: 1, status: 'ok', message: 'PONG' };
  if (st === 'COOLDOWN') {
    return {
      ok: false, latencyMs: 1, status: 'resting', errorCode: 'RATE_LIMIT',
      message: typeof t === 'function' ? t('error.429') : 'Resting',
    };
  }
  const fallback = st === 'LOGIN_REQUIRED' || st === 'UNAUTHORIZED'
    ? (typeof t === 'function' ? t('accounts.statusNeedsLogin') : 'Sign-in needed')
    : (typeof t === 'function' ? t('accounts.statusError') : (st || 'Unavailable'));
  return { ok: false, latencyMs: 1, status: 'error', errorCode: 'AUTH', message: fallback };
}

export function resolveHostPaths(platform, extensionPath) {
  const isWin = Boolean(platform?.isWindows);
  const home = typeof platform?.homeDir === 'function' ? platform.homeDir() : homedir();
  const cfgDir = typeof platform?.configDir === 'function' ? platform.configDir() : join(home, '.config', 'agent-bridge');
  const activeRule = typeof platform?.ruleActivePath === 'function'
    ? platform.ruleActivePath()
    : join(home, '.gemini', 'config', 'rules', 'worker-orchestrator.md');
  const disabledRule = typeof platform?.ruleDisabledPath === 'function'
    ? platform.ruleDisabledPath()
    : join(cfgDir, 'rule.disabled.md');
  const res = join(extensionPath, 'resources', 'worker-orchestrator');
  const winStateDir = isWin && typeof platform?.agentBridgeStateDir === 'function' ? platform.agentBridgeStateDir() : null;
  const joinPath = platform?.pathApi?.join ?? join;
  return {
    home, cfgDir, activeRule, disabledRule,
    aliasesFile: join(cfgDir, 'aliases.json'),
    aliasesLock: join(cfgDir, '.aliases.lock'),
    ruleReceipt: join(cfgDir, 'rule-receipt.json'),
    ruleLock: winStateDir ? joinPath(winStateDir, 'locks', 'rule.lock') : join(cfgDir, '.rule.lock'),
    skillTarget: join(home, '.gemini', 'config', 'skills', 'worker-orchestrator-playbook', 'SKILL.md'),
    skillReceipt: join(cfgDir, 'skill-receipt.json'),
    skillLock: join(cfgDir, '.skill.lock'),
    legacySkillDir: join(home, '.gemini', 'config', 'skills', 'worker-orchestrator'),
    bundledRule: join(res, isWin ? 'windows' : 'rule', 'worker-orchestrator.md'),
    bundledSkill: join(res, isWin ? 'windows' : join('skill', 'worker-orchestrator-playbook'), 'SKILL.md'),
  };
}
