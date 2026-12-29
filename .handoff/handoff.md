# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 1 — Wave 1C (Cloud API Provider Catalog, URL Normalization & SSRF Guard, `/models` Connection Discovery, Friendly Error Translation & Redaction, SecretStorage/Keyring Store, OpenRouter Direct Balance, Anthropic Messages API Adapter & Isolated Cloud Cline Coding Profiles POSIX/Windows, Duplicate Guard, Aliases & Daily Cost Summary, tích hợp Payload/Manifest/VSIX & đồng bộ SSOT) / Đã hoàn tất mã nguồn, regression tests, build `--vsix`, đồng bộ SSOT specs/package.json và đạt 8/8 quality gates (413/413 tests, chưa commit, sẵn sàng chốt Wave 1C) / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Spec v2.8 tại docs/specs/INDEX.md, docs/specs/requirements.json (API-01..05, ACCT-01..03, QUOTA-02, SEC-02, SEC-04), docs/specs/traceability.md, docs/specs/payload-map.json, docs/specs/exceptions.json và docs/specs/loc-baseline.json.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Wave 1C (3 luồng song song + Payload & Spec Integration):
    - 1C-1 (ACCT-01, ACCT-02, API-01, API-02, API-05, SEC-02): `src/providers/{catalog,normalize,errors,models}.mjs` + `src/api-providers.test.mjs` + `src/api-discovery.test.mjs` (danh mục gói tháng & Cloud API loại trừ Local LLM, chuẩn hóa Base URL & chặn SSRF/HTTP, probe `/models` thuần Node.js, dịch mã lỗi HTTP/mạng & che bí mật).
    - 1C-2 (API-01, API-03, API-04, SEC-02): `src/secret-store.mjs`, `src/openrouter.mjs`, `worker-orchestrator/bin/{anthropic_adapter.py,cline_profiles.py}`, `worker-orchestrator/windows/{anthropic_adapter.py,cline_profiles.py}`, cập nhật `api-bridge`/`cline-bridge`/`worker-bridge` (POSIX & Windows) + `src/{secret-store,openrouter,anthropic-adapter}.test.mjs`.
    - 1C-3 (ACCT-02, ACCT-03, QUOTA-02): `src/duplicate-guard.mjs`, `src/aliases.mjs`, `src/daily-cost.mjs`, cập nhật `quota.config.json` + `src/{duplicate-guard,aliases-and-cost}.test.mjs`.
    - Tích hợp Payload, VSIX & SSOT: `src/windows-payload.mjs` (`WINDOWS_ALLOWLIST` 31 tệp, giữ nguyên `LEGACY_WINDOWS_ALLOWLIST_V103` 23 tệp), `worker-orchestrator/windows/sync.py` (`_MODULES` 31 tệp, giữ nguyên `_LEGACY_MODULES_V103` 23 tệp), `src/windows-upgrade.test.mjs` (cập nhật mốc v1.1.0 31 tệp & giữ nguyên legacy 23 tệp), `src/build.mjs` (`buildOrchestrator`), `worker-orchestrator/{uninstall.sh,sync-from-global.sh}`, `package.json` (`files` đủ 47 cặp + 1 `install.sh` + 2 manifests), sinh lại `resources/worker-orchestrator/**` & 2 `manifest.json`, đồng bộ `docs/specs/{payload-map.json,requirements.json,traceability.md,INDEX.md,loc-baseline.json}` và `.handoff/handoff.md`.
  - Phần giữ nguyên: 13 file test baseline v1.0.3 (`docs/specs/baseline-v1.0.3.json`), toàn bộ title/acceptance đã duyệt trong `docs/specs/requirements.json`, `LEGACY_WINDOWS_ALLOWLIST_V103` & `_LEGACY_MODULES_V103` (23 tệp), cơ chế CSP nonce + ACK/revision/conflict và không track `dist/`.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3); commit gần nhất: 01003bd (Wave 1B)
  - Mốc lúc bàn giao: 01003bd + working tree Wave 1C (đã tích hợp payload/manifest/VSIX & SSOT, rebuild `--vsix`, kiểm chứng `vsce ls`, hygiene untracked & 8/8 quality gates PASS, chưa commit).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - API-01..05 & SEC-02: Tách module `src/providers/{catalog,normalize,errors,models}.mjs`, bổ sung `src/secret-store.mjs`, `src/openrouter.mjs`, và cặp adapter/profile đa HĐH `anthropic_adapter.py` + `cline_profiles.py` trên cả `worker-orchestrator/bin/` lẫn `worker-orchestrator/windows/` cho phép chạy code thật qua Cline CLI cô lập và gọi Anthropic Messages API `/v1/messages` chuẩn.
  - ACCT-01..03 & QUOTA-02: Bổ sung `src/duplicate-guard.mjs`, `src/aliases.mjs`, `src/daily-cost.mjs` và bảng giá đóng gói trong `quota.config.json`.
  - SEC-04 & Payload/VSIX Sync: `WINDOWS_ALLOWLIST` & `sync._MODULES` (31 tệp, sắp xếp chữ cái nghiêm ngặt; legacy v1.0.3 giữ nguyên 23 tệp), `payload-map.json` (47 cặp + 1 generated `install.sh` + 2 manifests), `package.json` `files` và `uninstall.sh`/`sync-from-global.sh` đồng bộ 100%.
  - SSOT & LOC Ratchet: Nâng các đường dẫn Wave 1C lên `code_paths`/`test_paths` trong `docs/specs/requirements.json` (0 sửa đổi title/AC) và đồng bộ `docs/specs/traceability.md` + `docs/specs/INDEX.md`; hạ mốc ratchet trong `docs/specs/loc-baseline.json` cho 6 tệp giảm dòng (`src/rule.mjs` 233→230, `worker-orchestrator/bin/worker-bridge` 582→574, `worker-orchestrator/windows/api_bridge.py` 287→286, `worker-orchestrator/windows/cline_bridge.py` 421→418, `worker-orchestrator/windows/sync.py` 295→294, `worker-orchestrator/windows/worker_bridge.py` 399→380; 0 tăng ratchet).

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - GOV-01 / API-01..05 / ACCT-01..03 / QUOTA-02 / SEC-02 → `docs/specs/{INDEX.md,requirements.json,traceability.md}` → `node scripts/check-spec-links.mjs` PASS (9 cores, 31 requirements; 0 title/AC altered).
  - GOV-02 (LOC 200/300 & Ratchet) → `docs/specs/loc-baseline.json` → `node scripts/check-file-size.mjs` PASS (106 business files, 0 errors, 0 circular imports).
  - SEC-01 (Public Hygiene, 0 exceptions) → `docs/specs/exceptions.json` (`[]`) → `node scripts/check-public-hygiene.mjs` (tracked) + direct untracked scan PASS (0 violations across all tracked & untracked files).
  - SEC-04 (Payload, Manifest & VSIX Sync) → `docs/specs/payload-map.json`, `package.json`, `src/windows-payload.mjs`, `worker-orchestrator/windows/sync.py`, `resources/worker-orchestrator/**` → `node src/build.mjs --vsix` + `node scripts/check-sync.mjs` (47 pairs, 1 generated, 2 manifests) + `vsce ls --no-dependencies` PASS.
  - GOV-03 (Full Quality Gates) → `node scripts/run-gates.mjs --all` PASS 8/8 (baseline 13/13, hygiene, i18n-parity, file-size, spec-links, sync, tests 413/413, build).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không.
  - Bước kế tiếp: Independent Review & commit Wave 1C trên nhánh `feat/v1.1-upgrade`, sau đó triển khai Wave 1D (wiring `auto-install`/`rule-upgrade`/`skill-deploy`/`uninstall-cleanup`/SecretStorage/OpenRouter/DuplicateGuard/Aliases/DailyCost vào `src/extension.mjs`, `src/worker-ping.mjs`, `src/status-bar.mjs`, `src/diagnostics.mjs`, giao diện 3 Tab + `README.vi.md` & nghiệm thu 12 tổ hợp ảnh chụp).
```
