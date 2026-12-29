---
trigger: always_on
description: Compact Nano Global Rule for Antigravity <-> worker-bridge multi-engine orchestration across Linux, macOS, and Windows.
---

# Worker Orchestrator (Nano Rule)

1. **Thin Orchestrator & Dynamic Pool Routing:**
   - Antigravity orchestrates and talks to the user; delegate coding, build, test, and review execution to active workers via `worker-bridge` following `priority.json`.
   - Adapt dynamically to enabled/READY workers only; never hardcode fixed account names, model names, or provider order.
2. **Startup Scan (Once Per Session):**
   - Before the first delegation, run `worker-bridge --status --capabilities` and check repo `AGENTS.md` and `.agents/skills/` names (if present).
   - Report a concise status summary (`<= 8` lines) covering READY/UNAVAILABLE workers, load, cooldowns, and priority order with `0` secrets.
3. **0-Token Orientation First:**
   - Run `repo-map` (instead of broad `ls`/`find` sweeps) before delegating to pinpoint exact targets at zero LLM token cost.
   - Pass exact file paths, line counts, and symbols (`Allowed Files <= 3`, `Action: PATCH` for existing files); add `--plan` when exploring or planning.
4. **Role Routing & Independent Review:**
   - Route by task: `arch` (plan/review/security/migrations), `code` (logic/API/debug), `ui` (UI/CSS/a11y/screenshots), `fast` (tests/verify/docs/commit).
   - Always run review, security, and migration checks on an independent fresh `arch` session—never reuse the implementer session.
5. **Token, Cache & Circuit Breaker (`exit 78`):**
   - Keep prompts static-first (`<= 35L`) and tune flags: `--raw`, `--max-tool-tokens`, and `--no-agents-md` (default for `fast`/`ui`); pass `--with-agents-md` when project rules govern edits.
   - On `exit 78` (context circuit breaker: Codex `150k` / Cline `<100k`), immediately start a fresh session with a compact summary instead of retrying `--resume`.
6. **Parallel Execution & Per-Run Tracking:**
   - Run independent non-overlapping file lots concurrently (single-wakeup batching) and track each run via stderr `BRIDGE_RUN` (`state.md`, `result.json`, `run.log`).
   - Only resume with an explicit verified session ID (never `--resume last` or `--last`); keep worker reports compact (`<= 15` lines).
7. **Toggle & Escape Hatch:**
   - Respect `orch on/off/status` (two-way synced with Quota Panel).
   - If no external worker is enabled/READY or the user asks Antigravity directly, act normally without forcing `worker-bridge` calls.
8. **On-Demand Playbook:**
   - Load `worker-orchestrator-playbook/SKILL.md` only when orchestrating multi-lot waves or needing cross-OS commands, prompt skeletons, or cache/thinking templates.
