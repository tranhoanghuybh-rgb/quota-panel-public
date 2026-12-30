"""Native Codex worker and quota adapter."""

import argparse, json, math, os, re, subprocess, sys
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, time
from types import SimpleNamespace
from uuid import uuid4

if __package__:
    from . import (bridge_budget, bridge_events, bridge_slots, bridge_state,
                   discovery, paths, process, registry, winfs)
else:
    import bridge_budget, bridge_events, bridge_slots, bridge_state, discovery, paths, process, registry, winfs

_ROLES = {"arch": ("gpt-6.3-astra", "medium"), "code": ("gpt-6.2-sol", "low"),
          "ui": ("gpt-6.1-terra", "low"), "fast": ("gpt-6-luna", "low")}
_SANDBOXES = ("read-only", "workspace-write", "danger-full-access")
_ACCOUNT = re.compile(r"acc[1-9][0-9]{0,8}")
_SESSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
_MAX_PROMPT = 2 * 1024 * 1024
_FILE_AUTH = ["-c", 'cli_auth_credentials_store="file"']
_QUOTA_CODES = {"usage_limit_reached", "rate_limit_exceeded", "insufficient_quota",
                "quota_exhausted", "rate_limit_reached"}
_QUOTA_TEXT = re.compile(r"(?i)\b(?:usage[_ ]limit(?: has been)?[_ ]reached|"
                         r"you(?:'ve| have) hit your usage limit|quota[_ ]exhausted|"
                         r"rate_limit_exceeded|insufficient_quota)\b")
_USAGE = dict(in_tok="input_tokens", cached_tok="cached_input_tokens",
              out_tok="output_tokens", reason_tok="reasoning_output_tokens")
_redact = bridge_events.redact_value


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, _message):
        # argparse's default diagnostic can echo an unrecognized positional prompt.
        raise BridgeError("INVALID_ARGUMENTS")


class BridgeError(ValueError):
    def __init__(self, reason, exit_code=1):
        super().__init__(reason)
        self.reason, self.exit_code = reason, exit_code


def _remaining(deadline):
    remaining = deadline - monotonic()
    if not math.isfinite(remaining) or remaining <= 0:
        raise BridgeError("TIMEOUT", 124)
    return remaining


def _profile(r, account):
    if not _ACCOUNT.fullmatch(account):
        raise BridgeError("INVALID_ACCOUNT")
    return r.home / (".codex" if account == "acc1" else f".codex-{account}")


def _session_id(session):
    if not _SESSION.fullmatch(session) or session.casefold() == "last":
        raise BridgeError("EXPLICIT_SESSION_REQUIRED")
    return session


def _check_budget(state_root, cwd, resume):
    check = bridge_budget.check_run_budget(state_root, cwd, "codex", resume)
    if not check.get("ok", True):
        raise BridgeError("BUDGET_EXCEEDED", check.get("exit_code") or bridge_budget.EXIT_BUDGET_EXCEEDED)


def _cli(home):
    command = discovery.find_codex_cli(home=home)
    if not command:
        raise BridgeError("UNAVAILABLE", 75)
    return command


def _env(profile, temp):
    if not profile.is_absolute() or not profile.is_dir() or winfs.is_reparse_point(profile):
        raise BridgeError("INVALID_PROFILE")
    return process.safe_env(extra={"CODEX_HOME": str(profile), "TEMP": temp, "TMP": temp,
                                   "TMPDIR": temp})


def _quota_worker(command):
    # The outer managed process owns the Job. Keep the server's stdin open until it replies.
    with subprocess.Popen(command + _FILE_AUTH + ["app-server"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        def send(packet):
            child.stdin.write(json.dumps(packet).encode("utf-8") + b"\n")
            child.stdin.flush()

        try:
            send({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "quota-panel", "version": "1"}}})
            for _ in range(256):
                line = child.stdout.readline(1_048_577)
                if not line or len(line) > 1_048_576:
                    return 1
                reply = json.loads(line)
                if reply.get("id") == 1:
                    if "result" not in reply:
                        return 1
                    send({"method": "initialized"})
                    send({"id": 2, "method": "account/rateLimits/read"})
                if reply.get("id") == 2:
                    result = reply.get("result") or {}
                    if isinstance(result.get("rateLimits"), dict):
                        print(json.dumps(result["rateLimits"]))
                        return 0
                    return 1
        finally:
            if child.poll() is None:
                child.kill()
    return 1


