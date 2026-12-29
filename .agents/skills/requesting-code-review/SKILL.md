---
name: requesting-code-review
description: Use when completing tasks, implementing major features, or before merging to verify work meets requirements
license: MIT
---

# Requesting Code Review

Dispatch an independent code reviewer (separate fresh context, never self-review) to catch issues before they cascade. The reviewer gets precisely crafted context for evaluation — never your session's history.

**Core principle:** Review early, review often.

## When to Request Review

**Mandatory:**
- After completing a major feature or phase
- Before local merge into `main`

**Optional but valuable:**
- When stuck (fresh perspective)
- Before refactoring (baseline check)
- After fixing a complex bug

## How to Request

**1. Get git SHAs:**
```bash
BASE_SHA=$(git rev-parse HEAD~1)  # or: git merge-base main HEAD
HEAD_SHA=$(git rev-parse HEAD)
```

**2. Dispatch an independent code reviewer with this compact brief:**

```text
Review commit range [BASE_SHA]..[HEAD_SHA].
Summary of change: [DESCRIPTION]
Spec / Requirements / AC: [REQ_IDS + docs/specs/ paths]
Check strictly against:
1. Functional correctness, edge cases, and Zero-Regression against baseline tests.
2. Spec & Traceability alignment (no unauthorized AC edits; code_paths/test_paths valid).
3. Modularity & File Size limits (Soft 200 / Hard 300 LOC, Function 40/80, 0 circular deps).
4. Security, CSP nonce, SecretStorage, Public Hygiene (0% key/HOME/personal-repo leaks).
5. Cross-platform parity & UI visual matrix when UI/bridge files are touched.
Classify findings as Critical / Important / Minor with exact file:line citations.
```

**3. Act on feedback:**
- Fix Critical issues immediately
- Fix Important issues before proceeding or merging
- Note Minor issues for later
- Push back if reviewer is wrong (with concrete code/test reasoning)

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'll just review the diff myself instead of dispatching a reviewer" | Self-review shares the implementer's blind spots and burns main-thread context. Dispatch an independent reviewer: the diff and evaluation live in a fresh context, and only findings come back. |
| "The reviewer needs my whole session history to understand the change" | Hand it precisely crafted context (`BASE_SHA..HEAD_SHA`, spec refs, test output), never your session's history. That keeps the reviewer focused on the work product, not your thought process. |

## Red Flags

**Never:**
- Skip review because "it's simple"
- Ignore Critical issues
- Proceed with unfixed Important issues
- Argue against valid technical feedback

**If reviewer is wrong:**
- Push back with technical reasoning
- Show code/tests that prove it works
- Request clarification

## Project-Specific Context

- **Mandatory Local Merge Gate**: Under `AGENTS.md` Rule 5, every feature branch (e.g., `feat/v1.1-upgrade`) MUST pass an **independent code review** before merging locally into `main` or pushing.
- **Required Evidence in Every Review Brief**:
  - `node --test src/*.test.mjs` result (including all 13 locked `v1.0.3` baseline test files) and `npm run build:vsix` build check.
  - Confirmation that `.githooks/` (`pre-commit`, `commit-msg`, `pre-push`) passed with zero `--no-verify`.
  - Spec Requirement IDs in `docs/specs/` and matching `[REQ-ID|NO-SPEC-CHANGE]` commit messages.
  - For UI changes: `--vscode-*` theme adherence, `VI/EN` 100% key parity, and 12-combo screenshot proof (`280/360/600px` × `VI/EN` × `Dark/Light`).
  - For security/bridge changes: CSP nonce, `ACK/revision/conflict`, `SecretStorage` with `0%` key leaks, Public Hygiene check, and `bin/` ↔ `windows/` ↔ `resources/` sync.
