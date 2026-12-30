---
name: ui-ux-pro-max
description: >-
  UI/UX design intelligence and pre-delivery quality control for visual hierarchy,
  interaction patterns, forms, feedback, Dark/Light contrast, and responsive layouts.
  Self-contained offline edition tailored for VS Code and Antigravity WebviewView UI.
license: MIT
---

# UI/UX Pro Max — Design Intelligence (Offline Self-Contained)

Curated UI/UX design guidance and pre-delivery quality control distilled from `nextlevelbuilder/ui-ux-pro-max-skill` (pinned commit `435d25c34b0667df8b62fd31f18866adf9fd948a`) for offline desktop/webview interfaces. External Python lookup scripts, remote web-font loaders, and third-party animation/framework stacks are intentionally omitted so this skill runs 100% offline with zero extra dependencies.

## When to Apply

Use this skill when the task involves **UI structure, visual design decisions, interaction patterns, or user experience quality control**: designing new views or tabs, creating/refactoring UI components, tuning color/typography/spacing/layout tokens, reviewing UI for UX/accessibility/consistency, implementing responsive behavior, or improving perceived quality and usability.

Skip it for pure backend logic, API/bridge protocols, non-visual performance work, or non-visual CLI scripts — unless the task changes how something **looks, feels, moves, or is interacted with**.

## Rule Categories by Priority

Follow priority 1→10 to decide which category to fix and review first:

| Priority | Category | Impact | Key Checks (Must Have) | Anti-Patterns (Avoid) |
|----------|----------|--------|------------------------|------------------------|
| 1 | Accessibility | CRITICAL | Contrast ≥ 4.5:1 (normal text) & ≥ 3:1 (UI controls/borders), keyboard nav, visible focus rings, `aria-label` on icon-only controls | Removing focus rings, icon-only buttons without labels, focus traps |
| 2 | Interaction & Hit Targets | CRITICAL | Comfortable clickable targets (respect host minimum), clear spacing between adjacent actions, immediate loading/disabled feedback | Reliance on hover only, double-submit bugs, silent no-op clicks |
| 3 | Performance & Stability | HIGH | Reserve layout space (prevent CLS / jump on async load), debounce rapid refreshes, lightweight DOM updates | Layout thrashing, jumping cards during quota polling, unguarded re-renders |
| 4 | Style Consistency | HIGH | Flat native host aesthetic, consistent card height and visual rhythm, crisp inline SVG icons | Mixing unrelated visual styles, raw emoji as structural UI icons, visual clutter |
| 5 | Layout & Responsive | HIGH | Narrow-first layout (`minmax(0, 1fr)`, `min-inline-size: 0`), zero horizontal scroll across all target widths, clean text truncation | Horizontal scrollbars, rigid fixed-px containers that clip labels |
| 6 | Typography & Color | MEDIUM | Clear hierarchy, readable line-height (~1.4–1.5), semantic theme tokens for Dark & Light themes | Microscopic body text, gray-on-gray muted text, hardcoded hex colors ignoring host theme |
| 7 | Motion & Transitions | MEDIUM | Subtle, purposeful state transitions (e.g., 120–200ms), respect `prefers-reduced-motion` | Animating `width`/`height` layout properties, jarring or blocking animations |
| 8 | Forms & Feedback | MEDIUM | Visible persistent labels, inline validation near the field, human-readable error messages, progressive disclosure for advanced options | Placeholder-only labels, opaque HTTP status dumps, exposing advanced settings upfront |
| 9 | Navigation & Hierarchy | HIGH | Clear top-level tabs/sections, predictable popover/dialog dismissal (`Esc` + click outside), clean empty/first-run state | Overloaded headers, orphaned popovers clipped by viewport edges, fake placeholder cards |
| 10 | Data & Status Display | LOW | Pair color status dots with text/icons, clear units and relative reset times, concise summaries | Relying on color alone (red/green only) to convey account health or quota exhaustion |

## Core UX Guidelines

