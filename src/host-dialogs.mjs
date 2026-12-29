import { apiCredentialOrigin, clineCredentialOrigin, configureCline, savePool } from './pools.mjs';

const CLINE_FIELDS = [
  ['max_parallel', 'Tối đa song song', v => (/^([1-9]|[1-5][0-9]|6[0-4])$/.test(v) ? undefined : 'Nhập số từ 1 đến 64.')],
  ['provider', 'Nhà cung cấp', v => (/^[a-z0-9][a-z0-9_-]*$/.test(v) ? undefined : 'Nhập ID nhà cung cấp.')],
  ['model', 'Model'],
  ['base_url', 'URL HTTPS'],
];

export async function confirmAndPromptKey(vscode, confirmMessage, origin) {
  const confirmed = await vscode.window.showWarningMessage(confirmMessage, { modal: true }, 'Lưu');
  if (confirmed !== 'Lưu') return undefined;
  if (!origin) return '';
  return vscode.window.showInputBox({
    title: 'Khóa API',
    prompt: `Nhập khóa cho ${origin} hoặc để trống để giữ khóa đã lưu.`,
    password: true,
    ignoreFocusOut: true,
  });
}

export async function runConfigureDeepSeek({ vscode, secrets, secretKey, isStopped }) {
  try {
    const remove = 'Xóa khóa';
    const save = 'Nhập khóa';
    const hasKey = Boolean(await secrets.get(secretKey));
    const choice = await vscode.window.showWarningMessage(
      'Cấu hình khóa DeepSeek cho https://api.deepseek.com?',
      { modal: true },
      save,
      ...(hasKey ? [remove] : []),
    );
    if (isStopped()) return;
    if (choice === remove) {
      await secrets.delete(secretKey);
    } else if (choice === save) {
      const key = await vscode.window.showInputBox({
        title: 'Khóa API DeepSeek',
        password: true,
        ignoreFocusOut: true,
        validateInput: value => (/^\S+$/.test(value.trim()) ? undefined : 'Nhập khóa API hợp lệ.'),
      });
      if (!isStopped() && key?.trim()) await secrets.store(secretKey, key.trim());
    }
  } catch {
    void vscode.window.showErrorMessage('Không cập nhật được khóa DeepSeek trong kho bí mật của IDE.');
  }
}

export async function runSaveApiWithConfirmation({ vscode, revision, pool, create }) {
  const origin = await apiCredentialOrigin(pool);
  const prompt = origin ? `Lưu cấu hình API ${pool.id} cho ${origin}?` : `Lưu cấu hình API ${pool.id}?`;
  const key = await confirmAndPromptKey(vscode, prompt, origin);
  if (key === undefined) return undefined;
  return savePool(revision, pool, { create, credential: key, origin });
}

export async function runEditCline({ vscode, snapshot, revision, id }) {
  if (!snapshot?.canWrite || snapshot.revision !== revision) {
    throw new Error('Registry revision conflict');
  }
  const row = snapshot.rows.find(item => item.id === id && item.engine === 'cline');
  if (!row) return undefined;
  const pool = { version: 1, id, name: row.name, engine: 'cline', enabled: row.enabled, key_env: null };
  for (const [field, fieldTitle, validateInput] of CLINE_FIELDS) {
    const value = await vscode.window.showInputBox({
      title: `Cài đặt Cline · ${fieldTitle}`,
      value: String(row[field] ?? ''),
      validateInput,
    });
    if (value === undefined) return undefined;
    pool[field] = field === 'max_parallel' ? Number(value) : value.trim() || null;
  }
  const origin = await clineCredentialOrigin(pool);
  const prompt = origin ? `Lưu cài đặt Cline ${id} cho ${origin}?` : `Lưu cài đặt Cline ${id}?`;
  const key = await confirmAndPromptKey(vscode, prompt, origin);
  if (key === undefined) return undefined;
  return configureCline(revision, pool, key, origin);
}

