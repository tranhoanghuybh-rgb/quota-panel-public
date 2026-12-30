# Quota Panel

Rule global Worker Orchestrator được ưu tiên. Bản đóng gói nằm trong [worker-orchestrator](worker-orchestrator/README.md).

## Kiến trúc

- `src/panel.mjs` (và lớp UI tách mới trong `src/panel/*`, `src/i18n/*`) điều khiển giao diện và trạng thái phía webview; `src/panel.html` chứa markup và CSS.
- `src/extension.mjs` là entry point extension, đăng ký WebviewView và xử lý message phía host. `src/panel-vscode.mjs` là adapter cho VS Code.
- Logic nền ổn định: `src/pools.mjs` quản lý pool, `src/priority.mjs` đọc/ghi cấu hình ưu tiên, cùng `src/antigravity.mjs`, `src/bridge.mjs`, `src/cline.mjs`, `src/deepseek.mjs`.
- Node ≥ 22, mã nguồn ESM. `src/build.mjs` dùng `esbuild` để tạo bundle dùng khi đóng gói VSIX.

## Kiểm thử và đóng gói

- Test từ gốc repo bằng `node --test src/*.test.mjs`.
- Build bundle bằng `npm run build`; đóng gói VSIX bằng `npm run build:vsix`.

## Vùng bảo vệ

- Giữ CSP nonce và giao thức `ACK/revision/conflict`.
- Giữ quyền ghi cấu hình giới hạn ở `pools.d/`, `priority.json`, VS Code `SecretStorage` và file rule cục bộ. Không đọc, ghi plaintext hay in API key/token trong kiểm thử, log, chẩn đoán, bản sao lưu hay ảnh chụp (**0% rò rỉ key**).
- Sửa mã nguồn trong `src/`, **không sửa trực tiếp `dist/`**.

## Giao diện

