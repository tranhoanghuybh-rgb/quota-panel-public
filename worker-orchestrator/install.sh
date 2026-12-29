#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Cách dùng: bash worker-orchestrator/install.sh [--dry-run] [--prefix DIR] [--no-global] [--force]'
}

prefix=$HOME
dry_run=0
global=1
force=0
while (( $# )); do
  case $1 in
    --dry-run) dry_run=1 ;;
    --prefix)
      if [[ -z ${2:-} || $2 == --* ]]; then usage >&2; exit 2; fi
      prefix=$2
      shift ;;
    --no-global) global=0 ;;
    --force) force=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

add_path() {
  if [[ -n ${1:-} && -d $1 && :${PATH:-}: != *":$1:"* ]]; then
    PATH="${PATH:+${PATH}:}$1"
  fi
}
for _p in /opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin \
  "${HOME:+$HOME/.local/bin}" "${HOME:+$HOME/.volta/bin}" "${HOME:+$HOME/.fnm/current/bin}"; do
  add_path "$_p"
done
if [[ -n ${HOME:-} ]]; then
  _nvm_bin=$(
    for _cand in "$HOME"/.nvm/versions/node/*/bin; do
      [[ -d $_cand ]] || continue
      _v="${_cand%/bin}"
      _v="${_v##*/}"
      _v="${_v#v}"
      _rel=1
      if [[ $_v == *-* ]]; then _rel=0; fi
      IFS='.' read -r _maj _min _pat _ <<< "${_v%%-*}"
      [[ "${_maj:-}" =~ ^[0-9]+$ && "${_min:-0}" =~ ^[0-9]+$ && "${_pat:-0}" =~ ^[0-9]+$ ]] || continue
      _maj="${_maj#"${_maj%%[!0]*}"}"
      _min="${_min#"${_min%%[!0]*}"}"
      _pat="${_pat#"${_pat%%[!0]*}"}"
      (( ${#_maj} <= 6 && ${#_min} <= 6 && ${#_pat} <= 6 )) || continue
      printf '%06d.%06d.%06d.%d\t%s\n' "${_maj:-0}" "${_min:-0}" "${_pat:-0}" "$_rel" "$_cand"
    done | LC_ALL=C sort | tail -n 1 | cut -f2- || true
  )
  add_path "$_nvm_bin"
fi
export PATH

for tool in bash python3 node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Thiếu $tool." >&2
    exit 1
  fi
done
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo 'Cần Node.js 22 trở lên.' >&2
  exit 1
fi

package=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
platform_helper="$package/bin/bridge_platform.py"
prefix=$(python3 -B "$platform_helper" realpath-m "$prefix")
user_home=$(python3 -B "$platform_helper" realpath-m "$HOME")
case "$prefix/" in
  "$user_home"/.local/state/agent-bridge/*|"$user_home"/.config/agent-bridge/*|"$user_home"/.codex*/*|"$user_home"/.cline*/*|"$user_home"/.claude*/*)
    echo "Prefix nằm trong vùng dữ liệu được bảo vệ." >&2
    exit 1 ;;
esac
receipt_root="$prefix/.local/share/agent-bridge/installed"
backup=''
pending=''
status_home=''
installed=0
skipped=0
backed_up=0
trap 'if [[ -n $pending ]]; then rm -f -- "$pending"; fi
      if [[ -n $status_home ]]; then rm -rf -- "$status_home"; fi' EXIT

check_path() {
  if ! python3 -B "$platform_helper" check-path "$1"; then
    echo "Đường dẫn đi qua liên kết tượng trưng: $1" >&2
    exit 1
  fi
}

sha256_file() {
  python3 -B "$platform_helper" sha256 "$1"
}

write_receipt() {
  local source=$1 receipt=$2
  (umask 077 && mkdir -p -- "$(dirname -- "$receipt")")
  pending=$(mktemp -- "${receipt%/*}/.bridge-install.XXXXXX")
  printf '%s\n' "$(sha256_file "$source")" > "$pending"
  python3 -B "$platform_helper" move-replace "$pending" "$receipt"
  pending=''
}

is_unmodified_managed() {
  [[ -f $2 ]] && [[ $(sha256_file "$1") == "$(< "$2")" ]]
}

ensure_private_dir() {
  check_path "$1"
  if [[ ! -d $1 ]]; then
    if (( dry_run )); then
      printf 'Sẽ tạo thư mục 0700 %s\n' "$1"
    else
      (umask 077 && mkdir -p -m 700 -- "$1")
    fi
  fi
}

save_backup() {
  local relative=$1 backup_parent="$user_home/.agent-bridge-backups"
  if (( ! dry_run )); then
    if [[ -z $backup ]]; then
      check_path "$backup_parent"
      (umask 077 && mkdir -p -m 700 -- "$backup_parent")
      backup=$(mktemp -d -- "$backup_parent/install-$(date +%Y%m%d-%H%M%S)-XXXXXX")
    fi
    (umask 077 && mkdir -p -- "$(dirname -- "$backup/$relative")")
    cp -p -- "$prefix/$relative" "$backup/$relative"
  fi
  backed_up=$((backed_up + 1))
}

install_file() {
  local source=$1 relative=$2 mode=$3 destination="$prefix/$2" receipt="$receipt_root/$2"
  check_path "$destination"
  check_path "$receipt"
  if [[ -e $destination ]]; then
    if [[ ! -f $destination ]]; then
      echo "Đích phải là tệp thường: $destination" >&2
      exit 1
    fi
    if cmp -s -- "$source" "$destination"; then
      if [[ $mode == 755 && ! -x $destination ]]; then
        if (( dry_run )); then
          printf 'Sẽ cấp quyền thực thi %s\n' "$destination"
        else
          chmod +x -- "$destination"
        fi
        installed=$((installed + 1))
      else
        skipped=$((skipped + 1))
      fi
      if (( ! dry_run )) && declare -F write_receipt >/dev/null && [[ -f $receipt ]] && ! is_unmodified_managed "$source" "$receipt"; then write_receipt "$source" "$receipt"; fi
      if (( ! dry_run )) && [[ ! -f $receipt ]]; then write_receipt "$source" "$receipt"; fi
      return
    fi
    if [[ $mode == 644 && $force == 0 ]] && ! is_unmodified_managed "$destination" "$receipt"; then
      printf 'Bỏ qua tệp global đã sửa %s\n' "$destination"
      skipped=$((skipped + 1))
      return
    fi
    save_backup "$relative"
  fi
  if (( dry_run )); then
    printf 'Sẽ cài %s\n' "$destination"
  else
    (umask 077 && mkdir -p -- "$(dirname -- "$destination")")
    pending=$(mktemp -- "${destination%/*}/.bridge-install.XXXXXX")
    install -m "$mode" -- "$source" "$pending"
    python3 -B "$platform_helper" move-replace "$pending" "$destination"
    write_receipt "$source" "$receipt"
    pending=''
  fi
  installed=$((installed + 1))
}

retire_legacy_skill() {
  local legacy="$prefix/.gemini/config/skills/worker-orchestrator" backup_parent="$prefix/.gemini/config/backups" retired
  if [[ ! -e $legacy && ! -L $legacy ]]; then return 0; fi
  check_path "$legacy"
  check_path "$backup_parent"
  if [[ ! -d $legacy ]]; then
    echo "Skill cũ phải là thư mục: $legacy" >&2
    return 1
  fi
  if (( dry_run )); then
    printf 'Sẽ chuyển %s vào %s/skills-worker-orchestrator-retired-<thời gian>\n' "$legacy" "$backup_parent"
    return 0
  fi
  (umask 077 && mkdir -p -m 700 -- "$backup_parent")
  retired="$backup_parent/skills-worker-orchestrator-retired-$(python3 -B "$platform_helper" stamp-ns)"
  if ! python3 -B "$platform_helper" move-noreplace "$legacy" "$retired" || [[ -e $legacy || -L $legacy ]]; then
    echo "Không chuyển được skill cũ vào $retired." >&2
    return 1
  fi
  printf 'Đã chuyển skill cũ vào %s\n' "$retired"
}

ensure_private_dir "$prefix/.local/state/agent-bridge"
ensure_private_dir "$prefix/.config/agent-bridge"

for source in "$package"/bin/*; do
  [[ -f $source ]] || continue
  install_file "$source" ".local/bin/${source##*/}" 755
