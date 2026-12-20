"""Private project runs, usage, and profile-bound sessions."""

from collections import deque
from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import uuid

if __package__:
    from .locks import FileLock, LockTimeoutError, lock_order_guard
    from .paths import project
    from .winfs import atomic_write_bytes, ensure_private_dir, read_bytes_safe
else:
    from locks import FileLock, LockTimeoutError, lock_order_guard
    from paths import project
    from winfs import atomic_write_bytes, ensure_private_dir, read_bytes_safe


FIELDS = ("turns", "in_tok", "cached_tok", "out_tok", "reason_tok")
HEADER = ("timestamp", "account", "role", "model", "thinking", *FIELDS)
RESULT_FIELDS = ("exit_code", "cli_rc", "reason", "engine", "account", "run_cwd",
                 "effects", "safe_retry")


def _write(path, data):
    content = data if isinstance(data, str) else json.dumps(data, ensure_ascii=True) + "\n"
    atomic_write_bytes(path, content.encode("utf-8", "backslashreplace"))


def _read(path):
    return json.loads(read_bytes_safe(path))


def _remaining(d):
    remaining = d - time.monotonic()
    if remaining <= 0:
        raise LockTimeoutError("Bridge state deadline exceeded")
    return remaining


@contextmanager
def _project_lock(directory, d):
    with lock_order_guard("project"), FileLock(directory / "project.lock", _remaining(d)):
        yield


def _usage(values=None):
    values = values or {}
    return {field: values.get(field, 0) for field in FIELDS}


def _state(run, result):
    exit_line = f"\nExit: {result['exit_code']}\n" if "exit_code" in result else ""
    _write(run / "state.md",
           f"# Run {run.name}\n\nEngine: {result['engine']}\n\nCWD: {result['cwd']}\n"
           f"\nRun cwd: {result['run_cwd']}\n{exit_line}")


def start_run(r, cwd, engine, d):
    cwd = Path(cwd).resolve(strict=True)
    directory = project(r, cwd)
    _remaining(d)
    r.base.parent.mkdir(parents=True, exist_ok=True)
    for path in (r.base, r.state, directory.parent, directory):
        ensure_private_dir(path)
    with _project_lock(directory, d):
        runs = directory / "runs"
        run = runs / str(uuid.uuid4())
        for path in (runs, run, run / "attempts"):
            ensure_private_dir(path)
        result = {"status": "running", "engine": engine, "cwd": str(cwd), "run_cwd": str(cwd)}
        _write(run / "run.log", "")
        _write(run / "session.json", {})
        _write(run / "usage.json", _usage())
        _state(run, result)
        _write(run / "result.json", result)
    print(f"BRIDGE_RUN={run}", file=sys.stderr)
    return run


def new_attempt(run, seq, account, cwd, d):
    if type(seq) is not int or seq < 1:
        raise ValueError("Attempt sequence must be a positive integer")
    attempt = run / "attempts" / str(seq)
    with _project_lock(run.parent.parent, d):
        _read(run / "result.json")
        if os.path.lexists(attempt / "result.json"):
            raise FileExistsError(attempt)
        ensure_private_dir(attempt)
        for name in ("worker.log", "stderr.log"):
            _write(attempt / name, "")
        _write(attempt / "usage.json", _usage())
        _write(attempt / "result.json",
               {"status": "running", "account": account, "run_cwd": os.fsdecode(cwd)})
    return attempt


def _validate_session(session):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", session) or session.casefold() == "last":
        raise ValueError("Explicit session ID required")


@contextmanager
def _sessions(path):
    # Keep SQLite sidecar writes off disk. Publish its image through winfs under the project lock.
    db = sqlite3.connect(":memory:")
    try:
        try:
            image = read_bytes_safe(path)
        except FileNotFoundError:
            db.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, engine TEXT NOT NULL, "
                       "account TEXT NOT NULL, run TEXT NOT NULL)")
        else:
            db.deserialize(image)
        yield db
    finally:
        db.close()


def check_resume(r, cwd, engine, session, d):
    _validate_session(session)
    directory = project(r, cwd)
    if not os.path.lexists(directory):
        raise ValueError("Session has no binding in this project")
    with _project_lock(directory, d), _sessions(directory / "sessions.sqlite3") as db:
        binding = db.execute("SELECT engine, account FROM sessions WHERE id = ?", (session,)).fetchone()
        if binding is None:
            raise ValueError("Session has no binding in this project")
        if binding[0] != engine:
            raise ValueError("Session engine does not match binding")
        return binding[1]


