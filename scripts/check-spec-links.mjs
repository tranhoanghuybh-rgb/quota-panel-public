import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIREMENTS_REL = 'docs/specs/requirements.json';

function parseRequirements(rootDir) {
  const fullPath = resolve(rootDir, REQUIREMENTS_REL);
  if (!existsSync(fullPath)) {
    return { error: `Missing requirements spec: ${REQUIREMENTS_REL}` };
  }
  try {
    const data = JSON.parse(readFileSync(fullPath, 'utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.cores) || !Array.isArray(data.requirements)) {
      return { error: `Invalid ${REQUIREMENTS_REL}: expected "cores" and "requirements" arrays` };
    }
    return { data };
  } catch (err) {
    return { error: `Failed to parse ${REQUIREMENTS_REL}: ${err.message}` };
  }
}

function collectCoreIds(cores, errors) {
  const coreIds = new Set();
  for (const entry of cores) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (typeof id !== 'string' || !id.trim()) {
      errors.push('Invalid core entry in requirements.json: missing string id');
      continue;
    }
    if (coreIds.has(id)) {
      errors.push(`Duplicate core ID: ${id}`);
    } else {
      coreIds.add(id);
    }
  }
  return coreIds;
}

function checkParentCycles(reqParentMap, errors) {
  const reported = new Set();
  for (const startId of reqParentMap.keys()) {
    const visited = [];
    const seen = new Set();
    let cur = startId;
    while (cur && reqParentMap.has(cur)) {
      if (seen.has(cur)) {
        const idx = visited.indexOf(cur);
        const cycle = [...visited.slice(idx), cur].join(' -> ');
        if (!reported.has(cycle)) {
          reported.add(cycle);
          errors.push(`Parent cycle detected: ${cycle}`);
        }
        break;
      }
      seen.add(cur);
      visited.push(cur);
      cur = reqParentMap.get(cur);
    }
  }
}

function checkPathList(rootDir, reqId, fieldName, paths, errors) {
  if (paths === undefined) return;
  if (!Array.isArray(paths)) {
    errors.push(`Requirement ${reqId}: "${fieldName}" must be an array`);
    return;
  }
  for (const rel of paths) {
    if (typeof rel !== 'string' || !rel.trim()) {
      errors.push(`Requirement ${reqId}: invalid empty path in "${fieldName}"`);
      continue;
    }
    if (!existsSync(resolve(rootDir, rel))) {
      errors.push(`Requirement ${reqId}: missing path in "${fieldName}": ${rel}`);
    }
  }
}

function validateRequirement(rootDir, req, coreIds, reqIds, errors) {
  if (typeof req.parent !== 'string' || (!coreIds.has(req.parent) && !reqIds.has(req.parent))) {
    errors.push(`Requirement ${req.id}: invalid parent "${String(req.parent)}" (not in cores or requirements)`);
  }
  if (!Array.isArray(req.acceptance) || req.acceptance.length === 0) {
    errors.push(`Requirement ${req.id}: acceptance list must be non-empty`);
  } else {
    const accIds = new Set();
    for (const acc of req.acceptance) {
      if (!acc || typeof acc.id !== 'string' || !acc.id.trim() || typeof acc.rule !== 'string' || !acc.rule.trim()) {
        errors.push(`Requirement ${req.id}: acceptance item must have non-empty "id" and "rule"`);
      } else if (accIds.has(acc.id)) {
        errors.push(`Requirement ${req.id}: duplicate acceptance ID "${acc.id}"`);
      } else {
        accIds.add(acc.id);
      }
    }
  }
  checkPathList(rootDir, req.id, 'code_paths', req.code_paths, errors);
  checkPathList(rootDir, req.id, 'test_paths', req.test_paths, errors);
}

export function checkSpecLinks(rootDir = process.cwd()) {
  const { data, error } = parseRequirements(rootDir);
  if (error) return { ok: false, errors: [error], requirementCount: 0, coreCount: 0 };

  const errors = [];
  const coreIds = collectCoreIds(data.cores, errors);
  const reqIds = new Set();
  const reqParentMap = new Map();

  for (const req of data.requirements) {
    if (!req || typeof req !== 'object' || typeof req.id !== 'string' || !req.id.trim()) {
      errors.push('Requirement entry missing valid string "id"');
      continue;
    }
    if (reqIds.has(req.id) || coreIds.has(req.id)) {
      errors.push(`Duplicate ID detected: ${req.id}`);
      continue;
    }
    reqIds.add(req.id);
    reqParentMap.set(req.id, req.parent);
  }

  for (const req of data.requirements) {
    if (req && typeof req.id === 'string' && reqIds.has(req.id)) {
      validateRequirement(rootDir, req, coreIds, reqIds, errors);
    }
  }

  checkParentCycles(reqParentMap, errors);
  return { ok: errors.length === 0, errors, requirementCount: reqIds.size, coreCount: coreIds.size };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  const result = checkSpecLinks(process.cwd());
  if (!result.ok) {
    console.error('[check-spec-links] FAILED:');
    for (const msg of result.errors) console.error(`  - ${msg}`);
    process.exit(1);
  }
  console.log(`[check-spec-links] OK (${result.coreCount} core(s), ${result.requirementCount} requirement(s) verified)`);
}
