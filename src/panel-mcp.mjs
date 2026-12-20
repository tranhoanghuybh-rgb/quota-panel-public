import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { setupPanel, showQuota } from './panel.mjs';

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
  stopCountdown = setupPanel(async () => {
    const response = await app.callServerTool({ name: 'add_quota_account', arguments: {} });
    if (response.isError || !response.structuredContent?.started) throw new Error('Unavailable');
    return 'Hoàn tất đăng nhập trong trình duyệt. Tài khoản sẽ xuất hiện ở lần cập nhật tiếp theo.';
  });
  void refresh();
  refreshTimer = setInterval(refresh, 60_000);
} catch {
  document.querySelector('#state').textContent = 'Không kết nối được với Antigravity.';
}