def check_codex_quota(profile_home, *, timeout_s=15.0):
    """Return a ready, exhausted, timeout or unknown status for the selected profile."""
    profile = Path(profile_home)
    deadline = monotonic() + timeout_s
    try:
        with TemporaryDirectory(prefix="codex-bridge-") as temp:
            env = _env(profile, temp)
            command = [sys.executable, "-B", "-E", "-s", str(Path(__file__).resolve()),
                       "_quota-worker", *_cli(profile.parent)]
            result = process.run_managed(command, cwd=profile, env=env, timeout_s=_remaining(deadline),
                                         max_stdout=1_048_576, max_stderr=4096)
        if result.timed_out:
            return {"status": "timeout"}
        if result.returncode != 0 or result.truncated_stdout:
            return {"status": "unknown"}
        limits = json.loads(result.stdout)
        windows = [limits.get(key) for key in ("primary", "secondary")]
        windows = [window for window in windows if isinstance(window, dict)
                   and type(window.get("usedPercent")) in (int, float)]
        exhausted = [window for window in windows if window["usedPercent"] >= 100]
        if exhausted:
            now = time()
            resets = [window["resetsAt"] for window in exhausted
                      if type(window.get("resetsAt")) is int and window["resetsAt"] > now]
            return {"status": "exhausted", "resets_at": max(resets, default=None)}
        return {"status": "ready" if windows else "unknown"}
    except BridgeError as error:
        return {"status": "timeout" if error.exit_code == 124 else "unknown"}
    except (OSError, ValueError, AttributeError, RecursionError):
        return {"status": "unknown"}


def _exec_output(result, usage, json_output):
    data = result.stdout
    if result.truncated_stdout:
        data = data[:data.rfind(b"\n") + 1]
    lines, session, started_work = [], None, False
    stderr = result.stderr.decode("utf-8", "replace")
    quota = bool(_QUOTA_TEXT.search(stderr))
    for line in data.decode("utf-8", "replace").split("\n"):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                started_work = True
                continue
            cleaned = _redact(event)
        except (ValueError, RecursionError):
            started_work = True
            continue
        kind = event.get("type")
        if kind not in ("thread.started", "turn.started", "error", "turn.failed"):
            started_work = True
        if kind == "thread.started":
            candidate = event.get("thread_id")
            if isinstance(candidate, str) and _SESSION.fullmatch(candidate) and candidate.casefold() != "last":
                session = candidate
        elif kind == "turn.completed" and isinstance(event.get("usage"), dict):
            usage["turns"] += 1
            for field, key in _USAGE.items():
                count = event["usage"].get(key)
                if type(count) is int and count >= 0:
                    usage[field] += count
        elif kind in ("turn.failed", "error"):
            error = event.get("error", event)
            if isinstance(error, dict):
                code, message = error.get("code"), error.get("message")
                quota |= isinstance(code, str) and code.casefold() in _QUOTA_CODES
                quota |= isinstance(message, str) and bool(_QUOTA_TEXT.search(message))
        if json_output:
            lines.append(json.dumps(cleaned, ensure_ascii=True))
        elif kind == "item.completed":
            item = cleaned.get("item")
            if isinstance(item, dict) and item.get("type") == "agent_message":
                if isinstance(item.get("text"), str):
                    lines.append(item["text"])
    return "\n".join(lines), _redact(stderr) if not result.truncated_stderr else "", session, quota, started_work


def _make_worktree(cwd, target, env, deadline):
    git = discovery.find_git_exe()
    if not git:
        raise BridgeError("UNAVAILABLE", 75)
    if not target.is_absolute() or os.path.lexists(target):
        raise BridgeError("INVALID_WORKTREE")
    hooks = "NUL" if os.name == "nt" else "/dev/null"
    created = process.run_managed(
        [git, "-c", f"core.hooksPath={hooks}", "worktree", "add", "--detach", "--",
         str(target), "HEAD"], cwd=cwd, env=env, timeout_s=_remaining(deadline))
    if created.timed_out:
        raise BridgeError("TIMEOUT", 124)
    if created.returncode != 0:
        raise BridgeError("WORKTREE_FAILED")
    return target


