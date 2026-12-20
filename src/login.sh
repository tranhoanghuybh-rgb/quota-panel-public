#!/usr/bin/env bash
set -u

state_dir="$HOME/.local/state/agent-bridge"
if mkdir -p -- "$state_dir" && { exec 9>"$state_dir/quota-panel-login.lock"; } && flock -n 9; then
  printf '%s\n' 'Mở URL đăng nhập bên dưới trong profile hoặc cửa sổ riêng của tài khoản cần thêm.'
  BROWSER=/usr/bin/true "$HOME/.local/bin/codex-bridge" --add-account
  result=$?
  flock -u 9
  printf '\nMã thoát của Codex Bridge: %s\n' "$result"
else
  printf '%s\n' 'Đang có phiên thêm tài khoản khác hoặc không mở được khóa đăng nhập.'
fi
read -r -p 'Nhấn Enter để đóng cửa sổ. ' _
