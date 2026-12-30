---
name: living-spec-traceability
description: >-
  Quản lý đặc tả sống SSOT tại docs/specs/, cây tính năng với Requirement ID ổn định,
  ma trận truy vết Requirement -> Code -> Test -> Release, Change/Sync Gate cho mọi
  thay đổi và kiểm soát tin nhắn commit [REQ-ID|NO-SPEC-CHANGE] theo Chế độ C.
license: PolyForm-Noncommercial-1.0.0
---

# Living Spec & Traceability (Chế độ C)

Kỹ năng lõi bảo đảm **mọi thay đổi** trong `quota-panel-public` luôn đồng bộ tuyệt đối giữa đặc tả được duyệt, mã nguồn, kiểm thử và lịch sử commit cục bộ.

## 1. Kho Đặc tả SSOT (`docs/specs/`)

- **`docs/specs/` là Nguồn chân lý duy nhất (SSOT)** cho mọi yêu cầu chức năng, phi chức năng và tiêu chí nghiệm thu (AC). Không tạo kho đặc tả song song hay sao chép luật sang file bàn giao.
- Cấu trúc phân cấp chuẩn:
  ```text
  PRODUCT -> Core -> Sub-feature -> Requirement ID -> AC
  ```
  - `docs/specs/INDEX.md` chỉ giữ cây tính năng, danh mục Requirement ID và liên kết tới từng file đặc tả.
  - Mỗi tính năng/nhóm lưu theo cấu trúc rõ ràng dưới `docs/specs/`, sử dụng Requirement ID ổn định (vd: `UI-01`, `API-04`, `ORCH-02`, `PLAT-01`, `SEC-01`).
  - **Không tái sử dụng ID đã xóa**: khi gỡ tính năng, chuyển trạng thái sang `deprecated`/`removed` và giữ lịch sử ID.

### Mẫu metadata chuẩn cho mỗi Requirement

```yaml
id: API-04
parent: API
title: Hiển thị số dư DeepSeek và OpenRouter
status: approved # draft | approved | deprecated | removed
version: 1.0
last_updated: YYYY-MM-DD
owner: quota-panel
acceptance:
  - id: API-04-AC01
    rule: Truy vấn số dư an toàn bằng key từ SecretStorage, không in key ra log/UI
  - id: API-04-AC02
    rule: Dịch lỗi 401/402/429 sang tiếng Việt/Anh dễ hiểu kèm nút sửa 1 chạm
code_paths:
  - src/deepseek.mjs
test_paths:
  - src/deepseek.test.mjs
change_log:
  - change_id: CHG-001
    summary: Chốt tiêu chí số dư và ẩn key
    approved_by: project-owner
    reference: feat/v1.1-upgrade
```

## 2. Ma trận Truy vết (`Requirement -> Code -> Test -> Release`)

Mọi Requirement đang hiệu lực phải có đầy đủ ánh xạ trong ma trận truy vết dưới `docs/specs/`:

| Requirement ID | Code paths | Test paths | Release / Bằng chứng |
|---|---|---|---|
| `<REQ-ID>` | `src/...` | `src/*.test.mjs` | Phiên bản / commit / kết quả test & ảnh nghiệm thu |

**Điều kiện hợp lệ (bắt buộc fail chốt chặn khi vi phạm):**
1. Quan hệ cha–con hợp lệ (`parent` tồn tại, không vòng lặp, không mồ côi).
2. Không trùng `Requirement ID` hoặc `AC ID`.
3. Mọi yêu cầu `approved` đều có `code_paths`, `test_paths` tồn tại thật trên đĩa (không link gãy) và bằng chứng tương ứng cho từng AC.
4. Một file code có thể phục vụ nhiều Requirement ID; khi rename hoặc di chuyển file bắt buộc đồng bộ lại toàn bộ `code_paths` và `test_paths`.

## 3. Change/Sync Gate cho MỌI loại thay đổi

Áp dụng cho **tất cả** thay đổi (code, cấu hình, tài liệu, test, migration, refactor, rename/move, format/comment):

```text
Nhận việc -> Xác định Requirement ID -> Đọc spec hiện hành & phạm vi ảnh hưởng
-> Phân loại thay đổi -> (Nếu đổi hành vi: đề xuất & chờ duyệt spec)
-> Implement & Test -> Đồng bộ spec / code_paths / test_paths
-> Đối chiếu Spec <-> Diff <-> Test -> Ghi commit [REQ-ID|NO-SPEC-CHANGE] -> Báo xong
```