def run_codex(prompt, *, cwd, profile_home, timeout_s=1800.0, plan=False,
              thinking=None, resume=None, worktree=False, sandbox=None, role="code",
              model=None, allow_high=False, with_agents_md=None, max_tool_tokens=None,
              with_user_config=False, persist=False, image=(), raw=False,
              json_output=False, worktree_dir=None):
    """Run one attempt and return sanitized output, status and usage."""
    deadline = monotonic() + timeout_s
    _remaining(deadline)
    if resume is not None:
        _session_id(resume)
    if (sandbox is not None and sandbox not in _SANDBOXES
            or plan and sandbox not in (None, "read-only")
            or worktree and resume is not None):
        raise BridgeError("INCOMPATIBLE_OPTIONS")
    if not isinstance(prompt, bytes) or not prompt.strip() or len(prompt) > _MAX_PROMPT:
        raise BridgeError("INVALID_PROMPT")
    if role not in _ROLES or thinking not in (None, "low", "medium", "high"):
        raise BridgeError("INVALID_ROLE_OR_THINKING")
    if max_tool_tokens is not None and (type(max_tool_tokens) is not int or max_tool_tokens < 1):
        raise BridgeError("INVALID_TOOL_TOKEN_LIMIT")
    max_tool_tokens = bridge_events.resolve_engine_tool_limit("codex", max_tool_tokens)

    cwd, profile = Path(cwd).resolve(strict=True), Path(profile_home)
    if not cwd.is_dir():
        raise BridgeError("INVALID_CWD")
    command = _cli(profile.parent)
    default_model, default_thinking = _ROLES[role]
    model = model or default_model
    thinking = thinking or default_thinking
    if thinking == "high" and not allow_high:
        thinking = "medium"
    sandbox = "read-only" if plan else sandbox or "workspace-write"
    usage = dict(role=role, model=model, thinking=thinking, turns=0, **dict.fromkeys(_USAGE, 0))
    args = ["exec", "-s", sandbox, "--skip-git-repo-check", "--color", "never", "-m", model,
            "-c", 'approval_policy="never"', "-c", f'model_reasoning_effort="{thinking}"',
            "-c", f"tool_output_token_limit={max_tool_tokens}", *_FILE_AUTH]
    if os.name == "nt" and sandbox != "danger-full-access":
        args += ["-c", 'windows.sandbox="elevated"']
    if not with_user_config:
        args += ["--ignore-user-config"]
    if with_agents_md is False or with_agents_md is None and role in ("ui", "fast"):
        args += ["-c", "project_doc_max_bytes=0"]
    if resume is None and not persist:
        args.append("--ephemeral")
    for item in image:
        args += ["-i", str((cwd / item).resolve(strict=True))]
    args += ["--json"]
    args += ["resume", resume, "-"] if resume is not None else ["-"]
    with TemporaryDirectory(prefix="codex-bridge-") as temp:
        env = _env(profile, temp)
        if worktree:
            target = Path(worktree_dir) if worktree_dir else profile / f"worktree-{uuid4().hex}"
            cwd = _make_worktree(cwd, target, env, deadline)
        # A rejected sandbox option is a terminal CLI error.
        stdin_payload = bridge_events.wrap_prompt(prompt, raw=raw)
        result = process.run_managed(command + args, cwd=cwd, env=env, stdin_bytes=stdin_payload,
                                     timeout_s=_remaining(deadline), max_stdout=8_388_608)
    output, stderr, session, quota, started_work = _exec_output(result, usage, json_output)
    safe_retry = False
    if result.timed_out:
        code, reason = 124, "TIMEOUT"
    elif result.returncode != 0:
        code, reason = (75, "QUOTA_EXHAUSTED") if quota else (result.returncode or 1, "CODEX_FAILED")
        safe_retry = quota and not started_work and not result.truncated_stdout and not result.truncated_stderr
    elif result.truncated_stdout:
        code, reason = 1, "OUTPUT_LIMIT"
    else:
        code, reason = 0, None
    return dict(status="done", exit_code=code, cli_rc=result.returncode, reason=reason,
                engine="codex", run_cwd=str(cwd), effects="none" if safe_retry else "unknown",
                safe_retry=safe_retry, usage=usage, output=output, stderr=stderr, session=session)


