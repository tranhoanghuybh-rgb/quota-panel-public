import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { setupManagement, setupPanel, showQuota } from './panel.mjs';

const MCP_READ_ONLY_MSG = 'Chức năng này chỉ khả dụng trong tiện ích VS Code.';
const unsupported = () => ({ ok: false, reason: 'unsupported_in_mcp', message: MCP_READ_ONLY_MSG });
const unsupportedErr = () => ({ ok: false, error: { code: 'UNAVAILABLE', message: MCP_READ_ONLY_MSG } });

function createMcpReadOnlyExtra() {
  return {
    setAlias: unsupported,
    probeApiModels: unsupportedErr,
    saveApiWithSecret: unsupportedErr,
    pingWorkers: () => [{ id: 'mcp', name: 'MCP', ok: false, reason: MCP_READ_ONLY_MSG }],
    copyDiagnostics: unsupported,
    copyAgentPrompt: unsupported,
    cleanupRule: unsupported,
    resetRule: unsupported,
    purgeNativeProfile: unsupported,
    addNativeCliAccount: unsupported,
    saveAlertThresholds: unsupported,
    exportConfigBackup: unsupported,
    pickBackupFile: unsupported,
    previewConfigRestore: unsupported,
    applyConfigRestore: unsupported,
    checkReleaseUpdate: () => ({ ok: false, release: { ok: false, message: MCP_READ_ONLY_MSG } }),
    dismissReleaseUpdate: unsupported,
    openReleaseUrl: unsupported,
  };
}

const app = new App({ name: 'Quota tài khoản', version: '1.0.0' }, {});

function theme(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

async function refresh() {
  try {
    const response = await app.callServerTool({ name: 'list_quota_accounts', arguments: {} });
    showQuota(response.isError ? undefined : response.structuredContent);
  } catch {
    showQuota();
  }
}

let refreshTimer;
let stopCountdown;
app.onhostcontextchanged = theme;
app.onteardown = async () => {
  clearInterval(refreshTimer);
  stopCountdown?.();
};
try {
  await app.connect();
  theme(app.getHostContext());
  setupManagement(null, createMcpReadOnlyExtra());
  stopCountdown = setupPanel(async () => {
    const response = await app.callServerTool({ name: 'add_quota_account', arguments: {} });
    if (response.isError || !response.structuredContent?.started) throw new Error('Unavailable');
    return 'Hoàn tất đăng nhập trong trình duyệt. Tài khoản sẽ xuất hiện ở lần cập nhật tiếp theo.';
  });
  void refresh();
  refreshTimer = setInterval(refresh, 60_000);
} catch {
  const state = document.querySelector('#state');
  if (state) {
    state.textContent = 'Không kết nối được với Antigravity.';
    state.hidden = false;
  }
}
