import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFile } from 'node:fs/promises';
import { launchLogin, listAccounts } from './bridge.mjs';
import { readCline } from './cline.mjs';
import { readAntigravityPools } from './antigravity.mjs';

const server = new McpServer({ name: 'quota-panel', version: '1.0.0' });
const uri = 'ui://quota-panel/panel.html';
const appOnly = { ui: { visibility: ['app'] } };
const title = 'Quota tài khoản';

function result(text, data, isError = false) {
  return { content: [{ type: 'text', text }], structuredContent: data, isError };
}

server.registerResource('quota-panel', uri, {
  mimeType: 'text/html;profile=mcp-app',
}, async () => ({
  contents: [{
    uri,
    mimeType: 'text/html;profile=mcp-app',
    text: await readFile(new URL('../dist/panel.html', import.meta.url), 'utf8'),
  }],
}));

server.registerTool('open_quota_panel', {
  title,
  description: 'Mở panel theo dõi tài khoản Worker Bridge.',
  _meta: {
    ui: { resourceUri: uri },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title }] },
  },
}, () => result('Đã mở panel quota.', {}));

let refresh;
server.registerTool('list_quota_accounts', {
  description: 'Đọc trạng thái Worker Bridge, quota Codex và mức sử dụng Cline.',
  _meta: appOnly,
}, async () => {
  refresh ??= Promise.all([
    listAccounts().catch(() => null),
    readCline(),
    readAntigravityPools().catch(() => null),
  ])
    .finally(() => { refresh = undefined; });
  const [accounts, cline, antigravity] = await refresh;
  return result('Đã đọc dữ liệu quota.', { accounts, cline, antigravity });
});

server.registerTool('add_quota_account', {
  description: 'Mở terminal để thêm tài khoản qua luồng đăng nhập Codex.',
  _meta: appOnly,
}, async () => {
  try {
    await launchLogin();
    return result('Đã mở terminal đăng nhập.', { started: true });
  } catch (cause) {
    const error = cause?.code === 'WINDOWS_LOGIN_UNAVAILABLE'
      ? cause.message : 'Không mở được terminal đăng nhập.';
    return result(error, { error }, true);
  }
});

await server.connect(new StdioServerTransport());
