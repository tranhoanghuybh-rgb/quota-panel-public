# Worker Orchestrator

Gói gồm các bridge và mô-đun Python trong `bin/`, rule
`rule/worker-orchestrator.md` và các script cài đặt, gỡ cài đặt, đồng bộ.

## Đồng bộ từ máy đang chạy

Nguồn chính của rule là `~/.gemini/config/rules/worker-orchestrator.md`.
Extension bật hoặc tắt rule bằng nút trên panel. Khi tắt, extension chuyển
rule sang `rule.disabled.md` trong cùng thư mục. Bản trong `rule/` dùng để
lưu và đóng gói.

Sau khi sửa rule global hoặc sửa rule bằng extension, chạy
`bash worker-orchestrator/sync-from-global.sh` từ gốc repo. Lệnh sao chép
rule và các tệp bridge đã đóng gói từ `~/.local/bin/` vào repo để rà và commit.

## Cài đặt

Cần Bash, Python 3 và Node.js ≥22. Cài Codex CLI và Cline CLI để dùng
các engine tương ứng. Cline cần có tại `~/.local/bin/cline`.

```sh
git clone URL_REPO quota-panel
cd quota-panel
bash worker-orchestrator/install.sh
```

Thêm `~/.local/bin` vào `PATH` nếu cần. Dùng `--dry-run` để xem trước,
`--prefix DIR` để cài vào HOME khác, `--no-global` để bỏ qua rule và bước di chuyển thư mục cũ.
Tệp đích khác nội dung được sao lưu vào `~/.agent-bridge-backups/install-*/`
trước khi thay thế. Dùng `--force` để cho phép thay rule đã sửa.
Khi cài cấu hình global, trình cài chuyển thư mục skill cũ
`~/.gemini/config/skills/worker-orchestrator/` vào
`~/.gemini/config/backups/skills-worker-orchestrator-retired-<thời gian>/`
nếu còn tồn tại. Với `--prefix DIR`, thư mục sao lưu nằm dưới prefix đó.
Trình cài chạy `worker-bridge --status` trong HOME tạm để cô lập state.

Đăng nhập bằng `codex-bridge --login accN`, thay `accN` bằng tên tài khoản
bạn chọn. Với prefix tùy chỉnh, chạy bridge với `HOME` trỏ tới prefix đó.

## Dữ liệu và bí mật

State bridge nằm trong `~/.local/state/agent-bridge/`, cấu hình pool trong
`~/.config/agent-bridge/`. Dữ liệu đăng nhập nằm trong hồ sơ của từng CLI.
Kho mã nguồn không chứa khóa hay token. Nhập thông tin xác thực trên
máy đích theo hướng dẫn của CLI hoặc dùng kho bí mật của hệ điều hành.

## Cài extension VSIX

Chạy `npm ci && npm run build:vsix` tại gốc repo. Trong VS Code, chọn
**Extensions: Install from VSIX...** rồi mở tệp `.vsix` vừa tạo.

## Gỡ cài đặt

Chạy `bash worker-orchestrator/uninstall.sh`. Nếu đã đổi prefix, dùng lại `--prefix DIR`.
Tệp cài đặt đã chỉnh sửa, dữ liệu, bí mật và bản sao lưu được giữ lại.

## Đường dẫn cứng cần chú ý

Không tìm thấy đường dẫn HOME gốc hoặc tên người dùng gốc trong các tệp đã sao chép.
