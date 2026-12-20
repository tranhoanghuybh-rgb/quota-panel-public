---
name: accessibility
description: >-
  Rà bàn phím, focus, nhãn, tương phản và thu phóng cho sidebar Quota Panel.
license: MIT
---


# Accessibility

- Kiểm trên WebviewView thật. Ghi thành phần, thao tác và kết quả quan sát được để khoanh vùng lỗi. Rà tên, vai trò và trạng thái của điều khiển ở cây trợ năng nếu có sẵn.
- Dùng nút HTML gốc cho hành động, tên truy cập tiếng Việt cho nút biểu tượng và `aria-expanded` đồng bộ với trạng thái popover. Đảm bảo vùng bấm tối thiểu 24 × 24 CSS px.
- Kiểm Tab, Shift+Tab, Enter/Space và Esc. Focus phải hiện rõ, không bị che, và trở lại nút mở sau Esc. Giữ thứ tự focus ổn định khi danh sách refresh.
- Rà chủ đề sáng, tối, tương phản cao và zoom 200%. Kiểm tương phản chữ và điều khiển, dùng nhãn cho trạng thái thay vì chỉ dùng màu.
- Chỉ thông báo lỗi hoặc kết quả đáng chú ý. Tránh đọc lại toàn bộ danh sách qua live region mỗi lần cập nhật.

Xem [mẫu live region](references/A11Y-PATTERNS.md), [tiêu chí WCAG liên quan](references/WCAG.md) và [quy tắc dự án](../../../AGENTS.md).
