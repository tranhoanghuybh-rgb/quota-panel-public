import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkPublicHygiene } from '../scripts/check-public-hygiene.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_SH = join(REPO_ROOT, 'install.sh');
const INSTALL_PS1 = join(REPO_ROOT, 'install.ps1');
const README_EN = join(REPO_ROOT, 'README.md');
const README_VI = join(REPO_ROOT, 'README.vi.md');
const AGENT_DOC = join(REPO_ROOT, 'docs', 'specs', 'install-agent.md');

function countLines(text) {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function findPosixTool(name) {
  for (const dir of ['/usr/bin', '/bin']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function createMinimalPosixBin(rootDir) {
  const binDir = join(rootDir, 'posix-bin');
  mkdirSync(binDir, { recursive: true });
  for (const tool of ['awk', 'basename', 'cp', 'dirname', 'mkdir', 'mktemp', 'rm', 'sh', 'sha256sum', 'shasum', 'tr']) {
    const found = findPosixTool(tool);
    if (found) {
      symlinkSync(found, join(binDir, tool));
    }
  }
  return binDir;
}

function writeStubCurl(binDir, payloadPath) {
  const stubPath = join(binDir, 'curl');
  const script = [
    '#!/bin/sh',
    'set -eu',
    'OUT=""',
    'while [ "$#" -gt 0 ]; do',
    '    if [ "$1" = "-o" ]; then',
    '        OUT="$2"',
    '        shift 2',
    '    else',
    '        shift 1',
    '    fi',
    'done',
    `cp '${payloadPath.replace(/'/g, "'\\''")}' "$OUT"`,
    '',
  ].join('\n');
  writeFileSync(stubPath, script, 'utf8');
  chmodSync(stubPath, 0o755);
  return stubPath;
}

function writeStubCli(binDir, logPath, name = 'antigravity') {
  mkdirSync(binDir, { recursive: true });
  const stubPath = join(binDir, name);
  const script = [
    '#!/bin/sh',
    'set -eu',
    `LOG_FILE='${logPath.replace(/'/g, "'\\''")}'`,
    'for arg in "$@"; do',
    '    printf "%s\\n" "$arg" >> "$LOG_FILE"',
    'done',
    '',
  ].join('\n');
  writeFileSync(stubPath, script, 'utf8');
  chmodSync(stubPath, 0o755);
  return stubPath;
}

test('install.sh stays within 115 LOC, uses POSIX /bin/sh + set -eu, and augments PATH', () => {
  const content = readFileSync(INSTALL_SH, 'utf8');
  const loc = countLines(content);
  assert.ok(loc <= 115, `install.sh has ${loc} LOC (limit: 115)`);
  assert.match(content, /^#!\/bin\/sh\r?\nset -eu/m);
  assert.match(content, /\/opt\/homebrew\/bin/);
  assert.match(content, /\/usr\/local\/bin/);
  assert.match(content, /\/snap\/antigravity-ide-snap\/current\/usr\/share\/antigravity-ide\/bin/);
  assert.match(content, /\/snap\/bin/);
  assert.match(content, /\$HOME\/\.local\/bin/);
  assert.match(content, /--vsix/);
  assert.match(content, /--version/);
  assert.match(content, /sha256sum/);
  assert.match(content, /shasum -a 256/);
});

test('install.sh passes sh -n syntax check', { skip: process.platform === 'win32' }, () => {
  const res = spawnSync('sh', ['-n', INSTALL_SH], { encoding: 'utf8' });
  assert.equal(res.status, 0, `sh -n failed: ${res.stderr}`);
});

test('install.sh --vsix installs from spaced and Unicode paths in isolated HOME via stub CLI', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'quota-install-sh-'));
  try {
    const fakeHome = join(root, 'Nhà của tôi (test)');
    const vsixDir = join(fakeHome, 'Tải xuống & VSIX');
    const fakeVsix = join(vsixDir, 'quota panel v1.1.vsix');
    const logPath = join(root, 'cli-args.log');
    mkdirSync(vsixDir, { recursive: true });
    writeFileSync(fakeVsix, 'fake-vsix-payload', 'utf8');

    const posixBin = createMinimalPosixBin(root);
    writeStubCli(join(fakeHome, '.local', 'bin'), logPath);

    const res = spawnSync('sh', [INSTALL_SH, '--vsix', fakeVsix], {
      encoding: 'utf8',
      env: {
        HOME: fakeHome,
        PATH: posixBin,
        TMPDIR: root,
      },
    });

    assert.equal(res.status, 0, `install.sh failed: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.equal(existsSync(fakeVsix), true, 'local VSIX file must not be deleted');
    const recorded = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(recorded, ['--install-extension', fakeVsix, '--force']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('install.sh fails closed when remote download has no SHA-256 and rejects missing local VSIX', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'quota-install-fail-'));
  try {
    const posixBin = createMinimalPosixBin(root);
    const noSha = spawnSync('sh', [INSTALL_SH, '--version', 'v1.1.0'], {
      encoding: 'utf8',
      env: { HOME: root, PATH: posixBin, TMPDIR: root },
    });
    assert.notEqual(noSha.status, 0, 'remote install without SHA-256 must fail closed');
    assert.match(noSha.stderr, /SHA-256/i);

    const missing = spawnSync('sh', [INSTALL_SH, '--vsix', join(root, 'missing.vsix')], {
      encoding: 'utf8',
      env: { HOME: root, PATH: posixBin, TMPDIR: root },
    });
    assert.notEqual(missing.status, 0, 'missing local VSIX must fail');
    assert.match(missing.stderr, /not found/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('install.sh remote mode verifies SHA-256 (passes on match, aborts on mismatch) and cleans temp dir', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'quota-install-sha-'));
  try {
    const fakeHome = join(root, 'home');
    const scratchTmp = join(root, 'tmp');
    const payload = join(root, 'release.vsix');
    const logPath = join(root, 'cli.log');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(scratchTmp, { recursive: true });
    writeFileSync(payload, 'verified-release-vsix-bytes', 'utf8');
    const goodSha = createHash('sha256').update('verified-release-vsix-bytes').digest('hex').toUpperCase();

    const posixBin = createMinimalPosixBin(root);
    writeStubCurl(posixBin, payload);
    writeStubCli(join(fakeHome, '.local', 'bin'), logPath);

    const bad = spawnSync('sh', [INSTALL_SH, '--version', 'v1.1.0', '--sha256', '0'.repeat(64)], {
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: posixBin, TMPDIR: scratchTmp },
    });
    assert.notEqual(bad.status, 0, 'mismatched SHA-256 must abort');
    assert.match(bad.stderr, /SHA-256 mismatch/i);
    assert.equal(existsSync(logPath), false, 'CLI must not be called on SHA-256 mismatch');
    assert.deepEqual(readdirSync(scratchTmp), [], 'temp dir must be cleaned up on failure');

    const ok = spawnSync('sh', [INSTALL_SH, '--version', 'v1.1.0', '--sha256', goodSha], {
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: posixBin, TMPDIR: scratchTmp },
    });
    assert.equal(ok.status, 0, `matching SHA-256 failed: ${ok.stderr}`);
    const recorded = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(recorded[0], '--install-extension');
    assert.match(recorded[1], /quota-panel\.vsix$/);
    assert.equal(recorded[2], '--force');
    assert.deepEqual(readdirSync(scratchTmp), [], 'temp dir must be cleaned up on success');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('install.sh discovers Snap Antigravity IDE binary via Snap PATH entries', { skip: process.platform === 'win32' }, () => {
  const content = readFileSync(INSTALL_SH, 'utf8');
  const loopMatch = content.match(/for extra in [\s\S]*?; do/);
  assert.ok(loopMatch, 'install.sh must contain a `for extra in ...; do` PATH loop');
  assert.match(loopMatch[0], /\/snap\/antigravity-ide-snap\/current\/usr\/share\/antigravity-ide\/bin/);
  assert.match(loopMatch[0], /\/snap\/bin\b/);

  const root = mkdtempSync(join(tmpdir(), 'quota-install-snap-'));
  try {
    const fakeHome = join(root, 'home');
    const fakeVsix = join(root, 'quota-panel.vsix');
    const snapIdeBin = join(root, 'snap', 'antigravity-ide-snap', 'current', 'usr', 'share', 'antigravity-ide', 'bin');
    const snapBin = join(root, 'snap', 'bin');
    const ideLog = join(root, 'snap-ide.log');
    const snapBinLog = join(root, 'snap-bin.log');
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(fakeVsix, 'snap-vsix-payload', 'utf8');

    const posixBin = createMinimalPosixBin(root);
    const remappedLoop = loopMatch[0].replace(
      /(?<=[\s"])\/(opt|usr|snap|Applications)\//g,
      (_, prefix) => `${root}/${prefix}/`,
    );
    assert.notEqual(remappedLoop, loopMatch[0], 'Snap PATH entries must be present to remap');
    const tempInstaller = join(root, 'install.sh');
    writeFileSync(tempInstaller, content.replace(loopMatch[0], remappedLoop), 'utf8');
    chmodSync(tempInstaller, 0o755);

    const ideStub = writeStubCli(snapIdeBin, ideLog, 'antigravity-ide');
    writeStubCli(snapBin, snapBinLog, 'code');

    const resIde = spawnSync('sh', [tempInstaller, '--vsix', fakeVsix], {
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: posixBin, TMPDIR: root },
    });
    assert.equal(resIde.status, 0, `Snap IDE discovery failed: ${resIde.stderr}`);
    assert.deepEqual(readFileSync(ideLog, 'utf8').trim().split(/\r?\n/), ['--install-extension', fakeVsix, '--force']);
    assert.equal(existsSync(snapBinLog), false, 'antigravity-ide from Snap must take precedence over code');

    rmSync(ideStub);
    const resSnapBin = spawnSync('sh', [tempInstaller, '--vsix', fakeVsix], {
      encoding: 'utf8',
      env: { HOME: fakeHome, PATH: posixBin, TMPDIR: root },
    });
    assert.equal(resSnapBin.status, 0, `/snap/bin discovery failed: ${resSnapBin.stderr}`);
    assert.deepEqual(readFileSync(snapBinLog, 'utf8').trim().split(/\r?\n/), ['--install-extension', fakeVsix, '--force']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('install.ps1 stays within 115 LOC and is strictly compatible with PowerShell 5.1 and 7', () => {
  const content = readFileSync(INSTALL_PS1, 'utf8');
  const loc = countLines(content);
  assert.ok(loc <= 115, `install.ps1 has ${loc} LOC (limit: 115)`);

  assert.match(content, /param\s*\(/i);
  assert.match(content, /\[string\]\$VsixPath\s*=\s*''/);
  assert.match(content, /\[string\]\$Version\s*=\s*'v1\.2\.0'/);
  assert.match(content, /\[string\]\$ExpectedSha256\s*=\s*''/);
  assert.match(content, /\[Net\.ServicePointManager\]::SecurityProtocol\s*=\s*\[Net\.SecurityProtocolType\]::Tls12/);
  assert.match(content, /-UseBasicParsing/);
  assert.match(content, /Get-FileHash\s+-LiteralPath/);
  assert.match(content, /Test-Path\s+-LiteralPath/);
  assert.match(content, /Resolve-Path\s+-LiteralPath/);
  assert.match(content, /Copy-Item\s+-LiteralPath/);
  assert.match(content, /Remove-Item\s+-LiteralPath/);

  assert.doesNotMatch(content, /\?\?/, 'PS7 null-coalescing operator ?? is forbidden for PS 5.1');
  assert.doesNotMatch(content, /\?\./, 'PS7 null-conditional operator ?. is forbidden for PS 5.1');
  assert.doesNotMatch(content, /&&/, 'PS7 pipeline chain operator && is forbidden for PS 5.1');
  assert.doesNotMatch(content, /\|\|/, 'PS7 pipeline chain operator || is forbidden for PS 5.1');
  assert.doesNotMatch(content, /\?[^?\r\n]+:/, 'PS7 ternary operator ? : is forbidden for PS 5.1');
  assert.doesNotMatch(content, /Get-FileHash\s+-Path\b/, 'Use -LiteralPath instead of -Path in Get-FileHash');
});

test('install.ps1 parses cleanly in Windows PowerShell when running on win32', { skip: process.platform !== 'win32' }, () => {
  const parseCmd = [
    '$errors = $null;',
    `[void][System.Management.Automation.Language.Parser]::ParseFile('${INSTALL_PS1.replace(/'/g, "''")}', [ref]$null, [ref]$errors);`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join(' ');
  execFileSync('powershell', ['-NoProfile', '-Command', parseCmd], { stdio: 'pipe' });
});

test('README.md, README.vi.md, and docs/specs/install-agent.md cover required install methods, notices, and pass hygiene', () => {
  const en = readFileSync(README_EN, 'utf8');
  const vi = readFileSync(README_VI, 'utf8');
  const agent = readFileSync(AGENT_DOC, 'utf8');

  assert.equal(en.split(/\r?\n/)[0], 'English | [Tiếng Việt](README.vi.md)');
  assert.equal(vi.split(/\r?\n/)[0], '[English](README.md) | Tiếng Việt');

  for (const [label, doc] of [['README.md', en], ['README.vi.md', vi]]) {
    assert.match(doc, /Download ZIP/i, `${label} must document Download ZIP`);
    assert.match(doc, /docs\/specs\/install-agent\.md/, `${label} must reference docs/specs/install-agent.md`);
    assert.match(doc, /install\.sh/, `${label} must document install.sh`);
    assert.match(doc, /install\.ps1/, `${label} must document install.ps1`);
    assert.match(doc, /Install from VSIX/i, `${label} must document manual VSIX install`);
    assert.match(doc, /extensionKind/i, `${label} must explain Remote/Cloud Workspace support`);
    assert.match(doc, /CORS/i, `${label} must explain why pure-browser Web is not supported`);
    assert.match(doc, /Cmd\+Shift\+N/, `${label} must include macOS incognito shortcut`);
    assert.match(doc, /Ctrl\+Shift\+N/, `${label} must include Windows/Linux incognito shortcut`);
    assert.match(doc, /deploy\.com/, `${label} must mention reseller example deploy.com`);
    assert.match(doc, /Cline CLI/i, `${label} must mention Cline CLI for real coding tasks`);
    assert.match(doc, /SecretStorage/, `${label} must mention SecretStorage`);
    assert.match(doc, /PolyForm Noncommercial 1\.0\.0/, `${label} must state PolyForm Noncommercial 1.0.0 license`);
    assert.match(doc, /src\/activity\.svg/, `${label} must reference sidebar icon`);
  }

  assert.match(en, /Read docs\/specs\/install-agent\.md and install Quota Panel for me\./);
  assert.match(en, /Not Supported/i);
  assert.match(vi, /Đọc docs\/specs\/install-agent\.md và tự cài đặt Quota Panel giúp tôi\./);
  assert.match(vi, /Không hỗ trợ/i);

  assert.match(agent, /Node\.js.*22/i);
  assert.match(agent, /\.agent-bridge-backups/);
  assert.match(agent, /npm ci/);
  assert.match(agent, /npm run build:vsix/);
  assert.match(agent, /\.\/install\.sh --vsix dist\/quota-panel\.vsix/);
  assert.match(agent, /powershell -ExecutionPolicy Bypass -File \.\\install\.ps1 -VsixPath dist\\quota-panel\.vsix/);
  assert.match(agent, /Reload Window/i);
  assert.match(agent, /NEVER ask the user to paste API keys/i);

  const hygiene = checkPublicHygiene({
    files: [
      { path: 'README.md', content: en },
      { path: 'README.vi.md', content: vi },
      { path: 'docs/specs/install-agent.md', content: agent },
      { path: 'install.sh', content: readFileSync(INSTALL_SH, 'utf8') },
      { path: 'install.ps1', content: readFileSync(INSTALL_PS1, 'utf8') },
      { path: 'src/install-scripts.test.mjs', content: readFileSync(fileURLToPath(import.meta.url), 'utf8') },
    ],
  });
  assert.equal(hygiene.ok, true, `Public hygiene failed:\n${hygiene.errors.join('\n')}`);
});
