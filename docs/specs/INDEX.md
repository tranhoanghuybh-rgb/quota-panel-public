# Kho Đặc Tả Sống (SSOT) — `quota-panel-public` (Spec v2.8)

Thư mục `docs/specs/` là nguồn chân lý duy nhất (Single Source of Truth) phục vụ quản trị yêu cầu, truy vết `Requirement -> Code -> Test -> Release`, khóa chống hồi quy và kiểm tra tự động qua Git Hooks cục bộ (`.githooks/`).

## 1. Cấu trúc kho SSOT

| Tệp | Vai trò |
|---|---|
| `docs/specs/INDEX.md` | Tổng quan SSOT, Cây tính năng, Luật Change/Sync Gate và Ma trận nền tảng. |
| `docs/specs/requirements.json` | Danh mục 31 yêu cầu chuẩn hóa (9 mảng lõi, AC, `code_paths`, `planned_code_paths`, `test_paths`, `planned_test_paths`). |
| `docs/specs/traceability.md` | Ma trận truy vết 1:1 giữa Yêu cầu ↔ Mã nguồn ↔ Kiểm thử ↔ Đợt phát hành / Bằng chứng. |
| `docs/specs/baseline-v1.0.3.json` | Mốc bất biến khóa SHA-256 của 13 tệp test `v1.0.3` tại commit `9c35885a0267098f91b8aa70614ebd94a5c398d5`. |
| `docs/specs/loc-baseline.json` | Ngưỡng kích thước file (`200/300` dòng, hàm `40/80` dòng) và baseline ratchet cho 56 tệp nghiệp vụ hiện hữu (trong đó 16 tệp legacy `> 300` dòng; đã hạ ratchet cho `extension.mjs`, `panel.mjs`, `bridge_pools.py`, `worker-bridge`, `worker_bridge.py` ở `v1.2.0`). |
| `docs/specs/exceptions.json` | Sổ đăng ký ngoại lệ có thời hạn (`review_date`); hiện chứa `0` ngoại lệ đang hoạt động (4 ngoại lệ `public-hygiene` legacy `v1.0.3` đã được dọn sạch ở Wave 1B `ORCH-01`). File legacy `> 300` dòng đi theo ratchet trong `loc-baseline.json`. |
| `docs/specs/payload-map.json` | Bản đồ đồng bộ `worker-orchestrator/` ↔ `resources/worker-orchestrator/` (53 cặp sao chép nguyên vẹn, 1 tệp `install.sh` dẫn xuất qua `src/build.mjs` khóa bởi `manifest.json`, và 2 tệp manifest). |
| `docs/specs/install-agent.md` | Đặc tả quy trình cài đặt tự động 0 lệnh terminal cho Antigravity IDE (kiểm tra Node 22+, sao lưu, build VSIX, cài đặt an toàn). |

## 2. Cây tính năng (Feature Tree — Khớp 1:1 `requirements.json`)

- **`GOV` — Quản trị, Đặc tả SSOT, Kỷ luật Module & Cổng Git cục bộ (Đợt 0)**
  - `GOV-01`: Kho đặc tả sống SSOT, cây tính năng, ma trận truy vết và mẫu bàn giao phiên.
  - `GOV-02`: Kỷ luật kích thước file `200/300`, ratchet file cũ và `0` circular dependency.
  - `GOV-03`: Git cục bộ, 3 Git Hooks tại chỗ (`.githooks/`), khóa baseline `v1.0.3` và CI matrix 3 HĐH.
- **`ORCH` — Bộ lõi Worker Orchestrator thế hệ mới (Đợt 1)**
  - `ORCH-01`: Global Rule chuẩn Nano (~30 dòng) sạch Public & Playbook Skill on-demand.
  - `ORCH-02`: Tiện ích `repo-map`, `orch` đồng bộ 2 chiều và bridge tương thích ngược (`--raw`, `--max-tool-tokens`, `exit 78`).
  - `ORCH-03`: Tự cài ngầm (~1 giây), sao lưu `.bak.<YYYYMMDD-HHMM>` không đè rule, tự bật/tắt Điều phối thông minh và cô lập `HOME` tạm an toàn cho `bridgeStatus` (`XDG_RUNTIME_DIR` / `/run/user/$UID` / `$HOME`, `v1.2.1`).
  - `ORCH-04`: Kiểm tra thông mạch 1 chạm (`Ping` chỉ-đọc) và thông báo tự chuyển tài khoản đúng 1 lần.
