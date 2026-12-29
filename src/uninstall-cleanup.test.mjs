import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  assertNotProtectedPath,
  assertSegmentsSafe,
  isProtectedSegment,
} from './path-guard.mjs';
import { applyRuleUpgrade, sha256Text } from './rule-upgrade.mjs';
import {
  cleanupManagedRule,
  planManagedRuleCleanup,
  PROTECTED_USER_DATA,
} from './uninstall-cleanup.mjs';

const EXPECTED_PROTECTED = ['pools.d', 'priority.json', 'secrets', '.codex*', '.cline*'];
const FIXED_NOW = new Date(2026, 4, 3, 9, 5);
const FIXED_STAMP = '20260503-0905';

async function makeTempHome(t) {
  const temp = await mkdtemp(join(tmpdir(), 'quota-cleanup-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  return temp;
}

async function writeRel(root, rel, content) {
  const full = join(root, rel);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
  return full;
}

async function writeReceipt(receiptPath, managedSha256, updatedAt = '2026-05-03T09:05:00.000Z') {
  await mkdir(dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, `${JSON.stringify({ managedSha256, updatedAt }, null, 2)}\n`, 'utf8');
}

async function pathExists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function makeLayout(root) {
  return {
    activePath: join(root, '.gemini', 'config', 'rules', 'worker-orchestrator.md'),
    disabledPath: join(root, '.config', 'agent-bridge', 'rule.disabled.md'),
    receiptPath: join(root, '.config', 'agent-bridge', 'rule-receipt.json'),
    lockPath: join(root, '.config', 'agent-bridge', 'rule.lock'),
  };
}

// ---------------------------------------------------------------------------
// 1. planManagedRuleCleanup
// ---------------------------------------------------------------------------

test('planManagedRuleCleanup: empty state returns empty targets, empty custom, receiptExists false, and protected list', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);

  assert.equal(Object.isFrozen(PROTECTED_USER_DATA), true);
  assert.deepEqual([...PROTECTED_USER_DATA], EXPECTED_PROTECTED);

  const plan = await planManagedRuleCleanup({ activePath, disabledPath, receiptPath });
  assert.deepEqual(plan, {
    targets: [],
    preservedCustom: [],
    receiptExists: false,
    protectedUntouched: EXPECTED_PROTECTED,
  });
  assert.notEqual(plan.protectedUntouched, PROTECTED_USER_DATA);
});

test('planManagedRuleCleanup: identifies managed active rule via receipt.managedSha256', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);
  const managedText = '# Worker Orchestrator v1\nmanaged content\n';
  const sha = sha256Text(managedText);

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeReceipt(receiptPath, sha.toUpperCase());

  const plan = await planManagedRuleCleanup({ activePath, disabledPath, receiptPath });
  assert.deepEqual(plan, {
    targets: [{ role: 'active', path: activePath, sha256: sha, managed: true }],
    preservedCustom: [],
    receiptExists: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });
});

test('planManagedRuleCleanup: identifies managed disabled rule via knownManagedHashes (uppercase hex and Set)', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);
  const managedText = '# Worker Orchestrator Disabled v2\n';
  const sha = sha256Text(managedText);

  await writeRel(root, '.config/agent-bridge/rule.disabled.md', managedText);

  const knownManagedHashes = new Set([
    'not-a-valid-sha',
    42,
    `  ${sha.toUpperCase()}  `,
  ]);
  const plan = await planManagedRuleCleanup({
    activePath, disabledPath, receiptPath, knownManagedHashes,
  });
  assert.deepEqual(plan, {
    targets: [{ role: 'disabled', path: disabledPath, sha256: sha, managed: true }],
    preservedCustom: [],
    receiptExists: false,
    protectedUntouched: EXPECTED_PROTECTED,
  });
});

test('planManagedRuleCleanup: classifies user-customized rule into preservedCustom on hash mismatch', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);
  const managedText = '# Official rule v1\n';
  const customText = '# Official rule v1\n+ my custom local instructions\n';
  const customSha = sha256Text(customText);

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', customText);
  await writeReceipt(receiptPath, sha256Text(managedText));

  const plan = await planManagedRuleCleanup({
    activePath,
    disabledPath,
    receiptPath,
    knownManagedHashes: [sha256Text('# Official rule v0\n')],
  });
  assert.deepEqual(plan, {
    targets: [],
    preservedCustom: [{ role: 'active', path: activePath, sha256: customSha, managed: false }],
    receiptExists: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  // Malformed JSON receipt still sets receiptExists: true and does not classify custom rule as managed.
  await writeFile(receiptPath, '{not valid json', 'utf8');
  const malformedPlan = await planManagedRuleCleanup({ activePath, disabledPath, receiptPath });
  assert.equal(malformedPlan.receiptExists, true);
  assert.deepEqual(malformedPlan.targets, []);
  assert.deepEqual(malformedPlan.preservedCustom, [
    { role: 'active', path: activePath, sha256: customSha, managed: false },
  ]);
});

test('planManagedRuleCleanup: classifies conflict state accurately when both active and disabled exist', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);
  const managedText = '# Managed active rule\n';
  const customText = '# User custom disabled rule\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeRel(root, '.config/agent-bridge/rule.disabled.md', customText);
  await writeReceipt(receiptPath, sha256Text(managedText));

  const planA = await planManagedRuleCleanup({ activePath, disabledPath, receiptPath });
  assert.deepEqual(planA.targets, [
    { role: 'active', path: activePath, sha256: sha256Text(managedText), managed: true },
  ]);
  assert.deepEqual(planA.preservedCustom, [
    { role: 'disabled', path: disabledPath, sha256: sha256Text(customText), managed: false },
  ]);
  assert.equal(planA.receiptExists, true);

  // Reverse conflict: custom active + managed disabled (recognized via knownManagedHashes).
  const managedDisabled = '# Managed disabled rule\n';
  const customActive = '# User edited active rule\n';
  await writeFile(activePath, customActive, 'utf8');
  await writeFile(disabledPath, managedDisabled, 'utf8');

  const planB = await planManagedRuleCleanup({
    activePath,
    disabledPath,
    receiptPath,
    knownManagedHashes: [sha256Text(managedDisabled)],
  });
  assert.deepEqual(planB.targets, [
    { role: 'disabled', path: disabledPath, sha256: sha256Text(managedDisabled), managed: true },
  ]);
  assert.deepEqual(planB.preservedCustom, [
    { role: 'active', path: activePath, sha256: sha256Text(customActive), managed: false },
  ]);
});

