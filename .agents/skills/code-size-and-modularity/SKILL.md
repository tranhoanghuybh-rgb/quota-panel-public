---
name: code-size-and-modularity
description: >-
  Kiểm soát kích thước file nghiệp vụ Soft 200 / Hard 300 LOC, Function Soft 40 / Hard 80 LOC,
  độ phức tạp, độ lồng khối, 0 circular dependency, cơ chế legacy ratchet qua
  docs/specs/loc-baseline.json và ngoại lệ có hạn docs/specs/exceptions.json theo Chế độ C.
license: PolyForm-Noncommercial-1.0.0
---

# Code Size & Modularity (Chế độ C — 200/300)

Kỹ năng lõi giữ cho mã nguồn `quota-panel-public` luôn gọn, rõ trách nhiệm, dễ kiểm thử và chống phình file theo thời gian.

## 1. Ngưỡng Bắt Buộc Cho Mã Nguồn Nghiệp Vụ

Áp dụng cho **mọi file nghiệp vụ** (`src/*.mjs`, `src/panel/*`, `src/i18n/*`, adapter, service, controller/IPC handler, UI view/component, helper/utility):

| Chỉ số | Ngưỡng Cảnh báo (Soft) | Ngưỡng Chặn (Hard) | Hành động khi vượt |
|---|---|---|---|
| **Kích thước file nghiệp vụ** | **200 dòng (LOC)** | **300 dòng (LOC)** | Soft: đánh giá tách ngay. Hard: chặn commit nếu là file mới chưa có ngoại lệ duyệt. |
| **Function / Method** | **40 dòng** | **80 dòng** | Tách hàm con theo bước nghiệp vụ có nghĩa. |
| **Cyclomatic complexity** | **> 10** | **> 15** | Rút gọn nhánh điều kiện, dùng bảng tra cứu hoặc early return. |
| **Nesting depth** | **> 3** | **> 4** | Dùng guard clause / early return, tách khối xử lý độc lập. |
| **Circular dependency** | — | **0 (Chặn tuyệt đối)** | Phá vòng phụ thuộc bằng tách hợp đồng/kiểu hoặc đảo chiều phụ thuộc. |

### Nhóm ngoài file nghiệp vụ (Xử lý riêng)

| Nhóm | Quy tắc áp dụng |
|---|---|
| **Test (`src/*.test.mjs`)** | Kiểm soát riêng theo khả năng đọc/bảo trì; không áp cứng trần 200/300 của file nghiệp vụ. |
| **Generated / Vendor / Lockfile** | Miễn trừ khi xác minh được nguồn sinh tự động (`dist/`, `package-lock.json`). Cấm sửa tay `dist/`. |
| **Migration / Payload lịch sử** | Review riêng hoặc ngoại lệ có kiểm soát. |

## 2. Legacy Ratchet (`docs/specs/loc-baseline.json`)

- Các file kế thừa từ `v1.0.3` vốn đã vượt 300 dòng được ghi nhận số dòng chuẩn theo từng file trong **`docs/specs/loc-baseline.json`**.
- **Luật Ratchet (chỉ giảm hoặc giữ nguyên, cấm phình thêm):**
  - File legacy **không được tăng LOC vượt mức baseline** hiện tại (`.githooks/pre-commit` chặn ngay).
  - Khi sửa bug trên file legacy: giữ nguyên hoặc giảm LOC kèm regression test.
  - Khi tách bớt logic sang module mới (vd: `src/panel/*`, `src/i18n/*`): cập nhật giảm mốc trong `docs/specs/loc-baseline.json` để khóa thành quả ratchet.
- Mọi **file nghiệp vụ mới** tạo từ Đợt 0 trở đi đều áp cứng **Soft 200 / Hard 300 LOC** (không được đưa vào legacy baseline).

## 3. Ngoại Lệ Tập Trung Có Ngày Hết Hạn (`docs/specs/exceptions.json`)

Mọi ngoại lệ đều phải đăng ký tập trung tại **`docs/specs/exceptions.json`** với đủ 6 trường bắt buộc:

```json
{
  "path": "src/example-module.mjs",
  "rule": "max-file-lines",
  "reason": "Lý do kỹ thuật cụ thể và kế hoạch tách",
  "owner": "quota-panel",
  "approved_by": "project-owner",
  "review_date": "YYYY-MM-DD"
}
```

- Ngoại lệ quá `review_date` tự động **hết hiệu lực và fail `.githooks/pre-commit`**.
- **Cấm** vô hiệu hóa quy tắc kích thước/vòng phụ thuộc cho toàn dự án hoặc bỏ qua hook bằng `--no-verify`.

## 4. Nguyên Tắc Tách Module Theo Trách Nhiệm

- Chỉ tách khi có **ranh giới trách nhiệm rõ ràng**:
  - `src/panel/*`: phân tách state, render từng tab, popover/dialog, form API, event handler.
  - `src/i18n/*`: từ điển `vi`/`en`, bộ giải quyết ngôn ngữ và định dạng thông báo lỗi.
  - Giữ lớp UI mới tách biệt khỏi logic nền ổn định (`antigravity.mjs`, `bridge.mjs`, `pools.mjs`, `priority.mjs`, `cline.mjs`, `deepseek.mjs`).
- **CẤM TUYỆT ĐỐI:**
  - Chia file cơ học vô nghĩa (`part1.mjs`, `part2.mjs`, `chunkA.mjs`).
  - Nhồi mọi thứ vào file rác chung (`utils.mjs`, `helpers.mjs`, `common.mjs`).
  - Tạo vòng phụ thuộc (`A -> B -> A` hoặc chuỗi vòng tròn).
  - Nén nhiều câu lệnh vào 1 dòng để né đếm LOC.
  - Nhân bản logic nghiệp vụ hoặc refactor ngoài phạm vi yêu cầu hiện tại.

## 5. Quy Trình 6 Bước Chống Phình Code

| Giai đoạn | Việc bắt buộc |
|---|---|
| **1. Pre-check** | Kiểm LOC hiện tại, ranh giới trách nhiệm và mốc `docs/specs/loc-baseline.json`. |
| **2. Planning** | Ước lượng LOC tăng thêm; chọn tách module mới trước nếu chạm Soft 200. |
| **3. Implementation** | Đặt logic đúng module sở hữu, giữ hàm ≤ 40–80 LOC, nesting ≤ 3. |
| **4. Refactor trigger** | Khi vượt 200 LOC hoặc xuất hiện ≥ 2 trách nhiệm độc lập → tách theo trách nhiệm. |
| **5. Verification** | Chạy kiểm tra LOC/ratchet/circular dep + `node --test src/*.test.mjs`. |
| **6. Definition of Done** | Không vi phạm mới chưa xử lý; không ngoại lệ hết hạn; không hồi quy test. |

## Project-Specific Context

- **Repository**: `quota-panel-public` (Node ≥ 22 ESM, đóng gói bằng `esbuild` qua `npm run build` / `npm run build:vsix`).
- **Enforcement**: `.githooks/pre-commit` kiểm tra tự động ngưỡng 200/300 LOC, `docs/specs/loc-baseline.json` ratchet, hạn `docs/specs/exceptions.json`, và Circular dependency = 0.
- **Zero-Regression & Security**: Tách module tuyệt đối không làm gãy 13 file test `v1.0.3` (`node --test src/*.test.mjs`), không phá vỡ hợp đồng `ACK/revision/conflict`, CSP nonce, `SecretStorage` (0% rò rỉ key), hay giao diện `--vscode-*` ở `280/360/600px` × `VI/EN` × `Dark/Light`.
