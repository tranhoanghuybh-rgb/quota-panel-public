#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Cách dùng: bash worker-orchestrator/install.sh [--dry-run] [--prefix DIR] [--no-global] [--force]'
}

prefix=$HOME
dry_run=0
force=0
while (( $# )); do
  case $1 in
    --dry-run) dry_run=1 ;;
    --prefix)
      if [[ -z ${2:-} || $2 == --* ]]; then usage >&2; exit 2; fi
      prefix=$2
      shift ;;
    --no-global) ;;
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
  "$user_home"/.local/state/agent-bridge/*|"$user_home"/.config/agent-bridge/*|"$user_home"/.codex*/*|"$user_home"/.cline*/*)
    echo "Prefix nằm trong vùng dữ liệu được bảo vệ." >&2
    exit 1 ;;
esac
backup=''
pending=''
installed=0
skipped=0
backed_up=0
trap 'if [[ -n $pending ]]; then rm -f -- "$pending"; fi' EXIT

check_path() {
  if ! python3 -B "$platform_helper" check-path "$1"; then
    echo "Đường dẫn đi qua liên kết tượng trưng: $1" >&2
    exit 1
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
  local source=$1 relative=$2 mode=$3 destination="$prefix/$2"
  check_path "$destination"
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
    (umask 077 && mkdir -p -- "$(dirname -- "$destination")")
    pending=$(mktemp -- "${destination%/*}/.bridge-install.XXXXXX")
    install -m "$mode" -- "$source" "$pending"
    python3 -B "$platform_helper" move-replace "$pending" "$destination"
    pending=''
  fi
  installed=$((installed + 1))
}

for source in "$package"/bin/*; do
  [[ -f $source ]] || continue
  install_file "$source" ".local/bin/${source##*/}" 755
done

if (( dry_run )); then
  printf 'Dự kiến cài %d, bỏ qua %d, sao lưu %d.\n' "$installed" "$skipped" "$backed_up"
  exit 0
fi
printf 'Đã cài %d, bỏ qua %d, sao lưu %d.\n' "$installed" "$skipped" "$backed_up"
if [[ -n $backup ]]; then printf 'Bản sao lưu: %s\n' "$backup"; fi
if (( installed == 0 )); then echo 'Không đổi gì.'; fi
