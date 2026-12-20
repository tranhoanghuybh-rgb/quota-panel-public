# Quota Panel

Rule global Worker Orchestrator được ưu tiên. Bản đóng gói nằm trong [worker-orchestrator](worker-orchestrator/README.md).

## Kiến trúc

- `src/panel.mjs` điều khiển giao diện và trạng thái phía webview, `src/panel.html` chứa markup và CSS.
- `src/extension.mjs` là entry point extension, đăng ký WebviewView và xử lý message phía host. `src/panel-vscode.mjs` là adapter cho VS Code.
- `src/pools.mjs` quản lý pool, `src/priority.mjs` đọc và ghi cấu hình ưu tiên.
- Node ≥22, mã nguồn ESM. `src/build.mjs` dùng esbuild để tạo bundle dùng khi đóng gói VSIX.

## Kiểm thử và đóng gói

- Test từ gốc repo bằng `node --test src/*.test.mjs`.
- Đóng gói bằng `npm run build:vsix`.

## Vùng bảo vệ

- Giữ CSP nonce và giao thức ACK/revision/conflict.
- Giữ quyền ghi cấu hình giới hạn ở `pools.d/`, `priority.json` và rule. Không đọc hoặc in key trong kiểm thử, log hay ảnh.
- Sửa mã nguồn, không sửa trực tiếp `dist/`.

## Giao diện

- Giữ bố cục phẳng và dùng biến theme `--vscode-*`. Sidebar dùng WebviewView theo [UX Webviews của VS Code](https://code.visualstudio.com/api/ux-guidelines/webviews).
- Mỗi thẻ một dòng, chiều cao đồng nhất. Menu popover neo vào thẻ, đóng khi click ngoài hoặc nhấn Esc.
- Không để cuộn ngang ở 280, 360 và 600px. Dùng nhãn tiếng Việt và vùng bấm tối thiểu 24 × 24 CSS px.

## Phát hành và nghiệm thu

- Trước khi cài lại extension, sao lưu bản đang cài vào `~/.agent-bridge-backups/`.
- Cài lại VSIX, mở sidebar trong VS Code và nghiệm thu bằng ảnh chụp thật. Kiểm các chiều rộng trên và thao tác mở, đóng menu.
- Commit trên nhánh làm việc và xác nhận `git status` sạch.

Xem [skill cục bộ](.agents/skills/README.md) để rà bố cục, trợ năng và test.
