import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK_NAMES = ['pre-commit', 'commit-msg', 'pre-push'];

export function installHooks(rootDir = process.cwd()) {
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
    cwd: rootDir,
    stdio: 'pipe',
  });

  const configured = [];
  for (const name of HOOK_NAMES) {
    const hookPath = resolve(rootDir, '.githooks', name);
    if (!existsSync(hookPath)) {
      throw new Error(`Missing hook script: .githooks/${name}`);
    }
    if (process.platform !== 'win32') {
      chmodSync(hookPath, 0o755);
    }
    configured.push(`.githooks/${name}`);
  }

  return { ok: true, hooksPath: '.githooks', hooks: configured };
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (isMain()) {
  try {
    const res = installHooks(process.cwd());
    console.log(`[install-hooks] Configured core.hooksPath=${res.hooksPath} (${res.hooks.join(', ')})`);
  } catch (err) {
    console.error(`[install-hooks] FAILED: ${err.message}`);
    process.exit(1);
  }
}
