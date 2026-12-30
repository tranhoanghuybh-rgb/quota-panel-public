#!/usr/bin/env bash
set -u

state_dir="$HOME/.local/state/agent-bridge"
lock="$state_dir/quota-panel-login.lock"
lock_dir="$lock.d"
lock_mode=
recover_owned=0

cleanup() {
  if [ "${recover_owned:-0}" = 1 ]; then
    rmdir -- "$lock_dir.recover" 2>/dev/null || :
    recover_owned=0
  fi
  if [ "${lock_mode:-}" = dir ]; then
    rm -f -- "$lock_dir/pid"
    rmdir -- "$lock_dir" 2>/dev/null || :
    lock_mode=
  fi
  return 0
}

trap cleanup EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

is_old() {
  command -v find >/dev/null 2>&1 && [ -n "$(find "$1" -maxdepth 0 -mmin +1 2>/dev/null || :)" ]
}

recover_dir() {
  if ! mkdir -- "$lock_dir.recover" 2>/dev/null; then
    if is_old "$lock_dir.recover" && rmdir -- "$lock_dir.recover" 2>/dev/null; then
      mkdir -- "$lock_dir.recover" 2>/dev/null || return 1
    else
      return 1
    fi
  fi
  recover_owned=1
  local p
  p=$(cat -- "$lock_dir/pid" 2>/dev/null || :)
  case "$p" in
    ''|*[!0-9]*)
      if is_old "$lock_dir"; then
        rm -f -- "$lock_dir/pid"
        rmdir -- "$lock_dir" 2>/dev/null || :
      fi
      ;;
    *)
      if ! kill -0 "$p" 2>/dev/null; then
        rm -f -- "$lock_dir/pid"
        rmdir -- "$lock_dir" 2>/dev/null || :
      fi
      ;;
  esac
  rmdir -- "$lock_dir.recover" 2>/dev/null || :
  recover_owned=0
}

acquire_lock() {
  mkdir -p -- "$state_dir" || return 1
  if command -v flock >/dev/null 2>&1; then
    { exec 9>"$lock"; } && flock -n 9 && lock_mode=flock
    return $?
  fi
  if ! mkdir -- "$lock_dir" 2>/dev/null; then
    recover_dir && mkdir -- "$lock_dir" 2>/dev/null || return 1
  fi
  lock_mode=dir
  if ! printf '%s\n' "$$" > "$lock_dir/pid"; then
    cleanup
    return 1
  fi
}

if acquire_lock; then
  printf '%s\n' 'Mở URL đăng nhập bên dưới trong profile hoặc cửa sổ riêng của tài khoản cần thêm.'
  BROWSER=/usr/bin/true "$HOME/.local/bin/codex-bridge" --add-account
  result=$?
  if [ "$lock_mode" = flock ]; then
    flock -u 9
  else
    cleanup
  fi
  printf '\nMã thoát của Codex Bridge: %s\n' "$result"
else
  printf '%s\n' 'Đang có phiên thêm tài khoản khác hoặc không mở được khóa đăng nhập.'
fi
read -r -p 'Nhấn Enter để đóng cửa sổ. ' _