test('planManagedRuleCleanup: deduplicates when activePath and disabledPath resolve to the same path', async t => {
  const root = await makeTempHome(t);
  const { activePath, receiptPath } = makeLayout(root);
  const managedText = '# Managed single rule\n';
  const sha = sha256Text(managedText);

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeReceipt(receiptPath, sha);

  const aliasPath = join(root, '.gemini', 'config', 'rules', '..', 'rules', 'worker-orchestrator.md');
  const planAlias = await planManagedRuleCleanup({
    activePath,
    disabledPath: aliasPath,
    receiptPath,
  });
  assert.deepEqual(planAlias.targets, [
    { role: 'active', path: activePath, sha256: sha, managed: true },
  ]);
  assert.deepEqual(planAlias.preservedCustom, []);

  const planExact = await planManagedRuleCleanup({
    activePath,
    disabledPath: activePath,
    receiptPath,
  });
  assert.equal(planExact.targets.length, 1);
  assert.equal(planExact.targets[0].role, 'active');
});

test('planManagedRuleCleanup: refuses valid and dangling symlinks with ELOOP on activePath, disabledPath, and receiptPath', { skip: process.platform === 'win32' }, async t => {
  const root = await makeTempHome(t);
  const targetFile = await writeRel(root, 'outside/target.txt', 'sensitive target\n');
  const missingTarget = join(root, 'outside', 'nonexistent.txt');

  for (const field of ['activePath', 'disabledPath', 'receiptPath']) {
    for (const [kind, linkTarget] of [['valid', targetFile], ['dangling', missingTarget]]) {
      const subRoot = join(root, `case-${field}-${kind}`);
      const layout = makeLayout(subRoot);
      await mkdir(dirname(layout[field]), { recursive: true });
      await symlink(linkTarget, layout[field]);

      await assert.rejects(
        () => planManagedRuleCleanup({
          activePath: layout.activePath,
          disabledPath: layout.disabledPath,
          receiptPath: layout.receiptPath,
        }),
        { code: 'ELOOP' },
        `Expected ELOOP for ${kind} symlink at ${field}`,
      );
    }
  }
});

test('planManagedRuleCleanup: refuses protected user-data paths with EACCES', async t => {
  const root = await makeTempHome(t);
  const safe = makeLayout(root);

  const protectedCandidates = [
    join(root, '.config', 'agent-bridge', 'pools.d', 'deepseek-official.json'),
    join(root, '.config', 'agent-bridge', 'priority.json'),
    join(root, '.config', 'agent-bridge', 'secrets', 'provider.key'),
    join(root, '.codex', 'auth.json'),
    join(root, '.codex-acc2', 'auth.json'),
    join(root, '.cline', 'data', 'state.json'),
    join(root, '.gemini', 'config', 'rules', '..', '..', '..', '.config', 'agent-bridge', 'pools.d', 'x.json'),
  ];

  for (const badPath of protectedCandidates) {
    for (const field of ['activePath', 'disabledPath', 'receiptPath']) {
      await assert.rejects(
        () => planManagedRuleCleanup({
          activePath: safe.activePath,
          disabledPath: safe.disabledPath,
          receiptPath: safe.receiptPath,
          [field]: badPath,
        }),
        { code: 'EACCES' },
        `Expected EACCES when ${field} points to ${badPath}`,
      );
    }
  }
});

test('planManagedRuleCleanup: validates invalid inputs and rejects directories', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);

  await assert.rejects(
    () => planManagedRuleCleanup({ activePath: '', disabledPath, receiptPath }),
    TypeError,
  );
  await assert.rejects(
    () => planManagedRuleCleanup({ activePath, disabledPath, receiptPath, knownManagedHashes: 'abc' }),
    TypeError,
  );
  await mkdir(activePath, { recursive: true });
  await assert.rejects(
    () => planManagedRuleCleanup({ activePath, disabledPath, receiptPath }),
    { code: 'EISDIR' },
  );
});

test('planManagedRuleCleanup: rejects receiptPath colliding with activePath or disabledPath (including .. aliases) with EINVAL', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath } = makeLayout(root);
  const managedText = '# Managed Rule For Collision Check\n';
  const sha = sha256Text(managedText);

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeReceipt(receiptPath, sha);

  const activeAlias = join(root, '.gemini', 'config', 'rules', '..', 'rules', 'worker-orchestrator.md');
  const disabledAlias = join(root, '.config', 'agent-bridge', '..', 'agent-bridge', 'rule.disabled.md');

  const collisions = [
    ['receiptPath === activePath', { activePath, disabledPath, receiptPath: activePath }],
    ['receiptPath aliases activePath via ..', { activePath, disabledPath, receiptPath: activeAlias }],
    ['receiptPath === disabledPath', { activePath, disabledPath, receiptPath: disabledPath }],
    ['receiptPath aliases disabledPath via ..', { activePath, disabledPath, receiptPath: disabledAlias }],
  ];

  for (const [label, opts] of collisions) {
    await assert.rejects(
      () => planManagedRuleCleanup(opts),
      { code: 'EINVAL' },
      `Expected EINVAL for ${label}`,
    );
  }

  // Deduplication when activePath === disabledPath (exact or via ..) continues to work when receiptPath is distinct.
  const deduped = await planManagedRuleCleanup({
    activePath,
    disabledPath: activeAlias,
    receiptPath,
  });
  assert.deepEqual(deduped.targets, [
    { role: 'active', path: activePath, sha256: sha, managed: true },
  ]);
  assert.equal(deduped.receiptExists, true);
});

