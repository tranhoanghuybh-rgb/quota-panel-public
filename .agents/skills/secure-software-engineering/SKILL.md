---
name: secure-software-engineering
description: >-
  Use when designing or implementing software securely: define security requirements,
  threat-model a feature, choose secure defaults, design authentication and authorization,
  handle untrusted data and secrets, evaluate dependencies, design multi-tenant trust
  boundaries, or review security-sensitive changes. Use for prevention during
  requirements, design, implementation, and review; not for post-build security
  assessments or scanning an existing codebase.
license: MIT
compatibility: No runtime dependency. Host-neutral guidance for authorized software engineering work.
---

# Secure Software Engineering

Build security into decisions before defects reach production. This is a prevention-oriented workflow, not a claim that a design or release is secure. Record assumptions, the evidence collected, residual risks, and the owner of any accepted exception.

## When To Use

Use this skill to answer "How do we build this securely?" for a new feature, integration, service, API, trust boundary, AI capability, or release. Start early and revisit affected decisions when architecture, data flows, dependencies, or threats change.

Do not use it as a vulnerability scanner for an existing codebase; use an authorized scanning tool or specialist security assessment. Pair it with `living-spec-traceability` to formalize security acceptance criteria and phase gates, and `requesting-code-review` to verify security-relevant diffs independently.

## Agent Control-Plane Protection

When an agent can reach assets that supervise or constrain it, threat-model monitors, hooks, alert routes, audit sinks, authority ceilings, kill switches, evaluation oracles, and gates as protected assets. Enforce rights outside the controlled agent's writable authority, including indirect tools and child identities. A Markdown prohibition alone is not enforcement. Missing, degraded, redirected, or suppressed mandatory controls (such as bypassed Git hooks or self-weakened acceptance criteria) are control-integrity incidents.

## Workflow

1. **Requirements**: identify assets, actors, harm, data classifications, constraints, and security outcomes. Write testable security acceptance criteria before selecting controls.
2. **Threat model**: map data flows and trust boundaries; state assumptions, abuse cases, mitigations, and residual risk. STRIDE is optional vocabulary, not an exhaustive method.
3. **Design**: choose controls that fit the trust model, including boundary authorization, data isolation, safe failure behavior, and AI capability boundaries. Explain rejected alternatives.
4. **Implement**: make each boundary enforceable in code and configuration; protect input, output, credentials, dependencies, logs, and operational paths.
5. **Review and release**: verify controls with direct evidence, review changes for bypasses, preserve release evidence, and feed incidents or near misses into requirements and tests.

Loop to the affected phase when evidence contradicts an assumption or a design changes. Stop when each material decision has an accountable owner, direct evidence or an explicit gap, and a disposition for residual risk.

## Security Focus Areas (Upstream Reference Map)

Upstream companion references live in `magnus919/agent-skills` at pinned commit `af82858cfe0848e10e6f4359f38f80bc8788eb49` under `secure-software-engineering/` (not bundled locally; apply these domains directly):

| Domain | Key Preventive Controls | Upstream Path |
|---|---|---|
| Requirements & Threat Modeling | Assets, trust boundaries, abuse cases, testable security AC | `references/security-requirements-threat-modeling.md` |
| Auth & Authorization | Least privilege, session/token handling, explicit boundary checks | `references/authentication-authorization.md` |
| Input Validation & Data Handling | Strict URL/path/JSON validation, safe HTML escaping, command-injection prevention | `references/input-validation-data-handling.md` |
| Secrets Lifecycle | OS/IDE secure storage (`SecretStorage`), masking, zero plaintext logs/exports | `references/secrets-lifecycle.md` |
| Dependency & Supply Chain | Pin versions, audit new deps, avoid unnecessary runtime packages | `references/dependency-supply-chain.md` |
| Secure Logging & Audit | Redact credentials, tokens, emails/paths before diagnostics or clipboard copy | `references/secure-logging-audit.md` |
| Secure Code Review | Check boundary bypasses, race conditions, unsafe shell interpolation | `references/secure-code-review.md` |
| Release Evidence | Preserve test/build proof, explicit residual risks, clean artifacts | `references/release-evidence.md` |

## Guardrails

- Treat prompts, retrieved content, tool output, provider API responses, files, URLs, and client-provided fields as untrusted until a boundary validates them.
- A framework, scan, SBOM, signature, provenance attestation, or checklist is evidence about a limited claim, not proof that software is safe.
- Do not make a control universal: authentication protocols depend on the trust model; secret rotation follows events and risk; controls need verification in their actual runtime environment.
- Keep completed threat models and security acceptance criteria confidential when they expose system weaknesses. Use placeholders, never real credentials or private deployment details.

## Portability

Use the host environment's normal mechanisms to create artifacts, run tests, and obtain approvals. Do not assume a single OS, browser, or deployment topology.

## Effective Capability Evidence

When a change depends on access controls, redaction, or hook enforcement, specify independent evidence of the actual boundaries (automated tests + negative test cases proving rejection/redaction) rather than relying solely on documentation.

## Project-Specific Context

- **Trust Boundaries (`quota-panel-public`)**:
  - **Webview ↔ Extension Host**: Enforce strict **CSP nonce** in `src/panel.html` / `src/extension.mjs` (zero remote scripts, zero unsafe inline execution), safe DOM rendering (no raw HTML injection from provider/user strings), and `ACK/revision/conflict` protocol integrity.
  - **Credentials & SecretStorage**: Store all API keys/tokens exclusively in VS Code `SecretStorage` (never plaintext in `pools.d/*.json`, `priority.json`, backup exports, diagnostics clipboard, tests, logs, or screenshots — **0% key leaks**). Mask inputs with `type="password"`.
  - **Filesystem & Subprocess Scope**: Limit config writes strictly to `pools.d/`, `priority.json`, `SecretStorage`, and explicit user-approved rule paths; pass arguments via argv arrays (never shell-interpolated user strings) across Linux, macOS, Windows 10/11, and Remote Workspace.
  - **External API Endpoints**: Normalize and validate custom provider base URLs (`https://`), reject unsafe schemes, enforce timeouts, and translate HTTP `401`/`402`/`429`/network failures into safe localized messages without echoing headers or bearer tokens.
  - **Public Hygiene & Control Integrity**: Block hardcoded `HOME` paths, personal ports/repos, and secrets via `.githooks/pre-commit`; never bypass hooks (`--no-verify`) or edit `dist/` directly.
- **Verification**: Prove security invariants with unit/negative tests via `node --test src/*.test.mjs`, verify packaging via `npm run build:vsix`, and confirm masked/clean rendering across `--vscode-*` `280/360/600px` × `VI/EN` × `Dark/Light`.
