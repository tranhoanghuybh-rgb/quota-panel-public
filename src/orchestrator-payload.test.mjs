import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkPublicHygiene } from '../scripts/check-public-hygiene.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RULE_POSIX = resolve(REPO_ROOT, 'worker-orchestrator/rule/worker-orchestrator.md');
const RULE_WIN = resolve(REPO_ROOT, 'worker-orchestrator/windows/worker-orchestrator.md');
const RULE_RES_POSIX = resolve(REPO_ROOT, 'resources/worker-orchestrator/rule/worker-orchestrator.md');
const RULE_RES_WIN = resolve(REPO_ROOT, 'resources/worker-orchestrator/windows/worker-orchestrator.md');
const PLAYBOOK_SKILL = resolve(
  REPO_ROOT,
  'worker-orchestrator/skill/worker-orchestrator-playbook/SKILL.md',
);
const PLAYBOOK_SKILL_WIN = resolve(REPO_ROOT, 'worker-orchestrator/windows/SKILL.md');
const PLAYBOOK_SKILL_RES_POSIX = resolve(
  REPO_ROOT,
  'resources/worker-orchestrator/skill/worker-orchestrator-playbook/SKILL.md',
);
const PLAYBOOK_SKILL_RES_WIN = resolve(REPO_ROOT, 'resources/worker-orchestrator/windows/SKILL.md');
const WIN_LAUNCH_PY = resolve(REPO_ROOT, 'worker-orchestrator/windows/launch.py');
const EXCEPTIONS_JSON = resolve(REPO_ROOT, 'docs/specs/exceptions.json');
const PAYLOAD_MAP_JSON = resolve(REPO_ROOT, 'docs/specs/payload-map.json');
const PACKAGE_JSON = resolve(REPO_ROOT, 'package.json');

function countLines(text) {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function parseFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, 'Expected valid YAML frontmatter delimited by ---');
  return match[1];
}

// Construct forbidden patterns dynamically so this test file stays 100% hygiene-clean.
const FORBIDDEN_PATTERNS = [
  { name: 'personal-port', re: new RegExp('\\b41' + '74\\b') },
  { name: 'loopback-ip', re: new RegExp('127\\.0' + '\\.0\\.1') },
  { name: 'personal-project', re: new RegExp('\\bLead' + 'Hunter\\b', 'i') },
  { name: 'personal-donor', re: new RegExp('_don' + 'ors', 'i') },
  { name: 'personal-deploy-wrangler', re: new RegExp('\\bwrang' + 'ler\\b', 'i') },
  { name: 'personal-deploy-cloudflare', re: new RegExp('\\bCloud' + 'flare\\b', 'i') },
  { name: 'personal-user', re: new RegExp('\\btran' + 'huy\\b', 'i') },
  { name: 'hardcoded-linux-home', re: new RegExp('/' + 'ho' + 'me/', 'i') },
  { name: 'hardcoded-macos-home', re: new RegExp('/' + 'Us' + 'ers/', 'i') },
  { name: 'hardcoded-windows-home', re: new RegExp('[A-Za-z]:[/\\\\]' + 'Us' + 'ers[/\\\\]', 'i') },
];

function assertCleanPayload(label, text) {
  assert.equal(text.startsWith('\uFEFF'), false, `${label} must not start with UTF-8 BOM`);
  assert.equal(text.includes('\r\n'), false, `${label} must use LF line endings`);
  for (const { name, re } of FORBIDDEN_PATTERNS) {
    assert.equal(re.test(text), false, `${label} must not contain forbidden token (${name})`);
  }
}

