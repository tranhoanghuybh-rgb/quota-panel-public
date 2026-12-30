import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAYLOAD_MAP_REL = 'docs/specs/payload-map.json';
const STRICT_TARGET_DIRS = [
  'resources/worker-orchestrator/windows',
  'resources/worker-orchestrator/bin',
];

const INSTALL_SH_REMOVALS = [
  /^receipt_root=.*\n/m,
  /^global=1\n/m,
  /^status_home=''\n/m,
  /\n      if \[\[ -n \$status_home \]\]; then rm -rf -- "\$status_home"; fi/,
  /^sha256_file\(\) \{\n[\s\S]*?^ensure_private_dir\(\) \{\n[\s\S]*?^\}\n\n/m,
  / receipt="\$receipt_root\/\$2"/,
  /^  check_path "\$receipt"\n/m,
  /^      if \(\( ! dry_run \)\) && declare -F write_receipt >\/dev\/null && \[\[ -f \$receipt \]\] && ! is_unmodified_managed "\$source" "\$receipt"; then write_receipt "\$source" "\$receipt"; fi\n/m,
  /^      if \(\( ! dry_run \)\) && \[\[ ! -f \$receipt \]\]; then write_receipt "\$source" "\$receipt"; fi\n/m,
  / && ! is_unmodified_managed "\$destination" "\$receipt"/,
  /^    write_receipt "\$source" "\$receipt"\n/m,
  /^ensure_private_dir "\$prefix\/\.local\/state\/agent-bridge"\nensure_private_dir "\$prefix\/\.config\/agent-bridge"\n\n/m,
  /^retire_legacy_skill\(\) \{\n[\s\S]*?^\}\n\n/m,
  /^if \(\( global \)\); then\n[\s\S]*?^fi\n/m,
  /\n# --status creates runtime directories and takes the scheduler lock\.\n[\s\S]*$/,
];

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeKey(filePath) {
  const abs = resolve(filePath);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function samePath(a, b) {
  return normalizeKey(a) === normalizeKey(b);
}

function transformEmbeddedInstallSh(sourceText) {
  let script = sourceText;
  for (const pattern of INSTALL_SH_REMOVALS) {
    if (!pattern.test(script)) {
      return { ok: false, error: `pattern mismatch: ${pattern}` };
    }
    script = script.replace(pattern, '');
  }
  script = script.replace('--no-global) global=0 ;;', '--no-global) ;;');
  return { ok: true, content: script };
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

function verifyPair(rootDir, pair, expectedTargets, errors) {
  if (!pair || typeof pair.source !== 'string' || typeof pair.target !== 'string') {
    errors.push('Invalid payload-map pair entry: missing source/target');
    return;
  }
  const srcPath = resolve(rootDir, pair.source);
  const dstPath = resolve(rootDir, pair.target);
  expectedTargets.add(normalizeKey(dstPath));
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

function verifyManifestBody(rootDir, manifestRel, data, entry, baseDir, expectedTargets, errors) {
  if (Array.isArray(data.files)) {
    for (const item of data.files) {
      if (!item || typeof item.path !== 'string') {
        errors.push(`Manifest ${manifestRel}: invalid file entry`);
        continue;
      }
      const targetPath = resolve(baseDir, item.path);
      expectedTargets.add(normalizeKey(targetPath));
      verifyFileHash(targetPath, item.path, item.sha256, item.size, manifestRel, errors);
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
      const targetPath = resolve(baseDir, rel);
      expectedTargets.add(normalizeKey(targetPath));
      verifyFileHash(targetPath, rel, hash, undefined, manifestRel, errors);
    }
    return;
  }
  if (typeof data.sha256 === 'string') {
    const customTarget = typeof entry === 'object' ? (entry.target || entry.file) : null;
    const targetRel = customTarget || 'install.sh';
    const targetPath = customTarget ? resolve(rootDir, targetRel) : resolve(baseDir, targetRel);
    expectedTargets.add(normalizeKey(targetPath));
    verifyFileHash(targetPath, targetRel, data.sha256, undefined, manifestRel, errors);
    return;
  }
  errors.push(`Manifest ${manifestRel}: unrecognized schema (no "files" or "sha256")`);
}

function verifyManifestEntry(rootDir, entry, expectedTargets, errors) {
  const manifestRel = typeof entry === 'string' ? entry : (entry?.path || entry?.manifest);
  if (typeof manifestRel !== 'string' || !manifestRel) {
    errors.push('Invalid manifest entry in payload-map.json');
    return;
  }
  expectedTargets.add(normalizeKey(resolve(rootDir, manifestRel)));
  const loaded = readManifestJson(rootDir, manifestRel, errors);
  if (!loaded) return;
  const customDir = typeof entry === 'object' ? (entry.baseDir || entry.dir) : null;
  const baseDir = customDir ? resolve(rootDir, customDir) : dirname(loaded.fullPath);
  verifyManifestBody(rootDir, manifestRel, loaded.data, entry, baseDir, expectedTargets, errors);
}

function verifyGeneratedTransform(item, srcPath, dstPath, errors) {
  if (!existsSync(srcPath)) return;
  if (item.generator === 'src/build.mjs#buildOrchestrator') {
    const transformed = transformEmbeddedInstallSh(readFileSync(srcPath, 'utf8'));
    if (!transformed.ok) {
      errors.push(`Generated entry ${item.target}: ${item.source} failed buildOrchestrator transform (${transformed.error})`);
      return;
    }
    if (Buffer.compare(Buffer.from(transformed.content, 'utf8'), readFileSync(dstPath)) !== 0) {
      errors.push(`Generated drift detected: ${item.target} does not match build output of ${item.source}`);
    }
    return;
  }
  if (typeof item.generator === 'string' && item.generator.trim()) {
    errors.push(`Generated entry ${item.target}: unsupported generator "${item.generator}"`);
    return;
  }
  if (Buffer.compare(readFileSync(srcPath), readFileSync(dstPath)) !== 0) {
    errors.push(`Generated drift detected: ${item.target} differs from ${item.source}`);
  }
}

function verifyGeneratedEntry(rootDir, item, expectedTargets, errors) {
  if (!item || typeof item.source !== 'string' || typeof item.target !== 'string') {
    errors.push('Invalid payload-map generated entry: missing source/target');
    return;
  }
  const srcPath = resolve(rootDir, item.source);
  const dstPath = resolve(rootDir, item.target);
  expectedTargets.add(normalizeKey(dstPath));
  if (!existsSync(srcPath)) errors.push(`Missing generated source file: ${item.source}`);
  if (!existsSync(dstPath)) {
    errors.push(`Missing generated target file: ${item.target}`);
    return;
  }
  verifyGeneratedTransform(item, srcPath, dstPath, errors);
  if (typeof item.manifest !== 'string' || !item.manifest.trim()) {
    errors.push(`Generated entry ${item.target}: missing "manifest" reference`);
    return;
  }
  expectedTargets.add(normalizeKey(resolve(rootDir, item.manifest)));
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

function scanDirForStrays(rootDir, relRoot, dir, expectedTargets, errors) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  let hasEntries = false;
  for (const entry of entries) {
    hasEntries = true;
    const full = join(dir, entry.name);
    const rel = relative(rootDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      const subHasEntries = scanDirForStrays(rootDir, relRoot, full, expectedTargets, errors);
      if (!subHasEntries) errors.push(`Unexpected stray directory in ${relRoot}: ${rel}`);
    } else if (!expectedTargets.has(normalizeKey(full))) {
      errors.push(`Unexpected stray file in ${relRoot}: ${rel}`);
    }
  }
  return hasEntries;
}

function verifyNoStrayFiles(rootDir, expectedTargets, errors) {
  for (const relRoot of STRICT_TARGET_DIRS) {
    const fullDir = resolve(rootDir, relRoot);
    if (existsSync(fullDir)) scanDirForStrays(rootDir, relRoot, fullDir, expectedTargets, errors);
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
  const expectedTargets = new Set();
  for (const pair of data.pairs) verifyPair(rootDir, pair, expectedTargets, errors);
  const generated = Array.isArray(data.generated) ? data.generated : [];
  for (const item of generated) verifyGeneratedEntry(rootDir, item, expectedTargets, errors);
  const manifests = Array.isArray(data.manifests) ? data.manifests : [];
  for (const m of manifests) verifyManifestEntry(rootDir, m, expectedTargets, errors);
  verifyNoStrayFiles(rootDir, expectedTargets, errors);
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
