"""Rank live worker pools by capability, tier, and configured priority."""

from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Context:
    roots: object
    options: dict
    prompt: bytes
    pool: dict
    lease: object
    attempt: Path
    deadline: object


def _has_cap(row, cap):
    caps = row.get("caps", row.get("capabilities", ()))
    return caps.get(cap) is True if isinstance(caps, dict) else cap in caps


def _is_api(row):
    return (row.get("chat_only") is True or _has_cap(row, "chat_only")
            or any(row.get(key) in ("api", "openai-compatible")
                   for key in ("id", "pool", "engine")))


def _blocked(context):
    return any(context.get(key) or context.get("--" + key.replace("_", "-"))
               for key in ("file", "resume", "worktree", "repo", "repo_context", "in_repo"))


def _tier(row):
    return row.get("tier", 0)


def select_candidates(snapshot, role, required_caps=(), chat_only=False, allow_tier_drop=True):
    """Return ordered ready rows. Raise ValueError when a capability is missing."""
    allow_api = role == "fast" and chat_only and not _blocked(snapshot)
    eligible = [
        row for row in snapshot["rows"]
        if row.get("enabled", True) and not row.get("hidden")
        and (not _is_api(row) or (allow_api and not _blocked(row)))
    ]
    for cap in required_caps:
        eligible = [row for row in eligible if _has_cap(row, cap)]
        if not eligible:
            raise ValueError(f"NO_CAPABILITY {cap}")

    ready = [row for row in eligible if row.get("status") == "READY"
             and not row.get("cooldown_remaining_seconds", 0)]
    if role == "arch" and ready:
        strongest = max(map(_tier, eligible))
        top = [row for row in eligible if _tier(row) == strongest]
        if allow_tier_drop and all(
            row.get("status") in ("BUSY", "COOLDOWN") or row.get("cooldown_remaining_seconds", 0)
            for row in top
        ):
            strongest -= 1
        ready = [row for row in ready if _tier(row) == strongest]

    priority = {id: index for index, id in enumerate(snapshot.get("order", ()))}
    return sorted(ready, key=lambda row: priority.get(
        row["id"], priority.get(row.get("pool"), len(priority))))


def candidates(snapshot, capabilities, options):
    """Join live rows and configured models for the worker dispatcher."""
    live = {row["id"]: row for row in snapshot["rows"]}
    engine = options.get("engine", "auto")
    account = options.get("account", "auto")
    cwd = Path(options.get("cwd") or Path.cwd()).resolve()
    in_repo = any((parent / ".git").exists() for parent in (cwd, *cwd.parents))
    rows = []
    for entry in capabilities["entries"]:
        row = live.get(entry["id"])
        if row is None or entry.get("status") != "configured":
            continue
        if engine not in ("auto", entry["id"], entry["engine"], entry["pool"]):
            continue
        aliases = {alias for resource in row.get("resources", ()) for alias in resource["aliases"]}
        if account != "auto" and account not in aliases | {row.get("account"), row["id"]}:
            continue
        rows.append({**row, **entry, "status": row["status"]})
    required = options.get("requires") or ()
    if isinstance(required, str):
        required = tuple(cap.strip() for cap in required.split(",") if cap.strip())
    return select_candidates(
        {**snapshot, "rows": rows, "repo_context": in_repo or _blocked(options) or _blocked(snapshot)},
        options.get("role", "fast"), required, options.get("chat") is True or engine != "auto",
        options.get("allow_tier_drop", True),
    )


def retry(result):
    return result.get("safe_retry") is True and result.get("effects") == "none"
