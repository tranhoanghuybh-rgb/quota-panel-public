import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAYLOAD_MAP_REL = 'docs/specs/payload-map.json';

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k =>
      `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',') + '}';
  }
  return JSON.stringify(value);
}

function readManifestJson(rootDir, manifestRel, errors) {
  const fullPath = resolve(rootDir, manifestRel);
  if (!existsSync(fullPath)) {
    errors.push(`Missing manifest JSON: ${manifestRel}`);
    return null;
  }
  try {
    const data = JSON.parse(readFileSync(fullPath, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      errors.push(`Manifest ${manifestRel} must be a JSON object`);
      return null;
    }
    return { fullPath, data };
  } catch (err) {
    errors.push(`Invalid manifest JSON ${manifestRel}: ${err.message}`);
    return null;
  }
}

function verifyPair(rootDir, pair, errors) {
  if (!pair || typeof pair.source !== 'string' || typeof pair.target !== 'string') {
    errors.push('Invalid payload-map pair entry: missing source/target');
    return;
  }
  const srcPath = resolve(rootDir, pair.source);
  const dstPath = resolve(rootDir, pair.target);
  if (!existsSync(srcPath)) {
    errors.push(`Missing sync source file: ${pair.source}`);
    return;
  }
  if (!existsSync(dstPath)) {
    errors.push(`Missing sync target file: ${pair.target}`);
    return;
  }
  if (Buffer.compare(readFileSync(srcPath), readFileSync(dstPath)) !== 0) {
    errors.push(`Sync drift detected: ${pair.source} differs from ${pair.target}`);
  }
}

function verifyFileHash(filePath, displayRel, expectedHash, expectedSize, manifestRel, errors) {
  if (!existsSync(filePath)) {
    errors.push(`Manifest ${manifestRel}: missing tracked file ${displayRel}`);
    return;
  }
  const buf = readFileSync(filePath);
  if (typeof expectedHash !== 'string' || sha256Buf(buf) !== expectedHash.toLowerCase()) {
    errors.push(`Manifest ${manifestRel}: SHA-256 mismatch for ${displayRel}`);
  }
  if (typeof expectedSize === 'number' && buf.length !== expectedSize) {
    errors.push(`Manifest ${manifestRel}: size mismatch for ${displayRel} (expected ${expectedSize}, got ${buf.length})`);
  }
}

function verifyManifestBody(rootDir, manifestRel, data, entry, baseDir, errors) {
  if (Array.isArray(data.files)) {
    for (const item of data.files) {
      if (!item || typeof item.path !== 'string') {
        errors.push(`Manifest ${manifestRel}: invalid file entry`);
        continue;
      }
      verifyFileHash(resolve(baseDir, item.path), item.path, item.sha256, item.size, manifestRel, errors);
    }
    if (typeof data.digest === 'string' && data.schema === 1) {
      const { digest, ...rest } = data;
      if (sha256Buf(Buffer.from(canonicalJson(rest), 'utf8')) !== digest.toLowerCase()) {
        errors.push(`Manifest ${manifestRel}: digest mismatch`);
      }
    }
    return;
  }
  if (data.files && typeof data.files === 'object') {
    for (const [rel, hash] of Object.entries(data.files)) {
      verifyFileHash(resolve(baseDir, rel), rel, hash, undefined, manifestRel, errors);
    }
    return;
  }
  if (typeof data.sha256 === 'string') {
    const customTarget = typeof entry === 'object' ? (entry.target || entry.file) : null;
    const targetRel = customTarget || 'install.sh';
    const targetPath = customTarget ? resolve(rootDir, targetRel) : resolve(baseDir, targetRel);
    verifyFileHash(targetPath, targetRel, data.sha256, undefined, manifestRel, errors);
    return;
  }
  errors.push(`Manifest ${manifestRel}: unrecognized schema (no "files" or "sha256")`);
}

function verifyManifestEntry(rootDir, entry, errors) {
  const manifestRel = typeof entry === 'string' ? entry : (entry?.path || entry?.manifest);
  if (typeof manifestRel !== 'string' || !manifestRel) {
    errors.push('Invalid manifest entry in payload-map.json');
    return;
  }
  const loaded = readManifestJson(rootDir, manifestRel, errors);
  if (!loaded) return;
  const customDir = typeof entry === 'object' ? (entry.baseDir || entry.dir) : null;
  const baseDir = customDir ? resolve(rootDir, customDir) : dirname(loaded.fullPath);
  verifyManifestBody(rootDir, manifestRel, loaded.data, entry, baseDir, errors);
}

function verifyGeneratedEntry(rootDir, item, errors) {
  if (!item || typeof item.source !== 'string' || typeof item.target !== 'string') {
    errors.push('Invalid payload-map generated entry: missing source/target');
    return;
  }
  const srcPath = resolve(rootDir, item.source);
  const dstPath = resolve(rootDir, item.target);
  if (!existsSync(srcPath)) errors.push(`Missing generated source file: ${item.source}`);
  if (!existsSync(dstPath)) {
    errors.push(`Missing generated target file: ${item.target}`);
    return;
  }
  if (typeof item.manifest !== 'string' || !item.manifest.trim()) {
    errors.push(`Generated entry ${item.target}: missing "manifest" reference`);
    return;
  }
  const loaded = readManifestJson(rootDir, item.manifest, errors);
  if (!loaded) return;
  const { data, fullPath } = loaded;
  const baseDir = dirname(fullPath);
  if (typeof data.sha256 === 'string') {
    verifyFileHash(dstPath, item.target, data.sha256, undefined, item.manifest, errors);
  } else if (Array.isArray(data.files)) {
    const f = data.files.find(x => typeof x?.path === 'string' && samePath(resolve(baseDir, x.path), dstPath));
    if (!f) errors.push(`Manifest ${item.manifest}: generated target ${item.target} not listed`);
    else verifyFileHash(dstPath, item.target, f.sha256, f.size, item.manifest, errors);
  } else if (data.files && typeof data.files === 'object') {
    const hit = Object.entries(data.files).find(([rel]) => samePath(resolve(baseDir, rel), dstPath));
    if (!hit) errors.push(`Manifest ${item.manifest}: generated target ${item.target} not listed`);
    else verifyFileHash(dstPath, item.target, hit[1], undefined, item.manifest, errors);
  } else {
    errors.push(`Manifest ${item.manifest}: unrecognized schema for generated target ${item.target}`);
  }
}

export function checkSync(rootDir = process.cwd()) {
  const mapPath = resolve(rootDir, PAYLOAD_MAP_REL);
  if (!existsSync(mapPath)) {
    return { ok: false, errors: [`Missing payload sync map: ${PAYLOAD_MAP_REL}`], pairs: 0, generated: 0, manifests: 0 };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(mapPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`Failed to parse ${PAYLOAD_MAP_REL}: ${err.message}`], pairs: 0, generated: 0, manifests: 0 };
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.pairs)) {
    return { ok: false, errors: [`Invalid ${PAYLOAD_MAP_REL}: expected "pairs" array`], pairs: 0, generated: 0, manifests: 0 };
  }
  const errors = [];
  for (const pair of data.pairs) verifyPair(rootDir, pair, errors);
  const generated = Array.isArray(data.generated) ? data.generated : [];
  for (const item of generated) verifyGeneratedEntry(rootDir, item, errors);
  const manifests = Array.isArray(data.manifests) ? data.manifests : [];
  for (const m of manifests) verifyManifestEntry(rootDir, m, errors);
  return { ok: errors.length === 0, errors, pairs: data.pairs.length, generated: generated.length, manifests: manifests.length };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const result = checkSync(process.cwd());
  if (!result.ok) {
    console.error('[check-sync] FAILED:');
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log(`[check-sync] OK (${result.pairs} pair(s), ${result.generated} generated, ${result.manifests} manifest(s) verified)`);
}
