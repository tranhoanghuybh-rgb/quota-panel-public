import { getProviderPreset } from './catalog.mjs';

const BLOCKED_HOSTS = new Set(['localhost', 'local', 'internal', 'localhost.localdomain']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.localhost.localdomain'];
const NUMERIC_LABEL_RE = /^(?:0x[0-9a-f]*|[0-9]+)$/;
const CANONICAL_OCTET_RE = /^(?:0|[1-9][0-9]*)$/;
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_PORT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$))/;
const ENDPOINT_SUFFIX_RE = /(?:\/chat\/completions|\/messages|\/models)$/i;
const C1_OR_CF_RE = /[\x80-\x9f]|\p{Cf}/u;
const BAD_HOST_CHARS_RE = /[\s\x00-\x1f\x7f-\x9f]|\p{Cf}/u;
const BAD_URL_CHARS_RE = /[\s\x00-\x1f\x7f-\x9f\\]|\p{Cf}/u;
const BAD_PATH_CHARS_RE = /[\x00-\x20\x7f-\x9f\\?#]|\p{Cf}/u;
const PRIVATE_IPV4_RANGES = [
  [0, 0, 0, 0, 8], [10, 0, 0, 0, 8], [100, 64, 0, 0, 10], [127, 0, 0, 0, 8],
  [169, 254, 0, 0, 16], [172, 16, 0, 0, 12], [192, 0, 0, 0, 24],
  [192, 88, 99, 0, 24], [192, 168, 0, 0, 16], [198, 18, 0, 0, 15], [224, 0, 0, 0, 3],
].map(([a, b, c, d, bits]) => [
  (((a << 24) | (b << 16) | (c << 8) | d) >>> 0),
  (0xffffffff << (32 - bits)) >>> 0,
]);
const fail = errorCode => ({ ok: false, errorCode });

function parseCanonicalIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(p => !CANONICAL_OCTET_RE.test(p))) return null;
  const octets = parts.map(Number);
  return octets.every(v => v <= 255) ? octets : null;
}

function isPrivateIpv4([a, b, c, d]) {
  const ip = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
  return PRIVATE_IPV4_RANGES.some(([net, mask]) => ((ip & mask) >>> 0) === net);
}

function parseIpv6Side(side, allowIpv4Tail) {
  if (!side) return [];
  const parts = side.split(':');
  const groups = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (allowIpv4Tail && i === parts.length - 1 && part.includes('.')) {
      const v4 = parseCanonicalIpv4(part);
      if (!v4) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
    } else if (IPV6_GROUP_RE.test(part)) groups.push(Number.parseInt(part, 16));
    else return null;
  }
  return groups;
}

function parseIpv6Groups(addr) {
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6Side(halves[0], true);
    return groups?.length === 8 ? groups : null;
  }
  const left = parseIpv6Side(halves[0], false);
  const right = parseIpv6Side(halves[1], true);
  const missing = left && right ? 8 - left.length - right.length : 0;
  return missing >= 1 ? [...left, ...new Array(missing).fill(0), ...right] : null;
}

function isBlockedIpv6([g0, g1, g2, g3]) {
  if ((g0 & 0xff00) === 0 || g0 === 0x2002) return true;
  if (g0 === 0x2001 && g1 === 0) return true;
  if (g0 === 0x0100 && (g1 | g2 | g3) === 0) return true;
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xff80) === 0xfe80 || (g0 & 0xff00) === 0xff00;
}

function isBlockedDomainOrIpv4(rawHost) {
  const host = rawHost.replace(/\.+$/, '');
  if (!host || BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some(s => host.endsWith(s))) return true;
  if (!host.split('.').every(label => NUMERIC_LABEL_RE.test(label))) return false;
  const octets = parseCanonicalIpv4(host);
  return !octets || isPrivateIpv4(octets);
}

const hasInvalidHostSyntax = hostname =>
  typeof hostname !== 'string' || hostname.includes('%') || C1_OR_CF_RE.test(hostname);

export function isPrivateOrLocalHost(hostname) {
  if (hasInvalidHostSyntax(hostname)) return true;
  let host = hostname.trim();
  if (!host || BAD_HOST_CHARS_RE.test(host)) return true;
  const bracketed = host.startsWith('[') && host.endsWith(']');
  if (bracketed) host = host.slice(1, -1);
  if (host.includes('[') || host.includes(']')) return true;
  host = host.toLowerCase();
  if (host.includes(':')) {
    const groups = parseIpv6Groups(host);
    return !groups || isBlockedIpv6(groups);
  }
  return bracketed || isBlockedDomainOrIpv4(host);
}

function normalizeScheme(trimmed) {
  const sepIdx = trimmed.indexOf('://');
  if (sepIdx !== -1) {
    const scheme = trimmed.slice(0, sepIdx).toLowerCase();
    if (scheme === 'http') return fail('INSECURE_HTTP');
    return scheme === 'https' ? { ok: true, candidate: `https://${trimmed.slice(sepIdx + 3)}` } : fail('INVALID_URL');
  }
  if (/^http:/i.test(trimmed)) return fail('INSECURE_HTTP');
  if (/^[/:.@]/.test(trimmed) || NON_PORT_SCHEME_RE.test(trimmed)) return fail('INVALID_URL');
  return { ok: true, candidate: `https://${trimmed}` };
}