test('planManagedRuleCleanup: rejects symlinked ancestor directories escaping into protected user data with EACCES', { skip: process.platform === 'win32' }, async t => {
  const root = await makeTempHome(t);
  const protectedTargets = [
    ['secrets', '.config/agent-bridge/secrets', 'worker-orchestrator.md', 'placeholder-secret-payload\n'],
    ['pools.d', '.config/agent-bridge/pools.d', 'worker-orchestrator.md', '{"id":"deepseek-official"}\n'],
    ['.codex', '.codex', 'worker-orchestrator.md', '{"token":"placeholder-codex"}\n'],
  ];

  for (const [label, relDir, fileName, fileContent] of protectedTargets) {
    const sub = join(root, `plan-escape-${label}`);
    const layout = makeLayout(sub);
    const protectedDir = join(sub, relDir);
    const protectedFile = await writeRel(sub, `${relDir}/${fileName}`, fileContent);

    const rulesDir = dirname(layout.activePath);
    await mkdir(dirname(rulesDir), { recursive: true });
    await symlink(protectedDir, rulesDir, 'dir');

    // Direct file inside symlinked `.gemini/config/rules -> <protectedDir>`
    await assert.rejects(
      () => planManagedRuleCleanup({
        activePath: layout.activePath,
        disabledPath: layout.disabledPath,
        receiptPath: layout.receiptPath,
      }),
      { code: 'EACCES' },
      `Expected EACCES when activePath traverses symlinked rules dir -> ${label}`,
    );

    // Non-existent nested child beneath the symlinked ancestor must still resolve the ancestor and reject
    await assert.rejects(
      () => planManagedRuleCleanup({
        activePath: join(rulesDir, 'nested', 'missing', fileName),
        disabledPath: layout.disabledPath,
        receiptPath: layout.receiptPath,
      }),
      { code: 'EACCES' },
      `Expected EACCES for nested path under symlinked rules dir -> ${label}`,
    );

    // Symlinked ancestor on disabledPath and receiptPath
    const bridgeLink = join(sub, 'safe-link');
    await symlink(protectedDir, bridgeLink, 'dir');
    for (const field of ['disabledPath', 'receiptPath']) {
      await assert.rejects(
        () => planManagedRuleCleanup({
          activePath: join(sub, 'unrelated', 'active.md'),
          disabledPath: layout.disabledPath,
          receiptPath: layout.receiptPath,
          [field]: join(bridgeLink, fileName),
        }),
        { code: 'EACCES' },
        `Expected EACCES when ${field} traverses symlinked dir -> ${label}`,
      );
    }

    assert.equal(await readFile(protectedFile, 'utf8'), fileContent);
    assert.deepEqual(await readdir(protectedDir), [fileName]);
  }
});

// ---------------------------------------------------------------------------
// 2. cleanupManagedRule
// ---------------------------------------------------------------------------

test('cleanupManagedRule: removes managed active rule and receipt with default backupBeforeRemove: true', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const managedText = '# Worker Orchestrator Active\nline 2\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeReceipt(receiptPath, sha256Text(managedText));

  const res = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    now: FIXED_NOW,
  });

  const expectedBackup = `${activePath}.bak.${FIXED_STAMP}`;
  assert.deepEqual(res, {
    removed: [activePath],
    backups: [expectedBackup],
    preservedCustom: [],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await pathExists(lockPath), false);
  assert.equal(await readFile(expectedBackup, 'utf8'), managedText);
});

test('cleanupManagedRule: removes managed disabled rule without creating backup when backupBeforeRemove: false', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const managedText = '# Worker Orchestrator Disabled\n';

  await writeRel(root, '.config/agent-bridge/rule.disabled.md', managedText);
  await writeReceipt(receiptPath, sha256Text(managedText));

  const res = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    backupBeforeRemove: false,
    now: FIXED_NOW,
  });

  assert.deepEqual(res, {
    removed: [disabledPath],
    backups: [],
    preservedCustom: [],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await pathExists(disabledPath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await pathExists(lockPath), false);

  const bridgeEntries = await readdir(dirname(disabledPath));
  assert.deepEqual(bridgeEntries.filter(name => name.includes('.bak.')), []);
});

test('cleanupManagedRule: preserves user-customized rule byte-for-byte with default removeCustom: false and removes stale receipt', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const customText = '# Custom User Rule\r\nKeep every single byte!\n';
  const customSha = sha256Text(customText);

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', customText);
  await writeReceipt(receiptPath, sha256Text('# Earlier Managed Version\n'));

  const res = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    now: FIXED_NOW,
  });

  assert.deepEqual(res, {
    removed: [],
    backups: [],
    preservedCustom: [{ role: 'active', path: activePath, sha256: customSha, managed: false }],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await readFile(activePath, 'utf8'), customText);
  assert.equal(await pathExists(receiptPath), false);
  assert.deepEqual(await readdir(dirname(activePath)), ['worker-orchestrator.md']);

  // Second run without receipt reports receiptRemoved: false and still leaves custom rule untouched.
  const second = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    now: FIXED_NOW,
  });
  assert.equal(second.receiptRemoved, false);
  assert.deepEqual(second.removed, []);
  assert.deepEqual(second.backups, []);
  assert.equal(await readFile(activePath, 'utf8'), customText);
});

test('cleanupManagedRule: backs up and removes user-customized rule when removeCustom: true', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const customText = '# Custom User Rule To Remove\nlocal tweaks\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', customText);
  await writeReceipt(receiptPath, sha256Text('# Different Managed Version\n'));

  const res = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    removeCustom: true,
    backupBeforeRemove: true,
    now: FIXED_NOW,
  });

  const expectedBackup = `${activePath}.bak.${FIXED_STAMP}`;
  assert.deepEqual(res, {
    removed: [activePath],
    backups: [expectedBackup],
    preservedCustom: [],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await readFile(expectedBackup, 'utf8'), customText);
});