export async function runChooseBrowser({ vscode, isWindows, saved, token, discoverBrowsers }) {
  const supported = isWindows || process.platform === 'linux' || process.platform === 'darwin';
  const installed = supported ? await discoverBrowsers() : [];
  if (token?.isCancellationRequested) return {};
  if (!installed.length) return { message: 'Không tìm thấy trình duyệt được hỗ trợ trên máy này.' };

  const remembered = installed.find(b => b.id === saved?.browser);
  const browserOpts = remembered ? [remembered, ...installed.filter(b => b !== remembered)] : installed;
  const choice = await vscode.window.showQuickPick(
    browserOpts.map(browser => ({ label: browser.name, browser })),
    { title: 'Thêm tài khoản · Trình duyệt', placeHolder: 'Chọn trình duyệt để đăng nhập' },
    token,
  );
  if (!choice) return {};
  const { browser } = choice;
  if (isWindows && browser.id === 'system') return { browser };

  const profiles = [{ label: 'Hồ sơ mặc định' }, ...browser.profiles.map(p => ({ label: p.name, description: p.directory, profile: p }))];
  const savedProfile = remembered === browser && saved?.profile ? profiles.find(i => i.profile?.id === saved.profile) : undefined;
  const profileChoice = await vscode.window.showQuickPick(
    savedProfile ? [savedProfile, ...profiles.filter(i => i !== savedProfile)] : profiles,
    { title: `Thêm tài khoản · ${browser.name}`, placeHolder: 'Chọn hồ sơ trình duyệt' },
    token,
  );
  if (!profileChoice) return {};

  const normal = { label: 'Cửa sổ thông thường', privateWindow: false };
  const priv = { label: 'Cửa sổ ẩn danh/riêng tư', privateWindow: true };
  const mode = await vscode.window.showQuickPick(
    saved?.privateWindow ? [priv, normal] : [normal, priv],
    { title: 'Thêm tài khoản · Chế độ cửa sổ', placeHolder: 'Chọn chế độ cửa sổ' },
    token,
  );
  return mode ? { browser, profile: profileChoice.profile, privateWindow: mode.privateWindow } : {};
}

export async function runConfigureClineCommand({ vscode, snapshot, editCline, onUpdated }) {
  const cards = snapshot?.rows.filter(row => row.engine === 'cline') ?? [];
  const choice = await vscode.window.showQuickPick(
    cards.map(row => ({ label: row.name, id: row.id })),
    { title: 'Cài đặt Cline', placeHolder: 'Chọn thẻ Cline' },
  );
  if (!choice) return;
  try {
    if (await editCline(snapshot.revision, choice.id)) await onUpdated();
  } catch (error) {
    void vscode.window.showErrorMessage(error.message);
  }
}

export async function runPosixAddCodex({ vscode, snapshot, restoreCard, addAccount, onRestored }) {
  try {
    const hiddenCodex = snapshot?.hidden?.filter(id => /^codex(?:-acc)?[0-9]+$/.test(id)) ?? [];
    const choice = hiddenCodex.length && snapshot.canWrite
      ? await vscode.window.showQuickPick([
        { label: 'Đăng nhập tài khoản mới' },
        ...hiddenCodex.map(id => ({ label: `Hiện lại ${id}`, id })),
      ], { title: 'Thêm tài khoản Codex' })
      : {};
    if (choice?.id) {
      const registry = await restoreCard(snapshot.revision, choice.id);
      await onRestored(registry);
      return 'Đã hiện lại tài khoản.';
    }
    return choice ? await addAccount() : '';
  } catch {
    return 'Không hiện lại được tài khoản. Hãy tải lại dữ liệu và thử lại.';
  }
}

export async function handleLoginLinkAction({ message, isWindows, readOnlyMessage, loginUrl, browserLogin, vscode, panel }) {
  if (!['openLoginUrl', 'copyLoginUrl'].includes(message?.type)) return false;
  if (isWindows) {
    void panel.postMessage({ type: 'loginActionResult', message: readOnlyMessage });
    return true;
  }
  if (message.type === 'openLoginUrl' && loginUrl && browserLogin) {
    try {
      await browserLogin.open(loginUrl);
    } catch {
      void panel.postMessage({ type: 'loginActionResult', message: 'Không mở được trình duyệt đã chọn.' });
    }
    return true;
  }
  if (message.type === 'copyLoginUrl' && loginUrl) {
    try {
      await vscode.env.clipboard.writeText(loginUrl);
      void panel.postMessage({ type: 'loginActionResult', message: 'Đã sao chép liên kết đăng nhập.' });
    } catch {
      void panel.postMessage({ type: 'loginActionResult', message: 'Không sao chép được liên kết.' });
    }
    return true;
  }
  return true;
}
