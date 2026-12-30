"""Isolated Cloud API profiles and worker-row preparation for Windows Cline."""
from __future__ import annotations

from contextlib import nullcontext, suppress
from importlib import import_module
import json
import os
from pathlib import Path
import re
from time import monotonic
from urllib.parse import urlsplit

def _mod(name: str):
    return import_module(f".{name}", __package__) if __package__ else import_module(name)

bridge_pools, credentials, discovery, paths, winfs = map(_mod, ("bridge_pools", "credentials", "discovery", "paths", "winfs"))
_SLUG_RE = re.compile(r"[a-z][a-z0-9-]{0,47}")
_RESERVED_RE = re.compile(r"auto|cline(?:[0-9]+|-.*)?|codex(?:(?:-acc)?[0-9]+)?")
_API_KEY_RE = re.compile(r"[\x21-\x7e]{1,4096}")
_CHAT_FLAGS = frozenset({"engine", "account", "role", "cwd", "timeout", "chat", "requires", "raw", "json"})
_CLOUD_CAPS = {"file_read": True, "file_edit": True, "shell": True, "view_image": False, "gen_image": False, "chat_only": False}
_QUOTA_429_RE = re.compile(r"rate[_ ]limit|overloaded|credit|quota", re.IGNORECASE)
_QUOTA_TEXT_RE = re.compile(r"\b429\b.*(?:rate[_ ]limit|insufficient_quota|quota|credit|overloaded)|\b529\b.*overloaded|rate_limit_error|overloaded_error|insufficient_quota|rate_limit_exceeded", re.I)
NON_QUOTA_RCS = frozenset({None, 0, 78, 124, 125, 126, 127, 130, 137, 143})
_SAFE_QUOTA_EVENTS = frozenset({"run_start", "error", "turn.failed", "run_result"})

class ProfileUnavailableError(ValueError):
    pass

def is_cloud_profile(profile_id) -> bool:
    return isinstance(profile_id, str) and _SLUG_RE.fullmatch(profile_id) is not None and _RESERVED_RE.fullmatch(profile_id) is None

def _mode_state(provider: str, field: str, model: str, **extra) -> dict:
    cap = field[0].upper() + field[1:]
    return {"apiProvider": provider, "actModeApiProvider": provider, "planModeApiProvider": provider, field: model, f"actMode{cap}": model, f"planMode{cap}": model, "welcomeViewCompleted": True, **extra}

def _provider_config(pool: dict, api_key: str) -> tuple[str, dict, dict]:
    raw = (pool.get("base_url") or "").strip()
    parsed = urlsplit(raw)
    prov = (pool.get("provider") or "").strip().lower()
    host = (parsed.hostname or "").lower()
    path = parsed.path.rstrip("/")
    base = f"{parsed.scheme}://{parsed.netloc}" if parsed.scheme and parsed.netloc else ""
    if prov == "anthropic" or host == "api.anthropic.com" or path.endswith("/messages"):
        url = base + re.sub(r"(?:/+v1)?/+messages$|/+v1$", "", path).rstrip("/") if base else raw.rstrip("/")
        return "anthropic", _mode_state("anthropic", "apiModelId", pool["model"], anthropicBaseUrl=url), {"apiKey": api_key}
    if host == "openrouter.ai" or (prov == "openrouter" and not host):
        return "openrouter", _mode_state("openrouter", "openRouterModelId", pool["model"]), {"openRouterApiKey": api_key}
    tail = path if base else raw.rstrip("/")
    url = base + re.sub(r"/+chat/+completions$", "", tail).rstrip("/")
    return "openai", _mode_state("openai", "openAiModelId", pool["model"], openAiBaseUrl=url), {"openAiApiKey": api_key}

def _check_ancestors(path: Path) -> None:
    if not path.is_absolute() or ".." in path.parts or any(winfs.is_reparse_point(p) for p in (*reversed(path.parents), path)):
        raise ProfileUnavailableError("Unsafe or invalid profile path.")
def _validate_api_key(raw) -> str:
    if isinstance(raw, bytes):
        raw = raw.decode("ascii", errors="replace")
    if not isinstance(raw, str) or not _API_KEY_RE.fullmatch(raw):
        raise ProfileUnavailableError("API credential unavailable.")
    return raw
