[English](README.md) | Tiếng Việt

# Quota Panel cho Antigravity

**Theo dõi hạn mức AI, tự động chuyển đổi giữa nhiều tài khoản và quản lý Cloud API Key ngay trên một thanh bên gọn nhẹ.** ([Biểu tượng đồng hồ trên thanh bên](src/activity.svg))

> **Vị trí mở sau khi cài:** Nhấn biểu tượng **Quota Panel** (hình đồng hồ đo) ở **thanh bên trái (Activity Bar)** hoặc nhấn mục **Quota** ở **thanh trạng thái dưới cùng (Status Bar)** (`AI: 78% · Acc chính`).

---

## Tương thích nền tảng

| Nền tảng | Trạng thái | Ghi chú |
| --- | --- | --- |
| **Antigravity IDE — Linux** | Hỗ trợ | Ubuntu, Fedora, Arch, WSL. Hỗ trợ đầy đủ native, CLI và Cloud API. |
| **Antigravity IDE — Windows 10** | Hỗ trợ | Tương thích PowerShell 5.1 (`install.ps1`), đường dẫn có dấu cách & tiếng Việt. |
| **Antigravity IDE — Windows 11** | Hỗ trợ | Tương thích PowerShell 7 & 5.1 (`install.ps1`), đường dẫn có dấu cách & tiếng Việt. |
| **Antigravity IDE — macOS** | Hỗ trợ | Apple Silicon & Intel. Tự quét `PATH` Homebrew và thư mục cục bộ. |
| **Antigravity Web — Remote Workspace** | Hỗ trợ | Chạy qua Workspace Host (`extensionKind: ["ui", "workspace"]`). |
| **Antigravity Web — Cloud Workspace** | Hỗ trợ | Chạy qua Workspace Host (`extensionKind: ["ui", "workspace"]`) kèm nút sao chép link đăng nhập. |
| **Antigravity Web thuần trình duyệt** *(không có Remote/Cloud Workspace)* | **Không hỗ trợ** | Sandbox trình duyệt không thể chạy CLI cục bộ, không truy cập được daemon/file rule và bị CORS chặn. |

> **Lưu ý không hỗ trợ:** Không hỗ trợ Antigravity Web thuần trình duyệt (không kết nối Remote/Cloud Workspace) và không hỗ trợ Local LLM (`Ollama`, `LM Studio`, `vLLM`, `localhost`).

---

## Cách 1 — Cài đặt không cần gõ lệnh Terminal (Khuyên dùng)

Phù hợp cho mọi người dùng, chỉ cần 4 bước đơn giản:

1. Trên GitHub, bấm **Code → Download ZIP** và giải nén vào bất kỳ thư mục nào trên máy.
2. Mở thư mục vừa giải nén bằng **Antigravity IDE**.
3. Sao chép và dán **đúng 1 câu chat** sau cho Antigravity:

   ```text
   Đọc docs/specs/install-agent.md và tự cài đặt Quota Panel giúp tôi.
   ```

4. Khi hoàn tất, tải lại cửa sổ (**Developer: Reload Window**), sau đó nhấn biểu tượng **Quota Panel** ở **thanh bên trái (Activity Bar)** hoặc mục **Quota** ở **thanh trạng thái dưới cùng (Status Bar)**.

Xem chi tiết quy trình tự động tại [docs/specs/install-agent.md](docs/specs/install-agent.md) (kiểm tra Node.js 22+, tự sao lưu bản cũ vào `~/.agent-bridge-backups/`, đóng gói VSIX và cài đặt an toàn).

---

## Cách 2 — Cài bằng 1 dòng lệnh Terminal hoặc tệp VSIX

Yêu cầu IDE tương thích Antigravity / VS Code `>= 1.104.0`. Nếu tự build từ mã nguồn cần **Node.js `>= 22`**.

### Linux / macOS (`install.sh`)

- **Cài từ tệp `.vsix` cục bộ** (sau khi chạy `npm ci && npm run build:vsix` hoặc tải từ Releases):

  ```sh
  ./install.sh --vsix dist/quota-panel.vsix
  ```

- **Tải trực tiếp từ GitHub Release** (bắt buộc xác thực SHA-256; tự dừng nếu thiếu `--sha256`):

  ```sh
  curl -fsSL https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.sh | sh -s -- --version v1.2.0 --sha256 <SHA256_TREN_RELEASE>
  ```

### Windows 10 / 11 (`install.ps1` — PowerShell 5.1 & PowerShell 7)

