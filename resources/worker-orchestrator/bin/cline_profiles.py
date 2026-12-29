#!/usr/bin/env python3
"""Isolated Cline CLI profile preparation, verification, and cloud routing."""
from __future__ import annotations
from contextlib import closing, suppress
from datetime import datetime
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
from urllib.parse import urlsplit

sys.dont_write_bytecode = True
sys.path[:0] = [d] if (d := str(Path(__file__).resolve().parent)) not in sys.path else []
import bridge_platform as bplat
import bridge_pools as bp
import bridge_state as bs
_SLUG = re.compile(r"^[a-z][a-z0-9-]{0,47}$")
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_CLOUD_CAPS = dict(file_read=True, file_edit=True, shell=True, view_image=False, gen_image=False, chat_only=False)
_QUOTA_429_RE = re.compile(r"rate[_ ]limit|overloaded|credit|quota", re.I)
_QUOTA_TEXT_RE = re.compile(
    r"\b429\b.*(?:rate[_ ]limit|insufficient_quota|quota|credit|overloaded)"
    r"|\b529\b.*overloaded|rate_limit_error|overloaded_error|insufficient_quota|rate_limit_exceeded", re.I)
class ProfileUnavailableError(ValueError):
    pass
def _mode_state(p: str, k: str, m: str, **ex: str) -> dict:
    c = k[0].upper() + k[1:]
    return {"apiProvider": p, "actModeApiProvider": p, "planModeApiProvider": p,
            k: m, f"actMode{c}": m, f"planMode{c}": m, "welcomeViewCompleted": True, **ex}
def _provider_config(pool: dict, key: str) -> tuple[str, dict, dict]:
    prov, raw = (pool.get("provider") or "").strip().lower(), (pool.get("base_url") or "").strip()
    model, p = pool["model"], urlsplit(raw)
    pp, host = p.path.rstrip("/"), (p.hostname or "").lower()
    base = f"{p.scheme}://{p.netloc}" if p.scheme and p.netloc else ""
    if prov == "anthropic" or host == "api.anthropic.com" or pp.endswith("/messages"):
        url = base + re.sub(r"(?:/+v1)?/+messages$|/+v1$", "", pp).rstrip("/") if base else raw.rstrip("/")
        return "anthropic", _mode_state("anthropic", "apiModelId", model, anthropicBaseUrl=url), {"apiKey": key}
    if host == "openrouter.ai" or (prov == "openrouter" and not host):
        return "openrouter", _mode_state("openrouter", "openRouterModelId", model), {"openRouterApiKey": key}
    url = base + re.sub(r"/+chat/+completions$", "", pp).rstrip("/") if base else raw.rstrip("/")
    return "openai", _mode_state("openai", "openAiModelId", model, openAiBaseUrl=url), {"openAiApiKey": key}
def _resolve_credential(pool: dict, pid: str, home: object, hp: Path) -> str | None:
    with suppress(ValueError):
        if home is None or hp == Path.home():
            return bp.api_credential(pool)
        if orig := bp.api_credential_origin(pool):
            ev = os.environ.get(pool.get("key_env") or "", "")
            return bp._file_credential(hp, pid, orig) or (ev if bp._valid_credential(ev) else None)
    return None
def _ensure_private_data_dir(home_path: Path, profile_id: str) -> int:
    segs = (".config", "agent-bridge", "cline-profiles", profile_id, "data")
    if any(os.path.islink(home_path.joinpath(*segs[:i + 1])) for i in range(len(segs))):
        raise ProfileUnavailableError("Symlink refused in profile path.")
    fd = -1
    try:
        fd = os.open(home_path, _DIR_FLAGS)
        for idx, seg in enumerate(segs):
            with suppress(FileExistsError):
                os.mkdir(seg, 0o700, dir_fd=fd)
            fd, old = os.open(seg, _DIR_FLAGS, dir_fd=fd), fd
            os.close(old)
            if os.fstat(fd).st_uid != os.getuid():
                raise ProfileUnavailableError("Unsafe profile directory ownership.")
            if idx >= 1:
                os.fchmod(fd, 0o700)
        return fd
    except BaseException as exc:
        if fd >= 0:
            os.close(fd)
        if isinstance(exc, OSError):
            raise ProfileUnavailableError("Could not prepare private profile directory.") from exc
        raise
