#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Cách dùng: bash worker-orchestrator/uninstall.sh [--prefix DIR]'
}

prefix=$HOME
while (( $# )); do
  case $1 in
    --prefix)
      if [[ -z ${2:-} || $2 == --* ]]; then usage >&2; exit 2; fi
      prefix=$2
      shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

prefix=$(realpath -m -- "$prefix")
user_home=$(realpath -m -- "$HOME")
case "$prefix/" in
  "$user_home"/.local/state/agent-bridge/*|"$user_home"/.config/agent-bridge/*|"$user_home"/.codex*/*|"$user_home"/.cline*/*)
    echo "Prefix nằm trong vùng dữ liệu được bảo vệ." >&2
    exit 1 ;;
esac
receipt_root="$prefix/.local/share/agent-bridge/installed"
removed=0
skipped=0
shopt -s nullglob dotglob
for receipt in "$receipt_root"/.local/bin/* "$receipt_root"/.gemini/config/rules/*.md; do
  relative=${receipt#"$receipt_root/"}
  case $relative in
    .local/bin/worker-bridge|.local/bin/codex-bridge|.local/bin/cline-bridge|.local/bin/api-bridge|.local/bin/bridge_*.py|\
    .gemini/config/rules/worker-orchestrator.md) ;;
    *) continue ;;
  esac
  destination="$prefix/$relative"
  if [[ ! -f $receipt || -L $receipt || -L $destination ||
    $(realpath -ms -- "$receipt") != "$(realpath -m -- "$receipt")" ||
    $(realpath -ms -- "$destination") != "$(realpath -m -- "$destination")" ]]; then
    printf 'Bỏ qua đường dẫn %s\n' "$destination"
    skipped=$((skipped + 1))
    continue
  fi
  if [[ -e $destination ]]; then
    if [[ -f $destination ]]; then
      digest=$(sha256sum < "$destination")
      if [[ ${digest%% *} == "$(< "$receipt")" ]]; then
        rm -- "$destination" "$receipt"
        removed=$((removed + 1))
        continue
      fi
    fi
    printf 'Giữ lại tệp đã sửa %s\n' "$destination"
    skipped=$((skipped + 1))
  else
    rm -- "$receipt"
  fi
done
printf 'Đã gỡ %d, giữ lại %d.\n' "$removed" "$skipped"
