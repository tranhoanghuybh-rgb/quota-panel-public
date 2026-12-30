import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WINDOWS_ALLOWLIST, buildWindowsManifest } from './windows-payload.mjs';

const styles = await readFile(new URL('./panel/styles.css', import.meta.url), 'utf8');
const html = (await readFile(new URL('./panel.html', import.meta.url), 'utf8')).replace('/* panel-styles */', () => `\n${styles}\n`);
const dist = new URL('../dist/', import.meta.url);

async function buildPanel(entry, output, nonce = '') {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    minify: true,
    legalComments: 'inline',
  });
  const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const page = nonce ? html.replace('/* vscode-login-style */', `
  #login-link { margin: 12px 0; padding: 10px; border: 1px solid var(--line); border-radius: 6px; }
  #login-link label { display: block; margin-bottom: 5px; }
  #login-url { width: 100%; padding: 5px 7px; font: inherit;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--line)); }
  #login-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  #copy-login { color: var(--vscode-button-secondaryForeground);
    background: var(--vscode-button-secondaryBackground);
    border-color: var(--vscode-button-border, var(--vscode-contrastBorder, transparent)); }
  #copy-login:hover { background: var(--vscode-button-secondaryHoverBackground); }`)
    .replace('<!-- vscode-login-controls -->', `<section id="login-link" hidden>
      <label id="login-url-label" for="login-url">Liên kết đăng nhập</label>
      <input id="login-url" type="text" readonly spellcheck="false">
      <div id="login-actions">
        <button id="open-login" type="button">Mở bằng trình duyệt đã chọn</button>
        <button id="copy-login" type="button">Sao chép liên kết</button>
      </div>
    </section>`)
    .replace('<!-- login-help-text -->', 'Chọn trình duyệt và hồ sơ để đăng nhập tài khoản.')
    .replace('<style>', `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  :root { --color-text-primary: var(--vscode-foreground); --color-background-primary: var(--vscode-sideBar-background); }
  #pool-list li { overflow-x: auto; }`) : html.replace('/* vscode-login-style */', '')
    .replace('<!-- vscode-login-controls -->', '')
    .replace('<!-- login-help-text -->',
      'Dùng hồ sơ trình duyệt riêng cho từng tài khoản khi mở liên kết từ terminal.');
  const nonceAttribute = nonce ? ` nonce="${nonce}"` : '';
  await writeFile(new URL(output, dist),
    page.replace('<!-- panel-script -->', () => `<script type="module"${nonceAttribute}>${script}</script>`));
}

async function buildOrchestrator() {
  const source = new URL('../worker-orchestrator/', import.meta.url);
  const target = new URL('../resources/worker-orchestrator/', import.meta.url);
  await Promise.all(['bin/', 'rule/', 'skill/worker-orchestrator-playbook/'].map(dir => mkdir(new URL(dir, target), { recursive: true })));
  const files = [
    'bin/anthropic_adapter.py', 'bin/api-bridge', 'bin/bridge_budget.py', 'bin/bridge_platform.py',
    'bin/bridge_pools.py', 'bin/bridge_slots.py', 'bin/bridge_state.py', 'bin/claude-bridge',
    'bin/cline-bridge', 'bin/cline_profiles.py', 'bin/codex-bridge', 'bin/gemini-bridge',
    'bin/native_profiles.py', 'bin/orch', 'bin/repo-map', 'bin/repo_map.mjs', 'bin/worker-bridge',
    'rule/worker-orchestrator.md', 'skill/worker-orchestrator-playbook/SKILL.md',
  ];
  await Promise.all(files.map(async file => {
    const destination = new URL(file, target);
    await copyFile(new URL(file, source), destination);
    await chmod(destination, file.startsWith('bin/') ? 0o755 : 0o644);
  }));

  // Keep the upstream backup behavior and limit this package to CLI installation.
  // The host runs its own status check with an isolated HOME.
  let script = await readFile(new URL('install.sh', source), 'utf8');
  const removals = [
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
  for (const pattern of removals) {
    if (!pattern.test(script)) throw new Error(`Review the embedded worker installer after upstream changes: ${pattern}`);
    script = script.replace(pattern, '');
  }
  script = script.replace('--no-global) global=0 ;;', '--no-global) ;;');
  const installer = new URL('install.sh', target);
  await writeFile(installer, script);
  await chmod(installer, 0o755);
  const sha256 = createHash('sha256').update(script).digest('hex');
  await writeFile(new URL('manifest.json', target), JSON.stringify({ sha256 }) + '\n');
}

async function buildWindowsOrchestrator() {
  const source = new URL('../worker-orchestrator/windows/', import.meta.url);
  const target = new URL('../resources/worker-orchestrator/windows/', import.meta.url);
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const manifest = buildWindowsManifest(fileURLToPath(source), { version });
  await mkdir(target, { recursive: true });
  await Promise.all(WINDOWS_ALLOWLIST.map(file =>
    copyFile(new URL(file, source), new URL(file, target))));
  const manifestJson = JSON.stringify(manifest) + '\n';
  await writeFile(new URL('manifest.json', target), manifestJson);
  return createHash('sha256').update(manifestJson).digest('hex');
}

await mkdir(dist, { recursive: true });
if (process.argv.includes('--vsix')) {
  const windowsPayloadDigest = await buildWindowsOrchestrator();
  await Promise.all([
    buildOrchestrator(),
    buildPanel('./panel-vscode.mjs', 'panel-vscode.html', '__QUOTA_NONCE__'),
    build({
      absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
      entryPoints: ['src/extension.mjs'],
      outfile: 'dist/extension.cjs',
      bundle: true,
      platform: 'node',
      target: 'node22',
      external: ['vscode'],
      define: {
        'import.meta.url': '__extensionModuleUrl',
        __WINDOWS_PAYLOAD_DIGEST__: JSON.stringify(windowsPayloadDigest),
      },
      banner: { js: "const __extensionModuleUrl = require('node:url').pathToFileURL(__filename).href;" },
    }),
  ]);
} else {
  await buildPanel('./panel-mcp.mjs', 'panel.html');
}