test('Nano rule is byte-identical across all 4 source/resource POSIX & Windows copies, <= 45 lines, and has valid always_on frontmatter', () => {
  const posixBuf = readFileSync(RULE_POSIX);
  const copies = [
    ['worker-orchestrator/windows/worker-orchestrator.md', RULE_WIN],
    ['resources/worker-orchestrator/rule/worker-orchestrator.md', RULE_RES_POSIX],
    ['resources/worker-orchestrator/windows/worker-orchestrator.md', RULE_RES_WIN],
  ];
  for (const [label, filePath] of copies) {
    assert.equal(
      Buffer.compare(posixBuf, readFileSync(filePath)),
      0,
      `${label} must be byte-identical to worker-orchestrator/rule/worker-orchestrator.md`,
    );
  }

  const text = posixBuf.toString('utf8');
  const lines = countLines(text);
  assert.ok(lines >= 20 && lines <= 45, `Expected Nano rule between 20 and 45 lines, got ${lines}`);

  const fm = parseFrontmatter(text);
  assert.match(fm, /^trigger:\s*always_on$/m);
  assert.match(fm, /^description:\s*\S+/m);
});

test('Playbook SKILL.md is byte-identical across all 4 source/resource POSIX & Windows copies', () => {
  const baseBuf = readFileSync(PLAYBOOK_SKILL);
  const copies = [
    ['worker-orchestrator/windows/SKILL.md', PLAYBOOK_SKILL_WIN],
    ['resources/worker-orchestrator/skill/worker-orchestrator-playbook/SKILL.md', PLAYBOOK_SKILL_RES_POSIX],
    ['resources/worker-orchestrator/windows/SKILL.md', PLAYBOOK_SKILL_RES_WIN],
  ];
  for (const [label, filePath] of copies) {
    assert.equal(
      Buffer.compare(baseBuf, readFileSync(filePath)),
      0,
      `${label} must be byte-identical to worker-orchestrator/skill/worker-orchestrator-playbook/SKILL.md`,
    );
  }
});

