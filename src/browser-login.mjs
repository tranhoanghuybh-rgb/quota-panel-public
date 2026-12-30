import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeDir, pathApi } from './platform.mjs';
import { augmentPosixPath } from './platform-paths.mjs';

const authorizePrefix = 'https://auth.openai.com/oauth/authorize?';
const WINDOWS_LOGIN_ARGS = ['-c', 'cli_auth_credentials_store="file"', 'login'];
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function isValidOpenAiAuthUrl(raw) {
  if (typeof raw !== 'string' ||
      !/^https:\/\/auth\.openai\.com(?::443)?\/oauth\/authorize(?:\?[\x21-\x7e]*)?$/i.test(raw) ||
      /[\s\\<>"`#]/u.test(raw)) return false;
  const url = URL.parse(raw);
  return url?.protocol === 'https:' && url.hostname === 'auth.openai.com' &&
    url.pathname === '/oauth/authorize' && !url.username && !url.password && !url.port;
}

function killWindowsTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const taskkill = pathApi.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
      shell: false, windowsHide: true, stdio: 'ignore',
    });
    killer.once('error', () => {});
    killer.once('close', code => { if (code !== 0) child.kill(); resolve(); });
  });
}

function runWindowsBrowserLogin(binary, directory, browserArgs, signal) {
  const cli = spawn(binary.command, [...binary.args, ...WINDOWS_LOGIN_ARGS], {
    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CODEX_HOME: directory, BROWSER: pathApi.join(directory, 'no-browser') },
  });
  return new Promise(resolve => {
    let opening;
    let stopping;
    const fallbackTimer = setTimeout(() => stop('fallback'), 10_000);
    const cancel = () => stop('cancelled');

    function stop(outcome) {
      if (stopping) return;
      clearTimeout(fallbackTimer);
      stopping = killWindowsTree(cli).then(() => outcome);
    }

    function inspect(line) {
      if (opening || stopping) return;
      const url = line.match(/https:\/\/[^\s]+/gi)?.find(isValidOpenAiAuthUrl);
      if (!url) return;
      const [exe, ...args] = browserArgs;
      const browser = spawn(exe, [...args, url], {
        shell: false, detached: true, stdio: 'ignore', windowsHide: false,
      });
      opening = new Promise(resolveBrowser => {
        browser.once('error', () => {
          stop('fallback');
          resolveBrowser(false);
        });
        browser.once('spawn', () => {
          clearTimeout(fallbackTimer);
          browser.unref();
          resolveBrowser(true);
        });
      });
    }

    for (const stream of [cli.stdout, cli.stderr]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        if (opening || stopping) { pending = ''; return; }
        const lines = (pending + chunk).split('\n');
        pending = lines.pop().slice(-16_384);
        for (const line of lines) inspect(line);
      });
      stream.on('end', () => inspect(pending));
    }

    cli.once('error', () => stop('fallback'));
    cli.once('close', async code => {
      clearTimeout(fallbackTimer);
      const launched = await opening;
      signal.removeEventListener('abort', cancel);
      const outcome = launched ? (code === 0 ? 'success' : 'failed') : 'fallback';
      resolve(stopping ? await stopping : outcome);
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export async function createWindowsBrowserLogin(binary, home = homeDir()) {
  let directory;
  for (let number = 1; ; number++) {
    directory = pathApi.join(home, number === 1 ? '.codex' : `.codex-acc${number}`);
    try {
      await mkdir(directory);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  const cancellation = new AbortController();
  let run;
  let disposal;
  return {
    options: {
      name: 'Đăng nhập Codex',
      shellPath: binary.command,
      shellArgs: [...binary.args, ...WINDOWS_LOGIN_ARGS],
      env: { CODEX_HOME: directory, BROWSER: null },
      isTransient: true,
    },
    launch(browserArgs) {
      if (cancellation.signal.aborted) return Promise.resolve('cancelled');
      run ??= runWindowsBrowserLogin(binary, directory, browserArgs, cancellation.signal);
      return run;
    },
    dispose({ keepProfile = false } = {}) {
      disposal ??= (async () => {
        cancellation.abort();
        await run;
        // Codex owns any files it created. Only release an empty reservation.
        if (!keepProfile) await rmdir(directory).catch(() => {});
      })();
      return disposal;
    },
  };
}

const terminalScript = String.raw`
set -o pipefail
run_bridge() {
  if [[ "$(uname -s)" == Linux ]] && command -v script >/dev/null; then
    script -q -e -f -c 'exec "$QUOTA_CODEX_BRIDGE" --add-account' /dev/null
  else
    "$QUOTA_CODEX_BRIDGE" --add-account
  fi
}
url_pattern='https://auth\.openai\.com/oauth/authorize\?[a-zA-Z0-9._~:/?@!$&()*+,;=%-]+'
run_bridge 2>&1 | while IFS= read -r line || [[ -n $line ]]; do
  printf '%s\n' "$line"
  if [[ $line =~ $url_pattern ]]; then
    printf '%s' "$BASH_REMATCH" > "$QUOTA_BROWSER_DIR/url.tmp.$$"
    mv -f -- "$QUOTA_BROWSER_DIR/url.tmp.$$" "$QUOTA_BROWSER_DIR/url"
  fi
done
`;

export async function createBrowserLogin(bridge, args, onUrl) {
  const browserArgs = Array.isArray(args) ? args.filter(Boolean) : [];
  const directory = await mkdtemp(join(tmpdir(), 'quota-panel-'));
  const launcher = join(directory, 'open-browser');
  const urlFile = join(directory, 'url');
  let watcher;
  let disposed = false;
  async function dispose() {
    disposed = true;
    watcher?.close();
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  try {
    const capture = 'if [ -n "$QUOTA_BROWSER_DIR" ]; then printf \'%s\' "$1" > "$QUOTA_BROWSER_DIR/url.tmp.$$" && mv -f -- "$QUOTA_BROWSER_DIR/url.tmp.$$" "$QUOTA_BROWSER_DIR/url"; fi';
    const launch = browserArgs.length
      ? `exec ${browserArgs.map(quote).join(' ')} "$1" </dev/null >/dev/null 2>&1 &` : 'exit 0';
    await writeFile(launcher, ['#!/bin/sh', `case "$1" in ${quote(authorizePrefix)}*) ;; *) exit 1 ;; esac`,
      capture, launch, ''].join('\n'), { mode: 0o700 });
    await symlink('open-browser', join(directory, 'xdg-open'));
    watcher = watch(directory, async (_event, filename) => {
      if (filename !== 'url') return;
      const url = await readFile(urlFile, 'utf8').catch(() => '');
      if (!disposed && url.startsWith(authorizePrefix)) onUrl(url);
    });
    watcher.on('error', () => watcher.close());
    const basePath = augmentPosixPath(process.env) || process.env.PATH || '/usr/bin:/bin';
    return {
      options: {
        name: 'Codex Bridge',
        shellPath: '/bin/bash',
        shellArgs: ['-c', terminalScript],
        env: {
          BROWSER: launcher,
          PATH: `${directory}:${basePath}`,
          QUOTA_BROWSER_DIR: directory,
          QUOTA_CODEX_BRIDGE: bridge,
        },
      },
      open(url) {
        if (!browserArgs.length) return Promise.reject(Object.assign(new Error('Browser unavailable'), { code: 'BROWSER_UNAVAILABLE' }));
        return new Promise((resolve, reject) => {
          const [command, ...options] = browserArgs;
          const child = spawn(command, [...options, url], { detached: true, stdio: 'ignore' });
          child.once('error', reject);
          child.once('exit', code => code === 0 ? resolve() : reject(new Error('Browser launch failed')));
          child.once('spawn', () => {
            // Browser processes can stay open for the duration of the desktop session.
            const timer = setTimeout(resolve, 500);
            timer.unref();
            child.once('exit', () => clearTimeout(timer));
            child.unref();
          });
        });
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
