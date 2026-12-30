# Antigravity Agent Install Playbook — Quota Panel

Follow these steps in order to build and install **Quota Panel** safely for the user. This playbook works both when run from an already downloaded/cloned repository **and** when the user pastes the 1-click install prompt from any other workspace or empty window.

## Safety Rules (Mandatory)

- **NEVER ask the user to paste API keys, tokens, or browser cookies in chat.** All credentials must only be entered inside Quota Panel's password input (stored exclusively in IDE `SecretStorage` / OS Keyring).
- **NEVER pollute or modify the user's currently open project workspace.** When running outside the Quota Panel repo, fetch and build inside an isolated temporary folder (`~/.cache/quota-panel-install` on Linux/macOS or `%TEMP%\quota-panel-install` on Windows).
- **NEVER delete or overwrite existing user accounts or credentials** (`~/.codex*`, `~/.cline*`, `~/.config/agent-bridge/pools.d/`, `~/.local/state/agent-bridge/priority.json`, or their Windows `%APPDATA%` / `%LOCALAPPDATA%` equivalents).
- **NEVER fetch from untrusted mirrors** — only use the official repository `https://github.com/tranhoanghuybh-rgb/quota-panel-public` and its official GitHub Releases.
- **NEVER push commits or touch unrelated repositories.**

## Step-by-Step Installation

### Step 0 — Zero-Download Auto-Fetch (When Run From Any Workspace)

1. **Detect whether the current workspace is already the Quota Panel repository:**
   - Check if `./package.json` exists in the current working directory and declares `"name": "quota-panel"`.
   - If **yes**, continue directly to **Step 1**.

2. **Detect OS, architecture, and Antigravity IDE CLI:**
   - Identify Linux, macOS, or Windows (10/11) and check whether `antigravity`, `antigravity-ide`, or `code` is available on `PATH`.

3. **Prepare an isolated temporary directory (never touch the user's open project):**
   - **Linux / macOS:** `~/.cache/quota-panel-install`
   - **Windows:** `%TEMP%\quota-panel-install`

4. **Fast path — Official GitHub Release `.vsix` + `.sha256` (no Node.js build required):**
   - Check the latest official release at `https://github.com/tranhoanghuybh-rgb/quota-panel-public/releases/latest`.
   - If the release includes **both** `quota-panel.vsix` and a matching `.sha256` checksum (along with `install.sh` / `install.ps1` from the official repo):
     - Perform **Step 2** first to back up any existing `quota-panel` extension.
     - Download `quota-panel.vsix`, its `.sha256` checksum, and the official `install.sh` (Linux/macOS) or `install.ps1` (Windows) into `<temp>`, verify the SHA-256 hash strictly (fail closed if the digest does not match), and run `sh <temp>/install.sh --vsix <temp>/quota-panel.vsix` or `powershell -ExecutionPolicy Bypass -File <temp>\install.ps1 -VsixPath <temp>\quota-panel.vsix`, then jump straight to **Step 5**.

5. **Source fallback — Shallow clone or official ZIP into the isolated temp directory:**
   - If no prebuilt release `.vsix` + `.sha256` is available (or the user requested the latest `main` branch), fetch the official source into the isolated temp folder:
     - **With `git` (preferred):**
       - Linux / macOS:
         ```sh
         rm -rf ~/.cache/quota-panel-install/repo
         git clone --depth 1 https://github.com/tranhoanghuybh-rgb/quota-panel-public.git ~/.cache/quota-panel-install/repo
         ```
       - Windows (PowerShell):
         ```powershell
         $tmp = Join-Path $env:TEMP 'quota-panel-install\repo'
         if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
         git clone --depth 1 https://github.com/tranhoanghuybh-rgb/quota-panel-public.git $tmp
         ```
     - **Without `git`:** Download `https://github.com/tranhoanghuybh-rgb/quota-panel-public/archive/refs/heads/main.zip` into the isolated temp folder (`curl -fsSL` + `unzip` on Linux/macOS; TLS 1.2 `Invoke-WebRequest -UseBasicParsing` + `Expand-Archive` on Windows) and extract it there.
   - Change into the fetched repository root and continue with **Step 1 → Step 5**.

### Step 1 — Check Node.js (`>= 22`)

Run:

```sh
node -v
```

- If `node` is installed and the major version is `22` or higher, continue to Step 2.
- If `node` is missing or `< 22`, **stop here** and give the user a short, friendly guide to install Node.js 22 LTS:
  - Download from `https://nodejs.org/` (LTS), or install via package manager (`winget install OpenJS.NodeJS.LTS` on Windows, `brew install node@22` on macOS, or `nvm install 22` on Linux).
  - Ask the user to reopen Antigravity IDE and repeat the install message once Node.js 22+ is installed.

### Step 2 — Back Up Any Existing `quota-panel` Extension

Before replacing an installed copy, check for any existing installed `quota-panel` extension folder (for example under `~/.antigravity/extensions/quota-panel.quota-panel-*` or `~/.vscode/extensions/quota-panel.quota-panel-*`, or `%USERPROFILE%\.antigravity\extensions\` / `%USERPROFILE%\.vscode\extensions\` on Windows).

- If an existing installation is found, copy it into a timestamped backup folder inside `~/.agent-bridge-backups/` (or `%USERPROFILE%\.agent-bridge-backups\` on Windows), such as:
  - `~/.agent-bridge-backups/quota-panel-<YYYYMMDD-HHMM>/`
- If no previous installation exists, create `~/.agent-bridge-backups/` if needed and continue cleanly.

### Step 3 — Install Dependencies and Build `dist/quota-panel.vsix`

Run from the repository root:

```sh
npm ci
npm run build:vsix
```

Verify that `dist/quota-panel.vsix` was created and is non-empty before proceeding.

### Step 4 — Install the Built VSIX Locally

Run the platform-appropriate installer script pointing to the local `.vsix` file (no remote download required):

- **Linux / macOS:**

  ```sh
  ./install.sh --vsix dist/quota-panel.vsix
  ```

- **Windows 10 / 11 (PowerShell 5.1 & PowerShell 7 compatible):**

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -VsixPath dist\quota-panel.vsix
  ```

If no IDE CLI (`antigravity`, `antigravity-ide`, or `code`) is found on `PATH`, the script copies `quota-panel.vsix` to the user's `Downloads` folder. In that case, guide the user to open **Extensions (`Ctrl+Shift+X` / `Cmd+Shift+X`) → `…` → Install from VSIX...** and select `Downloads/quota-panel.vsix`.

### Step 5 — Finalize and Hand Off to the User

Once installation succeeds, reply concisely in the user's language (English or Vietnamese) with these exact next steps:

1. Run **Developer: Reload Window** from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) or restart **Antigravity IDE**.
2. Click the **Quota Panel** icon on the **left sidebar (Activity Bar)** or the **Quota** item on the **bottom Status Bar** to open the panel.
3. Click **+ Add account / API** inside the panel when ready — remind the user to enter any API keys only inside the panel's password field, never in chat.