- Giữ bố cục phẳng và dùng biến theme `--vscode-*`. Sidebar dùng WebviewView theo [UX Webviews của VS Code](https://code.visualstudio.com/api/ux-guidelines/webviews).
- Bố cục gọn, chiều cao thẻ đồng nhất, không tạo thẻ giả khi lần đầu mở. Menu popover neo vào thẻ, đóng khi click ngoài hoặc nhấn `Esc`.
- Không để cuộn ngang (`scrollWidth <= clientWidth`) ở `280`, `360` và `600px` cho cả `VI` và `EN`, cả `Dark` và `Light`. Vùng bấm tối thiểu `24 × 24 CSS px`.

---

## 5 Quy tắc Dự án Bắt buộc (Chế độ C)

### Rule 1 — Quản lý Đặc tả & Truy vết bắt buộc (SSOT `docs/specs/`)

- `docs/specs/` là Nguồn chân lý duy nhất (SSOT) gồm Cây tính năng, Requirement ID ổn định và Ma trận truy vết `Requirement -> Code -> Test -> Release`.
- **Change/Sync Gate cho MỌI thay đổi** (code, cấu hình, tài liệu, test, migration, refactor, rename/move, format/comment): mọi thay đổi phải gắn Requirement ID hoặc xác nhận `[NO-SPEC-CHANGE]` và cập nhật `code_paths`/`test_paths` nếu đổi đường dẫn.
- **Cấm tuyệt đối Agent tự sửa spec hoặc nới AC để hợp thức hóa code.** Mọi thay đổi hành vi phải được chủ dự án duyệt và ghi rõ trong `change_log`.

### Rule 2 — Kích thước File, Tách Module & Ratchet (200/300)

- **Ngưỡng bắt buộc cho file nghiệp vụ mới:** Soft **200 LOC** / Hard **300 LOC**; Function/Method Soft **40 LOC** / Hard **80 LOC**; Cyclomatic complexity cảnh báo **> 10** / chặn **> 15**; Nesting depth cảnh báo **> 3** / chặn **> 4**; **Circular dependency = 0** (chặn tuyệt đối).
- **Legacy Baseline & Ratchet (`docs/specs/loc-baseline.json`):** file nghiệp vụ cũ đã vượt 300 dòng không được phình thêm; chỉ được giữ nguyên (kèm regression test khi sửa bug) hoặc giảm và hạ mốc baseline.
- **Ngoại lệ tập trung (`docs/specs/exceptions.json`):** mọi ngoại lệ bắt buộc có `path`, `rule`, `reason`, `owner`, `approved_by`, `review_date`; hết `review_date` tự động không còn hiệu lực.
- Tách module theo trách nhiệm rõ ràng; cấm chia cơ học (`part1.mjs`), cấm đổ rác vào `utils.mjs`/`helpers.mjs`, cấm nén 1 dòng để né kiểm tra LOC.

### Rule 3 — Đồng bộ Nền tảng, Sạch Public & Song ngữ `VI/EN`

- **Đồng bộ đa nền tảng:** giữ đồng bộ `worker-orchestrator/bin/` (Linux/macOS) ↔ `worker-orchestrator/windows/` (Windows 10/11) ↔ `resources/worker-orchestrator/` ↔ Remote/Cloud Workspace (`extensionKind`).
- **Public Hygiene:** cấm tuyệt đối lộ API key/token, đường dẫn `HOME` cứng, port nội bộ, thư mục tham khảo hay tên repo cá nhân ở mọi file, test, log hay gói phát hành.
- **Song ngữ `VI/EN` & Nghiệm thu 12 tổ hợp:** bảo đảm **100% key parity** giữa từ điển `vi` và `en`; nghiệm thu giao diện bằng ảnh chụp thật đủ **12 tổ hợp** (`280/360/600px` × `VI & EN` × `Dark & Light`).

### Rule 4 — Bàn giao giữa phiên (`.handoff/handoff.md`)

- Cập nhật `.handoff/handoff.md` sau mỗi mốc quan trọng, khi bị chặn hoặc trước khi đổi phiên. Bản bàn giao chỉ trỏ tới mã việc, nhánh, commit, mục spec và bằng chứng kiểm — **không** chép lại đặc tả thành bộ luật thứ hai, **không** ghi secrets hay toàn bộ diff.
- **Mẫu bàn giao tối thiểu bắt buộc:**

```text
Việc / trạng thái / người đang phụ trách:
Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
Phạm vi được sửa / phần cần giữ nguyên:
Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
Đã đổi gì, ở đâu / phần có từ trước cần giữ:
Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
Vướng mắc / quyết định còn thiếu / bước kế tiếp:
```

### Rule 5 — Git Cục bộ, Git Hooks tại chỗ & Chống bể code logic (Zero-Regression)

- **Quy trình Git cục bộ:** luôn làm việc trên nhánh riêng (vd: `feat/v1.1-upgrade`), giữ `main` sạch để luôn có điểm quay đầu. Chỉ merge cục bộ vào `main` và `git push` khi đã qua toàn bộ chốt chặn + có lệnh chủ dự án.
- **Bắt buộc kích hoạt Git Hooks cục bộ (`.githooks/`):** chạy `git config core.hooksPath .githooks` (3 hook Node.js: `pre-commit`, `commit-msg`, `pre-push`). Commit tuân thủ `<type>(<scope>): <mô tả> [<REQ-ID|NO-SPEC-CHANGE>]`. **CẤM TUYỆT ĐỐI `--no-verify`**, `git push --force`, hay `git reset --hard` làm mất lịch sử.
- **Luật Chống bể code logic (Zero-Regression):**
  1. Khóa toàn bộ **13 file test `v1.0.3`** (`node --test src/*.test.mjs`) làm mốc xanh bất biến trước và sau mọi thay đổi.
  2. Tương thích ngược 100% với cấu hình & tài khoản đang có (`pools.d/*.json`, `priority.json`, auth Codex/Cline, `ACK/revision/conflict`, CSP nonce).
  3. Tách riêng lớp UI mới (`src/panel/*`, `src/i18n/*`) khỏi logic nền đang chạy ổn (`antigravity.mjs`, `bridge.mjs`, `pools.mjs`, `priority.mjs`, `cline.mjs`, `deepseek.mjs`); mọi hàm mở rộng bắt buộc đi kèm unit test.
  4. Bắt buộc qua **Review độc lập** (`$requesting-code-review`) trước khi merge cục bộ vào `main`.

## Phát hành và nghiệm thu

- Trước khi cài lại extension, sao lưu bản đang cài vào `~/.agent-bridge-backups/`.
- Cài lại VSIX (`npm run build:vsix`), mở sidebar trong Antigravity / VS Code và nghiệm thu bằng ảnh chụp thật đủ 12 tổ hợp (`280/360/600px` × `VI/EN` × `Dark/Light`) và thao tác mở/đóng menu.
- Commit trên nhánh làm việc với `.githooks/` đang bật và xác nhận `git status` sạch.

Xem [10 skill cục bộ](.agents/skills/README.md) để rà đặc tả, kích thước module, bố cục, trợ năng, kiểm thử, debug, bảo mật và review độc lập.
