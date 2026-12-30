---
name: worker-orchestrator-playbook
description: >-
  On-demand operational playbook for Antigravity <-> worker-bridge multi-engine
  orchestration: startup scans, 0-token repo-map to --plan workflows, parallel
  single-wakeup batching, static-first prompts (<=35 lines), and cache/thinking
  plus exit 78 circuit-breaker tuning across Linux, macOS, and Windows.
---

# Worker Orchestrator Playbook

Load this playbook on demand when coordinating multi-lot waves or when exact
cross-OS commands, prompt skeletons, or cache/thinking settings are needed.
Always follow the active Nano Global Rule and project `AGENTS.md`.

## 1. Startup Scan & Capability Check

Run once at session start before the first worker delegation. Never print API
keys, tokens, auth cookies, or personal home paths.

**Linux / macOS:**
```bash
worker-bridge --status --capabilities
```

**Windows (PowerShell):**
```powershell
& "<python.exe>" -I -B -X utf8 "$env:LOCALAPPDATA\AgentBridge\launch.py" worker-bridge --status --capabilities
```

Check repo root for `AGENTS.md` and list directory names under `.agents/skills/`
(names only; do not read full skill bodies unless a task requires them).
Report a concise summary (`<= 8` lines) to the user:

```text
Project: <repo-name> | AGENTS.md: yes/no | Local skills: <N> (<names or none>)
Workers: <ready> READY / <unavail> UNAVAILABLE | Priority: <id1> > <id2> > ...
- <id1>: READY (<load>/<cap>, 0s)
- <id2>: COOLDOWN (<load>/<cap>, <remaining>s) | UNAVAILABLE (<reason>)
```

- Re-scan only when pools, models, auth, or CLI state change, on tool error, or on user request.
- Verify `--requires <cap1,cap2>` before dispatch; if missing, report `NO_CAPABILITY <cap>` instead of dispatching.
- Respect `orch on` / `orch off` / `orch status` (Windows: `launch.py orch status`). If no external worker is enabled/READY, act directly.

## 2. 0-Token `repo-map` -> `--plan` Workflow

Orient locally at zero LLM token cost before sending any worker into a repo.
Always quote paths to preserve spaces and Unicode characters on all OSes.

**Step 1 — Generate 0-token repo map:**
```bash
# Linux / macOS
repo-map "<abs-repo-path>"
```
```powershell
# Windows (PowerShell)
& "<python.exe>" -I -B -X utf8 "$env:LOCALAPPDATA\AgentBridge\launch.py" repo-map "<abs-repo-path>"
```

**Step 2 — Read-only planning pass (multi-file or ambiguous tasks):**
```bash
# Linux / macOS
worker-bridge --cwd "<abs-repo-path>" --role arch --plan --thinking medium --file "<plan-prompt.txt>"
```
```powershell
# Windows (PowerShell)
& "<python.exe>" -I -B -X utf8 "$env:LOCALAPPDATA\AgentBridge\launch.py" worker-bridge `
  --cwd "<abs-repo-path>" --role arch --plan --thinking medium --file "<plan-prompt.txt>"
