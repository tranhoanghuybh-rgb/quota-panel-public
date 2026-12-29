"""Shared prompt-wrapping, event parsing, redaction, and budget helpers for Windows bridges."""

import json
import os
import re

if __package__:
    from . import bridge_budget
else:
    import bridge_budget


TOKEN_SAVER_HEADER = (
    "[LEAN WORKER — TOKEN-SAVER DISCIPLINE]\n"
    "- Locate exact lines first (rg/grep -n); read only needed line ranges.\n"
    "- Filter command/test logs cleanly; batch edits and checks into minimal turns.\n"
    "- Keep final report compressed (<= 15 lines).\n---\n"
)
_HEADER_BYTES = TOKEN_SAVER_HEADER.encode("utf-8")
_SESSION_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
_ENGINE_TOOL_ENV = {
    "codex": "CODEX_TOOL_OUTPUT_TOKEN_LIMIT",
    "cline": "CLINE_TOOL_OUTPUT_TOKEN_LIMIT",
}
_CLINE_USAGE_FIELDS = (
    ("in_tok", "totalInputTokens"),
    ("cached_tok", "totalCacheReadTokens"),
    ("out_tok", "totalOutputTokens"),
    ("reason_tok", "reasoningTokenCount"),
)
_SECRET_NAME = (
    r"(?:authorization|cookie|set[-_ ]cookie|(?:openai[-_ ])?api[-_ ]key|"
    r"access[-_ ]token|refresh[-_ ]token|id[-_ ]token|client[-_ ]secret|"
    r"secret[-_ ]key|password|credentials?|token)"
)
_SECRET_KEY = re.compile(_SECRET_NAME, re.IGNORECASE)
_SECRET_PAIR = re.compile(
    rf"""(?i)(?<![\w-])({_SECRET_NAME}["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'[^']*'?|(?:(?:bearer|basic)\s+)?[^\s,;}}\]]+)"""
)
_TOKEN_RE = re.compile(
    r"(?i)\b(?:bearer\s+[^\s,\"']+|sk-[a-z0-9_-]{4,}|"
    r"gh[pousr]_[a-z0-9]{8,}|github_pat_[a-z0-9_]+|"
    r"eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)"
)
_ANSI_RE = re.compile(r"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\[[0-?]*[ -/]*[@-~])")
_COOKIE_RE = re.compile(r"(?im)(\b(?:cookie|set-cookie)\s*:\s*)[^\r\n]+")


def is_valid_session(value):
    """Return True if value is an explicit non-'last' bridge session identifier."""
    return isinstance(value, str) and bool(_SESSION_RE.fullmatch(value)) and value.casefold() != "last"


def wrap_prompt(prompt, raw=False):
    """Prepend the token-saver discipline header unless raw=True."""
    if raw:
        return prompt
    if isinstance(prompt, bytes):
        return _HEADER_BYTES + prompt
    return TOKEN_SAVER_HEADER + prompt


def resolve_engine_tool_limit(engine, explicit=None, env=None):
    """Resolve per-engine tool token cap and clamp via bridge_budget.clamp_tool_tokens."""
    environ = os.environ if env is None else env
    eng = str(engine or "").strip().lower()
    candidates = [explicit]
    engine_key = _ENGINE_TOOL_ENV.get(eng)
    if engine_key:
        candidates.append(environ.get(engine_key))
    candidates.extend((
        environ.get("BRIDGE_MAX_TOOL_TOKENS"),
        environ.get("MAX_TOOL_TOKENS"),
    ))
    for raw in candidates:
        if isinstance(raw, bool):
            continue
        if isinstance(raw, int) and raw > 0:
            return bridge_budget.clamp_tool_tokens(raw)
        if isinstance(raw, str):
            try:
                parsed = int(raw.strip())
            except ValueError:
                continue
            if parsed > 0:
                return bridge_budget.clamp_tool_tokens(parsed)
    return bridge_budget.DEFAULT_TOOL_TOKENS


def _merge_cline_usage(usage, event):
    nested = event.get("usage") if isinstance(event.get("usage"), dict) else None
    for field, key in _CLINE_USAGE_FIELDS:
        value = nested.get(key) if nested is not None and key in nested else event.get(key)
        if type(value) is int and value > usage[field]:
            usage[field] = value


def parse_cline_events(data):
    """Parse Cline JSONL events into (session, answer, err, has_iteration, usage)."""
    text = data.decode("utf-8", "replace") if isinstance(data, (bytes, bytearray)) else str(data)
    session_ids = set()
    has_iteration = False
    answer = None
    err = None
    usage = {"turns": 0, "in_tok": 0, "cached_tok": 0, "out_tok": 0, "reason_tok": 0}
    for line in text.splitlines():
        try:
            item = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(item, dict):
            continue
        kind = item.get("type")
        if kind in ("run_start", "run_result") and is_valid_session(item.get("sessionId")):
            session_ids.add(item["sessionId"])
        if kind == "agent_event":
            item = item.get("event")
            if not isinstance(item, dict) or item.get("parentAgentId") is not None:
                continue
            kind = item.get("type")
        if kind == "iteration_start":
            usage["turns"] += 1
            if "conversationId" not in item or is_valid_session(item.get("conversationId")):
                has_iteration = True
        elif kind == "usage":
            _merge_cline_usage(usage, item)
        elif kind == "run_result":
            if isinstance(item.get("usage"), dict):
                _merge_cline_usage(usage, item)
            if (item.get("error") or item.get("success") is False
                    or item.get("finishReason") not in (None, "completed")):
                err = item.get("error") or item.get("finishReason") or "RUN_FAILED"
            if isinstance(item.get("text"), str):
                answer = item["text"]
        elif kind == "error" and not item.get("recoverable"):
            err = item.get("message") or item.get("error") or "ERROR"
    if len(session_ids) > 1:
        session = None
        err = err or "MULTIPLE_SESSIONS"
    else:
        session = next(iter(session_ids), None)
    return session, answer, err, has_iteration, usage


def redact_value(value):
    """Recursively strip ANSI escapes and redact secrets from JSON-like values."""
    if isinstance(value, str):
        text = _COOKIE_RE.sub(r"\1[REDACTED]", _ANSI_RE.sub("", value))
        return _TOKEN_RE.sub("[REDACTED]", _SECRET_PAIR.sub(r"\1[REDACTED]", text))
    if isinstance(value, dict):
        return {
            redact_value(key): "[REDACTED]" if _SECRET_KEY.fullmatch(key) else redact_value(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [redact_value(item) for item in value]
    return value


def format_usage_line(engine, account, usage):
    """Format compact single-line telemetry for bridge stderr reporting."""
    return (
        f"[{engine}:{account} | turns={usage.get('turns', 0)} | in={usage.get('in_tok', 0)} "
        f"(cached={usage.get('cached_tok', 0)}) | out={usage.get('out_tok', 0)} "
        f"(reason={usage.get('reason_tok', 0)})]"
    )


def check_targets_budget(state_root, opts, targets):
    """Return (engine, account, exit_code) when any matching resume target exceeds budget."""
    for eng, acc in targets.items():
        card = f"codex{acc.removeprefix('acc')}" if eng == "codex" else acc
        if opts["engine"] not in ("auto", eng, card) or opts["account"] not in ("auto", acc):
            continue
        check = bridge_budget.check_run_budget(state_root, opts["cwd"], eng, opts["resume"])
        if not check.get("ok", True):
            return eng, acc, check.get("exit_code") or bridge_budget.EXIT_BUDGET_EXCEEDED
    return None