def _write_private_json(dir_fd: int, filename: str, payload: dict) -> None:
    tmp, flags = f".{filename}.{os.urandom(12).hex()}.tmp", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    try:
        with os.fdopen(os.open(tmp, flags, 0o600, dir_fd=dir_fd), "wb", buffering=0) as s:
            os.fchmod(s.fileno(), 0o600)
            s.write((json.dumps(payload, ensure_ascii=True, sort_keys=True) + "\n").encode("utf-8"))
            os.fsync(s.fileno())
        with suppress(FileNotFoundError):
            if not stat.S_ISREG(os.stat(filename, dir_fd=dir_fd, follow_symlinks=False).st_mode):
                raise ProfileUnavailableError("Symlink target refused in profile data.")
        os.replace(tmp, filename, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.fsync(dir_fd)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(tmp, dir_fd=dir_fd)
def _validate_cloud_id(pid: object) -> str:
    if isinstance(pid, str) and bp.native_id(pid):
        raise ProfileUnavailableError("Profile isolation has not been verified.")
    if not isinstance(pid, str) or not _SLUG.fullmatch(pid) or pid in ("auto", "codex"):
        raise ProfileUnavailableError("Invalid profile ID.")
    return pid
def resolve_cline_profile(profile_id: str, home: str | Path | None = None) -> dict:
    hp = Path.home() if home is None else Path(home)
    if profile_id == "cline":
        return {"profile_dir": hp / ".cline", "mode": "native"}
    pid = _validate_cloud_id(profile_id)
    if not bplat.check_no_symlinks(hp):
        raise ProfileUnavailableError("Unsafe symlink in home path.")
    pool = (snap := bp.load_snapshot(hp))["pools"].get(pid)
    if (not pool or pid in snap.get("hidden", []) or pool.get("engine") != "openai-compatible"
            or not all(pool.get(k) for k in ("enabled", "base_url", "model"))):
        raise ProfileUnavailableError(f"API profile '{pid}' is unavailable.")
    if not (api_key := _resolve_credential(pool, pid, home, hp)):
        raise ProfileUnavailableError("API credential unavailable.")
    mapped, state, secret = _provider_config(pool, api_key)
    fd = _ensure_private_data_dir(hp, pid)
    try:
        _write_private_json(fd, "globalState.json", state)
        _write_private_json(fd, "secrets.json", secret)
    finally:
        os.close(fd)
    pdir = hp / ".config/agent-bridge/cline-profiles" / pid
    return {"profile_dir": pdir, "mode": "cloud-api", "pool_id": pid, "provider": mapped, "model": pool["model"]}
def cline_cli_available(home: str | Path | None = None) -> bool:
    return bplat.find_cline_cli(home) is not None
def unwrap_cline_event(ev: dict) -> dict | None:
    if ev.get("type") != "agent_event":
        return ev
    return e if isinstance(e := ev.get("event"), dict) and e.get("parentAgentId") is None else None
def _is_err_ev(ev: dict) -> bool:
    k = ev.get("type")
    bad = k == "run_result" and (ev.get("success") is False or ev.get("finishReason") not in (None, "completed"))
    return k in ("error", "turn.failed") or bool(ev.get("error")) or bad
def _err_info(event: dict) -> tuple[int | None, list[str]]:
    err = event.get("error") if isinstance(event, dict) else None
    objs = [o for o in (err, err.get("error") if isinstance(err, dict) else None, event) if isinstance(o, dict)]
    st = next((int(v) for o in objs for k in ("status", "status_code", "statusCode")
               if type(v := o.get(k)) in (int, str) and str(v).isdecimal()), None)
    return st, ([err] if isinstance(err, str) else []) + [
        v for o in objs for k in ("type", "code", "error_type", "message") if isinstance(v := o.get(k), str)]
def is_quota_error_event(event: dict) -> bool:
    ev = unwrap_cline_event(event) if isinstance(event, dict) else None
    if not isinstance(ev, dict) or not _is_err_ev(ev):
        return False
    st, texts = _err_info(ev)
    pat = _QUOTA_429_RE if st == 429 else _QUOTA_TEXT_RE
    return st == 529 or (st in (None, 429) and any(pat.search(t) for t in texts))
def _err_text(s) -> str:
    with suppress(OSError, ValueError):
        if isinstance(s, Path) or (isinstance(s, str) and "\n" not in s and len(s) < 1024 and os.path.isfile(s)):
            return Path(s).read_text("utf-8", "replace")
    return s.decode("utf-8", "replace") if isinstance(s, (bytes, bytearray)) else (s if isinstance(s, str) else "")
def is_quota_error_log(events_path: str | Path, stderr_text: str | bytes | Path = "") -> bool:
    p, found = Path(events_path), False
    for ev in (e for e in (bs.events(p, "cline") if p.is_file() else ()) if isinstance(e, dict) and _is_err_ev(e)):
        if is_quota_error_event(ev):
            found = True
        elif ev.get("type") != "run_result" or ev.get("error") or _err_info(ev)[0] is not None:
            return False
    return found or bool(_QUOTA_TEXT_RE.search(_err_text(stderr_text)))
def _parse_ts(val) -> float | None:
    for fn in (float, lambda s: datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()):
        if val not in (None, "") and not isinstance(val, bool):
            with suppress(ValueError, TypeError, AttributeError):
                if math.isfinite(ts := fn(val)):
                    return ts / 1000.0 if ts > 1e12 else ts
    return None
def _query_db(db: Path, pid: int | None, sids: list[str]):
    q = "SELECT session_id,cwd,started_at FROM sessions WHERE {} AND is_subagent=0 ORDER BY started_at DESC"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("PRAGMA trusted_schema=OFF")
        if pid and pid > 0 and (row := conn.execute(q.format("pid=?"), (pid,)).fetchone()):
            return row
        if sids:
            return conn.execute(q.format(f"session_id IN ({','.join('?' * len(sids))})"), tuple(sids)).fetchone()
    return None
def _check_row(row, target_cwd: Path, profile_path: Path, resume, worktree, started_at) -> None:
    if row is None or not row[0] or (resume and resume != row[0]) or not row[1]:
        raise ValueError("Cline session mismatch")
    row_cwd, wt = Path(row[1]).resolve(), profile_path / "worktrees"
    if (wt.is_symlink() or not row_cwd.is_relative_to(wt.resolve())) if worktree else row_cwd != target_cwd:
        raise ValueError("Cline session cwd mismatch")
    if started_at not in (None, "") and (
            (m := _parse_ts(started_at)) is None or (r := _parse_ts(row[2])) is None or r < m):
        raise ValueError("Cline session timestamp mismatch")
def _cloud_sids(attempt: Path) -> list[str]:
    evs = [ev for ev in bs.events(attempt / "events.jsonl", "cline") if isinstance(ev, dict)]
    if not any(ev.get("type") == "run_result" and not _is_err_ev(ev) for ev in evs):
        raise ValueError("Missing completed run_result event")
    return list(dict.fromkeys(
        v for ev in evs for k in ("sessionId", "conversationId") if isinstance(v := ev.get(k), str) and v))
def _verify_cloud(profile_path: Path, attempt: Path, target_cwd: Path, resume, worktree, started_at) -> None:
    sids, db, pid_f = _cloud_sids(attempt), profile_path / "data/db/sessions.db", attempt / "cli.pid"
    dbs = (db, db.with_name("sessions.db-wal"), db.with_name("sessions.db-shm"))
    if any(p.is_symlink() for p in (profile_path / "data", db.parent, *dbs, pid_f)) or any(
            p.exists() and not p.is_file() for p in (*dbs, pid_f)):
        raise ValueError("Unsafe session database path")
    if (pid := int(pid_f.read_text("utf-8").strip()) if pid_f.exists() else None) is not None and pid <= 0:
        raise ValueError("Invalid pid")
    if db.is_file():
        _check_row(_query_db(db, pid, sids), target_cwd, profile_path, resume, worktree, started_at)
    elif worktree or not all((pid, sids, not resume or resume in sids)):
        raise ValueError("Cline session mismatch")
def verify_session(profile_id, profile_home, attempt_dir, cwd, resume, worktree, started_at=None) -> None:
    attempt, target_cwd = Path(attempt_dir), Path(cwd).resolve()
    if profile_id != "cline":
        raw_home, ppath = Path(profile_home), Path(profile_home).resolve()
        if not bplat.check_no_symlinks(raw_home) or ppath == (Path.home() / ".cline").resolve():
            raise ValueError("Cloud profile must not use default or symlinked Cline directory")
        return _verify_cloud(ppath, attempt, target_cwd, resume, worktree, started_at)
    sess, scwd = bs.cline_session(attempt)
    has_sid = any(e.get("type") == "iteration_start" and e.get("conversationId")
                  for e in bs.events(attempt / "events.jsonl", "cline"))
    if not all((sess, has_sid, not resume or resume == sess, worktree or Path(scwd).resolve() == target_cwd)):
        raise ValueError("Cline session mismatch")
def _promote_cloud(e: dict) -> dict | None:
    ok = e.get("engine") == "openai-compatible" and e.get("status") == "configured" and e.get("model")
    return {**e, "tier": 2, "caps": dict(_CLOUD_CAPS)} if ok else None
def augment_cloud_routes(table: dict, role: str, target: str, api_allowed: bool, cloud_coding: bool) -> list[dict]:
    entries, req = {(e["id"], e["model"]): e for e in table["entries"]}, bp.ROLE_REQUIREMENTS.get(role)
    seen = [tuple(p) for p in table["routes"][role]]
    if not (cloud_coding and req is not None and all(_CLOUD_CAPS.get(c) is True for c in req[1])):
        return [entries[k] for k in seen]
    rank, seen_set = {e["id"]: i for i, e in enumerate(table["entries"])}, set(seen)
    out = [_promote_cloud(entries[k]) or entries[k] for k in seen]
    out.extend(p for e in table["entries"] if (e["id"], e["model"]) not in seen_set and (p := _promote_cloud(e)))
    return sorted(out, key=lambda e: (-e["tier"] if role == "arch" else 0, rank[e["id"]]))
def finish_cloud(run_dir, seq, profile, rc, mode, thinking, owned) -> None:
    _validate_cloud_id(profile)
    run, att, rc_i = Path(run_dir), Path(run_dir) / "attempts" / str(int(seq)), int(rc)
    res, ev_f = {**bs.read(att / "result.json"), "status": "done", "exit_code": rc_i}, att / "events.jsonl"
    evs = [e for e in bs.events(ev_f, "cline") if isinstance(e, dict)]
    u = {**dict.fromkeys(bs.FIELDS, 0), "turns": sum(e.get("type") == "iteration_start" for e in evs),
         "timestamp": ev_f.stat().st_mtime, "role": mode, "model": "", "thinking": thinking,
         "account": f"openai-compatible:{profile}"}
    tk = ("totalInputTokens", "totalCacheReadTokens", "totalOutputTokens", "reasoningTokenCount")
    u.update({f: e.get(k) or 0 for e in evs if e.get("type") == "usage" for f, k in zip(bs.FIELDS[1:], tk)})
    bs.atomic(att / "usage.json", u)
    bs.atomic(att / "result.json", res)
    with (run / "run.log").open("ab") as log:
        log.write((att / "worker.log").read_bytes() + (att / "stderr.log").read_bytes())
    if owned in (True, "1"):
        used = [bs.read(p) for p in (run / "attempts").glob("*/usage.json")]
        fin = {**res, "engine": "openai-compatible", "cwd": bs.read(run / "result.json")["cwd"]}
        bs.atomic(run / "usage.json", {k: sum(a.get(k, 0) for a in used) for k in bs.FIELDS})
        bs.atomic(run / "result.json", fin)
        md = f"# Run {run.name}\n\nCWD: {fin['cwd']}\n\nRun cwd: {fin['run_cwd']}\n\nExit: {rc_i}\n"
        bs.atomic(run / "state.md", md)
def profile_secrets(profile_home: str | Path) -> tuple[str, ...]:
    p = Path(profile_home) / "data/secrets.json"
    with suppress(OSError, ValueError, TypeError):
        if not p.is_symlink() and p.is_file() and isinstance(d := json.loads(p.read_text("utf-8")), dict):
            return tuple(v for v in d.values() if isinstance(v, str) and v)
    return ()
def redact_text(text: str, secret_values) -> str:
    toks = {v for s in secret_values if isinstance(s, str) and s
            for e in (s, json.dumps(s)[1:-1]) for v in (e, e.replace("/", r"\/"))}
    for token in sorted(toks, key=len, reverse=True):
        text = text.replace(token, "[REDACTED]")
    return text
def _red(v, s):
    if isinstance(v, dict):
        return {_red(k, s): _red(x, s) for k, x in v.items()}
    return [_red(x, s) for x in v] if isinstance(v, list) else redact_text(v, s) if isinstance(v, str) else v
def redact_event_line(line: str, secrets) -> tuple[object, str]:
    try:
        ev = json.loads(line)
    except (ValueError, RecursionError):
        return None, redact_text(line, secrets) if secrets else line
    return (ev, line) if not secrets else (r := _red(ev, secrets), json.dumps(r, ensure_ascii=False) + "\n")
def _redact_file(path: str | Path, profile_home: str | Path) -> None:
    p, sec = Path(path), profile_secrets(profile_home)
    if not sec or p.is_symlink() or not p.is_file():
        raise OSError("Cannot safely redact file")
    bs.atomic(p, "".join(redact_event_line(x, sec)[1] for x in p.read_text("utf-8", "replace").splitlines(True)))
def _exec_cmd(cmd: str, a: list[str]) -> int:
    if cmd == "run-pid" and len(a) >= 3 and a[1] == "--":
        with os.fdopen(os.open(a[0], os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), "w") as s:
            s.write(f"{os.getpid()}\n")
        os.execvp(a[2], a[2:])
    ops = {"prepare": ((1,), lambda p: print(resolve_cline_profile(p)["profile_dir"])),
           "verify-session": ((6, 7), verify_session), "finish-cloud": ((7,), finish_cloud),
           "redact-file": ((2,), _redact_file)}
    if (spec := ops.get(cmd)) and len(a) in spec[0]:
        return spec[1](*a) or 0
    print("Usage: cline_profiles.py prepare|verify-session|run-pid|finish-cloud|redact-file ...", file=sys.stderr)
    return 2
def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    cmd = args[0] if args else ""
    try:
        return _exec_cmd(cmd, args[1:])
    except (ProfileUnavailableError, OSError, RuntimeError, TypeError, ValueError, KeyError, sqlite3.Error) as e:
        fb = {"verify-session": "Could not verify the Cline session.", "prepare": "Profile preparation failed."}
        print(f"[cline-bridge] {e if isinstance(e, ProfileUnavailableError) else fb.get(cmd, e)}", file=sys.stderr)
        return 75 if cmd == "prepare" else 127 if cmd == "run-pid" and getattr(e, "errno", 0) == 2 else 1
if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
