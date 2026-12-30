import { apiCredentialOrigin, clineCredentialOrigin, configureCline, savePool } from './pools.mjs';

const tr = (t, key, params, fallback) => {
  const v = typeof t === 'function' ? t(key, params) : '';
  return v && v !== key ? v : fallback;
};

const CLINE_FIELDS = [
  ['max_parallel', 'dialog.clineMaxParallel', 'Tối đa song song', t => v => (/^([1-9]|[1-5][0-9]|6[0-4])$/.test(v) ? undefined : tr(t, 'dialog.clineMaxParallelErr', {}, 'Nhập số từ 1 đến 64.'))],
  ['provider', 'dialog.clineProvider', 'Nhà cung cấp', t => v => (/^[a-z0-9][a-z0-9_-]*$/.test(v) ? undefined : tr(t, 'dialog.clineProviderErr', {}, 'Nhập ID nhà cung cấp.'))],
  ['model', 'dialog.clineModel', 'Model'],
  ['base_url', 'dialog.clineBaseUrl', 'URL HTTPS'],
];

export async function confirmAndPromptKey(vscode, confirmMessage, origin, t) {
  const saveLabel = tr(t, 'common.save', {}, 'Lưu');
  const confirmed = await vscode.window.showWarningMessage(confirmMessage, { modal: true }, saveLabel);
  if (confirmed !== saveLabel) return undefined;
  if (!origin) return '';
  return vscode.window.showInputBox({
    title: tr(t, 'dialog.apiKeyTitle', {}, 'Khóa API'),
    prompt: tr(t, 'dialog.apiKeyPrompt', { origin }, `Nhập khóa cho ${origin} hoặc để trống để giữ khóa đã lưu.`),
    password: true,
    ignoreFocusOut: true,
  });
}

export async function runConfigureDeepSeek({ vscode, secrets, secretKey, isStopped, t }) {
  try {
    const remove = tr(t, 'dialog.deepseekRemove', {}, 'Xóa khóa');
    const save = tr(t, 'dialog.deepseekSave', {}, 'Nhập khóa');
    const hasKey = Boolean(await secrets.get(secretKey));
    const choice = await vscode.window.showWarningMessage(
      tr(t, 'dialog.deepseekPrompt', {}, 'Cấu hình khóa DeepSeek cho https://api.deepseek.com?'),
      { modal: true },
      save,
      ...(hasKey ? [remove] : []),
    );
    if (isStopped()) return;
    if (choice === remove) {
      await secrets.delete(secretKey);
    } else if (choice === save) {
      const key = await vscode.window.showInputBox({
        title: tr(t, 'dialog.deepseekTitle', {}, 'Khóa API DeepSeek'),
        password: true,
        ignoreFocusOut: true,
        validateInput: value => (/^\S+$/.test(value.trim()) ? undefined : tr(t, 'dialog.apiKeyInvalid', {}, 'Nhập khóa API hợp lệ.')),
      });
      if (!isStopped() && key?.trim()) await secrets.store(secretKey, key.trim());
    }
  } catch {
    void vscode.window.showErrorMessage(tr(t, 'dialog.deepseekError', {}, 'Không cập nhật được khóa DeepSeek trong kho bí mật của IDE.'));
  }
}

export async function runSaveApiWithConfirmation({ vscode, revision, pool, create, t }) {
  const origin = await apiCredentialOrigin(pool);
  const prompt = origin
    ? tr(t, 'dialog.saveApiOrigin', { id: pool.id, origin }, `Lưu cấu hình API ${pool.id} cho ${origin}?`)
    : tr(t, 'dialog.saveApiPlain', { id: pool.id }, `Lưu cấu hình API ${pool.id}?`);
  const key = await confirmAndPromptKey(vscode, prompt, origin, t);
  if (key === undefined) return undefined;
  return savePool(revision, pool, { create, credential: key, origin });
}