def _write_private_json(path: Path, payload: dict) -> None:
    if winfs.is_reparse_point(path):
        raise ProfileUnavailableError("Profile file is a reparse point.")
    winfs.atomic_write_bytes(path, (json.dumps(payload, sort_keys=True, ensure_ascii=True) + "\n").encode("utf-8"))
    if os.name != "nt":
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as handle:
            os.fchmod(handle.fileno(), 0o600)
def _load_pool(profile_id: str, roots, deadline: float, write: bool) -> dict:
    try:
        _check_ancestors(roots.base)
        if write:
            roots.base.parent.mkdir(parents=True, exist_ok=True)
            winfs.ensure_private_dir(roots.base)
        snap = bridge_pools.load_snapshot(roots, deadline) if write else bridge_pools._read_snapshot(roots)
    except TimeoutError:
        raise
    except OSError:
        raise ProfileUnavailableError("Cannot load bridge pool registry.") from None
    pool = snap["pools"].get(profile_id)
    if (pool is None or profile_id in snap.get("hidden", []) or pool.get("engine") != "openai-compatible"
            or not pool.get("enabled") or not pool.get("base_url") or not pool.get("model")):
        raise ProfileUnavailableError("Cloud API profile is unavailable.")
    return pool
def _read_secret(pool: dict, profile_id: str, roots, deadline: float, secret_resolver, write: bool) -> str:
    try:
        origin, _ = credentials.parse_https_endpoint(pool["base_url"])
        if secret_resolver is None and not write and monotonic() >= deadline:
            raise TimeoutError
        reader = secret_resolver or (
            credentials.open_secret if write else lambda _r, p, o, _d: credentials.WinCredStore().read(p, o))
        opened = reader(roots, profile_id, origin, deadline)
        with (opened if hasattr(opened, "__enter__") else nullcontext(opened)) as raw_secret:
            return _validate_api_key(raw_secret)
    except credentials.CredentialError as exc:
        if exc.code == "TIMEOUT":
            raise TimeoutError("Credential request timed out.") from None
        raise ProfileUnavailableError("API credential unavailable.") from None
def _materialize_profile(home_path: Path, profile_id: str, state: dict, secret: dict, write: bool) -> Path:
    cur = home_path
    try:
        for idx, part in enumerate((".config", "agent-bridge", "cline-profiles", profile_id, "data")):
            cur = cur / part
            if winfs.is_reparse_point(cur) or (cur.exists() and not cur.is_dir()):
                raise ProfileUnavailableError("Unsafe isolated profile path.")
            if write and (idx >= 1 or not cur.exists()):
                winfs.ensure_private_dir(cur)
        for name, payload in (("globalState.json", state), ("secrets.json", secret)):
            target = cur / name
            if write:
                _write_private_json(target, payload)
            elif winfs.is_reparse_point(target) or (target.exists() and not target.is_file()):
                raise ProfileUnavailableError("Unsafe isolated profile path.")
    except OSError:
        raise ProfileUnavailableError("Cannot prepare isolated profile.") from None
    return cur.parent

def resolve_cline_profile(profile_id, home=None, *, roots=None, deadline=None, secret_resolver=None, write=True) -> dict:
    hp = Path.home() if home is None else Path(home)
    try:
        _check_ancestors(hp)
        if not hp.is_dir():
            raise ProfileUnavailableError("Home directory is unavailable.")
        hp = hp.resolve(strict=True)
    except OSError:
        raise ProfileUnavailableError("Home directory is unavailable.") from None
    if profile_id == "cline":
        return {"profile_dir": hp / ".cline", "mode": "native"}
    if not is_cloud_profile(profile_id):
        raise ProfileUnavailableError("Unknown or unsupported Cline profile.")
    roots = paths.roots(home=hp) if roots is None else roots
    deadline = monotonic() + 30.0 if deadline is None else deadline
    pool = _load_pool(profile_id, roots, deadline, write)
    key = _read_secret(pool, profile_id, roots, deadline, secret_resolver, write)
    mapped, state, secret = _provider_config(pool, key)
    pdir = _materialize_profile(hp, profile_id, state, secret, write)
    return {"profile_dir": pdir, "mode": "cloud-api", "pool_id": profile_id, "provider": mapped, "model": pool["model"]}

def _native_expected(profile: str, home: Path, account_re, profile_re, backup_re) -> Path | None:
    if profile == "cline":
        return home / ".cline"
    if match := account_re.fullmatch(profile):
        return home / (".cline-acc" + match[1])
    if (match := profile_re.fullmatch(profile)) and not (backup_re.search(match[1]) or re.fullmatch(r"acc(?:[1-9][0-9]*)", match[1])):
        return home / (".cline-" + match[1])
    return None

