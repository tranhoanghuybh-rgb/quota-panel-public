"""Run the native Cline CLI with scoped profiles and verified session metadata."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
from time import monotonic

if __package__:
    from . import (bridge_budget, bridge_events, bridge_slots, bridge_state,
                   cline_profiles, discovery, paths, process, winfs)
else:
    import bridge_budget
    import bridge_events
    import bridge_slots
    import bridge_state
    import cline_profiles
    import discovery
    import paths
    import process
    import winfs


_THINKING = ("none", "low", "medium", "high")
_ACCOUNT = re.compile(r"cline([2-9]|[1-9][0-9]+)")
_PROFILE = re.compile(r"cline-profile-([a-z0-9-]{1,34})")
_BACKUP = re.compile(r"(?:^|-)(?:bak|backup|old|copy|archive)[0-9]*(?:-|$)")
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
# Cline reports conversation IDs independently of its persisted session IDs.
# Record the CLI PID within the same managed job for builds without a sessionId event.
_PID_LAUNCHER = (
    "import os, sys\nfrom pathlib import Path\nfrom subprocess import Popen\n"
    'os.environ["CLINE_TOOL_OUTPUT_TOKEN_LIMIT"] = sys.argv[2]\n'
    "with Popen(sys.argv[3:], stdin=sys.stdin.buffer, stdout=sys.stdout.buffer,"
    " stderr=sys.stderr.buffer, shell=False) as child:\n"
    '    with Path(sys.argv[1]).open("x", encoding="ascii") as marker:\n'
    "        marker.write(str(child.pid))\n    sys.exit(child.wait())\n"
)
_SECRET = re.compile(
    r"""(?ix)-----BEGIN\ [^-\r\n]*PRIVATE\ KEY-----[\s\S]*?(?:-----END\ [^-\r\n]*PRIVATE\ KEY-----|\Z)
    | \b(?:bearer|basic)[ \t]+[\w.+/~=-]+ | \b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{8,}
    | (?<=://)[^\s/@]+@ | ["']?\b(?:[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)
      |(?:[\w.-]*[_-])?(?:authorization|set-cookie|cookie|token|password|secret))\b
      ["']?[ \t]*[:=][ \t]*(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\r\n]*)"""
)


def _remaining(deadline):
    seconds = deadline - monotonic()
    if seconds <= 0:
        raise TimeoutError
    return seconds


def _checked_dir(path):
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts or not path.is_dir():
        raise ValueError("Thư mục không hợp lệ.")
    for directory in (*reversed(path.parents), path):
        if winfs.is_reparse_point(directory):
            raise ValueError("Thư mục chứa reparse point.")
    return path.resolve(strict=True)


def _profile_dir(profile, home, override, roots=None, deadline=None, write=True):
    return cline_profiles.resolve_native_or_cloud(profile, home, override, _checked_dir, _ACCOUNT, _PROFILE, _BACKUP,
                                                  roots=roots, deadline=deadline, write=write)


def _resolve_profile(profile, home, env, cline_dir, roots=None, deadline=None, write=True):
    extra = {"CLINE_DIR": os.fspath(cline_dir)} if cline_dir is not None else None
    child_env = process.safe_env(base=env, extra=extra)
    if extra is not None and child_env.get("CLINE_DIR") != extra["CLINE_DIR"]:
        raise ValueError("CLINE_DIR không hợp lệ.")
    override = child_env.get("CLINE_DIR") if extra is not None or profile == "cline" else None
    selected = _profile_dir(profile, _checked_dir(home), override, roots=roots, deadline=deadline, write=write)
    child_env.pop("CODEX_HOME", None)
    return selected, process.safe_env(base=child_env, extra={"CLINE_DIR": str(selected)})


