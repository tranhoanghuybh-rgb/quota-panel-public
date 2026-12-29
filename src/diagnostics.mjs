import { homedir } from 'node:os';
import { redactSecrets } from './providers/errors.mjs';

const REDACTED = '[REDACTED]';
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie)['"]?[ \t]*([:=])[ \t]*(?:'[^'\r\n]*'|"[^"\r\n]*"|[^\r\n]+)/gi;
const CSRF_TOKEN_RE = /\b((?:x-)?[a-z0-9_-]*csrf[a-z0-9_-]*)['"]?[ \t]*([:=])[ \t]*(?:'[^'\r\n]*'|"[^"\r\n]*"|[^\s,;)}\]\[]+)/gi;
const JWT_SHAPE_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_=-]*)?(?![A-Za-z0-9_=-])/g;

const UNIX_HOME_RE = /(^|[\s'"`(\[{,=:;]|file:\/\/)\/home\/[^/\s'"`),;:\]}\\]+/g;
const MAC_HOME_RE = /(^|[\s'"`(\[{,=:;]|file:\/\/)(?<!\b[A-Za-z]:)\/Users\/[^/\s'"`),;:\]}\\]+/g;
const WIN_HOME_RE = /(^|[\s'"`(\[{,=:;]|file:\/\/\/?)[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)(?:[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)?(?=[\\/])|[A-Za-z0-9._-]+)/gi;

function escapeRegex(value) {
  return value.replace(REGEX_META_RE, '\\$&');
}

function replaceExactHomeDir(text, homeDir) {
  if (typeof homeDir !== 'string') return text;
  const trimmed = homeDir.trim().replace(/[\\/]+$/, '');
  if (trimmed.length < 2) return text;
  const variants = [...new Set([
    trimmed,
    trimmed.replace(/\\/g, '/'),
    trimmed.replace(/\//g, '\\'),
    trimmed.replace(/\//g, '\\\\'),
  ])].filter(item => item.length >= 2).sort((a, b) => b.length - a.length);
  const isWinStyle = /^[A-Za-z]:/.test(trimmed);
  let out = text;
  for (const variant of variants) {
    const pattern = new RegExp(escapeRegex(variant), isWinStyle ? 'gi' : 'g');
    out = out.replace(pattern, '~');
  }
  return out;
}

export function scrubPathsAndSecrets(text, { homeDir = homedir(), extraSecrets = [] } = {}) {
  if (text == null) return '';
  let out = redactSecrets(String(text), extraSecrets);
  out = out.replace(COOKIE_HEADER_RE, (_, header, sep) => (
    sep === ':' ? `${header}: ${REDACTED}` : `${header}=${REDACTED}`
  ));
  out = out.replace(CSRF_TOKEN_RE, (_, key, sep) => (
    sep === ':' ? `${key}: ${REDACTED}` : `${key}=${REDACTED}`
  ));
  out = out.replace(JWT_SHAPE_RE, REDACTED);
  out = replaceExactHomeDir(out, homeDir);
  out = out.replace(UNIX_HOME_RE, '$1~');
  out = out.replace(MAC_HOME_RE, '$1~');
  out = out.replace(WIN_HOME_RE, '$1~');
  return redactSecrets(out, extraSecrets);
}

function cleanScalar(value, fallback = 'unknown') {
  if (value == null) return fallback;
  const text = String(value).replace(/[\r\n|]/g, ' ').trim();
  return text ? text.slice(0, 120) : fallback;
}

function summarizeBridge(bridgeStatus) {
  if (typeof bridgeStatus === 'string' && bridgeStatus.trim()) {
    return { summary: cleanScalar(bridgeStatus), ruleState: null };
  }
  if (!bridgeStatus || typeof bridgeStatus !== 'object') {
    return { summary: 'unknown', ruleState: null };
  }
  const parts = [];
  if (typeof bridgeStatus.installed === 'boolean') {
    parts.push(`installed=${bridgeStatus.installed}`);
  }
  if (typeof bridgeStatus.state === 'string' && bridgeStatus.state.trim()) {
    parts.push(`state=${cleanScalar(bridgeStatus.state)}`);
  }
  if (typeof bridgeStatus.reason === 'string' && bridgeStatus.reason.trim()) {
    parts.push(`reason=${cleanScalar(bridgeStatus.reason)}`);
  }
  const ruleState = bridgeStatus.ruleState ?? bridgeStatus.rule?.state ?? null;
  return {
    summary: parts.length > 0 ? parts.join(', ') : 'unknown',
    ruleState: typeof ruleState === 'string' && ruleState.trim() ? cleanScalar(ruleState) : null,
  };
}

function summarizePools(snapshot) {
  const rows = Array.isArray(snapshot?.rows) ? snapshot.rows : [];
  const items = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id.trim()) continue;
    const enabled = row.enabled !== false;
    items.push({
      id: cleanScalar(row.id),
      engine: cleanScalar(row.engine ?? row.pool, 'unknown'),
      provider: cleanScalar(row.provider ?? row.pool, 'unknown'),
      enabled,
      status: cleanScalar(row.status, enabled ? 'ENABLED' : 'DISABLED'),
    });
  }
  return items;
}

export function buildSafeDiagnostics({
  version = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  locale = 'vi',
  bridgeStatus = null,
  snapshot = null,
  aliases = {},
  extraSecrets = [],
  homeDir = homedir(),
} = {}) {
  const bridge = summarizeBridge(bridgeStatus);
  const ruleState = bridge.ruleState ?? cleanScalar(snapshot?.ruleState, 'unknown');
  const pools = summarizePools(snapshot);
  const aliasCount = aliases && typeof aliases === 'object' ? Object.keys(aliases).length : 0;

  const lines = [
    '## Quota Panel Safe Diagnostics',
    `- Version: ${cleanScalar(version)}`,
    `- OS / Arch: ${cleanScalar(platform)} / ${cleanScalar(arch)}`,
    `- Node: ${cleanScalar(nodeVersion)}`,
    `- Locale: ${cleanScalar(locale)}`,
    `- Bridge: ${bridge.summary}`,
    `- Rule State: ${ruleState}`,
    `- Pools (${pools.length}, custom aliases: ${aliasCount}):`,
  ];

  if (pools.length === 0) {
    lines.push('  - (none)');
  } else {
    lines.push('| id | engine | provider | enabled | status |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const pool of pools) {
      lines.push(`| ${pool.id} | ${pool.engine} | ${pool.provider} | ${pool.enabled} | ${pool.status} |`);
    }
  }

  return scrubPathsAndSecrets(lines.join('\n'), { homeDir, extraSecrets });
}