test('Nano rule covers all 8 core orchestration rules', () => {
  const text = readFileSync(RULE_POSIX, 'utf8');

  for (let i = 1; i <= 8; i += 1) {
    assert.match(text, new RegExp(`^${i}\\.\\s+`, 'm'), `Missing numbered rule ${i}.`);
  }

  const requiredChecks = [
    ['Rule 1 (thin orchestrator & priority.json)', /worker-bridge[\s\S]*priority\.json/i],
    ['Rule 1 (dynamic READY workers, no hardcoding)', /READY[\s\S]*never hardcode/i],
    ['Rule 2 (startup scan & capabilities)', /worker-bridge --status --capabilities/],
    ['Rule 2 (project context & <=8 lines & 0 secrets)', /AGENTS\.md[\s\S]*\.agents\/skills\/[\s\S]*<=\s*8[\s\S]*0`?\s*secrets/i],
    ['Rule 3 (0-token repo-map & patch scope)', /repo-map[\s\S]*Allowed Files\s*<=\s*3[\s\S]*Action:\s*PATCH[\s\S]*--plan/i],
    ['Rule 4 (4 roles & independent fresh reviewer)', /`arch`[\s\S]*`code`[\s\S]*`ui`[\s\S]*`fast`[\s\S]*independent fresh/i],
    ['Rule 5 (token/cache flags & static-first <=35L)', /static-first[\s\S]*35[\s\S]*--raw[\s\S]*--max-tool-tokens[\s\S]*--no-agents-md/i],
    ['Rule 5 (exit 78 circuit breaker 150k / <100k)', /exit 78[\s\S]*150k[\s\S]*100k[\s\S]*fresh session[\s\S]*--resume/i],
    ['Rule 6 (parallel lots, BRIDGE_RUN, no --resume last)', /non-overlapping[\s\S]*BRIDGE_RUN[\s\S]*state\.md[\s\S]*result\.json[\s\S]*--resume last/i],
    ['Rule 7 (orch toggle & escape hatch)', /orch\s+on\/off\/status[\s\S]*Quota Panel/i],
    ['Rule 8 (on-demand playbook skill)', /worker-orchestrator-playbook\/SKILL\.md/],
  ];

  for (const [label, pattern] of requiredChecks) {
    assert.match(text, pattern, `Nano rule missing required coverage for ${label}`);
  }
});

test('On-demand Playbook SKILL.md is <= 200 LOC, has valid frontmatter, and includes all 5 practical templates', () => {
  const text = readFileSync(PLAYBOOK_SKILL, 'utf8');
  const lines = countLines(text);
  assert.ok(lines >= 60 && lines <= 200, `Expected SKILL.md between 60 and 200 LOC, got ${lines}`);

  const fm = parseFrontmatter(text);
  assert.match(fm, /^name:\s*worker-orchestrator-playbook$/m);
  assert.match(fm, /^description:\s*\S+/m);

  const sectionChecks = [
    ['Section 1 heading (Startup Scan)', /^##\s+1\.\s+Startup Scan/m],
    ['Section 1 content (capabilities, AGENTS.md, <=8 lines)', /worker-bridge --status --capabilities[\s\S]*AGENTS\.md[\s\S]*<=\s*8/i],
    ['Section 2 heading (0-Token repo-map -> --plan)', /^##\s+2\.\s+0-Token.*repo-map.*--plan/m],
    ['Section 2 cross-OS commands (POSIX + Windows launch.py)', /repo-map "<abs-repo-path>"[\s\S]*launch\.py"\s+repo-map/],
    ['Section 3 heading (Single-Wakeup Parallel Batching & run_workflow)', /^##\s+3\.\s+Single-Wakeup Parallel Batching.*run_workflow/m],
    ['Section 3 content (BRIDGE_RUN, zero overlap, no --resume last)', /BRIDGE_RUN[\s\S]*state\.md[\s\S]*result\.json[\s\S]*run_workflow[\s\S]*--resume last/i],
    ['Section 4 heading (Static-First Prompt Skeleton <=35 lines)', /^##\s+4\.\s+Static-First Prompt Skeleton.*35/m],
    ['Section 4 content (KV cache, Allowed Files, Action: PATCH)', /KV[\s\S]*Allowed Files[\s\S]*Action:\s*PATCH/i],
    ['Section 5 heading (Cache, Thinking & Circuit-Breaker exit 78)', /^##\s+5\.\s+Cache,\s*Thinking.*exit 78/m],
    ['Section 5 content (150k/100k, --raw, --max-tool-tokens, --thinking, fresh session)', /--thinking[\s\S]*--max-tool-tokens[\s\S]*--raw[\s\S]*150k[\s\S]*100k[\s\S]*fresh session/i],
  ];

  for (const [label, pattern] of sectionChecks) {
    assert.match(text, pattern, `SKILL.md missing required coverage for ${label}`);
  }
});

test('SKILL.md Section 4 skeleton <= 35 lines, run_command calls include toolSummary, launch.py subcmds are registered, and exceptions.json is empty', () => {
  const skillText = readFileSync(PLAYBOOK_SKILL, 'utf8');

  // 1. Section 4 ```text ... ``` skeleton block must be strictly <= 35 lines
  const sec4Start = skillText.search(/^##\s+4\./m);
  assert.notEqual(sec4Start, -1, 'Could not locate Section 4 in SKILL.md');
  const sec5Offset = skillText.slice(sec4Start).search(/^##\s+5\./m);
  const sec4Text = sec5Offset === -1 ? skillText.slice(sec4Start) : skillText.slice(sec4Start, sec4Start + sec5Offset);
  const skeletonMatch = sec4Text.match(/```text\n([\s\S]*?)\n```/);
  assert.ok(skeletonMatch, 'Could not locate ```text ... ``` skeleton block in Section 4');
  const skeletonLines = countLines(skeletonMatch[1]);
  assert.ok(skeletonLines > 0 && skeletonLines <= 35, `Expected Section 4 skeleton <= 35 lines, got ${skeletonLines}`);

  // 2. Every call_tool("run_command", ...) in SKILL.md must include "toolSummary"
  const runCmdCalls = [...skillText.matchAll(/call_tool\(\s*"run_command"\s*,\s*\{([\s\S]*?)\}\s*\)/g)];
  assert.ok(runCmdCalls.length >= 1, 'Expected at least one call_tool("run_command", ...) example in SKILL.md');
  for (const match of runCmdCalls) {
    assert.match(match[1], /"toolSummary"\s*:\s*"[^"]+"/, `Missing "toolSummary" in run_command call: ${match[0]}`);
  }

  // 3. Every launch.py <subcmd> documented in SKILL.md must be registered in launch.py:_COMMANDS
  const documentedSubcmds = new Set(
    [...skillText.matchAll(/launch\.py["']?\s+([a-z][a-z0-9-]*)/g)].map(m => m[1]),
  );
  for (const expected of ['worker-bridge', 'orch', 'repo-map']) {
    assert.ok(documentedSubcmds.has(expected), `Expected SKILL.md to document launch.py ${expected}`);
  }
  const launchSrc = readFileSync(WIN_LAUNCH_PY, 'utf8');
  const commandsBlock = launchSrc.match(/_COMMANDS\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(commandsBlock, 'Could not parse _COMMANDS in worker-orchestrator/windows/launch.py');
  const registeredSubcmds = new Set(
    [...commandsBlock[1].matchAll(/"([a-z][a-z0-9-]*)"\s*:/g)].map(m => m[1]),
  );
  for (const subcmd of documentedSubcmds) {
    assert.ok(
      registeredSubcmds.has(subcmd),
      `Documented launch.py subcommand "${subcmd}" is not registered in launch.py:_COMMANDS`,
    );
  }

  // 4. docs/specs/exceptions.json must have zero exceptions
  const exceptionsDoc = JSON.parse(readFileSync(EXCEPTIONS_JSON, 'utf8'));
  assert.ok(Array.isArray(exceptionsDoc.exceptions), 'exceptions.json must contain an exceptions array');
  assert.equal(exceptionsDoc.exceptions.length, 0, `Expected 0 exceptions in docs/specs/exceptions.json, found ${exceptionsDoc.exceptions.length}`);

  // 5. Every target, generated target, and manifest in payload-map.json must be listed in package.json "files"
  const payloadMap = JSON.parse(readFileSync(PAYLOAD_MAP_JSON, 'utf8'));
  const pkgFiles = new Set(JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')).files || []);
  const requiredVsixFiles = [
    ...(payloadMap.pairs || []).map(p => p.target),
    ...(payloadMap.generated || []).map(g => g.target),
    ...(payloadMap.manifests || []).map(m => (typeof m === 'string' ? m : m.path)),
  ];
  const missingFromVsix = requiredVsixFiles.filter(rel => !pkgFiles.has(rel));
  assert.deepEqual(
    missingFromVsix,
    [],
    `package.json "files" is missing payload-map entries: ${missingFromVsix.join(', ')}`,
  );
});

test('Nano rules and Playbook SKILL.md contain zero forbidden personal tokens and pass public hygiene scanner', () => {
  const payloads = [
    { path: 'virtual/rule/worker-orchestrator.md', content: readFileSync(RULE_POSIX, 'utf8') },
    { path: 'virtual/windows/worker-orchestrator.md', content: readFileSync(RULE_WIN, 'utf8') },
    { path: 'virtual/resources/rule/worker-orchestrator.md', content: readFileSync(RULE_RES_POSIX, 'utf8') },
    { path: 'virtual/resources/windows/worker-orchestrator.md', content: readFileSync(RULE_RES_WIN, 'utf8') },
    { path: 'virtual/skill/worker-orchestrator-playbook/SKILL.md', content: readFileSync(PLAYBOOK_SKILL, 'utf8') },
    { path: 'virtual/windows/SKILL.md', content: readFileSync(PLAYBOOK_SKILL_WIN, 'utf8') },
    { path: 'virtual/resources/skill/worker-orchestrator-playbook/SKILL.md', content: readFileSync(PLAYBOOK_SKILL_RES_POSIX, 'utf8') },
    { path: 'virtual/resources/windows/SKILL.md', content: readFileSync(PLAYBOOK_SKILL_RES_WIN, 'utf8') },
  ];

  for (const item of payloads) {
    assertCleanPayload(item.path, item.content);
  }

  // Pass virtual non-exempt paths so checkPublicHygiene validates every rule without bypassing via exceptions.json.
  const scan = checkPublicHygiene({ rootDir: REPO_ROOT, files: payloads });
  assert.equal(scan.ok, true, `Public hygiene violations:\n${scan.errors.join('\n')}`);
});
