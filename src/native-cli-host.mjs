import { buildAgentPrompt } from './agent-prompts.mjs';
import { buildClaudeLoginCommand, discoverClaudeProfiles, parseClaudeProfileId } from './claude-cli.mjs';
import { buildGeminiLoginCommand, discoverGeminiProfiles, parseGeminiProfileId } from './gemini-cli.mjs';
import { cleanupEmptyProfileDir, resolveNativeCliLaunch } from './native-cli-launch.mjs';

const CLI_META = Object.freeze({
  claude: {
    label: 'Claude Code CLI', title: 'Claude', envVar: 'CLAUDE_CONFIG_DIR',
    install: 'npm install -g @anthropic-ai/claude-code',
    build: buildClaudeLoginCommand, discover: discoverClaudeProfiles, parse: parseClaudeProfileId,
  },
  gemini: {
    label: 'Gemini CLI', title: 'Gemini', envVar: 'GEMINI_CLI_HOME',
    install: 'npm install -g @google/gemini-cli',
    build: buildGeminiLoginCommand, discover: discoverGeminiProfiles, parse: parseGeminiProfileId,
  },
});

function statTarget(target, filesystem) {
  try {
    if (typeof filesystem.lstatSync === 'function') return filesystem.lstatSync(target);
    if (typeof filesystem.statSync === 'function') return filesystem.statSync(target);
  } catch {}
  return null;
}

function pickNextAccount(meta, requested, { home, platformName, filesystem, snapshot, pendingTerminals }) {
  if (requested !== undefined && requested !== null && requested !== '') {
    if (Number.isSafeInteger(requested) && requested >= 1) return `acc${requested}`;
    const trimmed = typeof requested === 'string' ? requested.trim() : '';
    const acc = /^acc([1-9]\d*)$/.exec(trimmed);
    return meta.parse(trimmed)?.account ?? (acc ? `acc${Number(acc[1])}` : null);
  }
  const rowNums = (Array.isArray(snapshot?.rows) ? snapshot.rows : []).map(r => meta.parse(r?.id)?.number).filter(Boolean);
  const hiddenNums = (Array.isArray(snapshot?.hidden) ? snapshot.hidden : []).map(id => meta.parse(id)?.number).filter(Boolean);
  const pendingNums = [...pendingTerminals.values()].map(item => meta.parse(item.spec.id)?.number).filter(Boolean);
  const authedNums = meta.discover({ home, filesystem, platform: platformName }).filter(p => p.hasAuth).map(p => p.number);
  return `acc${Math.max(0, ...authedNums, ...rowNums, ...hiddenNums, ...pendingNums) + 1}`;
}

function ensureTerminalCloseHook(ctx) {
  if (ctx.terminalCloseSub || typeof ctx.vscode?.window?.onDidCloseTerminal !== 'function') return;
  ctx.terminalCloseSub = ctx.vscode.window.onDidCloseTerminal(closed => {
    const entry = ctx.pendingCliTerminals.get(closed);
    if (!entry) return;
    ctx.pendingCliTerminals.delete(closed);
    const { provider, meta, spec, existedBefore, panel } = entry;
    const found = meta.discover({ home: ctx.home(), filesystem: ctx.filesystem, platform: ctx.platformName })
      .find(p => p.id === spec.id);
    const hasAuth = Boolean(found?.hasAuth);
    if (!existedBefore && !hasAuth) {
      cleanupEmptyProfileDir(spec.profileHome, ctx.filesystem, ctx.isWin);
    }
    void Promise.resolve(ctx.onNativeCliClosed?.({
      provider, id: spec.id, account: spec.account, hasAuth, exitCode: closed?.exitStatus?.code ?? null, panel,
    })).catch(() => {});
  });
}

async function reportMissingCli(ctx, meta, fail) {
  const isVi = ctx.locale() === 'vi';
  const message = isVi ? `Chưa tìm thấy ${meta.label}. Cài bằng: ${meta.install}` : `${meta.label} not found. Install with: ${meta.install}`;
  const copyBtn = isVi ? 'Sao chép lệnh cài' : 'Copy install command';
  const askAntigravityBtn = isVi ? 'Nhờ Antigravity cài' : 'Ask Antigravity to install';
  const choice = await ctx.vscode?.window?.showWarningMessage?.(message, copyBtn, askAntigravityBtn);
  if (choice === copyBtn) {
    await ctx.vscode?.env?.clipboard?.writeText?.(meta.install);
  } else if (choice === askAntigravityBtn) {
    const prompt = buildAgentPrompt('install_cli', {
      locale: ctx.locale(), platform: ctx.platformName, missingTools: [meta.title],
    });
    await ctx.vscode?.env?.clipboard?.writeText?.(prompt);
  }
  return fail('cli_not_found', { installCommand: meta.install, message });
}

export async function handleAddNativeCli(ctx, msg, panel, { payloadOf, post }) {
  const payload = payloadOf(msg);
  const provider = String(payload?.provider ?? '').trim().toLowerCase();
  const meta = Object.hasOwn(CLI_META, provider) ? CLI_META[provider] : null;
  const fail = (reason, extra = {}) => post(panel, { type: 'nativeCliAccountResult', callId: msg?.callId, ok: false, provider, reason, ...extra });
  if (!meta) return fail('invalid_provider');
  const account = pickNextAccount(meta, payload?.account, {
    home: ctx.home(), platformName: ctx.platformName, filesystem: ctx.filesystem,
    snapshot: ctx.getSnapshot?.(), pendingTerminals: ctx.pendingCliTerminals,
  });
  if (!account) return fail('invalid_account');
  const forced = typeof ctx.resolveCliBinary === 'function' ? ctx.resolveCliBinary(provider) : undefined;
  const spec = meta.build({ account, home: ctx.home(), binary: forced || undefined, platform: ctx.platformName, env: ctx.env(), filesystem: ctx.filesystem });
  const launch = forced !== undefined
    ? (forced ? { shellPath: forced, shellArgs: [...spec.args] } : null)
    : resolveNativeCliLaunch({ provider, command: spec.command, args: spec.args, home: ctx.home(), isWin: ctx.isWin, env: ctx.env(), filesystem: ctx.filesystem });
  if (!launch) return reportMissingCli(ctx, meta, fail);
  if (provider === 'gemini' && /(?:^|[\\/])\.gemini(?:[\\/]|$)/i.test(spec.profileHome)) return fail('unsafe_profile_home');
  const prevStat = statTarget(spec.profileHome, ctx.filesystem);
  if (prevStat?.isSymbolicLink?.()) return fail('unsafe_profile_home');
  const existedBefore = Boolean(prevStat);
  try {
    if (typeof ctx.filesystem.mkdirSync === 'function') ctx.filesystem.mkdirSync(spec.profileHome, { recursive: true, mode: 0o700 });
    ensureTerminalCloseHook(ctx);
    const term = ctx.vscode?.window?.createTerminal?.({
      name: `${meta.title} Login (${spec.id})`, shellPath: launch.shellPath, shellArgs: [...launch.shellArgs],
      env: { ...spec.env }, isTransient: true,
    });
    if (term) ctx.pendingCliTerminals.set(term, { provider, meta, spec, existedBefore, panel });
    term?.show?.();
    post(panel, { type: 'nativeCliAccountResult', callId: msg?.callId, ok: true, provider, id: spec.id, account: spec.account, envVar: meta.envVar });
  } catch {
    if (!existedBefore) cleanupEmptyProfileDir(spec.profileHome, ctx.filesystem, ctx.isWin);
    fail('terminal_failed');
  }
}
