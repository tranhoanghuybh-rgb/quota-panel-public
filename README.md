# Quota Panel cho Antigravity

Gói [Worker Orchestrator](worker-orchestrator/README.md) gồm `bin/`,
`rule/worker-orchestrator.md` và các script cài đặt, gỡ cài đặt, đồng bộ.

## Cài extension VSIX

Chạy `npm ci` rồi `npm run build:vsix` để tạo `dist/quota-panel.vsix`. Trong Antigravity hoặc VS Code, mở **Extensions → … → Install from VSIX...** và chọn file đó. Bản VSIX cần IDE tương thích VS Code 1.104 trở lên và chạy với Worker Bridge, Codex Bridge trong `~/.local/bin`.

## Quota Antigravity hiện tại

Sau khi cập nhật VSIX, chạy **Developer: Reload Window** để nạp đồng bộ mã extension và giao diện. Nếu chỉ mở lại panel, mã nền cũ có thể vẫn chạy và thiếu dữ liệu Antigravity.

Panel đọc các tệp `~/.gemini/antigravity/daemon/hub_*.json` và kiểm tra PID. Trên Linux, panel ưu tiên hub do extension host của cửa sổ hiện tại khởi chạy. Các hub còn lại được thử từ mới đến cũ nếu hub ưu tiên bị lỗi hoặc chưa có dữ liệu hạn mức. Mỗi lần gọi `RetrieveUserQuotaSummary` qua HTTP cục bộ có tối đa 3 giây. Như **View Usage**, panel hiển thị phần trăm còn lại và thời gian tới lần reset cho từng nhóm Gemini và Claude/GPT theo tuần và 5 giờ. Kỳ thiếu dữ liệu hiện N/A. Token chỉ dùng cho yêu cầu cục bộ, không chuyển tiếp qua redirect, gửi vào webview hay ghi log.

Chọn biểu tượng **Quota tài khoản** ở Activity Bar hoặc mục quota trên status bar để mở panel. Số liệu cập nhật mỗi 60 giây. Danh sách thẻ tài khoản theo đúng thứ tự ưu tiên đã lưu trong `~/.local/state/agent-bridge/priority.json`; kéo thả hoặc `Alt+↑/↓` để đổi thứ tự. Nút **＋ Thêm** giữ luồng đăng nhập Codex chính ngạch như cũ (chọn trình duyệt, hồ sơ và chế độ cửa sổ trên Linux rồi chạy Codex Bridge trong terminal tích hợp), không mở biểu mẫu kỹ thuật cho tài khoản native. Nếu trình duyệt chưa mở, dùng liên kết đăng nhập trong panel để mở đúng hồ sơ hoặc sao chép.

Mọi thẻ đều có nút **Xóa** kèm hộp xác nhận. Với thẻ native (`codexN`, `cline`, profile Cline), Xóa chỉ **ẩn khỏi danh sách** bằng cách ghi ID vào trường `hidden` của `priority.json` phiên bản 2, không xóa tệp xác thực hay thư mục `~/.codex*` / `~/.cline*`; nút **Hiện lại** hoặc đăng nhập lại bằng **＋ Thêm** đưa thẻ trở lại. Với thẻ API tùy chọn, Xóa gỡ tệp cấu hình trong `~/.config/agent-bridge/pools.d/` nhưng giữ bản sao lưu `.bak`. **Thêm API** mở biểu mẫu riêng cho thẻ API; khóa API nhập qua ô mật khẩu ở host và lưu trong kho bí mật gắn với ID và origin, không đi vào webview, JSON, argv hay log. Thẻ Cline có nút **Cài đặt** để tự chỉnh số song song tối đa, nhà cung cấp, model và URL; khóa API dùng ô mật khẩu/kho bí mật như trên. Codex không có biểu mẫu cấu hình kỹ thuật.

Khi gửi chat thuần tới API tùy chọn qua `worker-bridge`, truyền prompt trực tiếp làm đối số vị trí kèm `--chat --role fast` (không dùng `--file`, `--resume`, `--worktree` hay role khác); `--file` và tác vụ code/chỉnh sửa bị chặn khỏi API ngoài và chỉ chạy Codex/Cline. Sửa `quota.config.json` trước khi build VSIX để đóng gói giá tùy chỉnh.

## Cài plugin MCP

Mở terminal ở thư mục repo rồi chạy:

```bash
npm ci
npm run build
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd -P)" ~/.gemini/config/plugins/quota-panel
```

Trong Antigravity, vào **Customizations → Plugins → quota-panel** để bật nếu cần. Mở **+ → Quota tài khoản** ở khung bên. Nếu plugin chưa hiện, mở lại Antigravity. Yêu cầu Node.js 22+, Worker Bridge và Codex Bridge trong `~/.local/bin`. Nút **Thêm tài khoản** dùng `x-terminal-emulator` và `flock` trên Linux. Mở URL mà terminal hiển thị bằng profile hoặc cửa sổ trình duyệt riêng cho tài khoản mới.

Panel đọc lại Worker Bridge mỗi 60 giây và dùng [Codex App Server](https://developers.openai.com/codex/app-server) để gọi `account/rateLimits/read` với hồ sơ đăng nhập tương ứng. Mỗi kỳ Codex hiển thị phần trăm còn lại và thời điểm reset theo giờ địa phương.

Cline cộng token từ `~/.cline/data/sessions/*/*.messages.json` theo ngày địa phương và toàn bộ phiên còn lưu. Cột cache đọc và ghi hiển thị riêng theo số liệu Cline.

Chỉnh `quota.config.json` theo `modelInfo.provider` và `modelInfo.id`. Giá tính theo USD trên một triệu token. Dùng `cacheMiss`, `cacheHit`, `output` và `cacheWrite` nếu ghi cache có giá riêng. Đặt `inputIncludesCache` thành `true` nếu input đã bao gồm cache đọc và ghi. Bảng mẫu dùng [giá giờ cao điểm của DeepSeek trực tiếp](https://api-docs.deepseek.com/quick_start/pricing/). Để trống giá của model chưa xác minh. Nếu chỉ một phần lượt có giá, panel ghi rõ phần ước tính.

Số dư mặc định là `N/A`. Để đọc [số dư DeepSeek trực tiếp](https://api-docs.deepseek.com/api/get-user-balance/), đặt `deepSeekBalance` thành `true` và cấp biến môi trường `DEEPSEEK_API_KEY` cho tiến trình MCP. Nếu thiếu key hoặc API gặp lỗi, panel hiển thị `N/A`.

## Bridge và cấu hình global
Xem [hướng dẫn cài đặt và gỡ Worker Orchestrator](worker-orchestrator/README.md).

## Giấy phép
Quota Panel là phần mềm **Source-Available**, miễn phí cho cá nhân, học tập và mục đích phi thương mại theo [PolyForm Noncommercial 1.0.0](LICENSE); đây không phải “Open Source” theo OSI.
Nếu muốn sử dụng thương mại hoặc đóng gói lại thương mại, vui lòng liên hệ chủ dự án qua GitHub repository.
Phần mềm được cung cấp nguyên trạng (as-is); người dùng tự chịu trách nhiệm tuân thủ điều khoản dịch vụ (ToS) của từng nhà cung cấp AI.
