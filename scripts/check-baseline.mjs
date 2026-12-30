import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASELINE_REL = 'docs/specs/baseline-v1.0.3.json';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readBaselineJson(rootDir) {
  const baselinePath = resolve(rootDir, BASELINE_REL);
  if (!existsSync(baselinePath)) {
    return { error: `Missing baseline manifest: ${BASELINE_REL}` };
  }
  try {
    const data = JSON.parse(readFileSync(baselinePath, 'utf8'));
    if (!data || typeof data !== 'object' || !data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
      return { error: `Invalid baseline manifest format in ${BASELINE_REL}: missing "files" map` };
    }
    return { data };
  } catch (err) {
    return { error: `Failed to parse ${BASELINE_REL}: ${err.message}` };
  }
}

export function checkBaseline(rootDir = process.cwd()) {
  const { data, error } = readBaselineJson(rootDir);
  if (error) {
    return { ok: false, errors: [error], checked: 0 };
  }

  const entries = Object.entries(data.files);
  if (entries.length === 0) {
    return { ok: false, errors: [`Baseline manifest ${BASELINE_REL} has no files listed`], checked: 0 };
  }

  const errors = [];
  let checked = 0;

  for (const [relPath, expectedHash] of entries) {
    if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
      errors.push(`Invalid SHA-256 entry in baseline for ${relPath}: ${String(expectedHash)}`);
      continue;
    }
    const fullPath = resolve(rootDir, relPath);
    if (!existsSync(fullPath)) {
      errors.push(`Missing baseline test file: ${relPath}`);
      continue;
    }
    const actualHash = sha256File(fullPath);
    checked += 1;
    if (actualHash !== expectedHash.toLowerCase()) {
      errors.push(`Altered baseline test file: ${relPath} (expected ${expectedHash.toLowerCase()}, got ${actualHash})`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    checked,
    version: data.version,
    baseCommit: data.baseCommit,
  };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const result = checkBaseline(process.cwd());
  if (!result.ok) {
    console.error('[check-baseline] FAILED:');
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log(`[check-baseline] OK (${result.checked} baseline test files verified)`);
}
