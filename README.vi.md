[English](README.md) | Tiếng Việt

# Quota Panel cho Antigravity

**Xem toàn bộ hạn mức AI trong một bảng duy nhất, tự động đổi tài khoản khi sắp hết lượt và khóa chặt mọi API Key ngay trên máy của bạn.**

`Antigravity IDE` · `Windows · macOS · Linux` · `Tiếng Việt & English` · `0% rò rỉ khóa` · [Cài trong 30 giây](#cài-đặt-trong-30-giây) · [Gặp lỗi? Tự sửa](#gặp-lỗi-nhờ-antigravity-tự-sửa) · [☕ Mời cà phê](#mời-cà-phê--ủng-hộ)

<table>
  <tr>
    <td align="center" valign="top">
      <img src="docs/assets/preview-quota-vi.png" width="260" alt="Quota Panel — Tab Hạn mức và chi phí trong ngày (Giao diện tối)" /><br />
      <sub><strong>Hạn mức &amp; Chi phí hôm nay</strong> · Tối (VI)</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/assets/preview-accounts-vi.png" width="260" alt="Quota Panel — Tab Tài khoản và thứ tự ưu tiên (Giao diện tối)" /><br />
      <sub><strong>Tài khoản &amp; Thứ tự ưu tiên</strong> · Tối (VI)</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/assets/preview-quota-en.png" width="260" alt="Quota Panel — Giao diện sáng tiếng Anh và nút sửa 1 chạm" /><br />
      <sub><strong>Giao diện sáng &amp; Sửa 1 chạm</strong> · Sáng (EN)</sub>
    </td>
  </tr>
</table>

> **Vị trí mở sau khi cài:** Nhấn [biểu tượng đồng hồ](src/activity.svg) của **Quota Panel** ở **thanh bên trái (Activity Bar)** hoặc mục **Quota** ở **thanh trạng thái dưới cùng (Status Bar)**.

---

## Cài đặt trong 30 giây

Không cần gõ lệnh Terminal, **không cần tự tải tệp ZIP**. Chỉ cần dán đúng 1 đoạn sau vào khung chat Antigravity:

1. Mở **Antigravity IDE** *(mở cửa sổ bất kỳ đều được — dự án bạn đang làm sẽ không bị ảnh hưởng)*.
2. Nhấn nút **Copy** ở góc trên bên phải khung dưới đây rồi dán vào **khung chat Antigravity**.
3. Khi Antigravity báo xong, chạy **Developer: Reload Window** và nhấn [biểu tượng đồng hồ](src/activity.svg) ở thanh bên trái.

```text
Hãy tự động cài đặt tiện ích Quota Panel cho Antigravity giúp tôi từ kho chính thức https://github.com/tranhoanghuybh-rgb/quota-panel-public theo đúng hướng dẫn trong docs/specs/install-agent.md.
Tự kiểm tra hệ điều hành, Antigravity IDE và Node.js; tải và thao tác trong thư mục tạm riêng để không ảnh hưởng dự án đang mở của tôi; tự sao lưu bản cũ nếu có; tuyệt đối không hỏi tôi dán API Key hay mật khẩu vào khung chat.
Cài xong hãy báo lại cho tôi đúng 3 bước ngắn gọn bằng tiếng Việt để tải lại cửa sổ và mở Quota Panel.
```

<details>
<summary>Muốn tự tải về máy trước? (Cách Download ZIP thủ công)</summary>

1. Trên GitHub, bấm **Code → Download ZIP** và giải nén vào bất kỳ thư mục nào trên máy.
2. Mở thư mục vừa giải nén bằng **Antigravity IDE**.
3. Dán đúng 1 câu chat sau cho Antigravity:

```text
Đọc docs/specs/install-agent.md và tự cài đặt Quota Panel giúp tôi.
```

Xem chi tiết từng bước Agent thực hiện tại [docs/specs/install-agent.md](docs/specs/install-agent.md) (tự tải an toàn, kiểm tra Node.js 22+, sao lưu bản cũ, đóng gói và cài đặt).

</details>

---

## Vì sao nên dùng Quota Panel?

1. **Nhìn rõ mọi hạn mức AI trong một bảng gọn nhẹ**  
   Theo dõi trực tiếp hạn mức **Antigravity**, thanh phần trăm còn lại, số dư **DeepSeek** & **OpenRouter** theo thời gian thực, đồng hồ đếm ngược thời gian hồi lượt và ước tính chi phí hằng ngày (`quota.config.json`) — kèm cảnh báo sắp hết hạn mức/số dư không bao giờ spam.

2. **Tự động chuyển đổi giữa Gói tháng và API Key**  
   Kết nối cùng lúc **Gói tháng** (ChatGPT Plus/Pro qua Codex, Claude Pro/Max qua Claude Code CLI, Gemini qua Gemini CLI) với **API Key** (DeepSeek, OpenRouter, OpenAI, Claude, Gemini và các trang trung gian như `deploy.com` — chạy sửa code thật qua **Cline CLI**). Kéo thả chọn thứ tự ưu tiên, tài khoản nào hết lượt hay tạm nghỉ sẽ tự động chuyển sang tài khoản sẵn sàng kế tiếp.

3. **Riêng tư tuyệt đối (0% rò rỉ khóa)**  
   API Key chỉ nhập qua ô mật khẩu ẩn và lưu độc quyền trong kho mã hóa `SecretStorage` của IDE / OS Keyring — tuyệt đối không ghi dạng văn bản thuần, không dính vào bản sao lưu cấu hình 0% key, không gửi ra máy chủ ngoài và không thu thập dữ liệu theo dõi.

---

## Dùng ngay trong 3 bước

1. **Mở bảng Quota Panel** — Nhấn [biểu tượng đồng hồ](src/activity.svg) ở thanh bên trái hoặc mục **Quota** ở thanh dưới cùng. Lần mở đầu tiên luôn trắng sạch (chỉ hiện hạn mức **Antigravity** sẵn có kèm nút **+ Thêm tài khoản / API** và **Hướng dẫn nhanh**).
2. **Thêm & sắp xếp tài khoản** — Vào tab **Tài khoản**, chọn đúng nhóm **Gói tháng** hoặc **API Key**. Kéo thả hoặc bấm `↑ / ↓` để đặt thứ tự ưu tiên, bật/tắt nhanh từng tài khoản hoặc gỡ khi không dùng *(chỉ gỡ khỏi Quota Panel, không ảnh hưởng gói trả phí thật của bạn)*.
   - **Mẹo thêm nhiều tài khoản cùng hãng:** Trước khi đăng nhập tài khoản thứ hai, hãy mở cửa sổ trình duyệt ẩn danh trước (**macOS:** `Cmd+Shift+N` · **Windows & Linux:** `Ctrl+Shift+N`). Tính năng **Chống trùng (Duplicate Guard)** sẽ tự cảnh báo để tránh ghi đè nhầm.
3. **Tùy chỉnh trong Cài đặt** — Đổi ngôn ngữ (**Tự động / Tiếng Việt / English**), kiểm tra kết nối 1 chạm, đặt ngưỡng cảnh báo hạn mức/số dư, sao lưu & khôi phục cấu hình **0% key** hoặc kiểm tra bản mới chính thức không telemetry.

---

## Gặp lỗi? Nhờ Antigravity tự sửa

Nếu gặp trục trặc trong lúc cài đặt hoặc sử dụng, bạn không cần tự mày mò log — chỉ cần sao chép và dán đoạn sau vào khung chat Antigravity:

```text
Quota Panel của tôi đang gặp lỗi. Hãy giúp tôi tự kiểm tra an toàn hệ điều hành, phiên bản Antigravity IDE, Node.js, các công cụ CLI đã cài và trạng thái Quota Panel mà tuyệt đối không in ra hay yêu cầu tôi cung cấp API Key, token hoặc mật khẩu. Hãy chẩn đoán nguyên nhân, tự sửa theo docs/specs/install-agent.md từ https://github.com/tranhoanghuybh-rgb/quota-panel-public rồi giải thích ngắn gọn bằng tiếng Việt.
```

---

## Mời cà phê & Ủng hộ

Quota Panel **miễn phí 100%** cho cá nhân và mục đích phi thương mại — hoàn toàn tự nguyện, không bao giờ làm phiền. Nếu tiện ích giúp bạn tiết kiệm thời gian mỗi ngày, bạn có thể tặng một ngôi sao ⭐ trên GitHub hoặc mời tác giả một ly cà phê!

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <h3>🇻🇳 Việt Nam (VietQR / SePay)</h3>
      <img src="docs/assets/vietqr-sepay.png" width="170" alt="Mã VietQR SePay MBBank — Quota Panel Coffee" />
      <p>
        <strong>MBBank</strong> · <code>VQRQAOVKZ1464</code><br />
        <strong>TRAN HOANG HUY</strong><br />
        <sub>Nội dung: <code>Quota Panel Coffee</code></sub>
      </p>
    </td>
    <td align="center" valign="top" width="50%">
      <h3>🌍 Quốc tế (PayPal / Thẻ)</h3>
      <p>Ủng hộ nhanh qua <strong>PayPal, Visa hoặc Mastercard</strong> với <strong>0% phí nền tảng</strong>.</p>
      <p>
        <a href="https://ko-fi.com/tonycraft"><strong>☕ Mời cà phê qua Ko-fi (ko-fi.com/tonycraft)</strong></a>
      </p>
      <p><sub>Hoặc tặng ⭐ <strong>Star</strong> trên GitHub để nhiều người biết tới dự án!</sub></p>
    </td>
  </tr>
</table>

---

<details>
<summary>🛠️ Dành cho lập trình viên — Cài bằng Terminal / VSIX, Tương thích nền tảng &amp; Bảo mật</summary>

### Cài bằng dòng lệnh Terminal hoặc tệp VSIX

Yêu cầu IDE tương thích Antigravity / VS Code `>= 1.104.0`. Tự build từ mã nguồn cần **Node.js `>= 22`**.

#### Linux / macOS (`install.sh`)

- **Cài từ tệp `.vsix` cục bộ** (sau khi chạy `npm ci && npm run build:vsix` hoặc tải từ Releases):

  ```sh
  ./install.sh --vsix dist/quota-panel.vsix
  ```

- **Tải trực tiếp từ GitHub Release** (bắt buộc xác thực SHA-256; tự dừng nếu thiếu `--sha256`):

  ```sh
  curl -fsSL https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.sh | sh -s -- --version v1.2.0 --sha256 <SHA256_TREN_RELEASE>
  ```

#### Windows 10 / 11 (`install.ps1` — PowerShell 5.1 & PowerShell 7)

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

#### Cài thủ công bằng tệp VSIX

1. Tải `quota-panel.vsix` từ mục GitHub Releases (hoặc tự build bằng `npm ci && npm run build:vsix` để tạo `dist/quota-panel.vsix`).
2. Trong Antigravity IDE, mở **Extensions (`Ctrl+Shift+X` / `Cmd+Shift+X`) → `…` → Install from VSIX...** và chọn tệp vừa tải.
3. Chạy **Developer: Reload Window**.

### Tương thích nền tảng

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

### Ghi chú kỹ thuật & Liên kết

- **Đa tài khoản cô lập (v1.2.0):** Hỗ trợ nhiều tài khoản **Claude Code CLI** (`claude1..N` qua `CLAUDE_CONFIG_DIR`) và **Gemini CLI** (`gemini1..N` qua `GEMINI_CLI_HOME` tại `~/.config/agent-bridge/gemini-profiles/acc1..N`, tuyệt đối không đụng `~/.gemini/config/rules/`), song song Codex và Cloud API qua **Cline CLI** (tự chuẩn hóa Base URL và nạp `/models` cho các trang trung gian như `deploy.com`).
- **Nâng cấp mượt:** Người nâng cấp từ `v1.0.3` hoặc `v1.1.x` được giữ nguyên toàn bộ tài khoản và cấu hình trong `pools.d/*.json` và `priority.json`.
- **Bảo mật:** Webview CSP theo nonce nghiêm ngặt, không dùng CDN ngoài, chỉ mở liên kết phát hành chính thức, không thu thập telemetry và lưu khóa độc quyền trong `SecretStorage` / OS Keyring. Không bao giờ dán API Key vào khung chat.
- **Tài liệu:** [SECURITY.md](SECURITY.md) · [worker-orchestrator/README.md](worker-orchestrator/README.md) · [docs/specs/install-agent.md](docs/specs/install-agent.md)

</details>

---

## Giấy phép & Miễn trừ trách nhiệm

**Giấy phép:** Quota Panel là phần mềm **Source-Available**, miễn phí cho cá nhân, học tập và mục đích phi thương mại theo giấy phép [PolyForm Noncommercial 1.0.0](LICENSE) (đây không phải giấy phép "Open Source" theo chuẩn OSI). Nếu có nhu cầu sử dụng thương mại hoặc phân phối lại thương mại, vui lòng liên hệ tác giả qua GitHub repository.

- **Công cụ độc lập:** Không liên kết, không đại diện hay được xác nhận bởi Antigravity/Google, OpenAI, Anthropic, DeepSeek, OpenRouter hoặc bên thứ ba.
- **Nguyên trạng & Phi thương mại:** Phát hành theo giấy phép [PolyForm Noncommercial 1.0.0](LICENSE) (miễn phí cho cá nhân/phi thương mại, cung cấp nguyên trạng không bảo hành).
- **Tự quản lý tài khoản:** Bạn tự chịu trách nhiệm tuân thủ điều khoản sử dụng của từng hãng AI và tự bảo quản khóa API lưu cục bộ trên máy.
- **Số liệu tham khảo:** Hạn mức và chi phí USD hiển thị chỉ mang tính ước tính, không thay thế hóa đơn hay thống kê chính thức từ hãng.
- **Tự vận hành:** Dự án cá nhân miễn phí, không kèm hỗ trợ kỹ thuật 1-1. Khi gặp sự cố, hãy xem **Hướng dẫn nhanh** hoặc dùng prompt nhờ Antigravity tự sửa ở trên.