def check_cline_status(profile="cline", *, home=None, cline_dir=None, env=None, roots=None):
    """Report whether CLI discovery and profile directory checks pass."""
    try:
        home = Path.home() if home is None else Path(home)
        _resolve_profile(profile, home, env, cline_dir, roots=roots, write=False)
        if discovery.find_cline_cli(home=home):
            return {"status": "ready", "engine": "cline", "account": profile}
    except (OSError, RuntimeError, TypeError, ValueError):
        pass
    return {"status": "unavailable", "engine": "cline"}


_valid_session = bridge_events.is_valid_session


def _check_budget(state_root, cwd, resume):
    check = bridge_budget.check_run_budget(state_root, cwd, "cline", resume)
    if not check.get("ok", True):
        return check.get("exit_code") or bridge_budget.EXIT_BUDGET_EXCEEDED
    return 0


def _read_session(profile_dir, scratch, deadline, *, session=None, pid=None, started=None):
    """Query only session metadata. Replay any WAL on a private copy."""
    _remaining(deadline)
    source = _checked_dir(profile_dir / "data" / "db") / "sessions.db"
    with TemporaryDirectory(dir=scratch) as directory:
        snapshot = Path(directory) / "sessions.db"
        snapshot.write_bytes(winfs.read_bytes_safe(source))
        try:
            wal = winfs.read_bytes_safe(source.with_name("sessions.db-wal"))
        except FileNotFoundError:
            pass
        else:
            snapshot.with_name("sessions.db-wal").write_bytes(wal)
        uri = snapshot.as_uri() + "?mode=rw"
        with closing(sqlite3.connect(uri, uri=True, timeout=_remaining(deadline))) as db:
            db.set_progress_handler(lambda: monotonic() >= deadline, 1000)
            db.execute("PRAGMA trusted_schema=OFF")
            if pid is not None and session is not None:
                query, args = "pid = ? AND session_id = ?", (pid, session)
            elif session is not None:
                query, args = "session_id = ?", (session,)
            else:
                query, args = "pid = ? AND started_at >= ?", (pid, started)
            rows = db.execute("SELECT session_id, cwd FROM sessions WHERE is_subagent = 0 AND " + query + " LIMIT 2", args).fetchall()
    _remaining(deadline)
    if len(rows) != 1 or not _valid_session(rows[0][0]):
        raise ValueError("Không xác minh được session trong profile.")
    session, cwd = rows[0]
    return session, _checked_dir(cwd)


def _redact(text, prompt, secrets=()):
    tokens = {v for s in secrets if isinstance(s, str) and s
              for e in (s, json.dumps(s)[1:-1]) for v in (e, e.replace("/", r"\/"))}
    if isinstance(prompt, str) and prompt:
        tokens.update((prompt, prompt.replace("\r\n", "\n")))
    for token in sorted(tokens, key=len, reverse=True):
        text = text.replace(token, "[REDACTED]")
    return _SECRET.sub("[REDACTED]", _CONTROL.sub("", text))


def _result(profile, cwd, attempt):
    return dict(status="done", exit_code=1, cli_rc=None, reason="ERROR", engine="cline",
                account=profile, run_cwd=str(cwd), effects="none", safe_retry=False,
                log=str(attempt / "worker.log") if attempt is not None else None)


