import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WINDOWS_ALLOWLIST = Object.freeze([
  'SKILL.md', 'anthropic_adapter.py', 'api_bridge.py', 'bridge_budget.py', 'bridge_events.py', 'bridge_pools.py',
  'bridge_slots.py', 'bridge_state.py', 'claude_bridge.py', 'cline_bridge.py', 'cline_profiles.py',
  'codex_bridge.py', 'credentials.py', 'discovery.py', 'gemini_bridge.py', 'launch.py', 'lease.py', 'locks.py',
  'native_profiles.py', 'orch.py', 'paths.py', 'process.py', 'receipt.py', 'registry.py', 'repo_map.py',
  'routing.py', 'rpc.py', 'rule.py', 'setup.py', 'skill_deploy.py', 'sync.py', 'winfs.py',
  'worker-orchestrator.md', 'worker_bridge.py',
]);

export const LEGACY_WINDOWS_ALLOWLIST_V103 = Object.freeze([
  'api_bridge.py', 'bridge_pools.py', 'bridge_slots.py', 'bridge_state.py', 'cline_bridge.py', 'codex_bridge.py',
  'credentials.py', 'discovery.py', 'launch.py', 'lease.py', 'locks.py', 'paths.py', 'process.py', 'receipt.py',
  'registry.py', 'routing.py', 'rpc.py', 'rule.py', 'setup.py', 'sync.py', 'winfs.py', 'worker-orchestrator.md',
  'worker_bridge.py',
]);

const arches = new Set(['x64', 'arm64']);
const allowed = new Set(WINDOWS_ALLOWLIST);
const legacyAllowed = new Set(LEGACY_WINDOWS_ALLOWLIST_V103);
const hashPattern = /^[a-f0-9]{64}$/;

export function validateRelPath(rel) {
  return typeof rel === 'string' && rel.split('/').every(part =>
    part.length > 0 &&
    !/[\\:<>"|?*\x00-\x1f]/u.test(part) &&
    !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(part),
  );
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key]),
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

function readRegularFile(path) {
  const entry = lstatSync(path);
  if (!entry.isFile()) throw new Error('Expected a regular file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error('File changed while opening');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function checkRoot(srcDir) {
  if (!lstatSync(srcDir).isDirectory()) throw new Error('Expected a payload directory');
}

function readEntry(srcDir, path) {
  const bytes = readRegularFile(join(srcDir, path));
  return { path, size: bytes.length, sha256: sha256(bytes) };
}

export function buildWindowsManifest(srcDir, { version, arch = 'x64', protocolVersion = 1 }) {
  if (typeof version !== 'string' || !version || !arches.has(arch) || protocolVersion !== 1) {
    throw new Error('Invalid Windows manifest metadata');
  }
  checkRoot(srcDir);
  const files = WINDOWS_ALLOWLIST.map(path => readEntry(srcDir, path));
  const manifest = { schema: 1, protocol: protocolVersion, version, arch, runtime: null, files };
  return { ...manifest, digest: sha256(canonicalJson(manifest)) };
}

function isValidMeta({ schema, protocol, version, runtime, entries }, extra) {
  return schema === 1 && protocol === 1 && typeof version === 'string' && version.length > 0 &&
    runtime === null && !Object.keys(extra).length && Array.isArray(entries);
}

function parseManifestHeader(manifest, expectedArch, errors) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    errors.push('Invalid manifest');
    return null;
  }
  const { schema, protocol, version, arch, runtime, files: entries, digest: declaredDigest, ...extra } = manifest;
  if (!isValidMeta({ schema, protocol, version, runtime, entries }, extra)) {
    errors.push('Invalid manifest metadata');
    return null;
  }
  if (!arches.has(arch) || (expectedArch !== undefined && arch !== expectedArch)) {
    errors.push('Unexpected manifest architecture');
  }
  return { schema, protocol, version, arch, runtime, entries, declaredDigest };
}

