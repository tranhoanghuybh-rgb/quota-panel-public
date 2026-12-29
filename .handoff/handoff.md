# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 1 — Wave 1A (Nền móng i18n, cross-OS primitives, tách module host/panel, khóa CSP/IPC & cập nhật SSOT/LOC ratchet) / Đã hoàn tất mã nguồn, unit tests, đồng bộ SSOT specs và hạ mốc LOC ratchet (chưa commit, sẵn sàng review & chốt Wave 1A) / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Spec v2.8 tại docs/specs/INDEX.md, docs/specs/requirements.json (I18N-01, ORCH-02, ORCH-03, QUOTA-01, SEC-03), docs/specs/traceability.md và docs/specs/loc-baseline.json.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Wave 1A: src/i18n/{index,vi,en}.mjs, package.nls.json, package.nls.vi.json, package.json, src/platform-paths.mjs, src/file-lock.mjs, src/atomic-write.mjs, src/orch-state.mjs, src/first-run.mjs, src/host-actions.mjs, src/panel/{styles.css,formatters.mjs,ipc.mjs}, tách gọn legacy (src/extension.mjs, src/panel.mjs, src/panel.html, src/panel-vscode.mjs, src/rule.mjs, src/browser-login.mjs, src/platform.mjs, src/bridge.mjs, src/browsers.mjs, src/build.mjs), 6 bộ unit test mới (src/i18n.test.mjs, src/platform-paths.test.mjs, src/file-lock.test.mjs, src/orch-state.test.mjs, src/first-run.test.mjs, src/csp-and-ipc.test.mjs) và SSOT/handoff (docs/specs/{requirements.json,traceability.md,loc-baseline.json}, .handoff/handoff.md).
  - Phần giữ nguyên: 13 file test baseline v1.0.3 (khóa SHA-256 tại docs/specs/baseline-v1.0.3.json), worker-orchestrator/, resources/worker-orchestrator/, toàn bộ title/acceptance đã duyệt trong docs/specs/requirements.json, cơ chế CSP nonce + ACK/revision/conflict và không track dist/.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3); commit Phase 0 gần nhất: 302e97a
  - Mốc lúc bàn giao: 302e97a + working tree Wave 1A chưa commit (đã đồng bộ SSOT specs và LOC ratchet).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - I18N-01: bổ sung từ điển song ngữ src/i18n/{index,vi,en}.mjs, package.nls.json, package.nls.vi.json, cập nhật package.json và src/i18n.test.mjs.
  - ORCH-02 & ORCH-03: tách tiện ích nền đa HĐH src/platform-paths.mjs, src/file-lock.mjs, src/atomic-write.mjs, src/orch-state.mjs cùng 3 file test tương ứng.
  - QUOTA-01 & SEC-03: tách src/first-run.mjs, src/panel/{styles.css,formatters.mjs,ipc.mjs}, src/host-actions.mjs cùng src/first-run.test.mjs và src/csp-and-ipc.test.mjs.
  - SSOT & LOC Ratchet: nâng đường dẫn Wave 1A trong docs/specs/requirements.json, đồng bộ 1:1 docs/specs/traceability.md và hạ mốc docs/specs/loc-baseline.json cho 7 file giảm dòng (src/extension.mjs 835→660, src/panel.mjs 817→717, src/panel.html 491→56, src/rule.mjs 238→233, src/browser-login.mjs 218→215, src/platform.mjs 152→151, src/panel-vscode.mjs 96→79; số legacy >300 giảm 17→16).
  - Giữ nguyên: 13 file test v1.0.3, payload worker-orchestrator/ ↔ resources/worker-orchestrator/, toàn bộ AC trong docs/specs/requirements.json.

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - GOV-01 (SSOT & 1:1 traceability) → docs/specs/{requirements.json,traceability.md} → `node scripts/check-spec-links.mjs` PASS (9 core, 31 requirements; 0 AC altered).
  - GOV-02 (LOC 200/300 & Ratchet) → docs/specs/loc-baseline.json (7 file hạ mốc, 0 tăng) → `node scripts/check-file-size.mjs` PASS (78 business files, 0 errors).
  - I18N-01 (100% key parity) → src/i18n/{vi,en}.mjs, package.nls*.json → `node scripts/check-i18n-parity.mjs` PASS.
  - GOV-03 / SEC-01 / SEC-04 (Baseline, Hygiene, Sync & Tests) → working tree sau 302e97a → `check-baseline.mjs` PASS (13/13), `check-sync.mjs` PASS (31 pairs, 1 generated, 2 manifests), `check-public-hygiene.mjs` PASS, `node --test src/*.test.mjs` PASS (114/114).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không.
  - Bước kế tiếp: Thực hiện Review độc lập Wave 1A, chạy full gate (`node scripts/run-gates.mjs --all`) và commit Wave 1A trên nhánh `feat/v1.1-upgrade`, sau đó triển khai Wave 1B (UI 3 Tab, luồng tài khoản/API, CLI `repo-map`/`orch` và nghiệm thu 12 tổ hợp ảnh chụp).
```
