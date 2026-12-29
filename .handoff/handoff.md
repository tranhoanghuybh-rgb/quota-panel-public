# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 2 — Wave 2A (Tích hợp lõi Claude Code CLI & Gemini CLI đa tài khoản `claude1..N` / `gemini1..N`, Ngưỡng cảnh báo hạn mức/số dư `src/alerts.mjs`, Sao lưu/Khôi phục `0%` secret `src/config-backup.mjs`, Kiểm tra bản Release mới `src/release-check.mjs`, nối bridge POSIX/Windows, đóng gói payload 34 tệp Windows & 53 cặp sync, đồng bộ SSOT) / Đã hoàn tất mã nguồn & tích hợp cầu nối, 556 bài kiểm thử (555 PASS, 1 win32-only SKIP, 0 FAIL), đạt 8/8 quality gates + 0 lỗi hygiene trên cả 22 tệp untracked, sẵn sàng cho Independent Review / Antigravity Wave 2A Integrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Spec v2.8 tại docs/specs/INDEX.md, docs/specs/requirements.json (nâng cấp `CLI-01`, `CLI-02`, `SET-03`, `SET-04` lên `code_paths`/`test_paths`, giữ nguyên 100% title & acceptance), docs/specs/traceability.md, docs/specs/payload-map.json (53 cặp, 1 generated, 2 manifests), docs/specs/exceptions.json (0 ngoại lệ) và docs/specs/loc-baseline.json.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Wave 2A (3 luồng lõi + Tích hợp cầu nối & SSOT):
    - 2A-1 (`CLI-01`, `CLI-02`): `worker-orchestrator/bin/{native_profiles.py,claude-bridge,gemini-bridge}`, `worker-orchestrator/windows/{native_profiles.py,claude_bridge.py,gemini_bridge.py}`, `src/{claude-cli,gemini-cli}.mjs` + `src/{claude-cli,gemini-cli}.test.mjs`.
    - 2A-2 (`SET-03`): `src/alerts.mjs` + `src/alerts.test.mjs`.
    - 2A-3 (`SET-04`): `src/{config-backup,release-check}.mjs` + `src/{config-backup,release-check}.test.mjs`.
    - Tích hợp cầu nối, đóng gói & SSOT: `worker-orchestrator/bin/{bridge_pools.py,worker-bridge}`, `worker-orchestrator/windows/{bridge_pools.py,worker_bridge.py,launch.py,sync.py}`, `worker-orchestrator/{uninstall.sh,sync-from-global.sh}`, `src/{windows-payload,build}.mjs`, `src/windows-upgrade.test.mjs`, `package.json` (`files`, giữ `version: "1.1.0"` đến Wave 2B), tái sinh `resources/worker-orchestrator/**` (`manifest.json`), cập nhật `docs/specs/{payload-map.json,requirements.json,traceability.md,INDEX.md,loc-baseline.json}` và `.handoff/handoff.md`.
  - Phần giữ nguyên: 13 tệp test baseline v1.0.3 (`docs/specs/baseline-v1.0.3.json`), `LEGACY_WINDOWS_ALLOWLIST_V103` (23 tệp), toàn bộ title/acceptance trong `docs/specs/requirements.json`, hành vi `codex`/`cline`/`deepseek-official`, phiên bản `package.json` `1.1.0`, và không commit/không track `dist/`.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3); commit gần nhất: af370a5 (Wave 1D)
  - Mốc lúc bàn giao: af370a5 + working tree Wave 2A (đã chạy `node src/build.mjs --vsix`, dọn `__pycache__`, đạt 8/8 quality gates, chưa commit).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - POSIX Bridges (`worker-orchestrator/bin/{bridge_pools.py,worker-bridge}`): Nạp an toàn `native_profiles.py` (không ảnh hưởng khi thiếu sibling trong `src/pools.test.mjs`), xuất entry `claude1..N` / `gemini1..N` trong `--capabilities` và `--status --capabilities` kèm trạng thái `READY`/`COOLDOWN` + thời gian cooldown còn lại; định tuyến `--engine claude|claudeN` → `claude-bridge` và `--engine gemini|geminiN` → `gemini-bridge` an toàn Bash 3.2; hạ LOC `bridge_pools.py` 1074→1068, `worker-bridge` 571→570.
  - Windows Bridges (`worker-orchestrator/windows/{bridge_pools.py,worker_bridge.py,launch.py,sync.py}`): Tích hợp `native_profiles` vào discovery, `status_snapshot` (kèm đọc cooldown `claude`/`gemini`, giữ `metricKind: "unsupported"` tương thích `priority.mjs`) và `load_capabilities`; đăng ký `"claude": claude_bridge` & `"gemini": gemini_bridge` trong `_ADAPTERS`, mở rộng `_account()` ánh xạ `claudeN`/`geminiN` → `accN`, đăng ký `"claude-bridge"` & `"gemini-bridge"` trong `launch.py:_COMMANDS`; đồng bộ `_MODULES` lên 34 tệp; hạ LOC `bridge_pools.py` 471→470, `worker_bridge.py` 380→375.
  - Payload & Build (`src/{windows-payload,build}.mjs`, `src/windows-upgrade.test.mjs`, `worker-orchestrator/{uninstall.sh,sync-from-global.sh}`, `package.json`, `resources/worker-orchestrator/**`): Bổ sung `claude_bridge.py`, `gemini_bridge.py`, `native_profiles.py` đúng thứ tự chữ cái vào `WINDOWS_ALLOWLIST` (34 tệp, giữ nguyên `LEGACY_WINDOWS_ALLOWLIST_V103` 23 tệp), thêm 3 tệp POSIX vào `buildOrchestrator()`, `uninstall.sh`, `sync-from-global.sh`, cập nhật 6 tệp mới vào `package.json` `"files"`, và tái sinh `resources/worker-orchestrator/**` + manifest qua `node src/build.mjs --vsix`.
  - SSOT & LOC Ratchet (`docs/specs/*`): Bổ sung 6 cặp mới vào `payload-map.json` (47→53 cặp), nâng `CLI-01`, `CLI-02`, `SET-03`, `SET-04` lên `code_paths`/`test_paths` trong `requirements.json`, đồng bộ `traceability.md` & `INDEX.md`, và hạ 4 mốc ratchet trong `loc-baseline.json`.

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - CLI-01 / CLI-02 (`claude1..N` & `gemini1..N` POSIX + Windows) → `worker-orchestrator/{bin,windows}/*`, `src/{claude-cli,gemini-cli}.mjs` → `src/{claude-cli,gemini-cli,pools,bridge-parity}.test.mjs` + kịch bản E2E POSIX/Windows (`--engine claude|claude2|gemini2`, 429 failover, `--status --capabilities`, `launch.py`) PASS 100%, giữ `~/.gemini` của Antigravity nguyên vẹn.
  - SET-03 / SET-04 → `src/{alerts,config-backup,release-check}.mjs` → `src/{alerts,config-backup,release-check}.test.mjs` PASS 100%.
  - GOV-01 / GOV-02 / SEC-04 → `docs/specs/{requirements.json,payload-map.json,traceability.md,INDEX.md,loc-baseline.json}`, `src/{windows-payload,build}.mjs`, `src/windows-upgrade.test.mjs` → `check-spec-links` (9 cores, 31 reqs), `check-file-size` (135 files, 0 errors, 0 cycles), `check-sync` (53 pairs, 1 generated, 2 manifests), `windows-upgrade.test.mjs` (18/18 PASS, giữ nguyên test nâng cấp 23-file v1.0.3 → 34-file).
  - Toàn bộ Cổng chất lượng (`GOV-03`, `SEC-01`) → `node scripts/run-gates.mjs --all` PASS 8/8 (`baseline` 13/13, `hygiene` 296 tracked + 22 untracked = 0 lỗi, `i18n-parity`, `file-size`, `spec-links`, `sync`, `tests` 555 pass / 1 win32-only skip / 0 fail trong 556 tests, `build`).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không.
  - Bước kế tiếp: Thực hiện Independent Review cho Wave 2A, sau đó sang Wave 2B (nối giao diện Panel/Host cho Claude CLI, Gemini CLI, Cảnh báo ngưỡng, Sao lưu/Khôi phục, Kiểm tra Release, nâng phiên bản `1.2.0` và nghiệm thu 12+ ảnh Chrome thực).
```