function indexManifestEntries(entries, allowedSet, errors) {
  const declared = new Map();
  let previousPath = '';
  for (const entry of entries) {
    if (!entry || !validateRelPath(entry.path)) {
      errors.push('Invalid manifest path');
      continue;
    }
    const { path, size, sha256: hash, ...extraFields } = entry;
    if (!allowedSet.has(path) || declared.has(path) || path <= previousPath) {
      errors.push(`Unexpected, duplicate or unsorted manifest path: ${path}`);
      continue;
    }
    previousPath = path;
    if (!Number.isSafeInteger(size) || size < 0 || typeof hash !== 'string' ||
        !hashPattern.test(hash) || Object.keys(extraFields).length) {
      errors.push(`Invalid manifest file metadata: ${path}`);
      continue;
    }
    declared.set(path, entry);
  }
  return declared;
}

function verifyDiskManifest(srcDir, names, manifest, expectedDigest, errors) {
  if (!names.has('manifest.json')) {
    if (expectedDigest !== undefined) errors.push('Missing manifest.json');
    return;
  }
  const bytes = readRegularFile(join(srcDir, 'manifest.json'));
  if (expectedDigest !== undefined && sha256(bytes) !== expectedDigest) errors.push('On-disk manifest digest mismatch');
  if (!isDeepStrictEqual(JSON.parse(bytes), manifest)) errors.push('On-disk manifest content mismatch');
}

function verifyPayloadFiles(srcDir, allowlist, declared, names, files, errors) {
  for (const path of allowlist) {
    const entry = declared.get(path);
    if (!entry) errors.push(`Missing manifest entry: ${path}`);
    if (!names.has(path)) {
      errors.push(`Missing payload file: ${path}`);
      continue;
    }
    try {
      const actual = readEntry(srcDir, path);
      files.push(actual);
      if (entry && (entry.size !== actual.size || entry.sha256 !== actual.sha256)) {
        errors.push(`Payload size or SHA-256 mismatch: ${path}`);
      }
    } catch {
      errors.push(`Cannot read regular payload file: ${path}`);
    }
  }
}

function verifyPayloadDir(srcDir, manifest, { allowlist, allowedSet, declared, expectedDigest }, files, errors) {
  try {
    checkRoot(srcDir);
    const names = new Set(readdirSync(srcDir));
    for (const name of names) {
      if (!validateRelPath(name) || (!allowedSet.has(name) && name !== 'manifest.json')) {
        errors.push(`Unexpected payload path: ${JSON.stringify(name)}`);
      }
    }
    verifyDiskManifest(srcDir, names, manifest, expectedDigest, errors);
    verifyPayloadFiles(srcDir, allowlist, declared, names, files, errors);
  } catch {
    errors.push('Cannot read payload directory or manifest.json');
  }
}

export function verifyWindowsManifest(srcDir, manifest, { expectedDigest, expectedArch, allowLegacy = false } = {}) {
  const errors = [];
  const files = [];
  let digest = null;
  const header = parseManifestHeader(manifest, expectedArch, errors);
  if (!header) return { ok: false, errors, digest, files };

  const useLegacy = allowLegacy === true &&
    header.entries.length === LEGACY_WINDOWS_ALLOWLIST_V103.length &&
    header.entries.every(entry => entry && legacyAllowed.has(entry.path));
  const allowlist = useLegacy ? LEGACY_WINDOWS_ALLOWLIST_V103 : WINDOWS_ALLOWLIST;
  const allowedSet = useLegacy ? legacyAllowed : allowed;
  const declared = indexManifestEntries(header.entries, allowedSet, errors);

  if (arches.has(header.arch) && declared.size === header.entries.length) {
    const { schema, protocol, version, arch, runtime, entries: manifestFiles } = header;
    digest = sha256(canonicalJson({ schema, protocol, version, arch, runtime, files: manifestFiles }));
    if (header.declaredDigest !== undefined && header.declaredDigest !== digest) errors.push('Manifest digest mismatch');
  }
  verifyPayloadDir(srcDir, manifest, { allowlist, allowedSet, declared, expectedDigest }, files, errors);
  return { ok: errors.length === 0, errors, digest, files };
}
