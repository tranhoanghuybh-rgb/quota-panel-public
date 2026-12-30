English | [Tiếng Việt](README.vi.md)

# Quota Panel for Antigravity

**See all your AI limits at a glance, auto-switch accounts when one runs low, and keep every API key locked safely on your computer.**  
*Xem mọi hạn mức AI trong một bảng duy nhất, tự động đổi tài khoản khi sắp hết lượt và khóa chặt mọi API Key ngay trên máy của bạn.*

`Antigravity IDE` · `Windows · macOS · Linux` · `VI & EN` · `0% Key Leaks` · [🇻🇳 Cài 1 chạm](#install-in-30-seconds) · [🇺🇸 1-Click Install](#install-in-30-seconds) · [☕ Buy a coffee](#support--mời-cà-phê)

<table>
  <tr>
    <td align="center" valign="top">
      <img src="docs/assets/preview-quota-vi.png" width="260" alt="Quota Panel — Live Quota and Daily Cost (Dark Vietnamese)" /><br />
      <sub><strong>Live Quota &amp; Daily Cost</strong> · Dark (VI)</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/assets/preview-accounts-vi.png" width="260" alt="Quota Panel — Accounts and Priority Order (Dark Vietnamese)" /><br />
      <sub><strong>Accounts &amp; Failover Order</strong> · Dark (VI)</sub>
    </td>
    <td align="center" valign="top">
      <img src="docs/assets/preview-quota-en.png" width="260" alt="Quota Panel — Light Mode and 1-Click Fix (Light English)" /><br />
      <sub><strong>Light Mode &amp; 1-Click Fix</strong> · Light (EN)</sub>
    </td>
  </tr>
</table>

> **Where to find it after installing:** Click the **Quota Panel** [gauge icon](src/activity.svg) on the **left sidebar (Activity Bar)** or the **Quota** badge on the **bottom Status Bar**.  
> *Sau khi cài, nhấn [biểu tượng đồng hồ](src/activity.svg) ở thanh bên trái hoặc mục **Quota** ở thanh dưới cùng để mở.*

---

## Install in 30 Seconds

No terminal commands and **no ZIP download needed**. Let Antigravity install everything safely for you:

1. Open **Antigravity IDE** *(any window works — your open project will not be touched)*.
2. Click **Copy** on the Vietnamese or English prompt below and paste it into **Antigravity chat**.
3. When Antigravity finishes, run **Developer: Reload Window** and click the [gauge icon](src/activity.svg) on the left sidebar.

### 🇻🇳 Cài 1 chạm — Tiếng Việt

```text
Hãy tự động cài đặt tiện ích Quota Panel cho Antigravity giúp tôi từ kho chính thức https://github.com/tranhoanghuybh-rgb/quota-panel-public theo đúng hướng dẫn trong docs/specs/install-agent.md.
Tự kiểm tra hệ điều hành, Antigravity IDE và Node.js; tải và thao tác trong thư mục tạm riêng để không ảnh hưởng dự án đang mở của tôi; tự sao lưu bản cũ nếu có; tuyệt đối không hỏi tôi dán API Key hay mật khẩu vào khung chat.
Cài xong hãy báo lại cho tôi đúng 3 bước ngắn gọn bằng tiếng Việt để tải lại cửa sổ và mở Quota Panel.
```

### 🇺🇸 1-Click Install — English

```text
Please automatically install the Quota Panel extension for Antigravity from the official repository https://github.com/tranhoanghuybh-rgb/quota-panel-public following docs/specs/install-agent.md.
Auto-detect my OS, Antigravity IDE, and Node.js; fetch and work inside an isolated temporary folder without touching my currently open project; back up any existing install first; and never ask me to paste API keys or passwords into chat.
When finished, reply with 3 short steps showing how to reload and open Quota Panel.
```

<details>
<summary>Prefer downloading manually? (Download ZIP fallback / Tải ZIP thủ công)</summary>

1. Click **Code → Download ZIP** at the top of this GitHub page and unzip the folder anywhere on your computer.
2. Open the unzipped folder in **Antigravity IDE**.
3. Paste this single message into Antigravity chat:

```text
Read docs/specs/install-agent.md and install Quota Panel for me.
```

See [docs/specs/install-agent.md](docs/specs/install-agent.md) for the exact automated steps the agent follows (isolated fetch, Node.js 22+ check, automatic backup, build, and safe install).

</details>

---

## Why Use Quota Panel?

1. **One calm view for all your AI limits**  
   Track live **Antigravity** usage, remaining quota bars, real-time **DeepSeek** & **OpenRouter** USD balances, reset countdowns, and estimated daily cost (`quota.config.json`) — plus custom low-quota & low-balance alerts that fire at most once per cycle.  
   *Xem toàn bộ hạn mức Antigravity, số dư DeepSeek/OpenRouter trực tiếp, thời gian hồi lượt và chi phí ước tính mỗi ngày ngay trên một thanh bên gọn nhẹ.*

2. **Mix Monthly Plans & API Keys with automatic failover**  
   Combine **Monthly Plans** (ChatGPT Plus/Pro via Codex, Claude Pro/Max via Claude Code CLI, Gemini via Gemini CLI) with **API Keys** (DeepSeek, OpenRouter, OpenAI, Claude, Gemini, and third-party resellers like `deploy.com` — running real code-editing tasks via **Cline CLI**). Drag to set priority and Quota Panel seamlessly switches to your next ready account whenever one hits a limit.  
   *Gộp chung Gói tháng và API Key vào một danh sách ưu tiên; hết lượt hoặc tạm nghỉ là tự chuyển sang tài khoản sẵn sàng kế tiếp.*

3. **Private by design (0% key leaks)**  
   API keys are typed into a masked password box and stored exclusively in your IDE's encrypted `SecretStorage` / OS Keyring — never written to plain-text JSON, never included in 0%-key config backups, never sent to any third-party server, and zero telemetry.  
   *Mọi API Key chỉ lưu mã hóa trong `SecretStorage` của máy, 0% ghi văn bản thuần, sao lưu cấu hình không dính key, 0% theo dõi.*

---

## Quick Start in 3 Steps

1. **Open the sidebar** — Click the [Quota Panel gauge icon](src/activity.svg) on the left sidebar (or **Quota** on the bottom Status Bar). First launch starts clean with your built-in **Antigravity** quota and two clear buttons: **+ Add account / API** and **Quick Guide**. *(Mở bảng từ thanh bên trái — lần đầu trắng sạch, không thẻ giả.)*
2. **Add & order your accounts** — Open the **Accounts** tab and choose **Monthly Plan** or **API Key**. Drag or click `↑ / ↓` to set failover priority, toggle accounts on/off anytime, or remove them (removing only unlinks from Quota Panel and never touches your real subscription). *(Thêm tài khoản Gói tháng hoặc API Key, kéo thả chọn thứ tự ưu tiên.)*
   - **Multi-account tip:** Before signing into a second account for the same provider, open an incognito/private browser window (**macOS:** `Cmd+Shift+N` · **Windows & Linux:** `Ctrl+Shift+N`). Built-in **Duplicate Guard** prevents accidental overwrites.
3. **Tune in Settings** — Switch **Auto / Tiếng Việt / English**, test active connections in 1 click, configure low-quota/balance alerts, export/restore **0%-key config backups**, or check official GitHub Releases with zero telemetry. *(Tùy chỉnh ngôn ngữ, kiểm tra kết nối, cảnh báo và sao lưu 0% key trong tab Cài đặt.)*

---

## Having Trouble? Let Antigravity Fix It

Something not working as expected? Copy and paste the prompt below into Antigravity chat — your agent will safely inspect your setup without exposing any secrets and fix it for you.

### 🇺🇸 English — Self-Service Fix Prompt

```text
My Quota Panel for Antigravity is having an issue. Please safely inspect my OS, Antigravity IDE version, Node.js version, installed CLI tools, and Quota Panel status without printing or asking for any API keys, tokens, or secrets. Diagnose the exact cause and fix it following docs/specs/install-agent.md from https://github.com/tranhoanghuybh-rgb/quota-panel-public, then explain what you fixed in simple terms.
```

### 🇻🇳 Tiếng Việt — Gặp lỗi? Nhờ Antigravity tự sửa

```text
Quota Panel của tôi đang gặp lỗi. Hãy giúp tôi tự kiểm tra an toàn hệ điều hành, phiên bản Antigravity IDE, Node.js, các công cụ CLI đã cài và trạng thái Quota Panel mà tuyệt đối không in ra hay yêu cầu tôi cung cấp API Key, token hoặc mật khẩu. Hãy chẩn đoán nguyên nhân, tự sửa theo docs/specs/install-agent.md từ https://github.com/tranhoanghuybh-rgb/quota-panel-public rồi giải thích ngắn gọn bằng tiếng Việt.
```

---

## Support & Mời cà phê

Quota Panel is **100% free** for personal and noncommercial use — completely optional to support, with zero nags. If it saves you time every day, starring the repo on GitHub or buying the author a coffee means a lot!  
*Quota Panel hoàn toàn miễn phí cho cá nhân và phi thương mại, không bao giờ làm phiền. Nếu tiện ích giúp ích cho công việc hằng ngày, một ngôi sao ⭐ trên GitHub hoặc một ly cà phê là động lực rất lớn để duy trì dự án!*

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <h3>🌍 International (PayPal / Card)</h3>
      <p>Instant support via <strong>PayPal, Visa, or Mastercard</strong> with <strong>0% platform fee</strong>.</p>
      <p>
        <a href="https://ko-fi.com/tonycraft"><strong>☕ Buy a Coffee on Ko-fi (ko-fi.com/tonycraft)</strong></a>
      </p>
      <p><sub>Or ⭐ <strong>Star</strong> this repo on GitHub to help others discover it!</sub></p>
    </td>
    <td align="center" valign="top" width="50%">
      <h3>🇻🇳 Việt Nam (VietQR / SePay)</h3>
      <img src="docs/assets/vietqr-sepay.png" width="170" alt="MBBank SePay VietQR — Quota Panel Coffee" />
      <p>
        <strong>MBBank</strong> · <code>VQRQAOVKZ1464</code><br />
        <strong>TRAN HOANG HUY</strong><br />
        <sub>Nội dung: <code>Quota Panel Coffee</code></sub>
      </p>
    </td>
  </tr>
</table>

---

<details>
<summary>🛠️ For Developers — Manual / Terminal Install, Platform Compatibility &amp; Security</summary>

### Terminal & Manual VSIX Install

Requires an Antigravity / VS Code compatible IDE (`>= 1.104.0`). Building from source requires **Node.js `>= 22`**.

#### Linux / macOS (`install.sh`)

- **From a local `.vsix` file** (after `npm ci && npm run build:vsix` or downloading a release):

  ```sh
  ./install.sh --vsix dist/quota-panel.vsix
  ```

- **From a GitHub Release** (mandatory SHA-256 verification; fails closed if `--sha256` is omitted):

  ```sh
  curl -fsSL https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.sh | sh -s -- --version v1.2.0 --sha256 <SHA256_FROM_RELEASE>
  ```

#### Windows 10 / 11 (`install.ps1` — PowerShell 5.1 & PowerShell 7)

- **From a local `.vsix` file:**

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -VsixPath dist\quota-panel.vsix
  ```

- **From a GitHub Release** (enforces TLS 1.2 on Windows 10 PowerShell 5.1 and verifies SHA-256):

  ```powershell
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.ps1' -OutFile install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Version v1.2.0 -ExpectedSha256 '<SHA256_FROM_RELEASE>'
  ```

#### Manual VSIX Install

1. Download `quota-panel.vsix` from GitHub Releases (or build locally with `npm ci && npm run build:vsix` to create `dist/quota-panel.vsix`).
2. In Antigravity IDE, open **Extensions (`Ctrl+Shift+X` / `Cmd+Shift+X`) → `…` → Install from VSIX...** and select the file.
3. Run **Developer: Reload Window**.

### Platform Compatibility

| Target | Status | Notes |
| --- | --- | --- |
| **Antigravity IDE — Linux** | Supported | Ubuntu, Fedora, Arch, WSL. Full native + CLI + Cloud API support. |
| **Antigravity IDE — Windows 10** | Supported | Compatible with PowerShell 5.1 (`install.ps1`), spaced & Unicode paths. |
| **Antigravity IDE — Windows 11** | Supported | Compatible with PowerShell 7 & 5.1 (`install.ps1`), spaced & Unicode paths. |
| **Antigravity IDE — macOS** | Supported | Apple Silicon & Intel. Auto-discovers Homebrew / local `PATH`. |
| **Antigravity Web — Remote Workspace** | Supported | Runs via workspace host (`extensionKind: ["ui", "workspace"]`). |
| **Antigravity Web — Cloud Workspace** | Supported | Runs via workspace host (`extensionKind: ["ui", "workspace"]`) with Copy Sign-in Link. |
| **Antigravity Web — Pure Browser** *(no Remote/Cloud Workspace)* | **Not Supported** | Browser sandboxes cannot run local CLIs, access local daemon/rule files, or bypass CORS. |

> **Explicitly NOT supported:** Pure-browser Antigravity Web (without a Remote or Cloud Workspace) and Local LLMs (`Ollama`, `LM Studio`, `vLLM`, `localhost`).

### Technical Notes & Links

- **Isolated Multi-Account Profiles (v1.2.0):** Supports multiple **Claude Code CLI** (`claude1..N` via `CLAUDE_CONFIG_DIR`) and **Gemini CLI** (`gemini1..N` via `GEMINI_CLI_HOME` under `~/.config/agent-bridge/gemini-profiles/acc1..N`, never touching `~/.gemini/config/rules/`), plus Codex and Cloud APIs via **Cline CLI** (with `/models` auto-discovery and Base URL normalization for resellers such as `deploy.com`).
- **Upgrades:** Upgrading from `v1.0.3` or `v1.1.x` preserves all existing accounts and settings in `pools.d/*.json` and `priority.json`.
- **Security:** Strict nonce-based Webview CSP, zero external CDNs, verified official release-URL allowlist, zero telemetry, and exclusive `SecretStorage` / OS Keyring storage. Never paste API keys in chat.
- **Docs:** [SECURITY.md](SECURITY.md) · [worker-orchestrator/README.md](worker-orchestrator/README.md) · [docs/specs/install-agent.md](docs/specs/install-agent.md)

</details>

---

## License & Disclaimer

**License:** Quota Panel is **Source-Available** software, free for personal, educational, and noncommercial use under the [PolyForm Noncommercial 1.0.0](LICENSE) license (this is not an OSI "Open Source" license). For commercial use or redistribution, please contact the author via this GitHub repository.

- **Independent tool:** Not affiliated with, endorsed by, or representing Antigravity/Google, OpenAI, Anthropic, DeepSeek, OpenRouter, or any third party.
- **As-is & noncommercial:** Licensed under [PolyForm Noncommercial 1.0.0](LICENSE) (free for personal/noncommercial use, provided as-is without warranty).
- **Account & ToS responsibility:** You are responsible for complying with each AI provider's Terms of Service and safeguarding your local API keys.
- **Reference estimates only:** Displayed quotas and USD costs are estimates only and do not replace official provider billing or usage statements.
- **Community self-service:** Free personal project with no 1-on-1 support or SLA. Use **Quick Guide** or the self-service Antigravity prompt above to troubleshoot.
