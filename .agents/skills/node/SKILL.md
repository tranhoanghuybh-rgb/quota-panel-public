---
name: node
description: >-
  Viết hoặc chẩn đoán test .mjs của Quota Panel bằng node:test trên Node.js 22 trở lên.
license: MIT
---


# Kiểm thử bằng node:test

- Dùng `node:test` và assertion sẵn có. Tạo fixture giả riêng cho mỗi ca, đăng ký dọn dẹp ngay khi tạo tài nguyên và chờ mọi thao tác bất đồng bộ hoàn tất.
- Gắn listener trước thao tác phát sự kiện. Dùng mock timer theo phạm vi test cho logic thời gian, giữ điều kiện chờ rõ ràng cho I/O thật.
- Khi test chập chờn, cô lập file hoặc ca theo tên. Kiểm tra chia sẻ trạng thái, thứ tự hook và việc chờ Promise. Với tiến trình treo, tìm timer, watcher, kênh IPC và tiến trình con còn mở; đóng tài nguyên tại nơi tạo.
- Chạy lại ca đã sửa rồi chạy bộ test dự án bằng `node --test src/*.test.mjs`.

Xem [mẫu thứ tự sự kiện](references/event-timing.md) và [quy tắc dự án](../../../AGENTS.md).