export async function runEditCline({ vscode, snapshot, revision, id, t }) {
  if (!snapshot?.canWrite || snapshot.revision !== revision) {
    throw new Error('Registry revision conflict');
  }
  const row = snapshot.rows.find(item => item.id === id && item.engine === 'cline');
  if (!row) return undefined;
  const pool = { version: 1, id, name: row.name, engine: 'cline', enabled: row.enabled, key_env: null };
  for (const [field, labelKey, labelFb, makeValidator] of CLINE_FIELDS) {
    const fieldLabel = tr(t, labelKey, {}, labelFb);
    const value = await vscode.window.showInputBox({
      title: tr(t, 'dialog.clineTitle', { field: fieldLabel }, `Cài đặt Cline · ${fieldLabel}`),
      value: String(row[field] ?? ''),
      validateInput: makeValidator ? makeValidator(t) : undefined,
    });
    if (value === undefined) return undefined;
    pool[field] = field === 'max_parallel' ? Number(value) : value.trim() || null;
  }
  const origin = await clineCredentialOrigin(pool);
  const prompt = origin
    ? tr(t, 'dialog.clineSaveOrigin', { id, origin }, `Lưu cài đặt Cline ${id} cho ${origin}?`)
    : tr(t, 'dialog.clineSavePlain', { id }, `Lưu cài đặt Cline ${id}?`);
  const key = await confirmAndPromptKey(vscode, prompt, origin, t);
  if (key === undefined) return undefined;
  return configureCline(revision, pool, key, origin);
}

export async function runChooseBrowser({ vscode, isWindows, saved, token, discoverBrowsers, t, platform = process.platform }) {
  const supported = isWindows || platform === 'linux' || platform === 'darwin';
  const installed = supported ? await discoverBrowsers() : [];
  if (token?.isCancellationRequested) return {};
  if (!installed.length) {
    if (!isWindows && platform === 'linux') {
      return {
        browser: { id: 'copy-link', name: tr(t, 'dialog.copyLinkBrowser', {}, 'Sao chép liên kết đăng nhập'), command: [], firefox: false, profiles: [] },
        browserArgs: [],
      };
    }
    return { message: tr(t, 'dialog.noBrowser', {}, 'Không tìm thấy trình duyệt được hỗ trợ trên máy này.') };
  }
  const remembered = installed.find(b => b.id === saved?.browser);
  const browserOpts = remembered ? [remembered, ...installed.filter(b => b !== remembered)] : installed;
  const choice = await vscode.window.showQuickPick(
    browserOpts.map(browser => ({ label: browser.id === 'system' ? tr(t, 'dialog.systemBrowser', {}, browser.name) : browser.name, browser })),
    { title: tr(t, 'dialog.browserTitle', {}, 'Thêm tài khoản · Trình duyệt'), placeHolder: tr(t, 'dialog.browserPlaceholder', {}, 'Chọn trình duyệt để đăng nhập') },
    token,
  );
  if (!choice) return {};
  const { browser } = choice;
  if (isWindows && browser.id === 'system') return { browser };
  const profiles = [{ label: tr(t, 'dialog.defaultProfile', {}, 'Hồ sơ mặc định') }, ...browser.profiles.map(p => ({ label: p.name, description: p.directory, profile: p }))];
  const savedProfile = remembered === browser && saved?.profile ? profiles.find(i => i.profile?.id === saved.profile) : undefined;
  const profileChoice = await vscode.window.showQuickPick(
    savedProfile ? [savedProfile, ...profiles.filter(i => i !== savedProfile)] : profiles,
    { title: tr(t, 'dialog.profileTitle', { browser: browser.name }, `Thêm tài khoản · ${browser.name}`), placeHolder: tr(t, 'dialog.profilePlaceholder', {}, 'Chọn hồ sơ trình duyệt') },
    token,
  );
  if (!profileChoice) return {};
  const normal = { label: tr(t, 'dialog.windowNormal', {}, 'Cửa sổ thông thường'), privateWindow: false };
  const priv = { label: tr(t, 'dialog.windowPrivate', {}, 'Cửa sổ ẩn danh/riêng tư'), privateWindow: true };
  const mode = await vscode.window.showQuickPick(
    saved?.privateWindow ? [priv, normal] : [normal, priv],
    { title: tr(t, 'dialog.windowTitle', {}, 'Thêm tài khoản · Chế độ cửa sổ'), placeHolder: tr(t, 'dialog.windowPlaceholder', {}, 'Chọn chế độ cửa sổ') },
    token,
  );
  return mode ? { browser, profile: profileChoice.profile, privateWindow: mode.privateWindow } : {};
}