test('cleanupManagedRule: enforces strict booleans for removeCustom and backupBeforeRemove', async t => {
  const root = await makeTempHome(t);

  // Non-boolean truthy values for removeCustom MUST NOT delete custom user rules.
  const customText = '# Custom User Rule\r\nMust stay byte-for-byte intact!\n';
  const customSha = sha256Text(customText);
  const nonBooleanTruthyValues = ['false', '0', 1, {}];

  for (let i = 0; i < nonBooleanTruthyValues.length; i += 1) {
    const value = nonBooleanTruthyValues[i];
    const sub = join(root, `strict-remove-custom-${i}`);
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);

    await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', customText);
    await writeReceipt(receiptPath, sha256Text('# Managed Rule Different Hash\n'));

    const res = await cleanupManagedRule({
      activePath,
      disabledPath,
      receiptPath,
      lockPath,
      removeCustom: value,
      now: FIXED_NOW,
    });

    assert.deepEqual(res, {
      removed: [],
      backups: [],
      preservedCustom: [{ role: 'active', path: activePath, sha256: customSha, managed: false }],
      receiptRemoved: true,
      protectedUntouched: EXPECTED_PROTECTED,
    }, `Expected custom rule preserved when removeCustom=${JSON.stringify(value)}`);
    assert.equal(await readFile(activePath, 'utf8'), customText);
    assert.deepEqual(await readdir(dirname(activePath)), ['worker-orchestrator.md']);
  }

  // Non-false falsy values (null, undefined, 0, '') for backupBeforeRemove MUST still create backup.
  const managedText = '# Managed Rule Requiring Backup\n';
  const managedSha = sha256Text(managedText);

  for (const [label, backupValue] of [['null', null], ['undefined', undefined], ['zero', 0], ['empty-string', '']]) {
    const sub = join(root, `strict-backup-${label}`);
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);

    await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', managedText);
    await writeReceipt(receiptPath, managedSha);

    const res = await cleanupManagedRule({
      activePath,
      disabledPath,
      receiptPath,
      lockPath,
      backupBeforeRemove: backupValue,
      now: FIXED_NOW,
    });

    const expectedBackup = `${activePath}.bak.${FIXED_STAMP}`;
    assert.deepEqual(res, {
      removed: [activePath],
      backups: [expectedBackup],
      preservedCustom: [],
      receiptRemoved: true,
      protectedUntouched: EXPECTED_PROTECTED,
    }, `Expected backup created when backupBeforeRemove is ${label}`);
    assert.equal(await pathExists(activePath), false);
    assert.equal(await pathExists(receiptPath), false);
    assert.equal(await readFile(expectedBackup, 'utf8'), managedText);
  }
});

test('cleanupManagedRule: mixed conflict state removes managed active with backup and leaves custom disabled untouched', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const managedActiveText = '# Managed Active Rule\n';
  const customDisabledText = '# Custom Disabled Rule\nDo not delete!\n';
  const customDisabledSha = sha256Text(customDisabledText);

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedActiveText);
  await writeRel(root, '.config/agent-bridge/rule.disabled.md', customDisabledText);
  await writeReceipt(receiptPath, sha256Text(managedActiveText));

  const res = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    removeCustom: false,
    now: FIXED_NOW,
  });

  const expectedActiveBackup = `${activePath}.bak.${FIXED_STAMP}`;
  assert.deepEqual(res, {
    removed: [activePath],
    backups: [expectedActiveBackup],
    preservedCustom: [
      { role: 'disabled', path: disabledPath, sha256: customDisabledSha, managed: false },
    ],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await readFile(expectedActiveBackup, 'utf8'), managedActiveText);
  assert.equal(await readFile(disabledPath, 'utf8'), customDisabledText);
  assert.equal(await pathExists(`${disabledPath}.bak.${FIXED_STAMP}`), false);
});

test('cleanupManagedRule: realistic home layout protects all user data and unrelated sibling rules even with removeCustom: true', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const managedRuleText = '# Worker Orchestrator Managed Rule\nversion=1\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedRuleText);
  await writeReceipt(receiptPath, sha256Text(managedRuleText));

  const preservedFiles = [
    ['.config/agent-bridge/pools.d/deepseek-official.json', '{"id":"deepseek-official","enabled":true}\n'],
    ['.config/agent-bridge/pools.d/custom-api.json', '{"id":"custom-api","baseUrl":"https://api.example.test"}\n'],
    ['.config/agent-bridge/priority.json', '{"order":["deepseek-official","custom-api"]}\n'],
    ['.config/agent-bridge/secrets/deepseek-official.key', 'test-placeholder-credential-value\n'],
    ['.codex/auth.json', '{"token":"placeholder-codex-session"}\n'],
    ['.codex-acc2/auth.json', '{"token":"placeholder-codex-acc2-session"}\n'],
    ['.cline/data/state.json', '{"profile":"default","active":true}\n'],
    ['.gemini/config/rules/other-rule.md', '# Unrelated sibling user rule\nMust stay intact.\n'],
  ];

  const writtenPreserved = [];
  for (const [rel, content] of preservedFiles) {
    const fullPath = await writeRel(root, rel, content);
    writtenPreserved.push([rel, fullPath, content]);
  }

  const res = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    removeCustom: true,
    now: FIXED_NOW,
  });

  const expectedBackup = `${activePath}.bak.${FIXED_STAMP}`;
  assert.deepEqual(res, {
    removed: [activePath],
    backups: [expectedBackup],
    preservedCustom: [],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await pathExists(lockPath), false);
  assert.equal(await readFile(expectedBackup, 'utf8'), managedRuleText);

  for (const [rel, fullPath, expectedContent] of writtenPreserved) {
    assert.equal(await pathExists(fullPath), true, `Expected preserved file to exist: ${rel}`);
    assert.equal(
      await readFile(fullPath, 'utf8'),
      expectedContent,
      `Expected preserved file to remain byte-for-byte intact: ${rel}`,
    );
  }
});