def bind_session(run, session, account, d):
    _validate_session(session)
    directory = run.parent.parent
    path = directory / "sessions.sqlite3"
    with _project_lock(directory, d), _sessions(path) as db:
        engine = _read(run / "result.json")["engine"]
        binding = db.execute("SELECT engine, account FROM sessions WHERE id = ?", (session,)).fetchone()
        if binding is None:
            db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)", (session, engine, account, run.name))
            db.commit()
            atomic_write_bytes(path, db.serialize())
        elif binding != (engine, account):
            raise ValueError("Session binding conflicts with an existing binding")
        _write(run / "session.json",
               {"id": session, "engine": engine, "account": account, "run": run.name})


def _publish_finish(run, pending):
    journal = _read(pending)
    attempt = run / "attempts" / str(journal["seq"])
    _write(attempt / "usage.json", journal["usage"])
    _write(attempt / "result.json", journal["result"])
    totals = _usage()
    for path in (run / "attempts").glob("*/usage.json"):
        usage = _read(path)
        for field in FIELDS:
            totals[field] += usage[field]
    completed = []
    for path in (run / "attempts").glob("*/result.json"):
        record = _read(path)
        if record["status"] == "done":
            completed.append((record["seq"], record["exit_code"]))
    _write(run / "run.log", "".join(
        f"Attempt {seq}: exit {code if type(code) is int else 'unknown'}\n"
        for seq, code in sorted(completed)
    ))
    result = {**journal["result"], "status": "running" if journal["retry"] else "done"}
    _write(run / "usage.json", totals)
    _state(run, result)
    _write(run / "result.json", result)
    pending.unlink()


def _replay_finish(run):
    pending = run / "finish.pending.json"
    if os.path.lexists(pending):
        _publish_finish(run, pending)


def finish(attempt, result, retry, d):
    run = attempt.parent.parent
    with _project_lock(run.parent.parent, d):
        _replay_finish(run)
        current = _read(run / "result.json")
        record = _read(attempt / "result.json")
        if current.get("seq", 0) > int(attempt.name):
            raise ValueError("A later attempt has already finished")
        record.update({field: result[field] for field in RESULT_FIELDS if field in result})
        record.setdefault("engine", current["engine"])
        record.setdefault("exit_code", result.get("rc", record.get("cli_rc")))
        record.setdefault("cli_rc", record["exit_code"])
        record.setdefault("reason", None)
        record.setdefault("effects", "unknown")
        record.setdefault("safe_retry", False)
        record.update(status="done", cwd=current["cwd"], run_id=run.name,
                      seq=int(attempt.name), log=str(attempt / "worker.log"))
        if isinstance(record["run_cwd"], os.PathLike):
            record["run_cwd"] = os.fsdecode(record["run_cwd"])
        usage_source = result.get("usage", result)
        usage = _usage(usage_source)
        account = record["account"]
        if record["engine"] == "codex" and not account.startswith("codex:"):
            account = f"codex:{account}"
        usage.update(timestamp=usage_source.get("timestamp", time.time()), account=account,
                     **{key: usage_source.get(key, "") for key in ("role", "model", "thinking")})
        pending = run / "finish.pending.json"
        _write(pending, {"seq": record["seq"], "result": record, "retry": retry, "usage": usage})
        _publish_finish(run, pending)


def recover(r, d):
    """Replay interrupted finalization without touching active attempts."""
    for directory in (r.state / "projects").glob("*"):
        _remaining(d)
        with _project_lock(directory, d):
            for run in (directory / "runs").glob("*"):
                _remaining(d)
                _replay_finish(run)


def view(r, cwd, kind):
    directory = project(r, cwd)
    if kind not in ("last", "usage"):
        raise ValueError("Unknown bridge view")
    rows = []
    if os.path.lexists(directory):
        with _project_lock(directory, time.monotonic() + 10.0):
            runs = (directory / "runs").glob("*/result.json")
            if kind == "last":
                latest = max(runs, key=lambda path: path.stat().st_mtime_ns, default=None)
                if latest is not None:
                    log = latest.with_name("run.log")
                    lines = read_bytes_safe(log).decode("utf-8", "replace").splitlines(keepends=True)
                    return f"Latest log: {log}\n" + "".join(deque(lines, maxlen=60))
            else:
                for result in runs:
                    for path in result.parent.glob("attempts/*/usage.json"):
                        row = _read(path)
                        if "timestamp" in row:
                            rows.append(row)
    if kind == "last":
        return "No previous bridge logs found.\n"
    lines = ["\t".join(HEADER)]
    for row in sorted(rows, key=lambda item: item["timestamp"])[-25:]:
        row["timestamp"] = datetime.fromtimestamp(row["timestamp"]).strftime("%Y%m%d-%H%M%S")
        lines.append("\t".join(str(row[key]) for key in HEADER))
    totals = [str(sum(row[field] for row in rows)) for field in FIELDS]
    lines.append("\t".join(["TOTAL", "", "", "", "", *totals]))
    return "\n".join(lines) + "\n"
