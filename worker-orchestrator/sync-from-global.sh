#!/usr/bin/env bash
set -euo pipefail

package=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# Đồng bộ rule và các bridge trong gói.
rules="$HOME/.gemini/config/rules"
rule="$rules/worker-orchestrator.md"
if [[ ! -e $rule && ! -L $rule ]]; then
  rule="$rules/rule.disabled.md"
fi
bins=(api-bridge bridge_pools.py bridge_slots.py bridge_state.py cline-bridge codex-bridge worker-bridge)
for source in "$rule" "${bins[@]/#/$HOME/.local/bin/}"; do
  if [[ ! -f $source || -L $source ]]; then
    printf 'Thiếu tệp nguồn thường: %s\n' "$source" >&2
    exit 1
  fi
done
install -m 644 -- "$rule" "$package/rule/worker-orchestrator.md"
for name in "${bins[@]}"; do
  install -m 755 -- "$HOME/.local/bin/$name" "$package/bin/$name"
done
