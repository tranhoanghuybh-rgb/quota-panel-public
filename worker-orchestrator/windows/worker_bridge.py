"""Route Windows worker tasks through the shared pool, slot and run APIs."""

import argparse, json, math, re, sqlite3, sys
from importlib import import_module
from pathlib import Path
from time import monotonic, sleep


def _mod(name):
    return import_module(f".{name}", __package__) if __package__ else import_module(name)

api_bridge, bridge_budget, bridge_events, bridge_pools, bridge_slots = map(
    _mod, ("api_bridge", "bridge_budget", "bridge_events", "bridge_pools", "bridge_slots"))
bridge_state, claude_bridge, cline_bridge, cline_profiles, codex_bridge = map(
    _mod, ("bridge_state", "claude_bridge", "cline_bridge", "cline_profiles", "codex_bridge"))
gemini_bridge, native_profiles, paths, routing, winfs = map(
    _mod, ("gemini_bridge", "native_profiles", "paths", "routing", "winfs"))

_ADAPTERS = {"codex": codex_bridge, "cline": cline_bridge, "claude": claude_bridge,
             "gemini": gemini_bridge, "openai-compatible": api_bridge}
_NATIVE_CLI = ("claude", "gemini")
_MAX_PROMPT = 2 * 1024 * 1024
_RUNTIME_FIELDS = ("id", "pool", "engine", "status", "reason", "capabilities",
                   "capacity", "load", "cooldown_remaining_seconds")
_ROLES = ("arch", "code", "ui", "fast")


class _Parser(argparse.ArgumentParser):
    def error(self, _message):
        raise ValueError("INVALID_OPTIONS")


def status(r, d):
    """Return the installation status used by RPC."""
    return _mod("setup").request(r, "setup.status", {}, d)

def _runtime_row(row):
    return dict({"capacity": row.get("max_parallel", 0), "load": 0, "cooldown_remaining_seconds": 0},
                **{key: row[key] for key in _RUNTIME_FIELDS if key in row})