const isValidPort = rawPort => /^\d+$/.test(rawPort) && Number(rawPort) >= 1 && Number(rawPort) <= 65535;

function splitBracketedAuthority(authority) {
  const closeIdx = authority.indexOf(']');
  if (closeIdx === -1) return null;
  const rawHost = authority.slice(0, closeIdx + 1);
  const tail = authority.slice(closeIdx + 1);
  if (!rawHost.includes(':')) return null;
  if (!tail) return { rawHost, rawPort: '' };
  return tail.startsWith(':') && isValidPort(tail.slice(1)) ? { rawHost, rawPort: tail.slice(1) } : null;
}

function splitAuthority(authority) {
  if (!authority || authority.includes('@')) return null;
  if (authority.startsWith('[')) return splitBracketedAuthority(authority);
  if (authority.includes('[') || authority.includes(']')) return null;
  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) return { rawHost: authority, rawPort: '' };
  if (authority.indexOf(':', colonIdx + 1) !== -1) return null;
  const [rawHost, rawPort] = [authority.slice(0, colonIdx), authority.slice(colonIdx + 1)];
  return rawHost && isValidPort(rawPort) ? { rawHost, rawPort } : null;
}

function isValidHostname(hostname) {
  if (!hostname || hostname.length > 253) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
  const labels = hostname.toLowerCase().split('.');
  return labels.length >= 2 && labels.every(label => DNS_LABEL_RE.test(label));
}

function isUnsafeSinglePath(pathStr) {
  const isDot = seg => seg === '.' || seg === '..';
  let cur = pathStr;
  for (let i = 0; i < 4; i += 1) {
    if (cur.split('/').some(isDot)) return true;
    let next;
    try { next = decodeURIComponent(cur); } catch { return true; }
    if (BAD_PATH_CHARS_RE.test(next) || next.split('/').some(isDot)) return true;
    if (next === cur) return false;
    cur = next;
  }
  return true;
}

const hasUnsafePath = (a, b) => Boolean((a && isUnsafeSinglePath(a)) || (b && isUnsafeSinglePath(b)));

function parseAndVerifyUrl(candidate, rawPath) {
  let parsed;
  try { parsed = new URL(candidate); } catch { return fail('INVALID_URL'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) return fail('INVALID_URL');
  if (isPrivateOrLocalHost(parsed.hostname)) return fail('LOCAL_HOST_BLOCKED');
  if (!isValidHostname(parsed.hostname) || hasUnsafePath(rawPath, parsed.pathname)) return fail('INVALID_URL');
  return { ok: true, parsed };
}

function buildNormalizedResult(parsed, providerId) {
  let pathname = parsed.pathname.replace(/\/+$/, '').replace(ENDPOINT_SUFFIX_RE, '').replace(/\/+$/, '');
  if (!pathname && !getProviderPreset(providerId)?.preservePath) pathname = '/v1';
  const isAnthropic = (typeof providerId === 'string' && providerId.trim().toLowerCase() === 'anthropic') ||
    parsed.hostname.toLowerCase() === 'api.anthropic.com';
  const protocol = isAnthropic ? 'anthropic' : 'openai';
  const baseUrl = `${parsed.origin}${pathname}`;
  if (baseUrl.length > 2048) return fail('INVALID_URL');
  const chatUrl = protocol === 'anthropic' ? `${baseUrl}/messages` : `${baseUrl}/chat/completions`;
  return { ok: true, baseUrl, origin: parsed.origin, protocol, modelsUrl: `${baseUrl}/models`, chatUrl };
}

const hasInvalidRawUrl = (raw, trimmed) =>
  trimmed.length > 2048 || BAD_URL_CHARS_RE.test(trimmed) || C1_OR_CF_RE.test(raw);

export function normalizeApiBaseUrl(raw, options = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return fail('EMPTY_URL');
  const trimmed = raw.trim();
  if (hasInvalidRawUrl(raw, trimmed)) return fail('INVALID_URL');
  const schemed = normalizeScheme(trimmed);
  if (!schemed.ok) return schemed;
  const { candidate } = schemed;
  if (/[?#]/.test(candidate)) return fail('INVALID_URL');
  const rest = candidate.slice(8);
  const slashIdx = rest.indexOf('/');
  const [authority, rawPath] = slashIdx === -1 ? [rest, ''] : [rest.slice(0, slashIdx), rest.slice(slashIdx)];
  const parts = splitAuthority(authority);
  if (!parts) return fail('INVALID_URL');
  if (isPrivateOrLocalHost(parts.rawHost)) return fail('LOCAL_HOST_BLOCKED');
  const verified = parseAndVerifyUrl(candidate, rawPath);
  return verified.ok ? buildNormalizedResult(verified.parsed, options?.providerId) : verified;
}