def run_cline(prompt, *, cwd=None, profile="cline", home=None, cline_dir=None, env=None,
              timeout_s=600.0, deadline=None, thinking="low", plan=False, worktree=False,
              raw=False, resume=None, attempt=None, sandbox=None, max_tool_tokens=None,
              roots=None):
    """Run Cline and return a bridge result with sanitized final_text on success."""
    cwd = Path.cwd() if cwd is None else Path(cwd).absolute()
    home = Path.home() if home is None else Path(home)
    attempt = Path(attempt) if attempt is not None else None
    result = _result(profile, cwd, attempt)
    if plan or sandbox == "read-only":
        return dict(result, reason="SANDBOX_UNSUPPORTED")
    try:
        if not math.isfinite(timeout_s) or timeout_s <= 0:
            raise ValueError("Timeout phải lớn hơn 0.")
        if deadline is not None and (not isinstance(deadline, (int, float)) or not math.isfinite(deadline)):
            return result
        local_deadline = monotonic() + timeout_s
        deadline = local_deadline if deadline is None else min(deadline, local_deadline)
        if thinking not in _THINKING:
            raise ValueError("Cờ chế độ Cline không hợp lệ.")
        if max_tool_tokens is not None and (type(max_tool_tokens) is not int or max_tool_tokens < 1):
            raise ValueError("Invalid tool token limit.")
        tool_limit = bridge_events.resolve_engine_tool_limit("cline", max_tool_tokens, env=env)
        if isinstance(prompt, str):
            prompt = prompt.encode("utf-8")
        if not isinstance(prompt, bytes) or not prompt.strip() or b"\0" in prompt:
            raise ValueError("Prompt không hợp lệ.")
        prompt_text = prompt.decode("utf-8")
        if resume is not None and not _valid_session(resume):
            raise ValueError("Cần ID session cụ thể.")
        cwd = cwd.resolve(strict=True)
        if not cwd.is_dir():
            raise ValueError("CWD không hợp lệ.")
        result["run_cwd"] = str(cwd)
        profile_dir, child_env = _resolve_profile(profile, home, env, cline_dir, roots=roots, deadline=deadline)
        command = discovery.find_cline_cli(home=home)
        if command is None:
            result.update(exit_code=75, reason="UNAVAILABLE", safe_retry=True)
            return result
        is_cloud = cline_profiles.is_cloud_profile(profile)
        secrets = tuple(cline_profiles.profile_secrets(profile_dir)) if is_cloud else ()
        if is_cloud and not secrets:
            return result

        with TemporaryDirectory(prefix="cline-", dir=attempt) as directory:
            scratch = Path(directory).resolve(strict=True)
            winfs.ensure_private_dir(scratch)
            worktrees = profile_dir / "worktrees"
            if resume is not None:
                _, previous_cwd = _read_session(profile_dir, scratch, deadline, session=resume)
                if previous_cwd != cwd and not (worktree and previous_cwd.is_relative_to(worktrees)):
                    raise ValueError("Session không khớp CWD.")
            temp = str(scratch)
            child_env = process.safe_env(base=child_env, extra={"TEMP": temp, "TMP": temp, "TMPDIR": temp})
            argv = [*command, "--config", str(profile_dir), "--data-dir", str(profile_dir / "data"),
                    "--cwd", str(cwd), "--timeout", str(math.ceil(_remaining(deadline))),
                    "--thinking", thinking, "--json"]
            if worktree:
                argv.append("--worktree")
            if resume is not None:
                argv.extend(("--id", resume))
            result["effects"] = "unknown"
            pid_file = scratch / "cli.pid"
            managed = [sys.executable, "-I", "-B", "-c", _PID_LAUNCHER, str(pid_file), str(tool_limit), *argv]
            started = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            child = process.run_managed(managed, cwd=cwd, env=child_env,
                                        stdin_bytes=bridge_events.wrap_prompt(prompt, raw=raw),
                                        timeout_s=_remaining(deadline))
            result["cli_rc"] = child.returncode
            if child.timed_out or child.returncode == 124:
                raise TimeoutError
            if child.returncode in (130, 0xC000013A, -1073741510):
                result.update(exit_code=130, reason="CANCELLED")
                return result
            parsed_session, final, err, has_iteration, usage = bridge_events.parse_cline_events(child.stdout)
            result["usage"] = {**usage, "thinking": thinking}
            if child.returncode != 0 or child.truncated_stdout or err:
                if (child.returncode not in cline_profiles.NON_QUOTA_RCS
                        and not child.truncated_stdout and not child.truncated_stderr):
                    is_quota, safe = cline_profiles.classify_cline_quota(
                        child.stdout, child.stderr, out_tok=usage["out_tok"], has_iteration=has_iteration)
                    if is_quota:
                        result.update(exit_code=75, reason="QUOTA",
                                      effects="none" if safe else "unknown", safe_retry=safe)
                return result
            if parsed_session:
                session, run_cwd = _read_session(profile_dir, scratch, deadline, session=parsed_session)
            elif has_iteration:
                pid = int(winfs.read_bytes_safe(pid_file, max_bytes=32))
                session, run_cwd = _read_session(profile_dir, scratch, deadline, session=resume, pid=pid, started=started)
            else:
                return result
            if resume is not None and resume != session:
                return result
            if run_cwd != cwd and not (worktree and run_cwd.is_relative_to(worktrees)):
                return result
            if worktree and not run_cwd.is_relative_to(worktrees):
                return result
            answer = _redact(final, prompt_text, secrets) if final is not None else None
            _remaining(deadline)
            result.update(exit_code=0, reason=None, session=session, run_cwd=str(run_cwd), final_text=answer)
    except KeyboardInterrupt:
        result.update(exit_code=130, reason="CANCELLED")
    except TimeoutError:
        result.update(exit_code=124, reason="TIMEOUT")
    except cline_profiles.ProfileUnavailableError:
        result.update(exit_code=75, reason="UNAVAILABLE", safe_retry=True)
    except (OSError, RuntimeError, OverflowError, TypeError, ValueError, sqlite3.Error):
        if isinstance(deadline, (int, float)) and monotonic() >= deadline:
            result.update(exit_code=124, reason="TIMEOUT")
    return result


