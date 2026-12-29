# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 1 — Wave 1D (Tích hợp Full-Stack Host/Webview 3 Tab, Status Bar, Failover 1 chạm, Worker Ping chỉ-đọc, Chẩn đoán an toàn & Agent Prompts, Smart Visibility-Aware Polling, Đóng gói v1.1.0 VSIX, Nghiệm thu 14 tổ hợp ảnh Chrome thực `280/360/600px × VI/EN × Dark/Light` + First-Run & Đồng bộ SSOT) / Đã hoàn tất mã nguồn, 499 bài kiểm thử (498 PASS, 1 win32-only SKIP, 0 FAIL), đóng gói `dist/quota-panel.vsix` (332.9 KB, 61 tệp), 14/14 tổ hợp ảnh Chrome PASS (0px overflow, header 78px, min button 38×24px), Independent Review PASS (0 blockers) và đạt 8/8 quality gates / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Spec v2.8 tại docs/specs/INDEX.md, docs/specs/requirements.json (toàn bộ yêu cầu Phase 1: ORCH-01..04, QUOTA-01..03, ACCT-01..04, API-01..05, I18N-01..02, SET-01..02, SEC-01..04), docs/specs/traceability.md, docs/specs/payload-map.json, docs/specs/exceptions.json và docs/specs/loc-baseline.json.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Wave 1D (3 luồng song song + Tích hợp Full-Stack & Nghiệm thu giao diện):
    - 1D-1 (ORCH-04, QUOTA-03, SET-01, SET-02, SEC-02): `src/{status-bar,failover,worker-ping,diagnostics,agent-prompts}.mjs` + `src/{status-bar,worker-ping,diagnostics}.test.mjs`.
    - 1D-2 (QUOTA-01, QUOTA-02, ACCT-01..04, API-01, API-05, I18N-01, SET-01): `src/panel/{tabs,onboarding,quota-tab,accounts-tab,add-account-modal,api-form,settings-tab}.mjs`, `src/panel/styles.css` + `src/panel-ui.test.mjs`.
    - 1D-3 (I18N-02): `README.md`, `README.vi.md`, `docs/specs/install-agent.md`, `install.sh`, `install.ps1` + `src/install-scripts.test.mjs`.
    - Tích hợp Full-Stack & Đóng gói `v1.1.0`: `src/{host-extended,host-credentials,host-lifecycle,host-dialogs}.mjs`, `src/panel/view-model.mjs`, `src/{extension,panel,panel-vscode}.mjs`, `src/panel.html`, `src/host-extended.test.mjs`, `src/i18n.test.mjs` (cập nhật mốc `1.1.0`), `package.json` (`version: "1.1.0"`), sinh lại `resources/worker-orchestrator/**` (`manifest.json` v1.1.0) & `dist/{extension.cjs,panel-vscode.html,panel.html,quota-panel.vsix}`, cập nhật SSOT `docs/specs/{requirements.json,traceability.md,INDEX.md,loc-baseline.json}` và `.handoff/handoff.md`.
  - Phần giữ nguyên: 13 tệp test baseline v1.0.3 (`docs/specs/baseline-v1.0.3.json`), toàn bộ title/acceptance đã duyệt trong `docs/specs/requirements.json`, `vm.runInNewContext` prefix trước `const accounts =` trong `src/panel.mjs`, top-level direct imports trong `src/extension.mjs`, `enableCommandUris: ['quota-panel.configureDeepSeek']` trên Windows, CSP nonce chặt, và không track `dist/`.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3); commit gần nhất: 57542f7 (Wave 1C)
  - Mốc lúc bàn giao: 57542f7 + working tree Wave 1D (đã build `v1.1.0` VSIX, nghiệm thu 14/14 ảnh Chrome, dọn `__pycache__`, đạt 8/8 quality gates, chưa commit).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - Host Wiring (`src/{host-extended,host-lifecycle,host-dialogs,extension}.mjs`): Tích hợp 10+ thông điệp webview mới (`setLocale`, `setAlias`, `probeApiModels`, `saveApiWithSecret` qua `SecretStorage`, `pingWorkers`, `copyDiagnostics`, `copyAgentPrompt`, `cleanupRule`, `resetRule`, `openExternalLogin`, `dismissReadyBanner`), `createAutoInstaller`, `reconcileOrchestratorState`, `createFailoverTracker`, `formatStatusBar`, `readAliases`, `createOpenRouterBalanceReader`, `checkDuplicateCodexLogin`, và smart visibility-aware polling (chỉ poll 60s khi sidebar đang hiển thị, tạm dừng khi ẩn và làm mới ngay khi mở lại).
  - 3-Tab Panel UI (`src/{panel.html,panel.mjs,panel-vscode.mjs}`, `src/panel/view-model.mjs`, `src/panel/styles.css`): Rút gọn `src/panel.mjs` từ 717 xuống 521 LOC (-196 LOC), `src/extension.mjs` từ 660 xuống 626 LOC (-34 LOC), `src/panel.html` từ 56 xuống 53 LOC (-3 LOC); hỗ trợ 3 tab gọn nhẹ (Hạn mức / Tài khoản / Cài đặt), Clean First-Run Slate 0 thẻ ảo, chuyển ngôn ngữ sống VI/EN, đổi tên qua modal, và fix responsive 280px + `header:not(.qp-header)` trong `styles.css`.
  - Packaging & Docs (`package.json`, `README.md`, `README.vi.md`, `resources/worker-orchestrator/**`): Nâng phiên bản lên `1.1.0`, sửa liên kết SVG trong README để tương thích `vsce package`, đóng gói `dist/quota-panel.vsix` (330.42 KB, 61 tệp) và tái tạo manifest Windows `1.1.0`.
  - SSOT & LOC Ratchet (`docs/specs/*`): Nâng toàn bộ đường dẫn Phase 1 lên `code_paths`/`test_paths` trong `requirements.json` (0 sửa đổi title/AC), đồng bộ 1:1 `traceability.md` & `INDEX.md`, hạ mốc ratchet `loc-baseline.json` cho 4 tệp giảm dòng (`src/extension.mjs` 660→626, `src/panel.mjs` 717→521, `src/panel.html` 56→53, `worker-orchestrator/windows/routing.py` 97→96).

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - GOV-01 / Toàn bộ Phase 1 (`ORCH-01..04`, `QUOTA-01..03`, `ACCT-01..04`, `API-01..05`, `I18N-01..02`, `SET-01..02`, `SEC-01..04`) → `docs/specs/{INDEX.md,requirements.json,traceability.md}` → `node scripts/check-spec-links.mjs` PASS (9 cores, 31 requirements; 0 title/AC altered).
  - GOV-02 (LOC & Ratchet) → `docs/specs/loc-baseline.json` → `node scripts/check-file-size.mjs` PASS (0 errors, 0 circular ESM imports, 0 tăng ratchet).
  - QUOTA-01 / I18N-01 (Nghiệm thu thị giác 12+2 tổ hợp Chrome thật) → `dist/panel-vscode.html` → Playwright + headless Chrome PASS 14/14 (`280/360/600px × VI/EN × Dark/Light` + 2 First-Run): `maxOverflowPx=0` trên cả 3 tab, `maxHeaderHeightPx=78px` (<= 96px), `minInteractive=38×24px` (>= 24×24px), First-Run 0 thẻ ảo, Popover đóng sạch bằng `Esc` & click ngoài.
  - SEC-01 / SEC-04 / GOV-03 (Full 8/8 Quality Gates & VSIX) → `npm run build:vsix` + `node scripts/run-gates.mjs --all` PASS 8/8 (`baseline` 13/13, `hygiene` 0 errors, `i18n-parity`, `file-size`, `spec-links`, `sync`, `tests` 495 pass / 1 win32-only skip / 0 fail trong 496 tests, `build`).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không.
  - Bước kế tiếp: Bắt đầu Phase 2 (`v1.2.0` — Wave 2A: Claude Code CLI & Gemini CLI đa tài khoản, ngưỡng cảnh báo, sao lưu/khôi phục 0% key, kiểm tra bản Release mới; Wave 2B: nối UI + 12 ảnh thật + Review độc lập).
```