| Loại thay đổi | Nghĩa vụ đồng bộ & truy vết | Tag commit |
|---|---|---|
| **Thêm tính năng** | Tạo Requirement ID, AC, ánh xạ `code_paths`/`test_paths` và bằng chứng | `[<REQ-ID>]` |
| **Thay đổi hành vi** | Bắt buộc duyệt thay đổi spec trước; cập nhật spec, AC, `change_log` và test | `[<REQ-ID>]` |
| **Sửa bug đúng spec** | Giữ nguyên Requirement/AC hiện hành; bổ sung regression test và bằng chứng | `[<REQ-ID>]` |
| **Refactor giữ hành vi** | Ghi nhận không đổi hành vi; cập nhật `code_paths`/`test_paths` nếu đổi file | `[NO-SPEC-CHANGE]` hoặc `[<REQ-ID>]` |
| **Rename / Move file** | Xác nhận không đổi hành vi; đồng bộ mọi `code_paths`, `test_paths` và liên kết | `[NO-SPEC-CHANGE]` hoặc `[<REQ-ID>]` |
| **Xóa tính năng** | Đánh dấu `deprecated`/`removed`, giữ lịch sử ID và gỡ/cập nhật đường dẫn | `[<REQ-ID>]` |
| **Format / Comment / Docs** | Xác nhận không ảnh hưởng hành vi/spec | `[NO-SPEC-CHANGE]` |

## 4. Luật Cấm Tuyệt Đối

- **CẤM tự sửa spec hoặc nới AC để hợp thức hóa code.** Nếu code thực tế lệch với spec đã duyệt, phải sửa code hoặc dừng lại trình chủ dự án duyệt thay đổi đặc tả (ghi `approved_by` trong `change_log`).
- **CẤM kết luận hoàn thành khi thiếu bằng chứng**, kết quả kiểm đã cũ, hoặc còn thay đổi ngoài phạm vi chưa ghi nhận.
- **CẤM vượt qua chốt chặn Git (`--no-verify`)** khi `.githooks/pre-commit` hoặc `.githooks/commit-msg` báo lỗi truy vết.

## 5. Xác minh Commit Message (`commit-msg`)

Mọi commit cục bộ phải tuân thủ định dạng được `.githooks/commit-msg` kiểm tra tự động:

```text
<type>(<scope>): <mô tả ngắn> [<REQ-ID hoặc NO-SPEC-CHANGE>]
```

Ví dụ hợp lệ:
- `feat(api): add OpenRouter balance check [API-04]`
- `fix(panel): clamp popover near bottom edge [UI-02]`
- `refactor(panel): extract tab renderer [NO-SPEC-CHANGE]`

## 6. Checklist Trước Khi Báo Hoàn Thành

- [ ] Đã xác định đúng `Requirement ID` (hoặc xác nhận `[NO-SPEC-CHANGE]`).
- [ ] Đặc tả trong `docs/specs/` khớp 100% hành vi đã duyệt; không tự ý sửa AC.
- [ ] Toàn bộ `code_paths` và `test_paths` hợp lệ, không liên kết hỏng sau rename/move.
- [ ] Mỗi AC có test tự động (`node --test src/*.test.mjs`) hoặc bằng chứng nghiệm thu tương ứng.
- [ ] Commit message đúng chuẩn `[REQ-ID|NO-SPEC-CHANGE]` và `.handoff/handoff.md` được cập nhật ở mốc quan trọng.

## Project-Specific Context

- **Repository**: `quota-panel-public` (nhánh phát triển `feat/v1.1-upgrade`, bảo vệ `main` sạch).
- **SSOT & Hooks**: Đặc tả sống tại `docs/specs/`; kiểm tra tự động tại chỗ qua `.githooks/pre-commit` (Spec Links), `.githooks/commit-msg` (`[REQ-ID|NO-SPEC-CHANGE]`) và `.githooks/pre-push`.
- **Verification**: Chạy `node --test src/*.test.mjs` (giữ xanh toàn bộ 13 file test nền `v1.0.3` + test mới) và `npm run build:vsix`; UI nghiệm thu đủ `--vscode-*` × `280/360/600px` × `VI/EN` × `Dark/Light`, giữ CSP nonce và `SecretStorage` (0% rò rỉ key).