- **Cài từ tệp `.vsix` cục bộ:**

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -VsixPath dist\quota-panel.vsix
  ```

- **Tải trực tiếp từ GitHub Release** (tự bật TLS 1.2 cho PowerShell 5.1 trên Windows 10 và kiểm tra SHA-256):

  ```powershell
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.ps1' -OutFile install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Version v1.2.0 -ExpectedSha256 '<SHA256_TREN_RELEASE>'
  ```

### Cài thủ công bằng tệp VSIX

1. Tải `quota-panel.vsix` từ mục GitHub Releases (hoặc tự build bằng `npm ci && npm run build:vsix` để tạo `dist/quota-panel.vsix`).
2. Trong Antigravity IDE, mở **Extensions (`Ctrl+Shift+X` / `Cmd+Shift+X`) → `…` → Install from VSIX...** và chọn tệp vừa tải.
3. Chạy **Developer: Reload Window**.

---

## Điểm mới ở v1.2.0

- **Đa tài khoản Claude Code CLI (`claude1..N`) & Gemini CLI (`gemini1..N`):** Đăng nhập, cô lập hồ sơ, sắp thứ tự ưu tiên và tự chuyển tài khoản dự phòng cho nhiều tài khoản **Claude Code CLI** và **Gemini CLI** song song với Codex và Cloud API. Mỗi tài khoản chạy trong thư mục hồ sơ tách biệt (`CLAUDE_CONFIG_DIR` tại `~/.claude`, `~/.claude-acc2..N`; `GEMINI_CLI_HOME` tại `~/.config/agent-bridge/gemini-profiles/acc1..N` — tuyệt đối không đụng tới `~/.gemini/config/rules/`), kèm thông báo hướng dẫn cài đặt ngắn gọn nếu máy chưa cài CLI.
- **Cảnh báo hạn mức & số dư tùy chỉnh:** Tự đặt ngưỡng cảnh báo phần trăm hạn mức (`%`) và số dư API (`USD`) trong tab **Cài đặt**. Thông báo chỉ hiện tối đa 1 lần mỗi chu kỳ hồi hạn mức, hoàn toàn không spam.
- **Sao lưu & khôi phục cấu hình không kèm key (0% bí mật):** Xuất danh sách pool, thứ tự ưu tiên, tên gọi riêng, ngôn ngữ và ngưỡng cảnh báo ra tệp JSON an toàn chứa **0% API Key, token hay cookie**. Khi khôi phục, hệ thống kiểm tra schema nghiêm ngặt (chặn bí mật, URL localhost/nội bộ và dữ liệu lỗi), cho xem trước thay đổi và liệt kê các tài khoản API cần nhập lại key vào `SecretStorage`.
- **Kiểm tra bản phát hành mới không gửi telemetry:** Kiểm tra bản mới từ GitHub Releases ngay trong tab **Cài đặt** mà không gửi bất kỳ dữ liệu theo dõi nào, hỗ trợ bỏ qua phiên bản muốn bỏ và chỉ cho phép mở liên kết phát hành chính thức của kho mã nguồn.

---

## Hướng dẫn nhanh

### Giao diện lần đầu trắng sạch

- Lần đầu mở khi chưa thêm tài khoản ngoài, bảng chỉ hiển thị hạn mức **Antigravity** sẵn có cùng màn hình trống gọn gàng với 2 nút rõ ràng: **+ Thêm tài khoản / API** và **Hướng dẫn nhanh** — không tạo thẻ mẫu ảo.
- Người nâng cấp từ `v1.0.3` hoặc `v1.1.x` được giữ nguyên toàn bộ tài khoản và cấu hình trong `pools.d/*.json` và `priority.json`.

### 3 Tab gọn gàng

1. **Hạn mức** (`Quota`) — Hạn mức Antigravity, các thẻ tài khoản đang bật (số luồng đang chạy, phần trăm còn lại hoặc số dư trực tiếp DeepSeek/OpenRouter, đồng hồ tạm nghỉ/hồi hạn mức, thông báo lỗi dễ hiểu kèm nút sửa 1 chạm) và dòng ước tính chi phí trong ngày theo bảng giá đóng gói sẵn (`quota.config.json`).
2. **Tài khoản** (`Accounts`) — Thêm tài khoản theo đúng cách trả tiền (**Gói tháng** — ChatGPT Plus/Pro qua Codex, Claude Pro/Max qua Claude Code CLI `claude1..N`, Gemini qua Gemini CLI `gemini1..N` — hoặc **API Key**), kéo thả hoặc bấm `↑ / ↓` để sắp thứ tự ưu tiên, bật/tắt từng tài khoản và thao tác nhanh qua menu (**Đổi tên**, **Sửa**, **Nhân bản**, **Gỡ** — chỉ gỡ khỏi Quota Panel, không ảnh hưởng tài khoản trả phí thật).
3. **Cài đặt** (`Settings`) — Chọn ngôn ngữ (**Tự động / Tiếng Việt / English**), kiểm tra kết nối 1 chạm (**Kiểm tra kết nối**), cấu hình **cảnh báo hạn mức & số dư**, xuất/khôi phục **bản sao lưu 0% key**, **kiểm tra bản cập nhật không telemetry**, tùy chỉnh hoặc khôi phục luật điều phối Nano (tự động sao lưu), nhờ Antigravity cài giúp CLI/Python còn thiếu, sao chép thông tin chẩn đoán đã che bí mật, mở **Hướng dẫn nhanh** và dọn sạch luật trước khi gỡ tiện ích.

### Mẹo đăng nhập nhiều tài khoản

- Hỗ trợ mở trình duyệt qua `vscode.env.openExternal` kèm nút **Sao chép liên kết** (chạy tốt trên cả máy cá nhân lẫn Remote/Cloud Workspace); riêng Claude Code CLI (`claude1..N`) và Gemini CLI (`gemini1..N`) mở terminal đăng nhập với thư mục hồ sơ tách biệt.
- Khi thêm tài khoản thứ hai cùng nhà cung cấp, hãy mở cửa sổ ẩn danh trước:
  - **macOS:** `Cmd+Shift+N`
  - **Windows & Linux:** `Ctrl+Shift+N`
- Tính năng **Chống trùng (Duplicate Guard)** tự phát hiện tài khoản đã kết nối để tránh ghi đè nhầm.

### Cloud API & Trang trung gian (Reseller)

- Hỗ trợ **DeepSeek** (đọc số dư trực tiếp), **OpenRouter** (đọc số dư trực tiếp), **OpenAI**, **Claude (Anthropic)**, **Gemini API** và **Trang trung gian / URL riêng** (như `deploy.com`) kèm tự động chuẩn hóa Base URL và tự nạp danh sách model từ `/models`.
- Mọi Cloud API và trang trung gian tương thích OpenAI đều chạy được **tác vụ sửa code thật** thông qua **Cline CLI** trên cả Linux, macOS và Windows.
- **Không hỗ trợ Local LLM:** Các endpoint cục bộ (`Ollama`, `LM Studio`, `vLLM`, `localhost`) nằm ngoài phạm vi thiết kế.

---

## Bảo mật (0% rò rỉ khóa)

- API Key nhập qua ô mật khẩu và lưu **độc quyền trong `SecretStorage` của IDE / OS Keyring** — tuyệt đối không ghi dạng văn bản thuần vào `pools.d/*.json`, `priority.json`, bản sao lưu cấu hình, webview, thông tin chẩn đoán hay nhật ký.
- Áp dụng CSP theo nonce nghiêm ngặt, không dùng CDN ngoài, chỉ mở liên kết phát hành đã kiểm chứng và không thu thập telemetry.
- Không bao giờ dán API Key vào khung chat. Xem thêm tại [SECURITY.md](SECURITY.md) và chi tiết bộ điều phối tại [worker-orchestrator/README.md](worker-orchestrator/README.md).

---

## Giấy phép

Quota Panel là phần mềm **Source-Available**, miễn phí cho cá nhân, học tập và mục đích phi thương mại theo giấy phép [PolyForm Noncommercial 1.0.0](LICENSE) (đây không phải giấy phép "Open Source" theo chuẩn OSI). Nếu có nhu cầu sử dụng thương mại hoặc phân phối lại thương mại, vui lòng liên hệ tác giả qua GitHub repository. Phần mềm được cung cấp nguyên trạng (as-is); người dùng tự chịu trách nhiệm tuân thủ điều khoản dịch vụ (ToS) của từng nhà cung cấp AI.

## Miễn trừ trách nhiệm

- **Công cụ độc lập:** Không liên kết, không đại diện hay được xác nhận bởi Antigravity/Google, OpenAI, Anthropic, DeepSeek, OpenRouter hoặc bên thứ ba.
- **Nguyên trạng & Phi thương mại:** Phát hành theo giấy phép [PolyForm Noncommercial 1.0.0](LICENSE) (miễn phí cho cá nhân/phi thương mại, cung cấp nguyên trạng không bảo hành).
- **Tự quản lý tài khoản:** Bạn tự chịu trách nhiệm tuân thủ điều khoản sử dụng của từng hãng AI và tự bảo quản khóa API lưu cục bộ trên máy.
- **Số liệu tham khảo:** Hạn mức và chi phí USD hiển thị chỉ mang tính ước tính, không thay thế hóa đơn hay thống kê chính thức từ hãng.
- **Tự vận hành:** Dự án cá nhân miễn phí, không kèm hỗ trợ kỹ thuật 1-1. Khi gặp sự cố, hãy xem **Hướng dẫn nhanh** hoặc dùng nút nhờ Antigravity xử lý.

## Ủng hộ dự án

Quota Panel hoàn toàn miễn phí cho mục đích cá nhân và phi thương mại — hoàn toàn tự nguyện, không bao giờ làm phiền. Nếu tiện ích giúp ích cho công việc hằng ngày, bạn có thể tặng một ngôi sao trên GitHub, góp ý qua mục Issues hoặc mời tác giả một ly cà phê:

- **Quốc tế (PayPal / Thẻ):** [ko-fi.com/tonycraft](https://ko-fi.com/tonycraft) (0% phí nền tảng)
- **Việt Nam (VietQR / SePay):** MBBank VA `VQRQAOVKZ1464` (tích hợp sẵn trong nút **Mời cà phê** ngay trong Quota Panel)