def _options(options):
    opts = {"role": "fast", "account": "auto", "engine": "auto", "timeout": 1800.0, **options}
    if not math.isfinite(opts["timeout"]) or opts["timeout"] <= 0:
        raise ValueError("INVALID_TIMEOUT")
    cwd = Path(opts.get("cwd", Path.cwd())).resolve(strict=True)
    if not cwd.is_dir():
        raise ValueError("INVALID_CWD")
    opts["cwd"] = str(cwd)
    if opts["role"] not in _ROLES:
        raise ValueError("INVALID_ROLE")
    if opts["engine"] in _NATIVE_CLI and (acc := re.fullmatch(r"acc([1-9][0-9]*)", opts["account"])):
        opts["engine"] = f"{opts['engine']}{acc.group(1)}"
        opts["account"] = "auto"
    elif (card := re.fullmatch(r"(claude|gemini)([1-9][0-9]*)", opts["engine"])) and opts["account"] != "auto":
        if opts["account"] != f"acc{card.group(2)}":
            raise ValueError("INVALID_OPTIONS")
        opts["account"] = "auto"
    if opts.get("worktree") and (opts["engine"] in _NATIVE_CLI or native_profiles.parse_native_cli_id(opts["engine"])):
        raise ValueError("WORKTREE_UNSUPPORTED")
    resume = opts.get("resume")
    if resume is not None:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", resume) or resume.casefold() == "last":
            raise ValueError("EXPLICIT_SESSION_REQUIRED")
        if opts.get("worktree"):
            raise ValueError("INCOMPATIBLE_OPTIONS")
        opts["persist"] = True
    required = opts.get("requires", ())
    required = tuple(cap.strip() for cap in (required.split(",") if isinstance(required, str) else required))
    if any(not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", cap) for cap in required):
        raise ValueError("INVALID_CAPABILITY")
    opts["requires"] = required
    if (max_tokens := opts.get("max_tool_tokens")) is not None:
        if type(max_tokens) is not int or max_tokens < 1:
            raise ValueError("INVALID_OPTIONS")
        opts["max_tool_tokens"] = bridge_budget.resolve_tool_token_limit(max_tokens)
    return opts


def _account(row):
    engine = row["engine"]
    return "acc" + row["id"].removeprefix(engine) if engine in ("codex", "claude", "gemini") else (row["id"] if engine == "cline" else "default")

def _resume_targets(r, opts, d):
    if "resume" not in opts:
        return None
    targets = {}
    for engine in ("codex", "cline"):
        try:
            targets[engine] = bridge_state.check_resume(r, opts["cwd"], engine, opts["resume"], d)
        except ValueError:
            continue
    if not targets:
        raise ValueError("SESSION_UNAVAILABLE")
    return targets


def _apply_card_cooldowns(snap, r, d):
    cds = {s["id"]: s["cooldown_remaining_seconds"] for s in bridge_slots.status_rows(r, d)
           if s.get("cooldown_remaining_seconds", 0) > 0}
    if not cds:
        return snap
    return {**snap, "rows": [
        {**row, "status": "COOLDOWN", "cooldown_remaining_seconds": max(row.get("cooldown_remaining_seconds", 0), cds[row["id"]])}
        if row["id"] in cds and row.get("status") != "UNAVAILABLE" else row for row in snap["rows"]]}

def _rank(snapshot, table, opts, resume_targets, excluded, r=None):
    role = opts["role"]
    rows, chat_only = cline_profiles.prepare_worker_rows(snapshot, table, opts, resume_targets, r)
    if opts.get("worktree"):
        rows = [row for row in rows if row.get("engine") not in _NATIVE_CLI]
    rows = [{**row, "status": "UNAVAILABLE"} if row.get("capacity", row.get("max_parallel", 1)) == 0 else row for row in rows]
    required = (*opts["requires"], "view_image") if opts.get("image") else opts["requires"]
    eligible = {**snapshot, "rows": rows}
    routing.select_candidates(eligible, role, required, chat_only)
    eligible["rows"] = [row for row in rows if row["id"] not in excluded]
    if not eligible["rows"]:
        return [], False
    try:
        ready = routing.select_candidates(eligible, role, required, chat_only)
    except ValueError:
        return [], False
    if ready:
        return ready, False
    waiting = [{**row, "status": "READY", "cooldown_remaining_seconds": 0}
               if row["status"] == "BUSY" and row.get("capacity", row.get("max_parallel", 1)) > 0 else row for row in eligible["rows"]]
    return [], bool(routing.select_candidates({**eligible, "rows": waiting}, role, required, chat_only))

def _choose(r, table, opts, targets, excluded, deadline):
    while True:
        snap = _apply_card_cooldowns(bridge_pools.status_snapshot(r, deadline), r, deadline)
        ranked, waiting = _rank(snap, table, opts, targets, excluded, r)
        if ranked:
            return ranked
        if not waiting:
            rows, _ = cline_profiles.prepare_worker_rows(snap, table, opts, targets, r)
            if any(row.get("status") == "COOLDOWN" or row.get("cooldown_remaining_seconds", 0) > 0
                   for row in rows if row["id"] not in excluded and not (opts.get("worktree") and row.get("engine") in _NATIVE_CLI)):
                raise bridge_slots.SlotUnavailableError("COOLDOWN", 75)
            return []
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError
        sleep(min(0.2, remaining))

def _result(opts, code, reason, *, engine=None, account=None):
    return dict(status="done", exit_code=code, cli_rc=None, reason=reason,
                engine=engine or opts["engine"], account=account or opts["account"],
                run_cwd=opts["cwd"], effects="none", safe_retry=False)

def _execute(r, opts, prompt, row, lease, run, seq, work_deadline, d):
    cloud_cline = row.get("runner") == "cline"
    engine = "cline" if cloud_cline else row["engine"]
    account = row["id"] if cloud_cline else _account(row)
    # The adapters bind sessions using the engine stored in the run record.
    with bridge_state._project_lock(run.parent.parent, d):
        record_path = run / "result.json"
        record = bridge_state._read(record_path)
        if record["engine"] != engine:
            bridge_state._write(record_path, {**record, "engine": engine})
    attempt = bridge_state.new_attempt(run, seq, account, opts["cwd"], d)

    adapter_opts = dict(opts)
    if opts.get("plan") or opts.get("sandbox") == "read-only":
        adapter_opts.update(sandbox="read-only", plan=True)
    if engine == "codex":
        adapter_opts["model"] = row["model"]
        adapter_opts["persist"] = True
    elif cloud_cline:
        adapter_opts["profile"] = row["id"]
    try:
        if engine in _NATIVE_CLI:
            result = _ADAPTERS[engine].execute(r, {**adapter_opts, "account": account, "prompt": prompt, "file": None}, work_deadline)
            result.setdefault("effects", "none" if result.get("safe_retry") else "unknown")
        else:
            result = _ADAPTERS[engine].execute(routing.Context(r, adapter_opts, prompt, row, lease, attempt, work_deadline))
    except KeyboardInterrupt:
        result = _result(opts, 130, "CANCELLED", engine=engine, account=account)
    except TimeoutError:
        result = _result(opts, 124, "TIMEOUT", engine=engine, account=account)
    except (OSError, ValueError, sqlite3.Error):
        result = _result(opts, 1, "BRIDGE_ERROR", engine=engine, account=account)
    code = result["exit_code"]
    if code in (-1073741510, 0xC000013A, 130):
        result.update(exit_code=130, reason="CANCELLED", safe_retry=False)
    elif code == 78:
        result.update(safe_retry=False, reason=result.get("reason") or "BUDGET_EXCEEDED")
    elif code < 0:
        result["exit_code"] = 128 - code
    result["log"] = str(attempt / "worker.log")
    return attempt, result


def _dispatch(r, opts, prompt, d, run):
    excluded, seq, pending, failure = set(), 1, None, None
    reserve = min(0.5, max(0.0, d - monotonic()) / 5)
    work_deadline, slot_deadline = d - reserve, d - reserve / 2
    try:
        targets = _resume_targets(r, opts, work_deadline)
        if targets and (exceeded := bridge_events.check_targets_budget(r.state, opts, targets)):
            eng, acc, exit_code = exceeded
            failure = _result(opts, exit_code, "BUDGET_EXCEEDED", engine=eng, account=acc)
        if failure is None:
            table = bridge_pools.load_capabilities(r, work_deadline)
            while ranked := _choose(r, table, opts, targets, excluded, work_deadline):
                with bridge_slots.acquire(r, ranked, slot_deadline) as lease:
                    row = next(row for row in ranked if row["pool"] == lease.pool)
                    if pending is not None:
                        bridge_state.finish(*pending, True, d)
                        pending = None
                    attempt, result = _execute(r, opts, prompt, row, lease, run, seq, work_deadline, d)
                    pending = attempt, result
                if (result["exit_code"] == 78 or not routing.retry(result)
                        or not result["exit_code"] or opts.get("resume") or opts.get("worktree")):
                    break
                excluded.add(row["id"])
                seq += 1
    except KeyboardInterrupt:
        failure = _result(opts, 130, "CANCELLED")
    except TimeoutError:
        failure = _result(opts, 124, "TIMEOUT")
    except bridge_slots.SlotUnavailableError as error:
        failure = _result(opts, error.exit_code, error.reason)
    except ValueError as error:
        reason = str(error)
        if reason != "SESSION_UNAVAILABLE" and not re.fullmatch(r"NO_CAPABILITY [a-z][a-z0-9_-]*", reason):
            reason = "BRIDGE_ERROR"
        failure = _result(opts, 1, reason)
    except (OSError, sqlite3.Error):
        failure = _result(opts, 1, "BRIDGE_ERROR")
    else:
        if failure is None and not pending:
            failure = _result(opts, 75, "UNAVAILABLE")

    if pending is not None and failure is None:
        attempt, result = pending
    else:
        if pending is not None:
            bridge_state.finish(*pending, True, d)
            seq = int(pending[0].name) + 1
        attempt = bridge_state.new_attempt(run, seq, failure["account"], opts["cwd"], d)
        result = {**failure, "log": str(attempt / "worker.log")}
    bridge_state.finish(attempt, result, False, d)
    return result


def dispatch(r, options, prompt, d):
    """Execute a bounded prompt inside a private run and return its final result."""
    opts = _options(options)
    if not isinstance(prompt, bytes) or len(prompt) > _MAX_PROMPT or not prompt.strip():
        raise ValueError("INVALID_PROMPT")
    prompt.decode("utf-8")
    if not math.isfinite(d) or monotonic() >= d:
        raise TimeoutError
    run = bridge_state.start_run(r, opts["cwd"], opts["engine"], d)
    return _dispatch(r, opts, prompt, d, run)


def _parser():
    parser = _Parser(prog="worker-bridge", allow_abbrev=False, argument_default=argparse.SUPPRESS)
    for flag, kw in (("--cwd", {"type": Path}), ("--role", {"choices": _ROLES}), ("--timeout", {"type": float}),
                     ("--thinking", {"choices": ("low", "medium", "high")}),
                     ("--sandbox", {"choices": ("read-only", "workspace-write")}),
                     ("--max-tool-tokens", {"type": int}), ("--image", {"action": "append"})):
        parser.add_argument(*(("-i", flag) if flag == "--image" else (flag,)), **kw)
    for flag in ("engine", "account", "requires", "resume", "model", "login"):
        parser.add_argument(f"--{flag}")
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--file", type=Path)
    sources.add_argument("--chat", nargs="?", const=True, metavar="PROMPT")
    docs = parser.add_mutually_exclusive_group()
    docs.add_argument("--with-agents-md", action="store_true")
    docs.add_argument("--no-agents-md", dest="with_agents_md", action="store_false")
    for flag in ("plan", "worktree", "json", "status", "capabilities", "usage", "last", "list-engines",
                 "reset-cooldown", "raw", "allow-high", "with-user-config", "persist", "add-account"):
        parser.add_argument(f"--{flag}", action="store_true")
    parser.add_argument("prompt", nargs="?")
    return parser


def _show(r, opts, d):
    if opts.get("status") or opts.get("capabilities") or opts.get("list_engines"):
        snapshot = _apply_card_cooldowns(bridge_pools.status_snapshot(r, d), r, d)
        rows = [_runtime_row(row) for row in snapshot["rows"]]
        if opts.get("list_engines") and not any(opts.get(f) for f in ("json", "status", "capabilities")):
            for row in rows:
                print("{id} {status} {load}/{capacity} cooldown={cooldown_remaining_seconds}s".format(**row))
            return 0
        table = {"version": snapshot["version"], "order": snapshot["order"], "rows": rows}
        if opts.get("capabilities"):
            caps = bridge_pools.load_capabilities(r, d)
            table.update({k: caps[k] for k in ("entries", "routes", "fingerprint")})
        print(json.dumps(table, ensure_ascii=True))
        return 0
    if opts.get("usage") or opts.get("last"):
        print(bridge_state.view(r, opts["cwd"], "usage" if opts.get("usage") else "last"), end="")
        return 0
    if opts.get("reset_cooldown"):
        eng, cd = opts["engine"], r.state / "cooldowns"
        if parsed := native_profiles.parse_native_cli_id(eng):
            native_profiles.reset_cooldown(cd, parsed[0], eng)
        elif eng in _NATIVE_CLI:
            native_profiles.reset_cooldown(cd, eng, "" if opts["account"] == "auto" else opts["account"])
        else:
            pools = bridge_pools.load_snapshot(r, d)["pools"]
            for pool in (pools if eng == "auto" else (eng,) if (eng in pools or re.fullmatch(r"codex[1-9][0-9]*", eng)) else ()):
                bridge_slots.reset(r, pool, d)
            for kind in (_NATIVE_CLI if eng == "auto" else ()):
                native_profiles.reset_cooldown(cd, kind)
        return 0
    return None

def _read_prompt(opts):
    prompt = opts.pop("prompt", None)
    if "file" in opts:
        if prompt is not None:
            raise ValueError("INCOMPATIBLE_OPTIONS")
        source = opts["file"] if opts["file"].is_absolute() else Path(opts["cwd"]) / opts["file"]
        return winfs.read_bytes_safe(source.absolute(), _MAX_PROMPT)
    if isinstance(opts.get("chat"), str):
        if prompt is not None:
            raise ValueError("INCOMPATIBLE_OPTIONS")
        prompt = opts["chat"]
        opts["chat"] = True
    return prompt.encode("utf-8") if prompt is not None else sys.stdin.buffer.read(_MAX_PROMPT + 1)

def _print_result(result, json_output):
    answer = result.get("output") or result.get("final_text")
    if answer is None and "final_text_file" in result:
        answer = json.loads(winfs.read_bytes_safe(Path(result["final_text_file"]), 12 * _MAX_PROMPT))["final_text"]
    if answer is not None:
        print(json.dumps({"final_text": answer}, ensure_ascii=True) if json_output and result["engine"] != "codex" else answer)
    if result.get("stderr"):
        print(result["stderr"], file=sys.stderr, end="")
    if result.get("reason") not in (None, "OK"):
        print(result["reason"], file=sys.stderr)
    if "usage" in result:
        print(bridge_events.format_usage_line(result["engine"], result["account"], result["usage"]), file=sys.stderr)


def main(argv):
    try:
        opts = _options(vars(_parser().parse_args(argv)))
        d = monotonic() + opts["timeout"]
        if opts.get("login") or opts.get("add_account"):
            if opts["engine"] not in ("auto", "codex", *_NATIVE_CLI) or (opts.get("login") and opts.get("add_account")):
                raise ValueError("INCOMPATIBLE_OPTIONS")
            args = ["--cwd", opts["cwd"], "--timeout", str(opts["timeout"])]
            args += ["--login", opts["login"]] if opts.get("login") else ["--add-account"]
            return (_ADAPTERS[opts["engine"]] if opts["engine"] in _NATIVE_CLI else codex_bridge).main(args)
        r = paths.roots()
        if (code := _show(r, opts, d)) is not None:
            return code
        result = dispatch(r, opts, _read_prompt(opts), d)
        _print_result(result, opts.get("json", False))
        return result["exit_code"]
    except SystemExit as error:
        return int(error.code)
    except KeyboardInterrupt:
        code, reason = 130, "CANCELLED"
    except TimeoutError:
        code, reason = 124, "TIMEOUT"
    except ValueError as error:
        safe = {"INVALID_OPTIONS", "INVALID_TIMEOUT", "INVALID_ROLE", "INVALID_CAPABILITY", "WORKTREE_UNSUPPORTED",
                "EXPLICIT_SESSION_REQUIRED", "INCOMPATIBLE_OPTIONS", "INVALID_PROMPT", "INVALID_CWD"}
        code, reason = 1, str(error) if str(error) in safe else "BRIDGE_ERROR"
    except (OSError, sqlite3.Error):
        code, reason = 1, "BRIDGE_ERROR"
    print(reason, file=sys.stderr)
    return code


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
