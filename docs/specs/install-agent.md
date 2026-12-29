# Antigravity Agent Install Playbook — Quota Panel

Follow these steps in order from the root of this repository folder (downloaded ZIP or cloned repo) to build and install **Quota Panel** safely for the user.

## Safety Rules (Mandatory)

- **NEVER ask the user to paste API keys, tokens, or browser cookies in chat.** All credentials must only be entered inside Quota Panel's password input (stored exclusively in IDE `SecretStorage` / OS Keyring).
- **NEVER delete or overwrite existing user accounts or credentials** (`~/.codex*`, `~/.cline*`, `~/.config/agent-bridge/pools.d/`, `~/.local/state/agent-bridge/priority.json`, or their Windows `%APPDATA%` / `%LOCALAPPDATA%` equivalents).
- **NEVER push commits or touch unrelated repositories.**

## Step-by-Step Installation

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