def execute(ctx):
    """Run inside the caller's reserved slot and enforce project/account session binding."""
    options = ctx.options
    row = ctx.pool
    account = row.get("account") or options.get("account", "auto")
    if account == "auto" and re.fullmatch(r"codex[1-9][0-9]{0,8}", row.get("id", "")):
        account = "acc" + row["id"][5:]
    cwd = Path(options["cwd"])
    resume = options.get("resume")
    record = dict(status="done", engine="codex", account=account, run_cwd=str(cwd),
                  log=str(ctx.attempt / "worker.log"), effects="none", safe_retry=False)
    try:
        if resume is not None:
            bound = bridge_state.check_resume(ctx.roots, cwd, "codex", _session_id(resume), ctx.deadline)
            if account not in ("auto", bound):
                raise BridgeError("SESSION_ACCOUNT_MISMATCH")
            account = record["account"] = bound
            _check_budget(ctx.roots.state, cwd, resume)
        supported = ("plan", "thinking", "resume", "worktree", "sandbox", "role", "model",
                     "allow_high", "with_agents_md", "max_tool_tokens", "with_user_config",
                     "persist", "image", "raw")
        record.update(run_codex(ctx.prompt, cwd=cwd, profile_home=_profile(ctx.roots, account),
                                timeout_s=_remaining(ctx.deadline), json_output=options.get("json", False),
                                worktree_dir=ctx.attempt / "worktree",
                                **{key: options[key] for key in supported if key in options}))
        if record.get("exit_code") == 75 and record.get("reason") == "QUOTA_EXHAUSTED":
            cd_id = row.get("id") or f"codex{account.removeprefix('acc')}"
            bridge_slots.cooldown(ctx.roots, cd_id, int(os.environ.get("BRIDGE_COOLDOWN_SEC", "1800")), ctx.deadline)
        if record["session"] and (options.get("persist") or resume):
            bridge_state.bind_session(ctx.attempt.parent.parent, record["session"], account, ctx.deadline)
    except BridgeError as error:
        record.update(exit_code=error.exit_code, reason=error.reason)
    except TimeoutError:
        record.update(exit_code=124, reason="TIMEOUT")
    except (OSError, ValueError):
        record.update(exit_code=1, reason="CODEX_BRIDGE_ERROR")
    record.setdefault("cli_rc", None)
    return record


def login(r, account, d):
    """Start official browser login in the selected profile."""
    profile = _profile(r, account)
    command = _cli(r.home)
    winfs.ensure_private_dir(profile)
    with TemporaryDirectory(prefix="codex-bridge-") as temp:
        try:
            result = subprocess.run(command + _FILE_AUTH + ["login"],
                                    cwd=profile, env=_env(profile, temp), timeout=_remaining(d))
        except subprocess.TimeoutExpired:
            return 124
    return result.returncode if result.returncode is not None else 1


def _accounts(r, account):
    for row in registry.read_pools(r)["rows"]:
        if row["pool"] == "codex" and row["enabled"]:
            candidate = "acc" + row["id"].removeprefix("codex")
            if account in ("auto", candidate):
                yield candidate, row


def _parser():
    parser = _ArgumentParser(prog="codex-bridge", allow_abbrev=False)
    parser.add_argument("prompt", nargs="?")
    parser.add_argument("--file", type=Path)
    parser.add_argument("--cwd", type=Path, default=Path.cwd())
    parser.add_argument("--timeout", type=float, default=1800.0)
    parser.add_argument("--account", default="auto")
    parser.add_argument("--role", choices=_ROLES, default="code")
    parser.add_argument("--thinking", choices=("low", "medium", "high"))
    parser.add_argument("--sandbox", choices=_SANDBOXES)
    parser.add_argument("--model")
    parser.add_argument("--resume")
    parser.add_argument("--max-tool-tokens", type=int, default=None)
    parser.add_argument("-i", "--image", action="append", default=[])
    for flag in ("plan", "allow-high", "worktree", "raw", "json", "with-user-config", "persist"):
        parser.add_argument("--" + flag, action="store_true")
    docs = parser.add_mutually_exclusive_group()
    docs.add_argument("--with-agents-md", action="store_true", default=None)
    docs.add_argument("--no-agents-md", action="store_false", dest="with_agents_md")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--login")
    actions.add_argument("--reset-cooldown", nargs="?", const="")
    for flag in ("add-account", "status", "usage", "last"):
        actions.add_argument("--" + flag, action="store_true")
    return parser


