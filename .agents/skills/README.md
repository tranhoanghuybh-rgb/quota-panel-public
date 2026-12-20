# Skill cục bộ của Quota Panel

| Skill | Nguồn ghim | Giấy phép và phần giữ lại |
| --- | --- | --- |
| [responsive-design](responsive-design/SKILL.md) | [wshobson/agents](https://github.com/wshobson/agents/blob/ec7a90c03fcb6a453bf79e14de611b23d04c1c53/plugins/ui-design/skills/responsive-design/SKILL.md) · `ec7a90c03fcb6a453bf79e14de611b23d04c1c53` | [MIT](responsive-design/LICENSE). Bố cục sidebar, container query và breakpoint theo nội dung. |
| [accessibility](accessibility/SKILL.md) | [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills/blob/afa8da942115f2961fdbfa80807ea0b232ff6c00/skills/accessibility/SKILL.md) · `afa8da942115f2961fdbfa80807ea0b232ff6c00` | [MIT](accessibility/LICENSE). Rà bàn phím, focus và tương phản, kèm trích đoạn WCAG và live region. |
| [node](node/SKILL.md) | [mcollina/skills](https://github.com/mcollina/skills/blob/3a0074d0e7b404a57990e9270bf4ddbe787823fb/skills/node/SKILL.md) · `3a0074d0e7b404a57990e9270bf4ddbe787823fb` | [MIT](node/LICENSE). Rút gọn từ `rules/testing.md`, `rules/flaky-tests.md` và `rules/stuck-processes-and-tests.md` cho `node:test` với ESM. |

Các bản cục bộ đã lược bỏ hướng dẫn cài công cụ, chạy scanner và ví dụ ngoài phạm vi. Mỗi thư mục giữ toàn văn LICENSE và thông báo bản quyền gốc.

**Cách gọi.** Từ repo quota-panel, nêu `$responsive-design`, `$accessibility` hoặc `$node` cùng yêu cầu cụ thể. Nếu worker tắt tự phát hiện skill, chỉ đường dẫn tới `SKILL.md` tương ứng để worker đọc cùng [quy tắc dự án](../../AGENTS.md).

**Cách gỡ.** Xóa thư mục của skill tương ứng, bỏ hàng liên quan trong bảng và commit các thay đổi đó trong repo.