```

**Step 3 — Dispatch tight execution lots:**
- Convert the plan into non-overlapping lots: `{id, role, allowed_files (<=3), depends_on, verify, done}`.
- Pass exact file paths, line counts, and symbols from `repo-map` plus `Action: PATCH` for existing files.

## 3. Single-Wakeup Parallel Batching & `run_workflow` Pattern

Run independent lots concurrently with **zero file overlap** between active lots.
Capture each run's `BRIDGE_RUN` directory from stderr; inspect only
`<BRIDGE_RUN>/state.md` and `<BRIDGE_RUN>/result.json` (read `run.log` only on failure).

**POSIX single-wakeup shell batch (wait once for the whole wave):**
```bash
run_lot() {
  local lot="$1" role="$2" prompt="$3"
  worker-bridge --cwd "<abs-repo-path>" --role "$role" --timeout 1800 \
    --file "$prompt" 2>"$lot.stderr" >"$lot.out"
}
run_lot lot-a code "<prompt-a.txt>" & p1=$!
run_lot lot-b ui   "<prompt-b.txt>" & p2=$!
wait "$p1" "$p2"
grep '^BRIDGE_RUN=' lot-a.stderr lot-b.stderr
```

**Windows (PowerShell) single-wakeup batch (`Start-Job` / `Wait-Job`):**
```powershell
$py = "<python.exe>"; $launch = "$env:LOCALAPPDATA\AgentBridge\launch.py"
$repo = "<abs-repo-path>"; $dir = (Get-Location).Path
$jobs = @(
  @{ id = "lot-a"; role = "code"; file = "<prompt-a.txt>" },
  @{ id = "lot-b"; role = "ui";   file = "<prompt-b.txt>" }
) | ForEach-Object {
  Start-Job -ArgumentList $py, $launch, $repo, $_.role, $_.file, (Join-Path $dir "$($_.id).out"), (Join-Path $dir "$($_.id).stderr") -ScriptBlock {
    param($p, $l, $r, $role, $f, $out, $err)
    & $p -I -B -X utf8 $l worker-bridge --cwd $r --role $role --timeout 1800 --file $f 1>$out 2>$err
  }
}
$jobs | Wait-Job | Out-Null; $jobs | Remove-Job
Select-String -Path lot-a.stderr, lot-b.stderr -Pattern '^BRIDGE_RUN='
```

**Multi-stage `run_workflow` pattern (plan -> parallel wave -> review):**
```python
# Shell worker-bridge calls inside run_workflow (single wakeup, no LLM agent() overhead)
plan = phase("plan", lambda: call_tool("run_command", {"CommandLine": plan_cmd, "WaitMsBeforeAsync": 10000, "toolSummary": "Worker planning pass"}))
wave = parallel([
    lambda: call_tool("run_command", {"CommandLine": lot_a_cmd, "WaitMsBeforeAsync": 10000, "toolSummary": "Worker lot A"}),
    lambda: call_tool("run_command", {"CommandLine": lot_b_cmd, "WaitMsBeforeAsync": 10000, "toolSummary": "Worker lot B"}),
])
review = phase("review", lambda: call_tool("run_command", {"CommandLine": review_cmd, "WaitMsBeforeAsync": 10000, "toolSummary": "Independent arch review"}))
```

- Never share scratch or state files across concurrent lots.
- Only resume with an explicit verified session ID; **never** pass `--resume last` or `--last`.
- After the wave completes, verify `git status --short --branch`, run tests via `--role fast`, and run an independent fresh `--role arch` review for architecture, security, or migrations.

## 4. Static-First Prompt Skeleton (`<= 35` Lines)

Keep the invariant prefix at the top byte-stable across lots to maximize KV
prompt cache hits; place dynamic lot details and acceptance criteria at the tail.

```text
ROLE: <arch|code|ui|fast> — <1-line reason for role selection>
PROJECT_RULES: Read and follow "<abs-repo-path>/AGENTS.md" (or "AGENTS.md: none").
LOCAL_SKILLS: <comma-separated paths under .agents/skills/* or none>
CONSTRAINTS:
- Strict scope: modify ONLY Allowed Files (<= 3 files). Stop and report if more are needed.
- Existing files: Action: PATCH (minimal diff; no full rewrites or unrelated refactors).
- Security & hygiene: 0 secrets, 0 hardcoded user home paths, 0 personal ports/repos.
- Verification: run listed verify commands; do not commit/merge unless explicitly asked.
OUTPUT_CONTRACT (<= 15 lines total):
- Status: PASS | BLOCKED
- Files changed + git SHA (or "no commit")
- Verification commands & exact pass/fail counts
- Risks/blockers (if any) + 1-line bridge telemetry (role, model, account)
---
TASK_ID: <REQ-ID / LOT-ID>
GOAL: <1-2 concise sentences copied faithfully from user/plan>
ALLOWED_FILES:
- <relative/path/one> (<N>L, symbols: <names>, Action: PATCH|NEW)
- <relative/path/two> (<N>L, symbols: <names>, Action: PATCH|NEW)
ACCEPTANCE:
- <AC-1 measurable check>
- <AC-2 measurable check>
VERIFY:
- <exact test / lint / gate command>
```

## 5. Cache, Thinking & Circuit-Breaker (`exit 78`) Tuning Table

Let `worker-bridge` pick accounts and models dynamically from `priority.json`.
Tune only role, thinking, project doc budget, and tool output caps:

| Role | Default `--thinking` | Project Docs Flag | Tool / Prompt Flags | Typical Use |
|---|---|---|---|---|
| `arch` | `medium` (`high` only with `--allow-high`) | `--with-agents-md` | `--max-tool-tokens 2500`, optional `--plan` | Planning, independent review, security, migrations |
| `code` | `low` (`medium` for hard bugs) | `--with-agents-md` | `--max-tool-tokens 2500` | Logic, API wiring, `<= 3` files per lot |
| `ui` | `low` | `--no-agents-md` (`--with-agents-md` if arch rules apply) | `--max-tool-tokens 2500` | UI, CSS, DOM, a11y, screenshots |
| `fast` | `low` | `--no-agents-md` | `--raw --max-tool-tokens 1500` | Tests, verify gates, docs, commits, clear small patches |

**Flag quick reference:**
- `--raw`: omit default wrapper header when the prompt already uses the static-first skeleton.
- `--max-tool-tokens <N>`: cap verbose command output per turn to prevent context bloat.
- `--no-agents-md` / `--with-agents-md`: control auto-loaded project instruction budget.
- `--thinking low|medium`: keep reasoning spend low by default; escalate only when needed.

**Context Circuit Breaker (`exit 78`) Recovery:**
- Thresholds: **Codex `150k` tokens** / **Cline `<100k` tokens**.
- On `exit 78`, **do NOT retry `--resume`** (resuming re-triggers the blown context window).
- Instead, read `<BRIDGE_RUN>/state.md` and `result.json`, write a `<= 15`-line compact handoff summary (completed edits, remaining `Allowed Files`, exact next step), and start a **fresh session** on the next READY worker.