done
if (( global )); then
  install_file "$package/rule/worker-orchestrator.md" ".gemini/config/rules/worker-orchestrator.md" 644
  install_file "$package/skill/worker-orchestrator-playbook/SKILL.md" ".gemini/config/skills/worker-orchestrator-playbook/SKILL.md" 644
  retire_legacy_skill
fi

if (( dry_run )); then
  printf 'Dự kiến cài %d, bỏ qua %d, sao lưu %d.\n' "$installed" "$skipped" "$backed_up"
  exit 0
fi
printf 'Đã cài %d, bỏ qua %d, sao lưu %d.\n' "$installed" "$skipped" "$backed_up"
if [[ -n $backup ]]; then printf 'Bản sao lưu: %s\n' "$backup"; fi
if (( installed == 0 )); then echo 'Không đổi gì.'; fi

# --status creates runtime directories and takes the scheduler lock.
status_home=$(python3 - "$prefix" <<'PY_STATUS'
import os
from pathlib import Path
import pwd
import sys
import tempfile

for candidate in filter(None, (sys.argv[1], os.environ.get("XDG_RUNTIME_DIR"), f"/run/user/{os.getuid()}", pwd.getpwuid(os.getuid()).pw_dir)):
    try:
        directory = Path(candidate).resolve(strict=True)
        if all((st := a.stat()).st_uid in {0, os.getuid()} and not (st.st_mode & 0o022)
               for a in (directory, *directory.parents)):
            print(tempfile.mkdtemp(prefix=".bridge-status-", dir=directory))
            break
    except OSError:
        continue
else:
    sys.exit("Không có thư mục an toàn để chạy worker-bridge --status.")
PY_STATUS
)
(umask 077 && mkdir -p -- "$status_home/.local")
ln -s -- "$prefix/.local/bin" "$status_home/.local/bin"
echo 'Kiểm tra worker-bridge --status trong HOME tạm:'
if ! HOME=$status_home XDG_CONFIG_HOME=$status_home/.config XDG_STATE_HOME=$status_home/.local/state \
  "$prefix/.local/bin/worker-bridge" --status; then
  echo 'worker-bridge --status trả về lỗi.' >&2
  exit 1
fi
if ! python3 -B "$platform_helper" find-codex "$prefix" >/dev/null 2>&1; then
  echo 'Chưa tìm thấy Codex CLI. Cài Codex CLI rồi chạy codex-bridge --login accN với tài khoản bạn chọn.'
fi
if ! python3 -B "$platform_helper" find-cline "$prefix" >/dev/null 2>&1; then
  echo "Chưa tìm thấy Cline CLI. Cài Cline sao cho lệnh có tại $prefix/.local/bin/cline."
fi