test('cleanupManagedRule: refuses symlinks with ELOOP at activePath, disabledPath, receiptPath, lockPath, and backup path without touching targets', { skip: process.platform === 'win32' }, async t => {
  const root = await makeTempHome(t);
  const managedText = '# Managed Rule Content\n';
  const managedSha = sha256Text(managedText);
  const victimContent = 'DO NOT MODIFY OR DELETE THIS TARGET\n';

  // Case 1: symlink at activePath
  {
    const sub = join(root, 'sym-active');
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);
    const victim = await writeRel(sub, 'outside/victim-active.txt', victimContent);
    await writeReceipt(receiptPath, sha256Text(victimContent));
    await mkdir(dirname(activePath), { recursive: true });
    await symlink(victim, activePath);

    await assert.rejects(
      () => cleanupManagedRule({ activePath, disabledPath, receiptPath, lockPath, now: FIXED_NOW }),
      { code: 'ELOOP' },
    );
    assert.equal(await readFile(victim, 'utf8'), victimContent);
    assert.equal(await pathExists(activePath), true);
    assert.equal(await pathExists(receiptPath), true);
  }

  // Case 2: symlink at disabledPath
  {
    const sub = join(root, 'sym-disabled');
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);
    const victim = await writeRel(sub, 'outside/victim-disabled.txt', victimContent);
    await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', managedText);
    await writeReceipt(receiptPath, managedSha);
    await mkdir(dirname(disabledPath), { recursive: true });
    await symlink(victim, disabledPath);

    await assert.rejects(
      () => cleanupManagedRule({ activePath, disabledPath, receiptPath, lockPath, now: FIXED_NOW }),
      { code: 'ELOOP' },
    );
    assert.equal(await readFile(victim, 'utf8'), victimContent);
    assert.equal(await readFile(activePath, 'utf8'), managedText);
    assert.equal(await pathExists(receiptPath), true);
  }

  // Case 3: symlink at receiptPath
  {
    const sub = join(root, 'sym-receipt');
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);
    const victimReceiptContent = `${JSON.stringify({ managedSha256: managedSha })}\n`;
    const victim = await writeRel(sub, 'outside/victim-receipt.json', victimReceiptContent);
    await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', managedText);
    await mkdir(dirname(receiptPath), { recursive: true });
    await symlink(victim, receiptPath);

    await assert.rejects(
      () => cleanupManagedRule({ activePath, disabledPath, receiptPath, lockPath, now: FIXED_NOW }),
      { code: 'ELOOP' },
    );
    assert.equal(await readFile(victim, 'utf8'), victimReceiptContent);
    assert.equal(await readFile(activePath, 'utf8'), managedText);
  }

  // Case 4: symlink at lockPath (valid and dangling)
  for (const [kind, makeTarget] of [
    ['valid', sub => writeRel(sub, 'outside/victim-lock.txt', victimContent)],
    ['dangling', sub => Promise.resolve(join(sub, 'outside', 'missing-lock-target.txt'))],
  ]) {
    const sub = join(root, `sym-lock-${kind}`);
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);
    const target = await makeTarget(sub);
    await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', managedText);
    await writeReceipt(receiptPath, managedSha);
    await mkdir(dirname(lockPath), { recursive: true });
    await symlink(target, lockPath);

    await assert.rejects(
      () => cleanupManagedRule({ activePath, disabledPath, receiptPath, lockPath, now: FIXED_NOW }),
      { code: 'ELOOP' },
      `Expected ELOOP for ${kind} symlink at lockPath`,
    );
    if (kind === 'valid') assert.equal(await readFile(target, 'utf8'), victimContent);
    assert.equal(await readFile(activePath, 'utf8'), managedText);
    assert.equal(await pathExists(receiptPath), true);
  }

  // Case 5: pre-existing symlink (valid and dangling) at backup path <target>.bak.YYYYMMDD-HHMM
  for (const [kind, makeTarget] of [
    ['valid', sub => writeRel(sub, 'outside/victim-backup.txt', victimContent)],
    ['dangling', sub => Promise.resolve(join(sub, 'outside', 'missing-backup-target.txt'))],
  ]) {
    const sub = join(root, `sym-backup-${kind}`);
    const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(sub);
    const target = await makeTarget(sub);
    await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', managedText);
    await writeReceipt(receiptPath, managedSha);

    const backupPath = `${activePath}.bak.${FIXED_STAMP}`;
    await symlink(target, backupPath);

    await assert.rejects(
      () => cleanupManagedRule({ activePath, disabledPath, receiptPath, lockPath, now: FIXED_NOW }),
      { code: 'ELOOP' },
      `Expected ELOOP for ${kind} symlink at backup path`,
    );
    if (kind === 'valid') assert.equal(await readFile(target, 'utf8'), victimContent);
    assert.equal(await readFile(activePath, 'utf8'), managedText);
    assert.equal(await pathExists(receiptPath), true);
  }
});

test('cleanupManagedRule: refuses valid and dangling symlinks with ELOOP when backupBeforeRemove: false without touching targets', { skip: process.platform === 'win32' }, async t => {
  const root = await makeTempHome(t);
  const managedText = '# Managed Rule No-Backup Symlink Test\n';
  const managedSha = sha256Text(managedText);
  const victimContent = 'SENSITIVE TARGET MUST REMAIN UNTOUCHED\n';

  for (const field of ['activePath', 'disabledPath', 'receiptPath']) {
    for (const kind of ['valid', 'dangling']) {
      const sub = join(root, `nobak-sym-${field}-${kind}`);
      const layout = makeLayout(sub);
      const target = kind === 'valid'
        ? await writeRel(
          sub,
          `outside/victim-${field}.txt`,
          field === 'receiptPath' ? `${JSON.stringify({ managedSha256: managedSha })}\n` : victimContent,
        )
        : join(sub, 'outside', `missing-${field}.txt`);

      if (field !== 'activePath') {
        await writeRel(sub, '.gemini/config/rules/worker-orchestrator.md', managedText);
      }
      if (field !== 'receiptPath') {
        await writeReceipt(layout.receiptPath, kind === 'valid' ? sha256Text(victimContent) : managedSha);
      }

      await mkdir(dirname(layout[field]), { recursive: true });
      await symlink(target, layout[field]);

      for (const removeCustom of [false, true]) {
        await assert.rejects(
          () => cleanupManagedRule({
            ...layout,
            knownManagedHashes: [managedSha, sha256Text(victimContent)],
            removeCustom,
            backupBeforeRemove: false,
            now: FIXED_NOW,
          }),
          { code: 'ELOOP' },
          `Expected ELOOP with backupBeforeRemove: false, removeCustom: ${removeCustom} for ${kind} symlink at ${field}`,
        );
      }

      if (kind === 'valid') {
        const expectedTarget = field === 'receiptPath'
          ? `${JSON.stringify({ managedSha256: managedSha })}\n`
          : victimContent;
        assert.equal(await readFile(target, 'utf8'), expectedTarget);
      }
      assert.equal(await pathExists(layout[field]), true);
      assert.equal(await pathExists(layout.lockPath), false);
      if (field !== 'activePath') {
        assert.equal(await readFile(layout.activePath, 'utf8'), managedText);
      }
      if (field !== 'receiptPath') {
        assert.equal(await pathExists(layout.receiptPath), true);
      }
    }
  }
});