- **`QUOTA` — Giao diện 3 Tab, Hạn mức & Trải nghiệm Lần đầu (Đợt 1)**
  - `QUOTA-01`: Giao diện lần đầu trắng sạch, khung 3 Tab gọn (0 cuộn ngang `280/360/600px`) và dải 3 nút hành động đầu trang (`☕ Mời cà phê / Buy a coffee` nổi bật + `Hướng dẫn nhanh / Quick Guide` + đổi nhanh `VI/EN`, `v1.2.1`).
  - `QUOTA-02`: Thẻ hạn mức gọn 2 dòng (badge chỉ số/slot + thanh năng lượng mini), bấm mở rộng chi tiết không trùng lặp thanh tóm tắt cho Codex/Cline/OpenRouter/DeepSeek (`quota-details.mjs`, tiền tệ làm tròn gọn 2 chữ số / `<$0.01`), tóm tắt chi phí ngày từ bảng giá đóng gói và Skeleton / chống bấm đúp.
  - `QUOTA-03`: Thanh trạng thái (Status Bar) 1 chạm và thông báo `Mở ngay` sau cài đặt.
- **`ACCT` — Quản lý Tài khoản, Phân nhóm & Đăng nhập Đa tài khoản (Đợt 1)**
  - `ACCT-01`: Luồng `+ Thêm tài khoản` phân nhóm theo cách trả tiền (*Gói tháng* vs *API Key*).
  - `ACCT-02`: Kéo/bấm `↑ ↓` ưu tiên, bật/tắt, menu popover (`Đổi tên / Sửa / Nhân bản / Xóa`), nhóm `Tài khoản đã ẩn` thu gọn được và banner gợi ý thiết lập công cụ có nút ẩn (`×`).
  - `ACCT-03`: Đăng nhập đa tài khoản xuyên nền tảng (gồm Remote Workspace), phím tắt HĐH và Duplicate Guard.
  - `ACCT-04`: Hộp thoại xác nhận xóa an toàn (giữ lại / chỉ ẩn khỏi bảng / `Xóa hẳn khỏi máy` cho hồ sơ CLI native `codexN`/`claudeN`/`geminiN` qua `profile-purge.mjs` chống symlink, không chạm tài khoản gốc tại hãng).
- **`API` — Cloud API, Trang trung gian, Cline Runner & Số dư (Đợt 1)**
  - `API-01`: Form API Key (`type="password"`, SecretStorage), tự chuẩn hóa URL riêng và nhân bản cấu hình.
  - `API-02`: Kiểm tra kết nối API và tải danh sách model `/models` bằng Node.js thuần.
  - `API-03`: Chạy code thật cho mọi Cloud API / trang trung gian qua Cline CLI và sửa tương thích Anthropic.
  - `API-04`: Đọc số dư trực tiếp cho DeepSeek và OpenRouter bằng Node.js thuần.
  - `API-05`: Dịch sạch mã lỗi `401/402/429/5xx` và lỗi mạng sang tiếng người kèm nút sửa 1 chạm.
- **`CLI` — Worker CLI Đa tài khoản Mở rộng (Đợt 2)**
  - `CLI-01`: Worker Claude Code CLI đa tài khoản (`claude1..N`).
  - `CLI-02`: Worker Gemini CLI đa tài khoản (`gemini1..N`).
- **`I18N` — Song ngữ Đời thường & Cài đặt 0 Lệnh Terminal (Đợt 1)**
  - `I18N-01`: Song ngữ `Tự động / VI / EN` tự nhận diện múi giờ ngoại tuyến (`Asia/Ho_Chi_Minh`, `Asia/Saigon`), khớp `100%` key giữa `vi` và `en`, phủ trọn host + webview tĩnh (`v1.2.1`).
  - `I18N-02`: Luồng cài Download ZIP → Antigravity, `README.md` / `README.vi.md`, `install.ps1` (PS 5.1 & 7) và `Hướng dẫn nhanh`.