def _main(options):
    deadline = monotonic() + options["timeout"]
    _remaining(deadline)
    r = paths.roots()
    cwd = options["cwd"].resolve(strict=True)
    account, resume = options["account"], options["resume"]
    if account != "auto":
        _profile(r, account)
    if resume is not None:
        bound = bridge_state.check_resume(r, cwd, "codex", _session_id(resume), deadline)
        if account not in ("auto", bound):
            raise BridgeError("SESSION_ACCOUNT_MISMATCH")
        account = bound
        _check_budget(r.state, cwd, resume)
    if options["add_account"]:
        _cli(r.home)
        index = 1
        while True:
            _remaining(deadline)
            candidate = f"acc{index}"
            try:
                _profile(r, candidate).mkdir(mode=0o700)
            except FileExistsError:
                index += 1
                continue
            return login(r, candidate, deadline)
    if options["login"]:
        return login(r, options["login"], deadline)
    if options["last"] or options["usage"]:
        print(bridge_state.view(r, cwd, "last" if options["last"] else "usage"), end="")
        return 0
    if options["reset_cooldown"] is not None:
        key = options["reset_cooldown"]
        if key not in ("", "codex") and not _ACCOUNT.fullmatch(key) and not re.fullmatch(
                r"codex[1-9][0-9]{0,8}", key):
            raise BridgeError("INVALID_COOLDOWN_KEY")
        target = f"codex{key[3:]}" if _ACCOUNT.fullmatch(key) else (key or "codex")
        bridge_slots.reset(r, target, deadline)
        return 0

    accounts = list(_accounts(r, account))
    if options["status"]:
        print(json.dumps([dict(account=item, **check_codex_quota(
            _profile(r, item), timeout_s=min(15.0, _remaining(deadline)))) for item, _ in accounts]))
        return 0
    _cli(r.home)
    source, prompt = options.pop("file"), options.pop("prompt")
    if source is not None:
        if prompt is not None:
            raise BridgeError("INCOMPATIBLE_OPTIONS")
        prompt = winfs.read_bytes_safe(source.resolve(strict=True), _MAX_PROMPT)
    else:
        prompt = prompt.encode("utf-8") if prompt is not None else sys.stdin.buffer.read(_MAX_PROMPT + 1)
    if not prompt.strip() or len(prompt) > _MAX_PROMPT:
        raise BridgeError("INVALID_PROMPT")
    for account, row in accounts:
        quota = check_codex_quota(_profile(r, account), timeout_s=min(15.0, _remaining(deadline)))
        if quota["status"] != "exhausted":
            break
    else:
        raise BridgeError("UNAVAILABLE", 75)

    with bridge_slots.acquire(r, [row], deadline):
        run = bridge_state.start_run(r, cwd, "codex", deadline)
        attempt = bridge_state.new_attempt(run, 1, account, cwd, deadline)
        # Reserve part of the same deadline to finalize state and release the lease.
        attempt_deadline = deadline - min(0.5, _remaining(deadline) / 5)
        result = execute(SimpleNamespace(roots=r, options=dict(options, cwd=cwd, account=account),
                                         prompt=prompt, pool=row, attempt=attempt,
                                         deadline=attempt_deadline))
        bridge_state.finish(attempt, result, False, deadline)
    if result.get("output"):
        print(result["output"])
    if result.get("stderr"):
        print(result["stderr"], file=sys.stderr, end="")
    if result["reason"]:
        print(f"[codex-bridge] {result['reason']}", file=sys.stderr)
    if "usage" in result:
        print(bridge_events.format_usage_line("codex", account, result["usage"]), file=sys.stderr)
    return result["exit_code"]


def main(argv):
    try:
        options = vars(_parser().parse_args(argv))
        return _main(options)
    except SystemExit as error:
        return 0 if error.code == 0 else 1
    except KeyboardInterrupt:
        return 130
    except BridgeError as error:
        print(f"[codex-bridge] {error.reason}", file=sys.stderr)
        return error.exit_code
    except bridge_slots.SlotUnavailableError as error:
        print(f"[codex-bridge] {error.reason}", file=sys.stderr)
        return error.exit_code
    except TimeoutError:
        print("[codex-bridge] TIMEOUT", file=sys.stderr)
        return 124
    except (OSError, ValueError):
        print("[codex-bridge] CODEX_BRIDGE_ERROR", file=sys.stderr)
        return 1


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "_quota-worker":
        try:
            sys.exit(_quota_worker(sys.argv[2:]))
        except (OSError, ValueError, AttributeError, RecursionError):
            sys.exit(1)
    sys.exit(main(sys.argv[1:]))