test('cleanupManagedRule: rejects protected paths with EACCES on activePath, disabledPath, receiptPath, and lockPath without deleting anything', async t => {
  const root = await makeTempHome(t);
  const safe = makeLayout(root);
  const managedText = '# Managed Rule Must Survive Rejected Calls\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeReceipt(safe.receiptPath, sha256Text(managedText));

  const protectedFiles = [
    await writeRel(root, '.config/agent-bridge/pools.d/provider.json', '{"id":"p1"}\n'),
    await writeRel(root, '.config/agent-bridge/priority.json', '{"order":["p1"]}\n'),
    await writeRel(root, '.config/agent-bridge/secrets/provider.key', 'placeholder-secret\n'),
    await writeRel(root, '.codex/auth.json', '{"codex":1}\n'),
    await writeRel(root, '.codex-acc2/auth.json', '{"codex":2}\n'),
    await writeRel(root, '.cline/data/state.json', '{"cline":1}\n'),
  ];

  const snapshots = new Map();
  for (const p of protectedFiles) snapshots.set(p, await readFile(p, 'utf8'));
  const receiptSnapshot = await readFile(safe.receiptPath, 'utf8');

  for (const protectedPath of protectedFiles) {
    for (const field of ['activePath', 'disabledPath', 'receiptPath', 'lockPath']) {
      await assert.rejects(
        () => cleanupManagedRule({
          ...safe,
          [field]: protectedPath,
          removeCustom: true,
          now: FIXED_NOW,
        }),
        { code: 'EACCES' },
        `Expected EACCES when ${field} points to ${protectedPath}`,
      );
    }
  }

  for (const [p, expected] of snapshots) {
    assert.equal(await readFile(p, 'utf8'), expected, `Protected file mutated: ${p}`);
  }
  assert.equal(await readFile(safe.activePath, 'utf8'), managedText);
  assert.equal(await readFile(safe.receiptPath, 'utf8'), receiptSnapshot);
});

test('cleanupManagedRule: rejects symlinked ancestor directories escaping into protected user data with EACCES without modifying protected files', { skip: process.platform === 'win32' }, async t => {
  const root = await makeTempHome(t);
  const protectedCases = [
    ['secrets', '.config/agent-bridge/secrets', 'worker-orchestrator.md', 'placeholder-secret-value\n'],
    ['pools.d', '.config/agent-bridge/pools.d', 'worker-orchestrator.md', '{"id":"custom-pool"}\n'],
    ['.codex', '.codex', 'worker-orchestrator.md', '{"token":"placeholder-codex-token"}\n'],
  ];

  for (const [label, relDir, fileName, fileContent] of protectedCases) {
    const sub = join(root, `cleanup-escape-${label}`);
    const layout = makeLayout(sub);
    const protectedDir = join(sub, relDir);
    const protectedFile = await writeRel(sub, `${relDir}/${fileName}`, fileContent);

    const rulesDir = dirname(layout.activePath);
    await mkdir(dirname(rulesDir), { recursive: true });
    await symlink(protectedDir, rulesDir, 'dir');

    const receiptSnapshot = `${JSON.stringify({ managedSha256: sha256Text(fileContent) }, null, 2)}\n`;
    await mkdir(dirname(layout.receiptPath), { recursive: true });
    await writeFile(layout.receiptPath, receiptSnapshot, 'utf8');

    // Escaping via `.gemini/config/rules -> <protectedDir>` on activePath
    await assert.rejects(
      () => cleanupManagedRule({
        ...layout,
        knownManagedHashes: [sha256Text(fileContent)],
        removeCustom: true,
        backupBeforeRemove: false,
        now: FIXED_NOW,
      }),
      { code: 'EACCES' },
      `Expected EACCES when activePath escapes via symlinked ancestor -> ${label}`,
    );

    // Escaping via symlinked ancestor on disabledPath, receiptPath, and lockPath
    const bridgeLink = join(sub, 'alias-dir');
    await symlink(protectedDir, bridgeLink, 'dir');
    const safeActive = await writeRel(sub, 'safe-rules/worker-orchestrator.md', '# Safe Managed Rule\n');

    for (const field of ['disabledPath', 'receiptPath', 'lockPath']) {
      await assert.rejects(
        () => cleanupManagedRule({
          activePath: safeActive,
          disabledPath: layout.disabledPath,
          receiptPath: layout.receiptPath,
          lockPath: layout.lockPath,
          [field]: join(bridgeLink, field === 'lockPath' ? 'rule.lock' : fileName),
          removeCustom: true,
          now: FIXED_NOW,
        }),
        { code: 'EACCES' },
        `Expected EACCES when ${field} escapes via symlinked ancestor -> ${label}`,
      );
    }

    assert.equal(await readFile(protectedFile, 'utf8'), fileContent);
    assert.deepEqual(await readdir(protectedDir), [fileName]);
    assert.equal(await readFile(layout.receiptPath, 'utf8'), receiptSnapshot);
    assert.equal(await readFile(safeActive, 'utf8'), '# Safe Managed Rule\n');
    assert.equal(await pathExists(layout.lockPath), false);
  }
});