- **`SET` — Cài đặt, Chẩn đoán Sạch, Cảnh báo & Sao lưu (Đợt 1 & Đợt 2)**
  - `SET-01`: Tùy chỉnh/Khôi phục luật Nano, prompt trợ lý thiết lập A–Z với Antigravity (`agent-prompts.mjs`, tự kiểm tra môi trường & hỏi trắc nghiệm 1 lượt) và Dọn sạch rule trước khi gỡ.
  - `SET-02`: Sao chép thông tin chẩn đoán an toàn (che tuyệt đối key/token/HOME).
  - `SET-03`: Ngưỡng cảnh báo hạn mức và số dư tài khoản (Đợt 2).
  - `SET-04`: Sao lưu/Khôi phục cấu hình `0%` key (hỗ trợ chọn tệp `.json`), kiểm tra bản Release mới và chấm báo cập nhật trên tab Cài đặt (Đợt 2).
- **`SEC` — Bảo mật, Vệ sinh Public & Toàn vẹn Gói (Đợt 0 & Đợt 1)**
  - `SEC-01`: Cổng vệ sinh Public & chống lộ bí mật ở `pre-commit`.
  - `SEC-02`: Lưu khóa độc quyền qua SecretStorage / OS Keyring và chống rò rỉ trong log/test/ảnh.
  - `SEC-03`: Bảo toàn CSP nonce nghiêm ngặt, giao thức `ACK/revision/conflict` và giới hạn vùng ghi.
  - `SEC-04`: Xác thực toàn vẹn `manifest.json` SHA-256, chống symlink thoát gói và đồng bộ payload ở `pre-push`.

## 3. Luật Change / Sync Gate & Ngoại lệ

1. **Change/Sync Gate bắt buộc:** Mọi thay đổi chức năng phải gắn Requirement ID hợp lệ trong tin nhắn commit theo mẫu `<type>(<scope>): <mô tả> [<REQ-ID>]` (hoặc `[NO-SPEC-CHANGE]` cho refactor nội bộ không đổi hành vi). Khi tệp mới hoàn thành và có kiểm thử xanh, nâng đường dẫn từ `planned_code_paths`/`planned_test_paths` lên `code_paths`/`test_paths` trong `requirements.json` và đồng bộ `traceability.md`.
2. **Cấm sửa ngược đặc tả:** Agent tuyệt đối không được tự ý sửa mô tả yêu cầu hoặc Acceptance Criteria để hợp thức hóa mã nguồn sai/thiếu khi chưa có phê duyệt của chủ dự án.
3. **Ratchet kích thước file & Ngoại lệ (`exceptions.json`):**
   - 16 tệp legacy hiện lớn hơn `300` dòng được quản lý bằng cơ chế ratchet trong `docs/specs/loc-baseline.json` (không được tăng dòng; chỉ được giữ nguyên hoặc giảm khi tách module).
   - Mọi ngoại lệ mới vượt giới hạn cứng (`> 300` dòng) bắt buộc phải đăng ký trong `docs/specs/exceptions.json` theo cấu trúc:
     `{ "path": "...", "rule": "...", "reason": "...", "owner": "...", "approved_by": "...", "review_date": "YYYY-MM-DD" }`.
   - Ngoại lệ quá hạn `review_date` sẽ bị chặn tự động ở `pre-commit`.
4. **Quy tắc Git cục bộ & Chống bể code logic:** Làm việc trên nhánh tính năng (`feat/*`), giữ `main` sạch; kích hoạt `.githooks/` (`pre-commit`, `commit-msg`, `pre-push`), cấm `--no-verify`, `git push --force` và `git reset --hard`; toàn bộ 13 tệp test khóa trong `baseline-v1.0.3.json` phải luôn xanh.

## 4. Ma trận tương thích nền tảng & Phạm vi loại trừ

