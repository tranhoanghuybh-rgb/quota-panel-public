# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 1 — Wave 1B (Bộ lõi Nano Rule + Playbook Skill sạch Public, tiện ích repo-map/orch/bridge_budget đa HĐH, nâng cấp bridge POSIX/Windows, khả chuyển stock macOS, bảo vệ symlink/ADS, auto-install/rule-upgrade/skill-deploy/uninstall-cleanup, tích hợp payload/manifest/VSIX & chốt toàn bộ blocker + minor qua 2 vòng Independent Review) / Đã hoàn tất mã nguồn, regression tests, build VSIX, đồng bộ SSOT specs/package.json và đạt 8/8 quality gates (chưa commit, sẵn sàng chốt Wave 1B) / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Spec v2.8 tại docs/specs/INDEX.md, docs/specs/requirements.json (ORCH-01, ORCH-02, ORCH-03, SET-01, SEC-01, SEC-04), docs/specs/traceability.md, docs/specs/payload-map.json, docs/specs/exceptions.json và docs/specs/loc-baseline.json.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Wave 1B + Wave 1B Blocker/Minor Fixes:
    - 1B-1 (ORCH-01): Nano Rule 30 dòng byte-identical (rule/, windows/, resources/) và Playbook SKILL.md byte-identical (skill/, windows/, resources/) với wording chuẩn `line counts and symbols`, `toolSummary` đầy đủ và `0` ngoại lệ hygiene (`docs/specs/exceptions.json: []`).
    - 1B-2 (ORCH-02): repo-map (0-token đa HĐH + chống NTFS junction/reparse point trên Windows + semver POSIX không lệ thuộc `sort -V`), orch (đồng bộ 2 chiều + rollback `os.link` + backup chống đè cùng phút `-1..-999`), bridge_budget.py (exit 78: 150k Codex / 95k Cline, `--engine`), `launch.py` đăng ký đủ `orch` & `repo-map`, `orch.py` an toàn dưới `python -I`.
    - 1B-3 (ORCH-02/ORCH-03): bridge POSIX & Windows tách `worker-orchestrator/bin/bridge_platform.py` (khả chuyển stock macOS: không `/proc`, không `realpath -m/-ms/-ze`, không `mv -T/-nT`, không `date +%N/-Iseconds`, không Bash 4+, không `os.getxattr` trần, không `timeout` GNU cứng) và `worker-orchestrator/windows/bridge_events.py` (parse usage JSONL Cline E2E -> exit 78, sửa `--raw` Codex không dump JSONL, đồng nhất reason `BUDGET_EXCEEDED`, kiểm tra session binding trước budget, hỗ trợ `CODEX/CLINE_TOOL_OUTPUT_TOKEN_LIMIT`, gỡ toàn bộ single-line packing).
    - 1B-4 (ORCH-03/SET-01): bổ sung `src/path-guard.mjs` (chặn symlink ancestor `ELOOP`, chặn đuôi dấu chấm/khoảng trắng & NTFS ADS `:` trên Windows `EACCES`, so sánh path case-insensitive trên win32/darwin, backup chống đè cùng phút `O_EXCL` `-1..-999`), `src/skill-deploy.mjs`, `worker-orchestrator/windows/skill_deploy.py`; gia cố `src/{atomic-write,file-lock,rule-upgrade,uninstall-cleanup,auto-install,rule}.mjs`, `worker-orchestrator/{install.sh,uninstall.sh,sync-from-global.sh}` (`umask 077`, cập nhật file 644 quản lý chưa sửa, dọn sạch dead `sha256_file` trên bản nhúng) và `worker-orchestrator/windows/{setup.py,receipt.py,rule.py}` (nâng cấp & rollback shim `launch.py`, triển khai/gỡ `SKILL.md`, gỡ rule đang park, sửa `_probe` tạo thư mục `AgentBridge`).
    - Tích hợp Payload, VSIX & SSOT: `src/windows-payload.mjs` (29 tệp), `worker-orchestrator/windows/sync.py`, `src/build.mjs`, `package.json` (`files` đủ 43 cặp + 1 `install.sh` + 2 manifests), sinh lại `resources/worker-orchestrator/**`, đồng bộ `docs/specs/{INDEX.md,payload-map.json,exceptions.json,requirements.json,traceability.md,loc-baseline.json}` và `.handoff/handoff.md`.
  - Phần giữ nguyên: 13 file test baseline v1.0.3 (`docs/specs/baseline-v1.0.3.json`), toàn bộ title/acceptance đã duyệt trong `docs/specs/requirements.json`, cơ chế CSP nonce + ACK/revision/conflict và không track `dist/`.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3); commit gần nhất: 0ad6681 (Wave 1A)
  - Mốc lúc bàn giao: 0ad6681 + working tree Wave 1B (đã sửa toàn bộ blocker/minor review, rebuild `--vsix`, kiểm chứng `vsce ls` & 8/8 quality gates PASS, chưa commit).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - ORCH-01 & SEC-01: Nano Rule (30L) & Playbook `SKILL.md` (180L) đồng bộ 4 chiều (`worker-orchestrator/{rule,skill,windows}` ↔ `resources/worker-orchestrator/{rule,skill,windows}`), `docs/specs/exceptions.json` rỗng (`[]`).
  - ORCH-02: `windows/launch.py` đăng ký `orch` & `repo-map`; `windows/bridge_events.py` khôi phục circuit breaker Cline `<100k` exit 78 E2E và sửa `--raw` Codex; `bin/bridge_platform.py` loại bỏ toàn bộ lệnh GNU/Bash-4+/Linux `/proc` cho macOS; `windows/repo_map.py` chặn NTFS junction/reparse point.
  - ORCH-03 & SET-01: `src/path-guard.mjs` + `src/skill-deploy.mjs` + `windows/skill_deploy.py` chặn symlink ancestor, chặn bypass trailing-dot/ADS, chống đè backup cùng phút, triển khai Playbook `SKILL.md` đồng nhất cả Windows `setup.py` và vòng đời extension `auto-install.mjs` (lưu ý `extension.mjs` activation wiring thực hiện ở Wave 1C).
  - SEC-04 & Payload/VSIX Sync: `WINDOWS_ALLOWLIST` (29 tệp), `payload-map.json` (43 cặp + 1 generated `install.sh` + 2 manifests), `package.json` `files` khớp 100% và được khóa bằng regression test trong `src/orchestrator-payload.test.mjs`.
  - SSOT & LOC Ratchet: hạ mốc `docs/specs/loc-baseline.json` so trực tiếp với commit `0ad6681` cho 13 tệp giảm dòng (`src/build.mjs` 138→137, `bin/bridge_pools.py` 1076→1074, `bin/bridge_slots.py` 292→289, `bin/bridge_state.py` 284→281, `bin/cline-bridge` 295→280, `bin/codex-bridge` 733→690, `bin/worker-bridge` 589→582, `install.sh` 228→226, `windows/cline_bridge.py` 431→421, `windows/codex_bridge.py` 510→490, `windows/rule.py` 180→176, `windows/setup.py` 554→546, `windows/worker_bridge.py` 402→399; 0 tăng ratchet); đồng bộ `src/windows-upgrade.test.mjs` vào `ORCH-03` & `SEC-04` trong `requirements.json` và `traceability.md`.

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - GOV-01 / ORCH-01..03 / SET-01 → `docs/specs/{INDEX.md,requirements.json,traceability.md}` → `node scripts/check-spec-links.mjs` PASS (9 cores, 31 requirements; 0 AC altered).
  - GOV-02 (LOC 200/300 & Ratchet) → `docs/specs/loc-baseline.json` → `node scripts/check-file-size.mjs` PASS (93 business files, 0 errors, 0 circular imports, 0 single-line packing).
  - SEC-01 (Public Hygiene, 0 exceptions) → `docs/specs/exceptions.json` (`[]`) → `node scripts/check-public-hygiene.mjs` + untracked scan PASS (0 violations across all tracked & untracked files).
  - SEC-04 (Payload, Manifest & VSIX Sync) → `docs/specs/payload-map.json`, `package.json`, `resources/worker-orchestrator/**` → `node src/build.mjs --vsix` + `node scripts/check-sync.mjs` (43 pairs, 1 generated, 2 manifests) + `vsce ls --no-dependencies` PASS.
  - GOV-03 (Full Quality Gates) → `node scripts/run-gates.mjs --all` PASS 8/8 (baseline 13/13, hygiene, i18n-parity, file-size, spec-links, sync, tests 282/282, build).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không.
  - Bước kế tiếp: Commit Wave 1B trên nhánh `feat/v1.1-upgrade`, sau đó triển khai Wave 1C (wiring `auto-install`/`rule-upgrade`/`skill-deploy`/`uninstall-cleanup` vào `src/extension.mjs`, API/Balance/Error translation, Status Bar, giao diện 3 Tab & nghiệm thu 12 tổ hợp ảnh chụp).
```