test('cleanupManagedRule: rejects receiptPath and lockPath path collisions (including .. aliases) with EINVAL without touching existing files', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const managedText = '# Managed Active Rule Untouched On Collision\n';
  const customDisabledText = '# Custom Disabled Rule Untouched On Collision\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeRel(root, '.config/agent-bridge/rule.disabled.md', customDisabledText);
  await writeReceipt(receiptPath, sha256Text(managedText));
  const receiptSnapshot = await readFile(receiptPath, 'utf8');

  const activeAlias = join(root, '.gemini', 'config', 'rules', '..', 'rules', 'worker-orchestrator.md');
  const disabledAlias = join(root, '.config', 'agent-bridge', '..', 'agent-bridge', 'rule.disabled.md');
  const receiptAlias = join(root, '.config', 'agent-bridge', '..', 'agent-bridge', 'rule-receipt.json');

  const collisionCases = [
    ['receiptPath === activePath', { activePath, disabledPath, receiptPath: activePath, lockPath }],
    ['receiptPath aliases activePath', { activePath, disabledPath, receiptPath: activeAlias, lockPath }],
    ['receiptPath === disabledPath', { activePath, disabledPath, receiptPath: disabledPath, lockPath }],
    ['receiptPath aliases disabledPath', { activePath, disabledPath, receiptPath: disabledAlias, lockPath }],
    ['lockPath === activePath', { activePath, disabledPath, receiptPath, lockPath: activePath }],
    ['lockPath aliases activePath', { activePath, disabledPath, receiptPath, lockPath: activeAlias }],
    ['lockPath === disabledPath', { activePath, disabledPath, receiptPath, lockPath: disabledPath }],
    ['lockPath aliases disabledPath', { activePath, disabledPath, receiptPath, lockPath: disabledAlias }],
    ['lockPath === receiptPath', { activePath, disabledPath, receiptPath, lockPath: receiptPath }],
    ['lockPath aliases receiptPath', { activePath, disabledPath, receiptPath, lockPath: receiptAlias }],
  ];

  for (const [label, opts] of collisionCases) {
    await assert.rejects(
      () => cleanupManagedRule({
        ...opts,
        removeCustom: true,
        now: FIXED_NOW,
      }),
      { code: 'EINVAL' },
      `Expected EINVAL for ${label}`,
    );
  }

  // Every existing managed/custom file and receipt must remain 100% untouched with no backups or lock left behind.
  assert.equal(await readFile(activePath, 'utf8'), managedText);
  assert.equal(await readFile(disabledPath, 'utf8'), customDisabledText);
  assert.equal(await readFile(receiptPath, 'utf8'), receiptSnapshot);
  assert.equal(await pathExists(lockPath), false);
  assert.deepEqual(await readdir(dirname(activePath)), ['worker-orchestrator.md']);
  assert.deepEqual(
    (await readdir(dirname(disabledPath))).sort(),
    ['rule-receipt.json', 'rule.disabled.md'],
  );
});

test('integration: applyRuleUpgrade (fresh -> upgraded) followed by cleanupManagedRule cleans up cleanly', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const v1 = '# Worker Orchestrator v1.0\ninitial release\n';
  const v2 = '# Worker Orchestrator v2.0\nupgraded release\n';

  const installNow = new Date(2026, 4, 1, 8, 0);
  const upgradeNow = new Date(2026, 4, 2, 10, 30);
  const cleanupNow = new Date(2026, 4, 3, 9, 5);

  const installed = await applyRuleUpgrade({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    bundledText: v1,
    installAs: 'active',
    now: installNow,
  });
  assert.equal(installed.status, 'installed_fresh');
  assert.equal(await readFile(activePath, 'utf8'), v1);

  const upgraded = await applyRuleUpgrade({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    bundledText: v2,
    installAs: 'active',
    now: upgradeNow,
  });
  assert.equal(upgraded.status, 'upgraded');
  assert.equal(upgraded.backupPath, `${activePath}.bak.20260502-1030`);
  assert.equal(await readFile(activePath, 'utf8'), v2);
  assert.equal(await readFile(upgraded.backupPath, 'utf8'), v1);

  const cleaned = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    now: cleanupNow,
  });

  const cleanupBackup = `${activePath}.bak.20260503-0905`;
  assert.deepEqual(cleaned, {
    removed: [activePath],
    backups: [cleanupBackup],
    preservedCustom: [],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(disabledPath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await pathExists(lockPath), false);
  assert.equal(await readFile(cleanupBackup, 'utf8'), v2);
  assert.equal(await readFile(upgraded.backupPath, 'utf8'), v1);
});

test('cleanupManagedRule: concurrent calls sharing lockPath resolve cleanly without ENOENT races', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const managedText = '# Concurrent Cleanup Managed Rule\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', managedText);
  await writeReceipt(receiptPath, sha256Text(managedText));

  const results = await Promise.all(
    Array.from({ length: 8 }, () => cleanupManagedRule({
      activePath,
      disabledPath,
      receiptPath,
      lockPath,
      now: FIXED_NOW,
    })),
  );

  const expectedBackup = `${activePath}.bak.${FIXED_STAMP}`;
  const removers = results.filter(r => r.removed.length > 0);
  const noops = results.filter(r => r.removed.length === 0);

  assert.equal(removers.length, 1);
  assert.equal(noops.length, 7);
  assert.deepEqual(removers[0], {
    removed: [activePath],
    backups: [expectedBackup],
    preservedCustom: [],
    receiptRemoved: true,
    protectedUntouched: EXPECTED_PROTECTED,
  });

  for (const r of noops) {
    assert.deepEqual(r, {
      removed: [],
      backups: [],
      preservedCustom: [],
      receiptRemoved: false,
      protectedUntouched: EXPECTED_PROTECTED,
    });
  }

  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await pathExists(lockPath), false);
  assert.equal(await readFile(expectedBackup, 'utf8'), managedText);
});

test('planManagedRuleCleanup & cleanupManagedRule: reject symlinked non-protected ancestor directories with ELOOP and leave target untouched', { skip: process.platform === 'win32' }, async t => {
  const root = await makeTempHome(t);
  const layout = makeLayout(root);
  const managedText = '# Managed Rule Inside External Dir\n';
  const managedSha = sha256Text(managedText);

  const outsideDir = join(root, 'outside', 'sensitive-notes');
  const outsideFile = await writeRel(root, 'outside/sensitive-notes/worker-orchestrator.md', managedText);
  const outsideExtra = await writeRel(root, 'outside/sensitive-notes/private.txt', 'keep-this-intact\n');

  const rulesDir = dirname(layout.activePath);
  await mkdir(dirname(rulesDir), { recursive: true });
  await symlink(outsideDir, rulesDir, 'dir');
  await writeReceipt(layout.receiptPath, managedSha);
  const receiptSnapshot = await readFile(layout.receiptPath, 'utf8');

  await assert.rejects(
    () => planManagedRuleCleanup({
      activePath: layout.activePath,
      disabledPath: layout.disabledPath,
      receiptPath: layout.receiptPath,
      knownManagedHashes: [managedSha],
    }),
    { code: 'ELOOP' },
  );

  for (const [removeCustom, backupBeforeRemove] of [
    [false, true],
    [true, false],
  ]) {
    await assert.rejects(
      () => cleanupManagedRule({
        ...layout,
        knownManagedHashes: [managedSha],
        removeCustom,
        backupBeforeRemove,
        now: FIXED_NOW,
      }),
      { code: 'ELOOP' },
    );
  }

  // Symlinked non-protected ancestor on disabledPath, receiptPath, and lockPath also rejects with ELOOP
  const altLink = join(root, 'alt-non-protected-link');
  await symlink(outsideDir, altLink, 'dir');
  const safeActive = await writeRel(root, 'safe-rules/worker-orchestrator.md', managedText);
  for (const field of ['disabledPath', 'receiptPath', 'lockPath']) {
    await assert.rejects(
      () => cleanupManagedRule({
        activePath: safeActive,
        disabledPath: layout.disabledPath,
        receiptPath: layout.receiptPath,
        lockPath: layout.lockPath,
        [field]: join(altLink, field === 'lockPath' ? 'rule.lock' : 'worker-orchestrator.md'),
        knownManagedHashes: [managedSha],
        now: FIXED_NOW,
      }),
      { code: 'ELOOP' },
      `Expected ELOOP for symlinked non-protected ancestor on ${field}`,
    );
  }

  assert.equal(await readFile(outsideFile, 'utf8'), managedText);
  assert.equal(await readFile(outsideExtra, 'utf8'), 'keep-this-intact\n');
  assert.deepEqual((await readdir(outsideDir)).sort(), ['private.txt', 'worker-orchestrator.md']);
  assert.equal(await readFile(layout.receiptPath, 'utf8'), receiptSnapshot);
  assert.equal(await pathExists(layout.lockPath), false);
});

