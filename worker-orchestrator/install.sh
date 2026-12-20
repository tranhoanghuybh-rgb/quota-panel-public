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
prefix=$(realpath -m -- "$prefix")
user_home=$(realpath -m -- "$HOME")
case "$prefix/" in
  "$user_home"/.local/state/agent-bridge/*|"$user_home"/.config/agent-bridge/*|"$user_home"/.codex*/*|"$user_home"/.cline*/*)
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
  if [[ $(realpath -ms -- "$1") != "$(realpath -m -- "$1")" || -L $1 ]]; then
    echo "Đường dẫn đi qua liên kết tượng trưng: $1" >&2
    exit 1
  fi
}

ensure_private_dir() {
  check_path "$1"
  if [[ ! -d $1 ]]; then
    if (( dry_run )); then
      printf 'Sẽ tạo thư mục 0700 %s\n' "$1"
    else
      mkdir -p -m 700 -- "$1"
    fi
  fi
}

save_backup() {
  local relative=$1 backup_parent="$user_home/.agent-bridge-backups"
  if (( ! dry_run )); then
    if [[ -z $backup ]]; then
      check_path "$backup_parent"
      mkdir -p -m 700 -- "$backup_parent"
      backup=$(mktemp -d -- "$backup_parent/install-$(date +%Y%m%d-%H%M%S)-XXXXXX")
    fi
    mkdir -p -- "$(dirname -- "$backup/$relative")"
    cp -p -- "$prefix/$relative" "$backup/$relative"
  fi
  backed_up=$((backed_up + 1))
}

install_file() {
  local source=$1 relative=$2 mode=$3 destination="$prefix/$2" receipt="$receipt_root/$2" digest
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
      return
    fi
    if [[ $mode == 644 && $force == 0 ]]; then
      printf 'Bỏ qua tệp global đã sửa %s\n' "$destination"
      skipped=$((skipped + 1))
      return
    fi
    save_backup "$relative"
  fi
  if (( dry_run )); then
    printf 'Sẽ cài %s\n' "$destination"
  else
    mkdir -p -- "$(dirname -- "$destination")" "$(dirname -- "$receipt")"
    pending=$(mktemp -- "${destination%/*}/.bridge-install.XXXXXX")
    install -m "$mode" -- "$source" "$pending"
    mv -T -- "$pending" "$destination"
    pending=$(mktemp -- "${receipt%/*}/.bridge-install.XXXXXX")
    digest=$(sha256sum < "$source")
    printf '%s\n' "${digest%% *}" > "$pending"
    mv -T -- "$pending" "$receipt"
    pending=''
  fi
  installed=$((installed + 1))
}

retire_legacy_skill() {
  local legacy="$prefix/.gemini/config/skills/worker-orchestrator"
  local backup_parent="$prefix/.gemini/config/backups" retired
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
  mkdir -p -m 700 -- "$backup_parent"
  retired="$backup_parent/skills-worker-orchestrator-retired-$(date +%Y%m%d-%H%M%S-%N)"
  if ! mv -nT -- "$legacy" "$retired" || [[ -e $legacy || -L $legacy ]]; then
    echo "Không chuyển được skill cũ vào $retired." >&2
    return 1
  fi
  printf 'Đã chuyển skill cũ vào %s\n' "$retired"
}

ensure_private_dir "$prefix/.local/state/agent-bridge"
ensure_private_dir "$prefix/.config/agent-bridge"

for source in "$package"/bin/*; do
  install_file "$source" ".local/bin/${source##*/}" 755
done
if (( global )); then
  install_file "$package/rule/worker-orchestrator.md" ".gemini/config/rules/worker-orchestrator.md" 644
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

candidates = (
    sys.argv[1],
    os.environ.get("XDG_RUNTIME_DIR"),
    f"/run/user/{os.getuid()}",
    pwd.getpwuid(os.getuid()).pw_dir,
)
for candidate in filter(None, candidates):
    try:
        directory = Path(candidate).resolve(strict=True)
        for ancestor in (directory, *directory.parents):
            info = ancestor.stat()
            if info.st_uid not in {0, os.getuid()} or info.st_mode & 0o022:
                break
        else:
            print(tempfile.mkdtemp(prefix=".bridge-status-", dir=directory))
            break
    except OSError:
        continue
else:
    sys.exit("Không có thư mục an toàn để chạy worker-bridge --status.")
PY_STATUS
)
mkdir -p -- "$status_home/.local"
ln -s -- "$prefix/.local/bin" "$status_home/.local/bin"
echo 'Kiểm tra worker-bridge --status trong HOME tạm:'
if ! HOME=$status_home XDG_CONFIG_HOME=$status_home/.config XDG_STATE_HOME=$status_home/.local/state \
  "$prefix/.local/bin/worker-bridge" --status; then
  echo 'worker-bridge --status trả về lỗi.' >&2
  exit 1
fi

codex_found=0
if [[ -x ${CODEX_BIN_OVERRIDE:-} ]] || command -v codex >/dev/null 2>&1; then
  codex_found=1
else
  for candidate in "$prefix"/.antigravity/extensions/openai.chatgpt-*/bin/linux-x86_64/codex \
    "$prefix"/.vscode-oss/extensions/openai.chatgpt-*/bin/linux-x86_64/codex; do
    if [[ -x $candidate ]]; then codex_found=1; break; fi
  done
fi
if (( ! codex_found )); then
  echo 'Chưa tìm thấy Codex CLI. Cài Codex CLI rồi chạy codex-bridge --login accN với tài khoản bạn chọn.'
fi
if [[ ! -x $prefix/.local/bin/cline ]]; then
  echo "Chưa tìm thấy Cline CLI. Cài Cline sao cho lệnh có tại $prefix/.local/bin/cline."
fi