| Nền tảng | Trạng thái | Kiến trúc hỗ trợ | Cách kiểm chứng |
|---|---|---|---|
| **Linux** (Ubuntu, Fedora, Arch, WSL) | Hỗ trợ đầy đủ 100% | Mở đăng nhập qua `vscode.env.openExternal` + Copy Link (không lệ thuộc cứng `x-terminal-emulator`). | Chạy thật trên Linux, chụp ảnh Antigravity (`280/360/600px` × `VI/EN` × `Dark/Light`) + CI `ubuntu-latest`. |
| **Windows 10 & 11** | Hỗ trợ đầy đủ (cần Python 3 + Node cho bridge) | Kế thừa `worker-orchestrator/windows/`; tính năng mới phía Panel viết bằng Node.js thuần; `install.ps1` chạy được trên PowerShell 5.1 (Win 10) & PowerShell 7 (Win 11); hỗ trợ đường dẫn có dấu cách/tiếng Việt. | Unit/contract test trên CI `windows-latest` + khuyến nghị rà UI thực tế trước phát hành. |
| **macOS** (Apple Silicon & Intel) | Hỗ trợ đầy đủ | Tự quét `$PATH` (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.nvm`, `~/.volta/bin`); không lệ thuộc cứng `flock` hay `x-terminal-emulator`; hiện phím tắt `Cmd+Shift+N`. | Unit/contract test trên CI `macos-latest` + khuyến nghị rà UI thực tế trước phát hành. |
| **Antigravity Web (Remote / Cloud Workspace)** | Hỗ trợ (Workspace Host) | Khai báo `extensionKind: ["ui", "workspace"]`; đăng nhập qua `vscode.env.openExternal` + Copy Link. | Unit test chế độ Remote/Workspace Host. |
| **Antigravity Web thuần trình duyệt** | **Không hỗ trợ** | Trình duyệt sandbox không chạy được CLI cục bộ, không truy cập daemon/rule và bị CORS chặn API. | Ghi rõ công khai ở đầu `README.md` & `README.vi.md`. |

### Ngoài phạm vi (Đã loại bỏ dứt khoát)
- **Không hỗ trợ Local LLM** (`Ollama`, `LM Studio`, `vLLM`, endpoint `localhost`).
- **Không có form nhập bảng giá USD/1M token thủ công trên UI** (dùng bảng giá chuẩn đóng gói sẵn trong `quota.config.json`).
- **Không hỗ trợ Antigravity Web thuần trình duyệt** (không có Remote/Cloud Workspace).

## 5. Chuẩn UX Tối giản, Song ngữ Quốc tế & Hiệu năng (Design & Performance Bar)

- **Giao diện tối giản (Minimalist UI):** Bố cục phẳng theo chuẩn VS Code Webview (`--vscode-*`), chỉ hiện thông tin cần thiết ngay lúc dùng, không tạo thẻ ảo; giữ `0` cuộn ngang ở `280/360/600px` × `Dark/Light` và vùng bấm `>= 24 × 24 CSS px`.
- **Ngôn từ đơn giản chuẩn quốc tế (`VI / EN`) & Tinh chỉnh UX trực tiếp (`v1.2.1`):** Diễn đạt đời thường, ngắn gọn, dễ hiểu cho người mới ở cả tiếng Việt và tiếng Anh (không dùng biệt ngữ kỹ thuật nặng); tự động nhận diện ngôn ngữ ngoại tuyến qua ngôn ngữ IDE/hệ thống và múi giờ Việt Nam, dải 3 nút đầu trang (`☕ Mời cà phê / Buy a coffee` nổi bật + `Hướng dẫn nhanh` + đổi nhanh `VI/EN`), đồng bộ song ngữ trọn vẹn host + DOM webview tĩnh, cô lập `HOME` tạm an toàn cho `bridgeStatus` và khớp `100%` khóa từ điển qua cổng kiểm tra tự động.
- **Thao tác 1 chạm & Luồng `<= 2–3` bước:** Mở panel từ Status Bar trong 1 chạm, Ping thông mạch trong 1 chạm, nút sửa lỗi trực tiếp ngay trên thẻ; mọi luồng chính (cài đặt, thêm tài khoản/API, đổi ưu tiên, kiểm tra kết nối) gọn trong tối đa `2–3` bước.
- **Tối ưu hiển thị & tiết kiệm tài nguyên (Lazy Render & Smart Polling):** Chỉ render DOM cho tab đang mở (lazy render), gộp render đơn mỗi lượt cập nhật quota (`deferRender` + `preserveTab` bảo toàn form/popover đang mở), khóa timeout IPC 30s chống treo nút, dọn sạch listener khi chuyển tab; chỉ polling khi sidebar hiển thị và có tài khoản đang bật, tự giảm/dừng polling khi ẩn panel để tiết kiệm CPU, RAM và hạn mức API; mọi thao tác bất đồng bộ có Skeleton nhẹ và khóa chống bấm đúp.