### 1. Dark & Light Mode Contrast
- Derive all surfaces, borders, text, badges, and focus outlines from semantic theme tokens so Dark, Light, and High-Contrast themes stay legible without custom per-theme hacks.
- Maintain at least **4.5:1** contrast for body and secondary labels, and **3:1** for borders, dividers, status indicators, and interactive controls in both Dark and Light modes.
- Never encode state with color alone: pair status dots with concise status copy (e.g., active count, cooldown countdown, or actionable error text).

### 2. Forms, Validation & Feedback
- Always pair inputs with visible labels (`<label for="...">`) and concise helper text where formatting matters (e.g., base URL auto-normalization).
- Mask credentials with `type="password"` and never echo saved secrets back into DOM attributes, placeholders, tooltips, or diagnostic text.
- Place validation and connection errors right next to the offending field or action, translated into plain everyday language with a 1-click recovery action.
- Guard async buttons (Save, Test/Ping, Login, Delete) against double clicks by entering a disabled/loading state with skeleton or spinner feedback until settled.
- Use progressive disclosure: keep common paths front-and-center and collapse advanced/diagnostic controls by default.
- Require calm, explicit confirmation before destructive actions (e.g., removing an account config) that reassures users their external provider account is not deleted.

### 3. Compact Layout & Overflow Discipline
- Design narrow-first so headers, tabs, cards, and action rows never force horizontal scroll (`scrollWidth <= clientWidth`).
- Allow flexible text tracks (`min-width: 0` / `minmax(0, 1fr)`) with `text-overflow: ellipsis` for long account/model names while preserving full names via `title` or accessible text.
- Anchor popovers/menus to their trigger card, clamp within viewport edges (including bottom-most cards), and close reliably on outside click or `Esc`.

## Pre-Delivery UI Checklist

Before marking any UI change ready:
- [ ] **Visual & Icon Discipline**: Crisp inline SVGs (no broken external assets, no external CDN fonts/scripts), flat consistent spacing, clean first-run empty state.
- [ ] **Interaction & Feedback**: Loading skeletons/states present, double-click prevention verified, destructive actions guarded, popovers open/close cleanly (`Esc` + outside click).
- [ ] **Dark & Light Contrast**: Verified readable in both Dark and Light host themes using semantic tokens only.
- [ ] **Forms & Errors**: Visible labels, `type="password"` for secrets, human-readable localized error messages (`VI` & `EN`).
- [ ] **Responsive & Overflow**: Zero horizontal scroll and zero clipped text/buttons across narrow, medium, and wide widths.
- [ ] **Accessibility**: Keyboard navigation, visible focus indicators, accessible names on icon-only controls, `prefers-reduced-motion` respected.

## Project-Specific Context

- **Repository**: `quota-panel-public` — Antigravity / VS Code sidebar WebviewView extension (`src/panel.html`, `src/panel.mjs`, `src/panel/*`, `src/i18n/*`, `src/panel-vscode.mjs`).
- **Theme Tokens**: Use native VS Code `--vscode-*` CSS custom properties exclusively; keep the flat VS Code WebviewView aesthetic and compact header (~82px for the 3-tab shell).
- **Hit Targets**: Enforce at least `24 × 24 CSS px` clickable targets (expanding where space permits) with zero overlapping controls.
- **Visual Acceptance Matrix (12 combos)**: Verify with real screenshots across **3 widths (`280px`, `360px`, `600px`) × 2 languages (`VI`, `EN`) × 2 themes (`Dark`, `Light`)**, confirming zero horizontal scroll (`scrollWidth <= clientWidth`) and complete `VI`/`EN` i18n parity.
- **Security & CSP**: Strict Webview CSP nonce — zero external fonts, zero remote scripts/CDNs, zero inline unsafe handlers; all API keys stored in VS Code `SecretStorage` with `0%` key leaks in DOM, logs, or screenshots.
- **Verification Commands**: Run `node --test src/*.test.mjs` and `npm run build:vsix` from repo root; never edit `dist/` directly.