test('planManagedRuleCleanup & cleanupManagedRule: block Windows trailing-dot/space and NTFS ADS bypasses while allowing drive prefixes', async t => {
  const root = await makeTempHome(t);
  const safe = makeLayout(root);

  const bypassPaths = [
    join(root, '.config', 'agent-bridge', 'priority.json.'),
    join(root, '.config', 'agent-bridge', 'priority.json '),
    join(root, '.config', 'agent-bridge', 'pools.d.', 'provider.json'),
    join(root, '.config', 'agent-bridge', 'secrets ', 'provider.key'),
    join(root, '.codex.', 'auth.json'),
    join(root, '.config', 'agent-bridge', 'priority.json::$DATA'),
    join(root, '.config', 'agent-bridge', 'priority.json:stream'),
    join(root, '.config', 'agent-bridge', 'secrets:$DATA'),
    join(root, '.config', 'agent-bridge', 'pools.d:ads'),
    join(root, '.gemini', 'config', 'rules', 'worker-orchestrator.md:$DATA'),
  ];

  for (const badPath of bypassPaths) {
    for (const field of ['activePath', 'disabledPath', 'receiptPath']) {
      await assert.rejects(
        () => planManagedRuleCleanup({
          activePath: safe.activePath,
          disabledPath: safe.disabledPath,
          receiptPath: safe.receiptPath,
          [field]: badPath,
        }),
        { code: 'EACCES' },
        `Expected planManagedRuleCleanup EACCES when ${field}=${badPath}`,
      );
    }
    for (const field of ['activePath', 'disabledPath', 'receiptPath', 'lockPath']) {
      await assert.rejects(
        () => cleanupManagedRule({
          ...safe,
          [field]: badPath,
          removeCustom: true,
          now: FIXED_NOW,
        }),
        { code: 'EACCES' },
        `Expected cleanupManagedRule EACCES when ${field}=${badPath}`,
      );
    }
  }

  // Leading Windows drive prefix (e.g. C:\temp\worker-orchestrator.md) must NOT trigger false-positive EACCES
  assert.equal(isProtectedSegment('C:', 0), false);
  assert.equal(isProtectedSegment('d:', 0), false);
  assert.doesNotThrow(() => assertSegmentsSafe('C:\\temp\\worker-orchestrator.md'));
  assert.doesNotThrow(() => assertNotProtectedPath('C:\\temp\\worker-orchestrator.md'));
  assert.doesNotThrow(() => assertSegmentsSafe('\\\\?\\C:\\temp\\worker-orchestrator.md'));
  assert.doesNotThrow(() => assertNotProtectedPath('\\\\?\\C:\\temp\\worker-orchestrator.md'));

  // Trailing-dot/space and ADS under a Windows drive path are still blocked
  assert.throws(() => assertSegmentsSafe('C:\\temp\\worker-orchestrator.md:$DATA'), { code: 'EACCES' });
  assert.throws(() => assertNotProtectedPath('C:\\temp\\priority.json.'), { code: 'EACCES' });
  assert.throws(() => assertNotProtectedPath('C:\\temp\\pools.d.\\pool.json'), { code: 'EACCES' });
});

test('cleanupManagedRule: same-minute repeated cleanups preserve both .bak.<stamp> and .bak.<stamp>-1 without clobbering', async t => {
  const root = await makeTempHome(t);
  const { activePath, disabledPath, receiptPath, lockPath } = makeLayout(root);
  const firstText = '# Managed Rule First Cleanup\nversion=1\n';
  const secondText = '# Managed Rule Second Cleanup\nversion=2\n';

  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', firstText);
  await writeReceipt(receiptPath, sha256Text(firstText));

  const first = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    now: FIXED_NOW,
  });

  const backup0 = `${activePath}.bak.${FIXED_STAMP}`;
  assert.deepEqual(first.removed, [activePath]);
  assert.deepEqual(first.backups, [backup0]);
  assert.equal(await readFile(backup0, 'utf8'), firstText);
  assert.equal(await pathExists(activePath), false);

  // Re-seed managed rule and run cleanup again with the EXACT same timestamp
  await writeRel(root, '.gemini/config/rules/worker-orchestrator.md', secondText);
  await writeReceipt(receiptPath, sha256Text(secondText));

  const second = await cleanupManagedRule({
    activePath,
    disabledPath,
    receiptPath,
    lockPath,
    now: FIXED_NOW,
  });

  const backup1 = `${activePath}.bak.${FIXED_STAMP}-1`;
  assert.deepEqual(second.removed, [activePath]);
  assert.deepEqual(second.backups, [backup1]);
  assert.equal(await pathExists(activePath), false);
  assert.equal(await pathExists(receiptPath), false);
  assert.equal(await pathExists(lockPath), false);
  assert.equal(await readFile(backup0, 'utf8'), firstText);
  assert.equal(await readFile(backup1, 'utf8'), secondText);
});
