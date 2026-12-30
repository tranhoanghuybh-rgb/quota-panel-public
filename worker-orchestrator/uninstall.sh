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

package=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
platform_helper="$package/bin/bridge_platform.py"
py_op() {
  if [[ -f $platform_helper ]]; then
    python3 -B "$platform_helper" "$@"
    return
  fi
  python3 -B - "$@" <<'PY'
import hashlib
import os
from pathlib import Path
import sys

_DARWIN_SIP = {"/var": "/private/var", "/tmp": "/private/tmp", "/etc": "/private/etc"}

def check_path(raw):
    if not raw or "\x00" in raw:
        return False
    try:
        segs = raw.split("/") if os.path.isabs(raw) else os.getcwd().split("/") + raw.split("/")
        cur = "/"
        for seg in segs:
            if not seg or seg == ".":
                continue
            if seg == "..":
                cur = os.path.dirname(cur)
                continue
            cur = f"/{seg}" if cur == "/" else f"{cur}/{seg}"
            if os.path.islink(cur):
                expected = _DARWIN_SIP.get(cur) if sys.platform == "darwin" else None
                if (expected and os.readlink(cur) in (expected.lstrip("/"), expected)
                        and os.path.realpath(cur) == expected):
                    cur = expected
                else:
                    return False
        return not os.path.islink(cur) and os.path.realpath(cur) == cur
    except OSError:
        return False

op, target = sys.argv[1], sys.argv[2]
if op == "realpath-m":
    print(os.path.realpath(target))
elif op == "check-path":
    sys.exit(0 if check_path(target) else 1)
elif op == "sha256":
    print(hashlib.sha256(Path(target).read_bytes()).hexdigest())
PY
}

prefix=$(py_op realpath-m "$prefix")
user_home=$(py_op realpath-m "$HOME")
case "$prefix/" in
  "$user_home"/.local/state/agent-bridge/*|"$user_home"/.config/agent-bridge/*|"$user_home"/.codex*/*|"$user_home"/.cline*/*)
    echo "Prefix nằm trong vùng dữ liệu được bảo vệ." >&2
    exit 1 ;;
esac
receipt_root="$prefix/.local/share/agent-bridge/installed"
removed=0
skipped=0

shopt -s nullglob dotglob
for receipt in "$receipt_root"/.local/bin/* \
  "$receipt_root"/.gemini/config/rules/*.md \
  "$receipt_root"/.gemini/config/skills/worker-orchestrator-playbook/*.md; do
  relative=${receipt#"$receipt_root/"}
  case $relative in
    .local/bin/worker-bridge|.local/bin/codex-bridge|.local/bin/cline-bridge|.local/bin/api-bridge|\
    .local/bin/claude-bridge|.local/bin/gemini-bridge|.local/bin/native_profiles.py|\
    .local/bin/anthropic_adapter.py|.local/bin/cline_profiles.py|\
    .local/bin/repo-map|.local/bin/repo_map.mjs|.local/bin/orch|\
    .local/bin/bridge_budget.py|.local/bin/bridge_platform.py|.local/bin/bridge_*.py|\
    .gemini/config/rules/worker-orchestrator.md|\
    .gemini/config/skills/worker-orchestrator-playbook/SKILL.md) ;;
    *) continue ;;
  esac
  destination="$prefix/$relative"
  if [[ ! -f $receipt || -L $receipt || -L $destination ]] \
    || ! py_op check-path "$receipt" || ! py_op check-path "$destination"; then
    printf 'Bỏ qua đường dẫn %s\n' "$destination"
    skipped=$((skipped + 1))
    continue
  fi
  if [[ -e $destination ]]; then
    if [[ -f $destination ]] && [[ $(py_op sha256 "$destination") == "$(< "$receipt")" ]]; then
      rm -- "$destination" "$receipt"
      removed=$((removed + 1))
      continue
    fi
    printf 'Giữ lại tệp đã sửa %s\n' "$destination"
    skipped=$((skipped + 1))
  else
    rm -- "$receipt"
  fi
done
printf 'Đã gỡ %d, giữ lại %d.\n' "$removed" "$skipped"
