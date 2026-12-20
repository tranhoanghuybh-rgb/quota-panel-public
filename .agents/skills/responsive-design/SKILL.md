---
name: responsive-design
description: >-
  Thiết kế và rà bố cục sidebar Quota Panel khi thu hẹp hoặc nội dung có tên dài.
license: MIT
---


# Responsive design

- Bắt đầu ở 280px và chọn breakpoint theo chiều rộng nội dung của sidebar. Dùng container query khi thành phần cần thích ứng với vùng chứa.
- Dùng Grid hoặc Flex với track co được (`minmax(0, 1fr)` hoặc `min-inline-size: 0`). Rút gọn phần tên dài bằng ellipsis, giữ tên đầy đủ cho công nghệ hỗ trợ và dành chỗ cho quota cùng nút menu.
- Giữ thẻ một dòng, cao đồng nhất. Neo popover vào thẻ, kiểm tra biên sidebar và hàng cuối khi cuộn hoặc làm mới dữ liệu.
- Kiểm tra trên WebviewView thật ở 280, 360 và 600px với tên dài, danh sách rỗng/đầy và menu đang mở. So sánh `scrollWidth` với `clientWidth` và kiểm trực quan các nút.

Xem [mẫu bố cục trích từ nguồn](references/details.md) và [quy tắc dự án](../../../AGENTS.md).
