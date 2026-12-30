# Skill cục bộ của Quota Panel

Bộ **10 skill cốt lõi** (Chế độ C) phục vụ phát triển, kiểm thử, bảo mật, truy vết đặc tả và giữ kích thước module sạch cho `quota-panel-public`.

## 1. Skill nền giữ lại (3)

| Skill | Nguồn ghim | Giấy phép và phần giữ lại |
| --- | --- | --- |
| [responsive-design](responsive-design/SKILL.md) | [wshobson/agents](https://github.com/wshobson/agents/blob/ec7a90c03fcb6a453bf79e14de611b23d04c1c53/plugins/ui-design/skills/responsive-design/SKILL.md) · `ec7a90c03fcb6a453bf79e14de611b23d04c1c53` | [MIT](responsive-design/LICENSE). Bố cục sidebar, container query và breakpoint theo nội dung. |
| [accessibility](accessibility/SKILL.md) | [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills/blob/afa8da942115f2961fdbfa80807ea0b232ff6c00/skills/accessibility/SKILL.md) · `afa8da942115f2961fdbfa80807ea0b232ff6c00` | [MIT](accessibility/LICENSE). Rà bàn phím, focus và tương phản, kèm trích đoạn WCAG và live region. |
| [node](node/SKILL.md) | [mcollina/skills](https://github.com/mcollina/skills/blob/3a0074d0e7b404a57990e9270bf4ddbe787823fb/skills/node/SKILL.md) · `3a0074d0e7b404a57990e9270bf4ddbe787823fb` | [MIT](node/LICENSE). Rút gọn từ `rules/testing.md`, `rules/flaky-tests.md` và `rules/stuck-processes-and-tests.md` cho `node:test` với ESM. |

## 2. Skill cục bộ Chế độ C (2)

| Skill | Nguồn | Giấy phép và phạm vi |
| --- | --- | --- |
| [living-spec-traceability](living-spec-traceability/SKILL.md) | Nội bộ dự án (Chế độ C) | PolyForm-Noncommercial-1.0.0 (theo [LICENSE](../../LICENSE)). Đặc tả SSOT `docs/specs/`, cây tính năng + Requirement ID, ma trận `Requirement -> Code -> Test -> Release`, Change/Sync Gate, cấm tự sửa AC, xác minh `[REQ-ID\|NO-SPEC-CHANGE]`. |
| [code-size-and-modularity](code-size-and-modularity/SKILL.md) | Nội bộ dự án (Chế độ C) | PolyForm-Noncommercial-1.0.0 (theo [LICENSE](../../LICENSE)). Ngưỡng file nghiệp vụ Soft 200 / Hard 300 LOC, Function 40/80 LOC, Complexity >10/>15, Nesting >3/>4, Circular dependency = 0, ratchet `docs/specs/loc-baseline.json`, ngoại lệ `docs/specs/exceptions.json`. |

## 3. Skill ngoài ghim cố định (5)

| Skill | Nguồn ghim | Giấy phép và phạm vi bản địa hóa |
| --- | --- | --- |
| [ui-ux-pro-max](ui-ux-pro-max/SKILL.md) | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/435d25c34b0667df8b62fd31f18866adf9fd948a/.claude/skills/ui-ux-pro-max/SKILL.md) · `435d25c34b0667df8b62fd31f18866adf9fd948a` | [MIT](ui-ux-pro-max/LICENSE). Bản ngoại tuyến tự đủ (đã lược bỏ script Python/CDN/GSAP ngoài phạm vi), giữ 10 ưu tiên UX, Forms & Feedback, tương phản Dark/Light và checklist nghiệm thu cho `--vscode-*`. |
| [frontend-testing-debugging](frontend-testing-debugging/SKILL.md) | [openai/plugins](https://github.com/openai/plugins/blob/9d07fd08846a97e5414fbde239ac767793da3d41/plugins/build-web-apps/skills/frontend-testing-debugging/SKILL.md) · `9d07fd08846a97e5414fbde239ac767793da3d41` | [Thông báo giấy phép nguồn](frontend-testing-debugging/LICENSE) *(không có file `LICENSE` rời ở upstream; manifest `plugin.json` khai báo `"license": "MIT"`, tác giả OpenAI)*. Quy trình kiểm thử UI, chụp ảnh đối chiếu 12 tổ hợp và báo cáo QA. |
| [systematic-debugging](systematic-debugging/SKILL.md) | [obra/superpowers](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/systematic-debugging/SKILL.md) · `522986dabe61efd8bee711a6ffe30df679cf6195` | [MIT](systematic-debugging/LICENSE). Điều tra nguyên nhân gốc 4 pha trước khi sửa lỗi, chống sửa triệu chứng và bảo vệ Zero-Regression. |
| [requesting-code-review](requesting-code-review/SKILL.md) | [obra/superpowers](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/requesting-code-review/SKILL.md) · `522986dabe61efd8bee711a6ffe30df679cf6195` | [MIT](requesting-code-review/LICENSE). Quy trình gọi review độc lập theo dải commit `BASE_SHA..HEAD_SHA` trước khi merge cục bộ vào `main`. |
| [secure-software-engineering](secure-software-engineering/SKILL.md) | [magnus919/agent-skills](https://github.com/magnus919/agent-skills/blob/af82858cfe0848e10e6f4359f38f80bc8788eb49/secure-software-engineering/SKILL.md) · `af82858cfe0848e10e6f4359f38f80bc8788eb49` | [MIT](secure-software-engineering/LICENSE) *(từ `LICENSE.md` gốc ở commit ghim)*. Thiết kế phòng thủ, bảo vệ CSP nonce, `SecretStorage`, Public Hygiene và ngăn rò rỉ 0% key. |

Mỗi thư mục skill ngoài đã qua rà soát an toàn Bước 4 (không rò rỉ bí mật, không lệnh phá hoại), giữ nguyên toàn văn giấy phép hoặc thông báo giấy phép nguồn xác minh được, và có mục `## Project-Specific Context` gắn trực tiếp với lệnh và quy tắc của dự án.

**Cách gọi.** Từ gốc repo `quota-panel-public`, nêu `$<tên-skill>` (vd: `$living-spec-traceability`, `$code-size-and-modularity`, `$ui-ux-pro-max`, `$systematic-debugging`, `$secure-software-engineering`, ...) cùng yêu cầu cụ thể. Nếu worker tắt tự phát hiện skill, chỉ đường dẫn trực tiếp tới `.agents/skills/<tên-skill>/SKILL.md` để đọc cùng [quy tắc dự án](../../AGENTS.md).

**Cách gỡ.** Xóa thư mục của skill tương ứng, bỏ hàng liên quan trong bảng và commit thay đổi theo đúng chuẩn `[REQ-ID|NO-SPEC-CHANGE]`.