def execute(ctx):
    """Execute inside a caller-owned slot and persist the sanitized answer."""
    options = ctx.options
    account = (options.get("profile") or ctx.pool.get("profile") or
               ctx.pool.get("account") or ctx.pool.get("id") or "cline")
    cwd = Path(options.get("cwd") or Path.cwd()).resolve()
    resume = options.get("resume")
    result = _result(account, cwd, ctx.attempt)
    if options.get("plan") or options.get("sandbox") == "read-only":
        return dict(result, reason="SANDBOX_UNSUPPORTED")
    try:
        if resume is not None:
            if not _valid_session(resume):
                result.update(exit_code=1, reason="EXPLICIT_SESSION_REQUIRED")
                return result
            if bridge_state.check_resume(ctx.roots, cwd, "cline", resume, ctx.deadline) != account:
                result.update(exit_code=1, reason="SESSION_ACCOUNT_MISMATCH")
                return result
            if code := _check_budget(ctx.roots.state, cwd, resume):
                result.update(exit_code=code, reason="BUDGET_EXCEEDED")
                return result
        # Reserve part of the shared deadline for binding and publishing the attempt.
        remaining = _remaining(ctx.deadline)
        result = run_cline(ctx.prompt, cwd=cwd, profile=account, home=ctx.roots.home, roots=ctx.roots,
                           deadline=ctx.deadline - min(0.25, remaining / 10), timeout_s=options.get("timeout", remaining),
                           thinking=options.get("thinking", "low"), resume=resume, sandbox=options.get("sandbox"),
                           raw=options.get("raw", False), worktree=options.get("worktree", False), attempt=ctx.attempt,
                           max_tool_tokens=options.get("max_tool_tokens"))
        if result["reason"] == "QUOTA" and ctx.lease is not None:
            bridge_slots.cooldown(ctx.roots, ctx.lease.pool, 1800, ctx.deadline)
        if result["exit_code"] == 0:
            if not cline_profiles.is_cloud_profile(account):
                bridge_state.bind_session(ctx.attempt.parent.parent, result["session"], account, ctx.deadline)
            if result["final_text"] is not None:
                answer = ctx.attempt / "answer.json"
                payload = json.dumps({"final_text": result["final_text"]}).encode("ascii")
                _remaining(ctx.deadline)
                winfs.atomic_write_bytes(answer, payload)
                result["final_text_file"] = str(answer)
    except TimeoutError:
        result.update(exit_code=124, reason="TIMEOUT")
    except (OSError, ValueError):
        result.update(exit_code=1, reason="ERROR")
    if result["exit_code"] != 0:
        result.pop("final_text", None)
    return result


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse messages can contain raw CLI arguments.
        super().error("Tham số Cline không hợp lệ.")