def resolve_native_or_cloud(profile, home, override, checked_dir, account_re, profile_re, backup_re,
                            *, roots=None, deadline=None, write=True):
    expected = _native_expected(profile, home, account_re, profile_re, backup_re)
    if expected is None:
        if not is_cloud_profile(profile):
            raise ValueError("ID profile Cline không hợp lệ.")
        if override is not None:
            raise ValueError("CLINE_DIR không được phép với profile Cloud API.")
        info = resolve_cline_profile(profile, home=home, roots=roots, deadline=deadline, write=write)
        selected = info["profile_dir"]
        if write:
            selected = checked_dir(selected)
            checked_dir(selected / "data")
        return selected
    selected = checked_dir(override if override is not None else expected)
    if profile != "cline" and selected != checked_dir(expected):
        raise ValueError("CLINE_DIR không khớp profile đã chọn.")
    if profile == "cline" and selected != expected and selected.name.casefold().startswith(".cline-"):
        raise ValueError("Hãy chọn ID riêng cho profile Cline này.")
    checked_dir(selected / "data")
    return selected

def _route_eligible(row: dict, model: str, opts: dict, resume_targets, chat_only: bool) -> bool:
    acct = ("acc" + row["id"].removeprefix("codex") if row["engine"] == "codex"
            else (row["id"] if row["engine"] == "cline" else "default"))
    if opts["engine"] not in ("auto", row["id"], row["pool"], row["engine"]):
        return False
    if opts["account"] not in ("auto", acct):
        return False
    if row["engine"] == "codex" and opts.get("model") not in (None, model):
        return False
    if resume_targets is not None and resume_targets.get(row["engine"]) != acct:
        return False
    return not (row["engine"] == "openai-compatible" and not chat_only)
def _cloud_coding_row(row: dict, cloud_entries: dict, opts: dict) -> dict | None:
    cid = row["id"]
    if (row.get("engine") != "openai-compatible" or not is_cloud_profile(cid)
            or not row.get("enabled", True) or row.get("hidden")
            or opts["engine"] not in ("auto", cid, row["pool"], row["engine"])):
        return None
    entry = cloud_entries.get(cid)
    bad = row.get("status") == "UNAVAILABLE" if entry is None else entry.get("status") not in (None, "configured")
    model = None if bad else ((entry.get("model") if entry else None) or row.get("model"))
    if not model:
        return None
    return {**row, "model": model, "tier": 2, "caps": dict(_CLOUD_CAPS), "capabilities": ["file_read", "file_edit", "shell"],
            "runner": "cline", "orig_engine": "openai-compatible", "engine": "cline"}
def _has_cline_cli(r) -> bool:
    with suppress(OSError, ValueError):
        return r is not None and discovery.find_cline_cli(home=r.home) is not None
    return False
def _routing_mode(opts: dict, resume_targets, r) -> tuple[bool, bool, bool]:
    cwd = Path(opts["cwd"])
    in_repo = any((parent / ".git").exists() for parent in (cwd, *cwd.parents))
    has_cline, explicit_chat = _has_cline_cli(r), opts.get("chat") is True
    read_only = bool(opts.get("plan")) or opts.get("sandbox") == "read-only"
    implicit_chat = not in_repo and opts["engine"] != "auto" and not has_cline and not opts.get("requires")
    chat_only = opts.keys() <= _CHAT_FLAGS and opts["account"] == "auto" and (explicit_chat or implicit_chat)
    cloud = not chat_only and not explicit_chat and opts["account"] == "auto" and resume_targets is None
    return read_only, chat_only, cloud and not read_only and has_cline
def _append_cloud_rows(rows: list, snapshot: dict, table: dict, opts: dict, role: str) -> None:
    req_caps = bridge_pools.ROLE_REQUIREMENTS.get(role, (1, (), ()))[1]
    if not all(_CLOUD_CAPS.get(cap) for cap in req_caps):
        return
    cloud_entries = {e["id"]: e for e in table.get("entries", ()) if e.get("engine") == "openai-compatible"}
    rows.extend(p for row in snapshot["rows"] if (p := _cloud_coding_row(row, cloud_entries, opts)))
