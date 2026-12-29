# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phase 0 (Đợt 0 — Nền móng Chế độ C & Chốt chặn cục bộ) / Đã khắc phục xong các điểm review độc lập, sẵn sàng chốt Phase 0 (8/8 gates PASS) / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  Đặc tả nâng cấp toàn diện quota-panel-public v2.8 (Mục 5 & Mục 6: Đợt 0, 5 Rule dự án, 3 Git Hooks cục bộ, Bộ 10 Skill cốt lõi); SSOT kho đặc tả đã khóa tại docs/specs/INDEX.md, docs/specs/requirements.json (9 core, 31 requirement) và docs/specs/traceability.md.

Phạm vi được sửa / phần cần giữ nguyên:
  - Phạm vi Phase 0: .agents/skills/ (10 skill), AGENTS.md (5 Project Rules), .handoff/handoff.md, docs/specs/ (SSOT + baseline-v1.0.3.json + loc-baseline.json + payload-map.json + exceptions.json), .githooks/ (pre-commit, commit-msg, pre-push), scripts/*.mjs, src/gates.test.mjs, .gitattributes, package.json (gate/hook scripts), .github/workflows/quality-gate.yml.
  - Phần bắt buộc giữ nguyên (Zero-Regression): toàn bộ mã nguồn thực thi hiện hành dưới src/ và worker-orchestrator/, resources/, 13 file test v1.0.3 (khóa SHA-256 tại docs/specs/baseline-v1.0.3.json), 3 skill nền (responsive-design, accessibility, node), không sửa trực tiếp hay track dist/.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: feat/v1.1-upgrade
  - Mốc gốc (BASE): 9c35885 (v1.0.3)
  - Mốc lúc bàn giao: 9c35885 + working tree hoàn chỉnh Phase 0 (chưa commit; toàn bộ 8/8 cổng kiểm tra cục bộ đã xanh sau khi xử lý toàn bộ góp ý Review độc lập).

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - Kỹ năng & Quy tắc dự án: 2 skill Chế độ C (.agents/skills/{living-spec-traceability,code-size-and-modularity}/SKILL.md), 5 skill ngoài ghim SHA kèm LICENSE (.agents/skills/{ui-ux-pro-max,frontend-testing-debugging,systematic-debugging,requesting-code-review,secure-software-engineering}/), cập nhật .agents/skills/README.md và AGENTS.md (5 Project Rules + vùng bảo vệ cũ).
  - Kho SSOT đặc tả: docs/specs/{INDEX.md,requirements.json,traceability.md,baseline-v1.0.3.json,loc-baseline.json,payload-map.json,exceptions.json}.
  - Chốt chặn cục bộ & CI: .githooks/{pre-commit,commit-msg,pre-push}, 10 module scripts/*.mjs (baseline, public-hygiene, i18n-parity, file-size + js-function-metrics, spec-links, sync, commit-message, run-gates, install-hooks), .gitattributes, .github/workflows/quality-gate.yml (3-OS matrix), bộ regression test tại src/gates.test.mjs.
  - Khắc phục review Phase 0: sửa parse hàm có tham số destructured/default `{}` trong scripts/js-function-metrics.mjs; siết kiểm tra lịch/trường bắt buộc/chuẩn hóa đường dẫn ngoại lệ, thêm rule max-file-lines & đuôi .sh trong scripts/check-file-size.mjs; chặn dist/* đã track, bỏ miễn trừ docs/specs/ và mở rộng quy tắc HOME/secret trong scripts/check-public-hygiene.mjs; kiểm tra mục generated + manifest SHA-256 trong scripts/check-sync.mjs; chuẩn hóa isMain() cho win32 trên mọi scripts/*.mjs; bỏ bước test/build trùng trong CI workflow.
  - Giữ nguyên: 3 skill nền (.agents/skills/{responsive-design,accessibility,node}/), toàn bộ mã nguồn src/*.mjs, 13 file test v1.0.3, worker-orchestrator/ và resources/.

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - 13 file test v1.0.3 bất biến → docs/specs/baseline-v1.0.3.json, scripts/check-baseline.mjs → `node scripts/check-baseline.mjs` PASS (13/13 SHA-256 khớp BASE 9c35885).
  - Public Hygiene (secrets, HOME/Users/C:/Users, tracked/staged dist/, không miễn trừ docs/specs/) → scripts/check-public-hygiene.mjs, src/gates.test.mjs → `node scripts/check-public-hygiene.mjs` PASS (0 cảnh báo/lỗi).
  - LOC 200/300, Function 40/80, Legacy Ratchet (gồm .sh), Exceptions strict, 0 circular dep → scripts/check-file-size.mjs, scripts/js-function-metrics.mjs → `node scripts/check-file-size.mjs` PASS (0 lỗi, 0 cảnh báo trên scripts/*.mjs, mọi script <= 200 LOC).
  - Spec SSOT, Payload Sync (pairs + generated + manifests), i18n parity, Full Test & Build → scripts/run-gates.mjs → `node scripts/run-gates.mjs --all` PASS 8/8 gates (69/69 tests pass, build sạch).

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Vướng mắc: Không (lưu ý `openai/plugins` không có file LICENSE rời ở root; đã ghi nhận trung thực trong `.agents/skills/frontend-testing-debugging/LICENSE` theo khai báo `"license": "MIT"` trong `plugins/build-web-apps/.codex-plugin/plugin.json`).
  - Bước kế tiếp: Chốt đánh giá Review độc lập vòng cuối & commit Phase 0 trên nhánh `feat/v1.1-upgrade`, sau đó mở triển khai Phase 1 (`v1.1.0`).
  - Tiêu chuẩn UX bắt buộc cho Phase 1 (`v1.1.0`):
    * Giao diện tối giản (minimalist UI, phẳng theo `--vscode-*`, lần đầu trắng sạch không thẻ giả).
    * Ngôn ngữ đời thường, ngắn gọn, chuẩn quốc tế song ngữ `VI/EN` (100% key parity).
    * Ưu tiên thao tác 1 chạm (Status Bar, Ping, mở nhanh, nút sửa lỗi trực tiếp).
    * Tối ưu hiệu năng: lazy render theo tab đang mở và tối ưu chu kỳ polling/skeleton loading.
    * Luồng tương tác tinh gọn tối đa `<= 2–3` bước cho mọi tác vụ chính (cài đặt, thêm acc/API, chuyển đổi).
```
