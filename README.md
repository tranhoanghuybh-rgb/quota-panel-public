English | [Tiếng Việt](README.vi.md)

# Quota Panel for Antigravity

**Monitor AI quotas, switch between multiple accounts automatically, and manage Cloud API keys in one clean sidebar.** ([Sidebar gauge icon](src/activity.svg))

> **Where to find it after install:** Look for the **Quota Panel** gauge icon on the **left sidebar (Activity Bar)** or click the **Quota** item on the **bottom Status Bar** (`AI: 78% · Main`).

---

## Platform Compatibility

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

---

## Method 1 — Zero-Terminal Install (Recommended)

No terminal commands required. Let Antigravity install it for you in 4 quick steps:

1. On GitHub, click **Code → Download ZIP** and unzip the folder anywhere on your computer.
2. Open the unzipped folder in **Antigravity IDE**.
3. Copy and paste this **1 single message** into Antigravity chat:

   ```text
   Read docs/specs/install-agent.md and install Quota Panel for me.
   ```

4. When Antigravity finishes, reload the window (**Developer: Reload Window**), then click the **Quota Panel** icon on the **left sidebar (Activity Bar)** or the **Quota** item on the **bottom Status Bar**.

See [docs/specs/install-agent.md](docs/specs/install-agent.md) for the exact automated steps the agent follows (Node.js 22+ check, automatic backup to `~/.agent-bridge-backups/`, local VSIX build, and safe install).

---

## Method 2 — Terminal or Manual VSIX Install

Requires an Antigravity / VS Code compatible IDE (`>= 1.104.0`). Building from source requires **Node.js `>= 22`**.

### Linux / macOS (`install.sh`)

- **From a local `.vsix` file** (after `npm ci && npm run build:vsix` or downloading a release):

  ```sh
  ./install.sh --vsix dist/quota-panel.vsix
  ```

- **From a GitHub Release** (mandatory SHA-256 verification; fails closed if `--sha256` is omitted):

  ```sh
  curl -fsSL https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.sh | sh -s -- --version v1.1.0 --sha256 <SHA256_FROM_RELEASE>
  ```

### Windows 10 / 11 (`install.ps1` — PowerShell 5.1 & PowerShell 7)

- **From a local `.vsix` file:**

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -VsixPath dist\quota-panel.vsix
  ```

- **From a GitHub Release** (enforces TLS 1.2 on Windows 10 PowerShell 5.1 and verifies SHA-256):

  ```powershell
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/tranhoanghuybh-rgb/quota-panel-public/main/install.ps1' -OutFile install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Version v1.1.0 -ExpectedSha256 '<SHA256_FROM_RELEASE>'
  ```

### Manual VSIX Install

1. Download `quota-panel.vsix` from GitHub Releases (or build locally with `npm ci && npm run build:vsix` to create `dist/quota-panel.vsix`).
2. In Antigravity IDE, open **Extensions (`Ctrl+Shift+X` / `Cmd+Shift+X`) → `…` → Install from VSIX...** and select the file.
3. Run **Developer: Reload Window**.

---

## Quick Start

### Clean First-Run Slate

- On first launch with no external accounts added yet, Quota Panel displays only your built-in **Antigravity** quota and a clean empty state with two clear actions: **+ Add account / API** and **Quick Guide** — no fake placeholder cards.
- Upgrading from `v1.0.3` preserves all existing accounts and settings in `pools.d/*.json` and `priority.json`.

### 3 Simple Tabs

1. **Quota** — Live Antigravity usage, active account cards (running tasks, remaining quota or live DeepSeek/OpenRouter balance, rest/reset timers, plain-language error guidance with 1-click fix), and a compact daily cost estimate using bundled pricing (`quota.config.json`).
2. **Accounts** — Add accounts grouped by how you pay (**Monthly Plan** vs **API Key**), drag or click `↑ / ↓` to set failover priority, toggle accounts on/off, and manage cards via the menu (**Rename**, **Edit**, **Duplicate**, **Remove** — removing only unlinks from Quota Panel without affecting your real subscription).
3. **Settings** — Switch language (**Auto / Tiếng Việt / English**), run a 1-click read-only connection check (**Test active accounts**), customize or reset the Nano orchestration rule (with automatic backup), ask Antigravity to install missing CLI/Python tools, copy redacted diagnostics, open the **Quick Guide**, or clean up orchestration rules before uninstalling.

### Multi-Account Login Tip

- Sign-in uses `vscode.env.openExternal` plus **Copy sign-in link** (works on desktop and Remote/Cloud Workspaces).
- When adding a second account for the same provider, open an incognito/private window first:
  - **macOS:** `Cmd+Shift+N`
  - **Windows & Linux:** `Ctrl+Shift+N`
- Built-in **Duplicate Guard** detects already connected identities and blocks accidental overwrites.

### Cloud APIs & Third-Party Resellers

- Supports **DeepSeek** (live balance), **OpenRouter** (live balance), **OpenAI**, **Claude (Anthropic)**, **Gemini API**, and **Reseller / Custom URL** gateways (such as `deploy.com`) with automatic Base URL normalization and `/models` auto-discovery.
- Cloud APIs and OpenAI-compatible resellers execute **real code-editing tasks** via **Cline CLI** on Linux, macOS, and Windows.
- **No Local LLM:** Local endpoints (`Ollama`, `LM Studio`, `vLLM`, `localhost`) are intentionally out of scope.

---

## Security (0% Key Leakage)

- API keys are entered via password fields and stored **exclusively in IDE `SecretStorage` / OS Keyring** — never written in plaintext to `pools.d/*.json`, `priority.json`, webview state, diagnostics, or logs.
- Strict nonce-based Webview CSP, zero external CDNs, and zero telemetry.
- Never paste API keys in chat. See [SECURITY.md](SECURITY.md) for vulnerability reporting and [worker-orchestrator/README.md](worker-orchestrator/README.md) for bridge internals.

---

## License

Quota Panel is **Source-Available** software, free for personal, educational, and noncommercial use under the [PolyForm Noncommercial 1.0.0](LICENSE) license (this is not an OSI "Open Source" license). For commercial use or redistribution, please contact the author via the GitHub repository. The software is provided as-is; users are responsible for complying with each AI provider's Terms of Service.

## Support

Quota Panel is free for personal and noncommercial use. If it saves you time, you can star the repository on GitHub, share feedback in Issues, or support development via the link in the **Settings** tab — completely optional, with zero nags.