def prepare_worker_rows(snapshot, table, opts, resume_targets, r=None):
    role = opts["role"]
    read_only, chat_only, cloud_coding = _routing_mode(opts, resume_targets, r)
    live = {row["id"]: row for row in snapshot["rows"]}
    entries = {(entry["id"], entry["model"]): entry for entry in table["entries"]}
    rows = []
    for card_id, model in table.get("routes", {}).get(role, ()):
        row, entry = live.get(card_id), entries.get((card_id, model))
        if row is not None and entry is not None and _route_eligible(row, model, opts, resume_targets, chat_only):
            caps = {**entry["caps"], "file_edit": False} if read_only else dict(entry["caps"])
            rows.append({**row, "model": model, "tier": entry["tier"], "caps": caps})
    if cloud_coding:
        _append_cloud_rows(rows, snapshot, table, opts, role)
    return rows, chat_only

def profile_secrets(profile_dir: str | Path) -> tuple[str, ...]:
    path = Path(profile_dir) / "data/secrets.json"
    with suppress(OSError, ValueError, TypeError):
        if not winfs.is_reparse_point(path) and path.is_file():
            data = json.loads(path.read_text("utf-8"))
            if isinstance(data, dict):
                return tuple(v for v in data.values() if isinstance(v, str) and v)
    return ()
def _err_info(ev: dict) -> tuple[int | None, list[str]]:
    err = ev.get("error")
    objs = [o for o in (err, err.get("error") if isinstance(err, dict) else None, ev) if isinstance(o, dict)]
    status = next((int(v) for o in objs for k in ("status", "status_code", "statusCode")
                   if type(v := o.get(k)) in (int, str) and str(v).isdecimal()), None)
    texts = ([err] if isinstance(err, str) else []) + [
        v for o in objs for k in ("type", "code", "error_type", "message") if isinstance(v := o.get(k), str)]
    return status, texts
def _event_quota_status(ev: dict) -> tuple[bool, bool]:
    kind = ev.get("type")
    bad = kind == "run_result" and (ev.get("success") is False or ev.get("finishReason") not in (None, "completed"))
    if kind not in ("error", "turn.failed") and not ev.get("error") and not bad:
        return False, False
    status, texts = _err_info(ev)
    pat = _QUOTA_429_RE if status == 429 else _QUOTA_TEXT_RE
    if status == 529 or (status in (None, 429) and any(pat.search(t) for t in texts)):
        return True, True
    return not (kind == "run_result" and not ev.get("error") and status is None), False
def _read_text(src) -> str:
    if isinstance(src, (bytes, bytearray)):
        return bytes(src).decode("utf-8", errors="replace")
    with suppress(OSError, ValueError):
        if isinstance(src, Path) or (isinstance(src, str) and "\n" not in src and len(src) < 1024 and os.path.isfile(src)):
            return Path(src).read_text(encoding="utf-8", errors="replace")
    return src if isinstance(src, str) else ""
def classify_cline_quota(events_path, stderr_text="", *, out_tok: int = 0, has_iteration: bool = False) -> tuple[bool, bool]:
    found = False
    safe = not has_iteration and out_tok == 0
    for raw_line in _read_text(events_path).splitlines():
        if not raw_line.strip():
            continue
        try:
            ev = json.loads(raw_line)
        except (ValueError, RecursionError):
            return False, False
        if not isinstance(ev, dict) or not isinstance(ev.get("type"), str):
            return False, False
        if ev["type"] == "agent_event":
            ev = ev.get("event")
            if not isinstance(ev, dict) or not isinstance(ev.get("type"), str):
                return False, False
            if ev.get("parentAgentId") is not None:
                safe = False
                continue
        is_err, is_quota = _event_quota_status(ev)
        if is_err and not is_quota:
            return False, False
        found = found or is_quota
        done = ev["type"] == "run_result" and not ev.get("error") and ev.get("success") is not False and ev.get("finishReason") in (None, "completed")
        usage = ev.get("usage") if isinstance(ev.get("usage"), dict) else None
        ev_out = usage.get("totalOutputTokens") if usage else 0
        if ev["type"] not in _SAFE_QUOTA_EVENTS or ev.get("say") is not None or done or (type(ev_out) is int and ev_out > 0):
            safe = False
    is_quota = found or bool(_QUOTA_TEXT_RE.search(_read_text(stderr_text)))
    return is_quota, is_quota and safe
def is_cline_quota_error(events_path, stderr_text="") -> bool:
    return classify_cline_quota(events_path, stderr_text)[0]
