#!/usr/bin/env python3
"""Context-window resume budget guard and tool-token clamping for POSIX bridges."""
from __future__ import annotations

from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True

EXIT_BUDGET_EXCEEDED = 78
DEFAULT_CODEX_MAX_CONTEXT = 150_000
DEFAULT_CLINE_MAX_CONTEXT = 95_000
DEFAULT_TOOL_TOKENS = 2500
_TOKEN_KEYS = ("in_tok", "cached_tok", "out_tok")
_USAGE = (
    "Usage: bridge_budget.py check-resume <engine> <cwd> <session_id> [max_tokens]"
    " | clamp-tool-tokens [--engine codex|cline] [value]"
)

def _parse_pos_int(value) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return None
    with suppress(ValueError):
        parsed = value if isinstance(value, int) else int(value.strip())
        return parsed if parsed > 0 else None
    return None

def resolve_max_context(engine: str, override=None, env=None) -> int:
    if (parsed := _parse_pos_int(override)) is not None:
        return parsed
    environ = os.environ if env is None else env
    eng = str(engine or "").strip().lower()
    key = re.sub(r"[^A-Z0-9]+", "_", eng.upper()).strip("_")
    if key and (env_val := _parse_pos_int(environ.get(f"{key}_MAX_CONTEXT_TOKENS"))) is not None:
        return env_val
    return DEFAULT_CLINE_MAX_CONTEXT if eng == "cline" else DEFAULT_CODEX_MAX_CONTEXT

def resolve_tool_token_limit(requested=None, env=None, engine=None) -> int:
    environ = os.environ if env is None else env
    eng_key = re.sub(r"[^A-Z0-9]+", "_", str(engine or "").strip().upper()).strip("_")
    candidates = [requested]
    if eng_key:
        candidates.append(environ.get(f"{eng_key}_TOOL_OUTPUT_TOKEN_LIMIT"))
    candidates.extend((environ.get("BRIDGE_MAX_TOOL_TOKENS"), environ.get("MAX_TOOL_TOKENS")))
    for raw in candidates:
        if (parsed := _parse_pos_int(raw)) is not None:
            return max(200, min(100_000, parsed))
    return DEFAULT_TOOL_TOKENS

def check_resume_budget(engine: str, tokens: int, max_tokens: int | None = None, env=None) -> dict:
    limit = resolve_max_context(engine, override=max_tokens, env=env)
    norm = tokens if isinstance(tokens, int) and not isinstance(tokens, bool) and tokens >= 0 else 0
    if norm < limit:
        return {"ok": True, "exit_code": 0, "tokens": norm, "limit": limit, "reason": None}
    eng = str(engine or "").strip().lower() or "codex"
    reason = f"{eng} context budget exceeded ({norm} >= {limit} tokens); start a fresh session without --resume."
    return {"ok": False, "exit_code": EXIT_BUDGET_EXCEEDED, "tokens": norm, "limit": limit, "reason": reason}

def _is_dir(path: Path) -> bool:
    with suppress(OSError):
        return path.is_dir()
    return False

def _iter_dirs(parent: Path) -> list[Path]:
    with suppress(OSError):
        return [entry for entry in parent.iterdir() if _is_dir(entry)]
    return []

def _read_json(path: Path) -> dict | None:
    with suppress(OSError, UnicodeError, ValueError):
        return data if isinstance(data := json.loads(path.read_bytes()), dict) else None
    return None

def _engine_matches(eng: str, *records) -> bool:
    for rec in records:
        val = rec.get("engine") if isinstance(rec, dict) else None
        if eng and isinstance(val, str) and val.strip() and val.strip().lower() != eng:
            return False
    return True

def _usage_tokens(path: Path) -> int:
    data = _read_json(path) or {}
    return sum(v for k in _TOKEN_KEYS if isinstance(v := data.get(k), int) and not isinstance(v, bool) and v > 0)

def _binding_run(project_dir: Path, session_id: str) -> tuple[str | None, str] | None:
    digest = hashlib.sha256(os.fsencode(session_id)).hexdigest()
    data = _read_json(project_dir / "sessions" / digest / "session.json")
    if not data:
        return None
    sid = data.get("id") if data.get("id") is not None else data.get("session_id")
    if sid is not None and sid != session_id:
        return None
    run_name = data.get("run")
    return (data.get("engine"), run_name) if isinstance(run_name, str) else None

def _matching_runs(project_dir: Path, eng: str, session_id: str) -> list[Path]:
    matched: dict[str, Path] = {}
    for run_dir in _iter_dirs(project_dir / "runs"):
        sess = _read_json(run_dir / "session.json")
        if sess and session_id in (sess.get("id"), sess.get("session_id")) and _engine_matches(eng, sess, _read_json(run_dir / "result.json")):
            matched[run_dir.name] = run_dir
    bound = _binding_run(project_dir, session_id)
    if bound and bound[1] not in ("", ".", "..") and "/" not in bound[1] and "\\" not in bound[1]:
        run_dir = project_dir / "runs" / bound[1]
        if _is_dir(run_dir) and _engine_matches(eng, {"engine": bound[0]}, _read_json(run_dir / "result.json")):
            matched[run_dir.name] = run_dir
    return list(matched.values())

def session_context_tokens(state_root, cwd, engine, session_id) -> int:
    if not state_root or not cwd or not isinstance(session_id, str) or not session_id.strip():
        return 0
    if not isinstance(state_root, (str, os.PathLike)):
        return 0
    with suppress(OSError, TypeError, ValueError):
        proj_hash = hashlib.sha256(os.fsencode(os.path.realpath(os.fspath(cwd)))).hexdigest()
        root = Path(state_root)
        project_dir = next((c for c in (root / "projects" / proj_hash, root / proj_hash) if _is_dir(c)), None)
        if project_dir is None:
            return 0
        best = 0
        for run_dir in _matching_runs(project_dir, str(engine or "").strip().lower(), session_id):
            best = max((best, _usage_tokens(run_dir / "usage.json"),
                        *(_usage_tokens(a / "usage.json") for a in _iter_dirs(run_dir / "attempts"))))
        return best
    return 0

def check_run_budget(state_root, cwd, engine, session_id, max_tokens=None, env=None) -> dict:
    tokens = session_context_tokens(state_root, cwd, engine, session_id)
    return check_resume_budget(engine, tokens, max_tokens=max_tokens, env=env)

def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) in (4, 5) and args[0] == "check-resume":
        env_state = os.environ.get("BRIDGE_STATE_DIR")
        state_root = Path(env_state) if env_state else Path.home() / ".local" / "state" / "agent-bridge"
        max_tok = args[4] if len(args) == 5 else None
        res = check_run_budget(state_root, args[2], args[1], args[3], max_tokens=max_tok)
        if not res["ok"]:
            print(f"[bridge-budget] {res['reason']}", file=sys.stderr)
        return res["exit_code"]
    if args and args[0] == "clamp-tool-tokens":
        rest = args[1:]
        engine = None
        if len(rest) >= 2 and rest[0] == "--engine":
            engine = rest[1].strip().lower()
            if engine not in ("codex", "cline"):
                print(_USAGE, file=sys.stderr)
                return 2
            rest = rest[2:]
        if len(rest) == 1 or (engine is not None and len(rest) == 0):
            print(resolve_tool_token_limit(rest[0] if rest else None, engine=engine))
            return 0
    print(_USAGE, file=sys.stderr)
    return 2

if __name__ == "__main__":
    raise SystemExit(main())
