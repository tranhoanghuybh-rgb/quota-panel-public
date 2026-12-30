# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 2 — Wave 2B (`v1.2.0` Final Release: hoàn tất toàn bộ Đợt 0 + Đợt 1 + Đợt 2 — Claude Code CLI & Gemini CLI đa tài khoản `claude1..N`/`gemini1..N`, Ngưỡng cảnh báo 1-shot `SET-03`, Sao lưu/Khôi phục `0%` key & Kiểm tra bản Release `0%` telemetry `SET-04`, sửa lỗi phân loại `Gemini API` vs `Gemini CLI`, nâng phiên bản `1.2.0`, đóng gói VSIX 384.46 KB / 67 tệp, chụp & nghiệm thu 17/17 ảnh Chrome thực, đồng bộ SSOT & hạ ratchet LOC) / Sẵn sàng Sign-Off Review cuối & commit cục bộ `v1.2.0` / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Spec v2.8 tại docs/specs/INDEX.md, docs/specs/requirements.json (31 yêu cầu / 9 mảng lõi, giữ nguyên 100% title & acceptance, cập nhật `code_paths`/`test_paths` cho `CLI-01`, `CLI-02`, `SET-03`, `SET-04`), docs/specs/traceability.md, docs/specs/payload-map.json (53 cặp, 1 generated, 2 manifests), docs/specs/exceptions.json (0 ngoại lệ) và docs/specs/loc-baseline.json.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Wave 2B (`v1.2.0`):
    - 2B-1 (UI & i18n): `src/i18n/{vi,en}.mjs` (+26 khóa Phase 2, 100% khớp key/placeholder), `src/providers/catalog.mjs` (mở live Claude Pro/Max & Gemini CLI), `src/panel/add-account-modal.mjs`, `src/panel/phase2-settings.mjs`, `src/panel/settings-tab.mjs`, `src/panel-ui.test.mjs`, `src/i18n.test.mjs`, `src/api-providers.test.mjs`.
    - 2B-2 (Host controller & Docs): `src/host-phase2.mjs`, `src/host-phase2.test.mjs`, `README.md`, `README.vi.md`.
    - 2B Final Integration & Release `v1.2.0`: `src/extension.mjs` (602 LOC), `src/host-extended.mjs` (267 LOC), `src/host-lifecycle.mjs` (296 LOC), `src/native-cli-host.mjs`, `src/native-cli-launch.mjs`, `src/panel.mjs` (506 LOC, giữ nguyên 100% prefix `vm.runInNewContext`), `src/panel-vscode.mjs`, `src/panel/{view-model,dialogs,accounts-tab}.mjs`, `src/panel/styles.css` (283 LOC), `src/host-extended.test.mjs`, `package.json` (`1.2.0`), `install.ps1` (`v1.2.0`, giữ chuẩn PS 5.1/7), `install.sh` (`v1.2.0`), `src/install-scripts.test.mjs`, `resources/worker-orchestrator/windows/manifest.json` (`1.2.0`), `docs/specs/{requirements.json,traceability.md,INDEX.md,loc-baseline.json}`, `.handoff/handoff.md`.
  - Phần giữ nguyên: 13 tệp test baseline v1.0.3 (`docs/specs/baseline-v1.0.3.json`), prefix `vm.runInNewContext` trước `const accounts =` trong `src/panel.mjs`, toàn bộ `title`/`acceptance` trong `docs/specs/requirements.json`, không track `dist/`, không commit.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3); commit gần nhất: 1c4a644 (Wave 2A)
  - Mốc lúc bàn giao: 1c4a644 + working tree Wave 2B `v1.2.0` (đã build `dist/extension.cjs`, `dist/panel-vscode.html`, `dist/panel.html`, `dist/quota-panel.vsix`, dọn `__pycache__`, đạt 8/8 quality gates, chưa commit).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - Host Phase 2 (`src/{host-phase2,host-lifecycle,host-extended,extension}.mjs`): Bổ sung `checkReleaseOnStartup` chạy nền có throttle 24h (0% telemetry, không chặn `activate`); hydrate `phase2State` (`thresholds`, `release`) trên webview `ready`; định tuyến đủ 8 thông điệp Phase 2 (`addNativeCliAccount`, `saveAlertThresholds`, `exportConfigBackup`, `previewConfigRestore`, `applyConfigRestore`, `checkReleaseUpdate`, `dismissReleaseUpdate`, `openReleaseUrl`), tự đồng bộ snapshot/alias/orchestrator sau `applyConfigRestore`; gọi `evaluateAlerts()` 1-shot mỗi chu kỳ sau khi làm mới quota/số dư.
  - Panel Phase 2 (`src/{panel,panel-vscode}.mjs`, `src/panel/{view-model,accounts-tab,styles.css}`): Nối đầy đủ `phase2State`, `backupExported`, `backupPreview`, `backupApplied`, `releaseUrlOpened`, `nativeCliAccountResult`; nối live Claude/Gemini CLI qua `onChoosePlan` và sửa nhận diện `gemini` trong `PLAN_POOLS`; bổ sung CSS gọn chuẩn `--vscode-*` (0 màu hex ngoài hộp QR) bảo đảm `0px` tràn ngang ở `280px`.
  - Phiên bản & Đóng gói `v1.2.0`: Nâng `package.json` lên `1.2.0`, `install.ps1` & `install.sh` lên `v1.2.0`, chạy `npm run build` và `npm run build:vsix` (tạo `dist/quota-panel.vsix` 67 tệp, 384.46 KB / 393,687 bytes, cập nhật `resources/worker-orchestrator/windows/manifest.json` phiên bản `1.2.0`).
  - SSOT & Ratchet: Cập nhật `requirements.json`, `traceability.md`, `INDEX.md`, hạ ratchet `loc-baseline.json` cho `src/extension.mjs` (624→602), `src/panel.mjs` (518→506), `worker-orchestrator/bin/bridge_pools.py` (1074→1068), `worker-orchestrator/bin/worker-bridge` (570→554), `worker-orchestrator/windows/bridge_pools.py` (471→469), `worker-orchestrator/windows/worker_bridge.py` (375→373).

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - CLI-01 / CLI-02 → `src/{host-phase2,host-extended,host-lifecycle,panel,panel-vscode}.mjs`, `src/providers/catalog.mjs`, `src/panel/{add-account-modal,accounts-tab,view-model}.mjs` → `src/{claude-cli,gemini-cli,host-phase2,host-extended,panel-ui}.test.mjs` PASS + ảnh Chrome `360-vi-dark-add.png` xác nhận Claude Pro/Max & Gemini live.
  - SET-03 / SET-04 → `src/{extension,host-phase2,host-extended,host-lifecycle,panel,panel-vscode}.mjs`, `src/panel/{settings-tab,phase2-settings,view-model,styles.css}` → `src/{alerts,config-backup,release-check,host-phase2,host-extended,panel-ui}.test.mjs` PASS + ảnh Chrome `280-vi-dark-settings.png` & `360-en-light-settings.png` xác nhận Alerts, Backup/Restore `0%` key + preview và Update Banner `v1.3.0`.
  - QUOTA-01 / Visual QA `v1.2.0` → 17/17 ảnh Chrome thực (`12` tổ hợp `280/360/600px × VI/EN × Dark/Light` + `2` First-Run + `2` Phase 2 Settings + `1` Add Account modal): `allPassed=true`, `maxOverflowPx=0`, `maxHeaderHeightPx=78` (<= 88), `minInteractive=28x24` (>= 24x24), nút `Hướng dẫn nhanh`/`Quick Guide` rõ chữ, popover đóng bằng Esc & click ngoài.
  - Toàn bộ Cổng chất lượng (`GOV-01..03`, `SEC-01..04`) → `node scripts/run-gates.mjs --all` PASS 8/8 (`baseline` 13/13, `hygiene` 0 lỗi tracked + 0 lỗi untracked, `i18n-parity` 100%, `file-size` 140 files / 0 lỗi / 0 cycles, `spec-links` 9 cores / 31 reqs, `sync` 53 pairs / 1 generated / 2 manifests, `tests` 589 tests / 588 pass / 1 win32-only skip / 0 fail, `build`), `dist/quota-panel.vsix` (67 tệp, 384.46 KB / 393,687 bytes).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không.
  - Bước kế tiếp: Commit cục bộ hoàn tất `v1.2.0` trên nhánh `feat/v1.1-upgrade` qua `.githooks/` (giữ `main` sạch và KHÔNG `git push` khi chưa có lệnh chủ dự án).
```