export async function runConfigureClineCommand({ vscode, snapshot, editCline, onUpdated, t }) {
  const cards = snapshot?.rows.filter(row => row.engine === 'cline') ?? [];
  const choice = await vscode.window.showQuickPick(
    cards.map(row => ({ label: row.name, id: row.id })),
    { title: tr(t, 'dialog.clineSelectTitle', {}, 'Cài đặt Cline'), placeHolder: tr(t, 'dialog.clineSelectPlaceholder', {}, 'Chọn thẻ Cline') },
  );
  if (!choice) return;
  try {
    if (await editCline(snapshot.revision, choice.id)) await onUpdated();
  } catch (error) {
    void vscode.window.showErrorMessage(error.message);
  }
}

export async function runPosixAddCodex({ vscode, snapshot, restoreCard, addAccount, onRestored, t }) {
  try {
    const hiddenCodex = snapshot?.hidden?.filter(id => /^codex(?:-acc)?[0-9]+$/.test(id)) ?? [];
    const choice = hiddenCodex.length && snapshot.canWrite
      ? await vscode.window.showQuickPick([
        { label: tr(t, 'dialog.codexNewAccount', {}, 'Đăng nhập tài khoản mới') },
        ...hiddenCodex.map(id => ({ label: tr(t, 'dialog.codexRestore', { id }, `Hiện lại ${id}`), id })),
      ], { title: tr(t, 'dialog.addCodexTitle', {}, 'Thêm tài khoản Codex') })
      : {};
    if (choice?.id) {
      const registry = await restoreCard(snapshot.revision, choice.id);
      await onRestored(registry);
      return tr(t, 'dialog.codexRestored', {}, 'Đã hiện lại tài khoản.');
    }
    return choice ? await addAccount() : '';
  } catch {
    return tr(t, 'dialog.codexRestoreFailed', {}, 'Không hiện lại được tài khoản. Hãy tải lại dữ liệu và thử lại.');
  }
}

export async function handleLoginLinkAction({ message, isWindows, readOnlyMessage, loginUrl, browserLogin, vscode, panel, t }) {
  if (!['openLoginUrl', 'copyLoginUrl'].includes(message?.type)) return false;
  if (isWindows) {
    void panel.postMessage({ type: 'loginActionResult', message: readOnlyMessage ?? tr(t, 'dialog.readOnlyWindows', {}, 'Thao tác này chưa được hỗ trợ trong chế độ chỉ xem trên Windows.') });
    return true;
  }
  if (message.type === 'openLoginUrl' && loginUrl && browserLogin) {
    try {
      await browserLogin.open(loginUrl);
    } catch {
      void panel.postMessage({ type: 'loginActionResult', message: tr(t, 'dialog.openBrowserFailed', {}, 'Không mở được trình duyệt đã chọn.') });
    }
    return true;
  }
  if (message.type === 'copyLoginUrl' && loginUrl) {
    try {
      await vscode.env.clipboard.writeText(loginUrl);
      void panel.postMessage({ type: 'loginActionResult', message: tr(t, 'dialog.loginLinkCopied', {}, 'Đã sao chép liên kết đăng nhập.') });
    } catch {
      void panel.postMessage({ type: 'loginActionResult', message: tr(t, 'dialog.copyLinkFailed', {}, 'Không sao chép được liên kết.') });
    }
    return true;
  }
  return true;
}
