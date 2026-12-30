"""Project-local run, usage and session metadata for the bridge CLIs."""
from collections import deque
from datetime import datetime
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import uuid

def state_root(home=None):
    xdg = os.environ.get("XDG_STATE_HOME", "")
    base = Path(xdg) if xdg.startswith("/") and "\x00" not in xdg else (Path.home() if home is None else Path(home)) / ".local/state"
    return base / "agent-bridge"


ROOT = state_root() / "projects"
FIELDS = ("turns", "in_tok", "cached_tok", "out_tok", "reason_tok")
HEADER = ("timestamp", "account", "role", "model", "thinking", *FIELDS)


def digest(value):
    return hashlib.sha256(os.fsencode(value)).hexdigest()


def resolve_project(cwd):
    try:
        real = str(Path(cwd).resolve(strict=True))
    except RuntimeError as exc:
        raise OSError(errno.ELOOP, "Too many levels of symbolic links", os.fspath(cwd)) from exc
    if not os.path.isdir(real):
        raise ValueError("cwd must be a directory")
    return ROOT / digest(real), real


def read(path):
    return json.loads(path.read_bytes())


def atomic(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            data = value if isinstance(value, str) else json.dumps(value, ensure_ascii=True) + "\n"
            stream.write(data.encode("utf-8", "backslashreplace"))
            stream.flush()
            os.fsync(stream.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def parent_pid(shell_pid, proc_root=Path("/proc")):
    if isinstance(shell_pid, bool) or (pid := int(shell_pid)) <= 0:
        raise ValueError("invalid shell pid")
    try:
        return int((Path(proc_root) / str(pid) / "stat").read_text().rsplit(")", 1)[1].split()[1])
    except (OSError, IndexError):
        try:
            out = subprocess.check_output(["ps", "-o", "ppid=", "-p", str(pid)], text=True, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ValueError("cannot determine parent pid") from exc
        return int(out.strip())


def start_run(cwd, engine, shell_pid):
    project, real = resolve_project(cwd)
    fd = os.environ.get("BRIDGE_CONTEXT_FD")
    if fd is not None:
        if not fd.isdecimal() or int(fd) < 3:
            raise ValueError("invalid run context descriptor")
        with os.fdopen(int(fd), "rb") as stream:
            context = json.loads(stream.read(4096))
        parent = parent_pid(shell_pid)
        if (context["parent"] != parent or context["hash"] != project.name or str(uuid.UUID(context["run"])) != context["run"]
                or type(context["seq"]) is not int or context["seq"] < 1 or not re.fullmatch(r"[0-9a-f]{32}", context["nonce"])):
            raise ValueError("invalid parent run context")
        run = project / "runs" / context["run"]
        owner = read(run / "context.json")
        if (owner["parent"], owner["nonce"], owner["seq"]) != (parent, context["nonce"], context["seq"]):
            raise ValueError("stale parent run context")
        return run, context["seq"]

    run = project / "runs" / str(uuid.uuid4())
    run.parent.mkdir(parents=True, exist_ok=True)
    run.mkdir()
    (run / "attempts").mkdir()
    (run / "run.log").touch()
    atomic(run / "result.json", {"status": "running", "engine": engine, "cwd": real, "run_cwd": real})
    atomic(run / "state.md", f"# Run {run.name}\n\nEngine: {engine}\n\nCWD: {real}\n\nRun cwd: {real}\n")
    atomic(run / "session.json", {})
    atomic(run / "usage.json", dict.fromkeys(FIELDS, 0))
    print(f"BRIDGE_RUN={run}", file=sys.stderr)
    return run, 1


def new_attempt(run, seq, account, cwd):
    attempt = run / "attempts" / str(seq)
    attempt.mkdir()
    for name in ("worker.log", "stderr.log"):
        (attempt / name).touch()
    atomic(attempt / "result.json", {"status": "running", "account": account, "run_cwd": cwd})
    atomic(attempt / "usage.json", dict.fromkeys(FIELDS, 0))
    return attempt


def session_file(project, sid):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", sid) or sid.casefold() == "last":
        raise ValueError("explicit session ID required")
    return project / "sessions" / digest(sid) / "session.json"


def check_resume(cwd, engine, account, sid):
    project, _ = resolve_project(cwd)
    path = session_file(project, sid)
    if not path.is_file():
        raise ValueError("session has no binding in this project")
    binding = read(path)
    if (binding["id"], binding["engine"]) != (sid, engine) or account not in ("auto", binding["account"]):
        raise ValueError("session engine or account does not match binding")
    return binding["account"]


def bind_session(run, sid, engine, account):
    path = session_file(run.parent.parent, sid)
    binding = {"id": sid, "engine": engine, "account": account, "run": run.name}
    path.parent.parent.mkdir(exist_ok=True)
    try:
        path.parent.mkdir()
    except FileExistsError:
        previous = read(path)
        if any(previous[key] != binding[key] for key in ("id", "engine", "account")):
            raise ValueError("session binding conflicts with an existing binding")
    else:
        atomic(path, binding)
    atomic(run / "session.json", binding)


def events(path, engine):
    with path.open(encoding="utf-8", errors="replace") as stream:
        for line in stream:
            if not line.startswith("{"):
                continue
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if engine == "cline" and item.get("type") == "agent_event":
                event = item["event"]
                if "parentAgentId" in event and event["parentAgentId"] is None:
                    yield event
            else:
                yield item


def cline_session(attempt):
    pid = int((attempt / "cli.pid").read_text())
    db = Path.home() / ".cline/data/db/sessions.db"
    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as conn:
        rows = conn.execute("SELECT session_id, cwd FROM sessions WHERE pid = ? AND is_subagent = 0 "
                            "ORDER BY started_at DESC LIMIT 1", (pid,)).fetchone()
    if rows is None:
        raise ValueError("Cline session metadata is missing")
    return rows


def codex_run_cwd(home, session):
    for db in sorted(Path(home).glob("state_*.sqlite"), key=lambda path: path.stat().st_mtime_ns, reverse=True):
        with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as conn:
            row = conn.execute("SELECT cwd FROM threads WHERE id = ?", (session,)).fetchone()
        if row:
            return row[0]
    raise ValueError("Codex worktree cwd is missing")


def finish(run, seq, engine, account, rc, persist, resume, role, model, thinking, owned, retry, worktree, cli_home):
    attempt = run / "attempts" / str(seq)
    result = read(attempt / "result.json")
    usage = dict.fromkeys(FIELDS, 0)
    session = None
    event_file = attempt / "events.jsonl"
    for event in events(event_file, engine):
        kind = event.get("type")
        if engine == "codex":
            if kind == "thread.started" and session is None:
                session = event.get("thread_id")
            if kind == "turn.completed":
                tokens = event.get("usage") or {}
                for field, key in zip(FIELDS, ("", "input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens")):
                    usage[field] += tokens.get(key, int(not key))
        elif kind == "iteration_start":
            usage["turns"] += 1
            if session is None:
                session = event.get("conversationId")
        elif kind == "usage":
            for field, key in zip(FIELDS[1:], ("totalInputTokens", "totalCacheReadTokens", "totalOutputTokens", "reasoningTokenCount")):
                usage[field] = event.get(key) or 0
    if rc == 0 and engine == "cline" and session:
        session, result["run_cwd"] = cline_session(attempt)
    if rc == 0 and engine == "codex" and worktree and session:
        result["run_cwd"] = codex_run_cwd(cli_home, session)
    if rc == 0 and persist and session:
        if resume and session != resume:
            raise ValueError("CLI reported a different session")
        bind_session(run, session, engine, account)
    usage.update(timestamp=event_file.stat().st_mtime, role=role, model=model, thinking=thinking,
                 account=f"{engine}:{account}" if engine == "codex" else engine)
    atomic(attempt / "usage.json", usage)
    result.update(status="done", exit_code=rc)
    atomic(attempt / "result.json", result)
    with (run / "run.log").open("ab") as log:
        log.write((attempt / "worker.log").read_bytes())
        log.write((attempt / "stderr.log").read_bytes())
    if owned:
        attempts = [read(path) for path in (run / "attempts").glob("*/usage.json")]
        totals = {key: sum(item.get(key, 0) for item in attempts) for key in FIELDS}
        atomic(run / "usage.json", totals)
        result.update(engine=engine, cwd=read(run / "result.json")["cwd"], status="running" if retry else "done")
        atomic(run / "result.json", result)
        atomic(run / "state.md", f"# Run {run.name}\n\nCWD: {result['cwd']}\n\nRun cwd: {result['run_cwd']}\n\nExit: {rc}\n")


def view(cwd, engine, mode):
    project, _ = resolve_project(cwd)
    runs = sorted((project / "runs").glob("*/result.json"), key=lambda path: path.parent.stat().st_mtime_ns)
    if mode == "last":
        log = next((p.parent / "run.log" for p in reversed(runs) if read(p).get("engine") == engine), None)
        if log is None:
            print(f"No previous {engine}-bridge logs found.")
            return
        print(f"Latest log: {log}", flush=True)
        with log.open(encoding="utf-8", errors="replace") as stream:
            print("".join(deque(stream, maxlen=60)), end="")
        return
    rows = [row for path in runs for attempt in path.parent.glob("attempts/*/usage.json")
            if (row := read(attempt)).get("account", "").partition(":")[0] == engine]
    print("\t".join(HEADER))
    for row in sorted(rows, key=lambda item: item["timestamp"])[-25:]:
        row["timestamp"] = datetime.fromtimestamp(row["timestamp"]).strftime("%Y%m%d-%H%M%S")
        print("\t".join(str(row[key]) for key in HEADER))
    print("\t".join(["TOTAL", "", "", "", "", *(str(sum(row[key] for row in rows)) for key in FIELDS)]))


def render_cline(log_path, event_path, raw):
    with open(log_path, "a", encoding="utf-8") as log, open(event_path, "w", encoding="utf-8") as events_file:
        for line in sys.stdin:
            events_file.write(line)
            try:
                event = None if raw else json.loads(line)
            except ValueError:
                event = None
            if event is None:
                out = line
            elif event.get("type") in ("run_result", "error") and (msg := event.get("text") or event.get("message")):
                out = msg + "\n"
            else:
                continue
            log.write(out)
            print(out, end="", flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    action, *args = sys.argv[1:]
    try:
        if action == "start":
            run, seq = start_run(*args)
            print(run, seq, sep="\n")
        elif action == "attempt":
            print(new_attempt(Path(args[0]), int(args[1]), args[2], args[3]))
        elif action == "finish":
            finish(Path(args[0]), int(args[1]), args[2], args[3], int(args[4]), args[5] == "1",
                   args[6], args[7], args[8], args[9], args[10] == "1", args[11] == "1", args[12], args[13])
        elif action == "resume":
            print(check_resume(*args))
        elif action == "view":
            view(*args)
        elif action == "render-cline":
            render_cline(args[0], args[1], args[2] == "--json")
        else:
            raise ValueError("unknown state action")
    except (OSError, ValueError, KeyError, sqlite3.Error) as exc:
        print(f"[bridge-state] {exc}", file=sys.stderr)
        sys.exit(1)
