#!/usr/bin/env bash
set -euo pipefail

package=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# Đồng bộ rule, skill và các bridge trong gói.
rules="$HOME/.gemini/config/rules"
rule="$rules/worker-orchestrator.md"
if [[ ! -e $rule && ! -L $rule ]]; then
  if [[ -f "$HOME/.config/agent-bridge/rule.disabled.md" && ! -L "$HOME/.config/agent-bridge/rule.disabled.md" ]]; then
    rule="$HOME/.config/agent-bridge/rule.disabled.md"
  else
    rule="$rules/rule.disabled.md"
  fi
fi
bins=(
  anthropic_adapter.py
  api-bridge
  bridge_budget.py
  bridge_platform.py
  bridge_pools.py
  bridge_slots.py
  bridge_state.py
  claude-bridge
  cline-bridge
  cline_profiles.py
  codex-bridge
  gemini-bridge
  native_profiles.py
  orch
  repo-map
  repo_map.mjs
  worker-bridge
)
if [[ ! -f $rule || -L $rule ]]; then
  printf 'Thiếu tệp nguồn thường: %s\n' "$rule" >&2
  exit 1
fi
for name in "${bins[@]}"; do
  source="$HOME/.local/bin/$name"
  if [[ ! -f $source || -L $source ]]; then
    printf 'Thiếu tệp nguồn thường: %s\n' "$source" >&2
    exit 1
  fi
done
skill="$HOME/.gemini/config/skills/worker-orchestrator-playbook/SKILL.md"
if [[ -L $skill || ( -e $skill && ! -f $skill ) ]]; then
  printf 'Tệp skill nguồn phải là tệp thường: %s\n' "$skill" >&2
  exit 1
fi
mkdir -p -- "$package/rule" "$package/bin"
install -m 644 -- "$rule" "$package/rule/worker-orchestrator.md"
for name in "${bins[@]}"; do
  install -m 755 -- "$HOME/.local/bin/$name" "$package/bin/$name"
done
if [[ -f $skill ]]; then
  mkdir -p -- "$package/skill/worker-orchestrator-playbook"
  install -m 644 -- "$skill" "$package/skill/worker-orchestrator-playbook/SKILL.md"
fi
