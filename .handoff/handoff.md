# Session Handoff — `quota-panel-public`

```text
Việc / trạng thái / người đang phụ trách:
  Phát hành `v1.2.0` — ĐÃ HOÀN TẤT (sửa lỗi sau audit + Red-Team, merge `main`, push, tag, GitHub Release) / Antigravity Orchestrator

Đặc tả đã duyệt (đường dẫn, mục, phiên bản hoặc mốc nội dung):
  docs/specs/INDEX.md, docs/specs/requirements.json (31 yêu cầu / 9 mảng lõi), docs/specs/traceability.md, docs/specs/baseline-v1.0.3.json (13 test khóa), docs/specs/loc-baseline.json. Không sửa title/acceptance nào.

Phạm vi được sửa / phần cần giữ nguyên:
  - Đã sửa: bảo mật (rule.mjs, platform.mjs, file-lock.mjs, worker-ping.mjs, diagnostics.mjs), bridge POSIX/Windows (worker-orchestrator/), CI (quality-gate.yml, run-gates.mjs, check-sync.mjs), UI/host/core (panel*, extension, host-*, status-bar, failover, cline, deepseek, pools, windows-installer, providers/models).
  - Giữ nguyên: 13 test baseline v1.0.3, CSP nonce, ACK/revision/conflict, pools.d v1, priority.json v2, ratchet LOC.

Nhánh hoặc workspace / mốc gốc / mốc lúc bàn giao:
  - Nhánh: main = feat/v1.1-upgrade; mốc gốc 9c35885 (v1.0.3); merge 5eec0e8; tag v1.2.0.
  - Đã push origin/main và tag v1.2.0; Release có quota-panel.vsix.

Đã đổi gì, ở đâu / phần có từ trước cần giữ:
  - Commit d9a8480: sửa lỗi đã tái hiện bằng PoC (RCE python3 thiếu -I, rò key ở worker-ping, rò đường dẫn Windows ở diagnostics, umask 0002 làm hỏng rule, sandbox/worktree/prompt injection ở bridge, Windows cooldown/failover/login, nút "Thu gọn" API, mất cảnh báo sau khôi phục, Status Bar Windows, cache OpenRouter, ARM64/repair, CI đỏ 3 HĐH).
  - Thêm test hồi quy: security-hardening, bridge-security-runtime, wave2-{ui,host,core}-fixes.

Từng tiêu chí → vị trí thay đổi → cách kiểm, kết quả, phiên bản đã kiểm:
  - Cổng chất lượng: node scripts/run-gates.mjs --all PASS 8/8; --pre-push PASS 5/5; TZ=UTC platform-paths 13/13; tests 685 pass / 0 fail / 1 skip.
  - Review độc lập: VERDICT PASS (Final Sign-Off Reviewer v4).
  - Nghiệm thu giao diện 12 tổ hợp (280/360/600 × VI/EN × Dark/Light, 3 tab): 0px tràn ngang; vùng bấm >= 24px trừ checkbox 16px nằm trong label bấm được.

Vướng mắc / quyết định còn thiếu / bước kế tiếp:
  - Chưa kiểm trên máy Windows/macOS thật (chỉ giả lập + test); chờ phản hồi issue từ người dùng.
  - Lưu ý máy dev umask 0002: sau khi merge/checkout, chạy chmod g-w trên worker-orchestrator/ để test mode 0755 không đỏ.
  - Việc hoãn (P2, hiếm): antigravity.mjs FIFO, path-guard dấu ':', catalog claude1/gemini1, installer $HOME 0775, đồng bộ metadata spec (nhãn v1.2.1 trong traceability/INDEX so với package 1.2.0 — cần chủ dự án duyệt).
```