def main(argv):
    parser = _Parser(prog="cline-bridge")
    parser.add_argument("prompt", nargs="*")
    parser.add_argument("--file", type=Path)
    parser.add_argument("--cwd", type=Path, default=Path.cwd())
    parser.add_argument("--profile", default="cline")
    parser.add_argument("--timeout", type=float, default=600.0)
    parser.add_argument("--thinking", choices=_THINKING, default="low")
    parser.add_argument("--resume")
    parser.add_argument("--max-tool-tokens", type=int, default=None)
    parser.add_argument("--sandbox", choices=("read-only", "workspace-write"))
    for flag in ("plan", "worktree", "raw", "json", "last", "status"):
        parser.add_argument("--" + flag, action="store_true")
    try:
        args = parser.parse_args(argv)
    except SystemExit as error:
        return error.code
    try:
        roots = paths.roots()
        if args.last:
            sys.stdout.write(bridge_state.view(roots, args.cwd, "last"))
            return 0
        if not args.status and (args.plan or args.sandbox == "read-only"):
            print("[cline-bridge] SANDBOX_UNSUPPORTED", file=sys.stderr)
            return 1
        if args.resume is not None and not args.status:
            if not _valid_session(args.resume):
                print("[cline-bridge] EXPLICIT_SESSION_REQUIRED", file=sys.stderr)
                return 1
            if args.timeout <= 0 or not math.isfinite(args.timeout):
                return 1
            bound = bridge_state.check_resume(roots, args.cwd, "cline", args.resume, monotonic() + args.timeout)
            if bound != args.profile:
                print("[cline-bridge] SESSION_ACCOUNT_MISMATCH", file=sys.stderr)
                return 1
            if code := _check_budget(roots.state, args.cwd, args.resume):
                print("[cline-bridge] BUDGET_EXCEEDED", file=sys.stderr)
                return code
        status = check_cline_status(args.profile, home=roots.home, roots=roots)
        if args.status:
            print(json.dumps(status))
        if status["status"] != "ready":
            if not args.status:
                print("[cline-bridge] CLI hoặc profile chưa khả dụng.", file=sys.stderr)
            return 75
        if args.status:
            return 0
        if args.timeout <= 0 or not math.isfinite(args.timeout):
            return 1
        deadline = monotonic() + args.timeout
        if args.file is not None:
            prompt = args.file.read_bytes()
        elif args.prompt:
            prompt = " ".join(args.prompt).encode("utf-8")
        elif not sys.stdin.isatty():
            prompt = sys.stdin.buffer.read()
        else:
            prompt = b""
        if not prompt.strip():
            print("[cline-bridge] Prompt trống.", file=sys.stderr)
            return 1

        pool = {"id": args.profile, "capacity": 1}
        with bridge_slots.acquire(roots, [pool], deadline) as lease:
            run = bridge_state.start_run(roots, args.cwd, "cline", deadline)
            attempt = bridge_state.new_attempt(run, 1, args.profile, args.cwd, deadline)
            ctx = argparse.Namespace(roots=roots, options=vars(args), prompt=prompt,
                                     pool=pool, lease=lease, attempt=attempt, deadline=deadline)
            result = execute(ctx)
            bridge_state.finish(attempt, result, False, deadline)
        if result["exit_code"] == 0:
            if args.json:
                print(json.dumps({"type": "run_result", "sessionId": result["session"], "finishReason": "completed", "text": result["final_text"]}))
            elif result["final_text"] is not None:
                print(result["final_text"])
        else:
            print(f"[cline-bridge] {result['reason']}", file=sys.stderr)
        return result["exit_code"]
    except KeyboardInterrupt:
        return 130
    except TimeoutError:
        print("[cline-bridge] TIMEOUT", file=sys.stderr)
        return 124
    except (OSError, RuntimeError, ValueError):
        print("[cline-bridge] Không thể hoàn thành tác vụ.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
