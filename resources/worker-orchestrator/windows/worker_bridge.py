"""Route Windows worker tasks through the shared pool, slot and run APIs."""

import argparse
import json
import math
from pathlib import Path
import re
import sqlite3
import sys
from time import monotonic, sleep

if __package__:
    from . import (api_bridge, bridge_budget, bridge_events, bridge_pools, bridge_slots,
                   bridge_state, cline_bridge, codex_bridge, paths, routing, winfs)
else:
    import api_bridge
    import bridge_budget
    import bridge_events
    import bridge_pools
    import bridge_slots
    import bridge_state
    import cline_bridge
    import codex_bridge
    import paths
    import routing
    import winfs


_ADAPTERS = {"codex": codex_bridge, "cline": cline_bridge, "openai-compatible": api_bridge}
_MAX_PROMPT = 2 * 1024 * 1024
_RUNTIME_FIELDS = ("id", "pool", "engine", "status", "reason", "capabilities",
                   "capacity", "load", "cooldown_remaining_seconds")
_CHAT_FLAGS = {"engine", "account", "role", "cwd", "timeout", "chat", "requires", "raw", "json"}
_ROLES = ("arch", "code", "ui", "fast")


class _Parser(argparse.ArgumentParser):
    def error(self, _message):
        raise ValueError("INVALID_OPTIONS")


def status(r, d):
    """Return the installation status used by RPC."""
    if __package__:
        from . import setup
    else:
        import setup
    return setup.request(r, "setup.status", {}, d)


def _runtime_row(row):
    return dict({"capacity": row.get("max_parallel", 0), "load": 0, "cooldown_remaining_seconds": 0},
                **{key: row[key] for key in _RUNTIME_FIELDS if key in row})


def _options(options):
    opts = dict(options)
    opts.setdefault("role", "fast")
    opts.setdefault("account", "auto")
    opts.setdefault("engine", "auto")
    opts.setdefault("timeout", 1800.0)
    if not math.isfinite(opts["timeout"]) or opts["timeout"] <= 0:
        raise ValueError("INVALID_TIMEOUT")
    cwd = Path(opts.get("cwd", Path.cwd())).resolve(strict=True)
    if not cwd.is_dir():
        raise ValueError("INVALID_CWD")
    opts["cwd"] = str(cwd)
    if opts["role"] not in _ROLES:
        raise ValueError("INVALID_ROLE")
    resume = opts.get("resume")
    if resume is not None:
        if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", resume)
                or resume.casefold() == "last"):
            raise ValueError("EXPLICIT_SESSION_REQUIRED")
        if opts.get("worktree"):
            raise ValueError("INCOMPATIBLE_OPTIONS")
        opts["persist"] = True
    required = opts.get("requires", ())
    if isinstance(required, str):
        required = required.split(",")
    required = tuple(cap.strip() for cap in required)
    if any(not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", cap) for cap in required):
        raise ValueError("INVALID_CAPABILITY")
    opts["requires"] = required
    if (max_tokens := opts.get("max_tool_tokens")) is not None:
        if type(max_tokens) is not int or max_tokens < 1:
            raise ValueError("INVALID_OPTIONS")
        opts["max_tool_tokens"] = bridge_budget.resolve_tool_token_limit(max_tokens)
    return opts


def _account(row):
    if row["engine"] == "codex":
        return "acc" + row["id"].removeprefix("codex")
    return row["id"] if row["engine"] == "cline" else "default"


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


def _rank(snapshot, table, opts, resume_targets, excluded):
    role = opts["role"]
    cwd = Path(opts["cwd"])
    in_repo = any((parent / ".git").exists() for parent in (cwd, *cwd.parents))
    chat_only = (not in_repo and opts.keys() <= _CHAT_FLAGS and opts["account"] == "auto"
                 and (opts.get("chat") is True or opts["engine"] != "auto"))
    live = {row["id"]: row for row in snapshot["rows"]}
    entries = {(entry["id"], entry["model"]): entry for entry in table["entries"]}
    rows = []
    for card_id, model in table["routes"][role]:
        row = live.get(card_id)
        entry = entries[card_id, model]
        if row is None or opts["engine"] not in ("auto", card_id, row["pool"], row["engine"]):
            continue
        if opts["account"] not in ("auto", _account(row)):
            continue
        if row["engine"] == "codex" and opts.get("model") not in (None, model):
            continue
        if resume_targets is not None and resume_targets.get(row["engine"]) != _account(row):
            continue
        if row["engine"] == "openai-compatible" and not chat_only:
            continue
        caps = dict(entry["caps"])
        if opts.get("plan") or opts.get("sandbox") == "read-only":
            caps["file_edit"] = False
        rows.append({**row, "model": model, "tier": entry["tier"], "caps": caps})

    required = opts["requires"]
    if opts.get("image"):
        required = (*required, "view_image")
    eligible = {**snapshot, "rows": rows}
    # Check requirements against eligible pools before excluding failed attempts.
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

    # Determine whether waiting can help. Re-read live state while slots are busy.
    waiting = [{**row, "status": "READY", "cooldown_remaining_seconds": 0}
               if row["status"] in ("BUSY", "COOLDOWN") else row
               for row in eligible["rows"]]
    return [], bool(routing.select_candidates({**eligible, "rows": waiting}, role,
                                               required, chat_only))


def _choose(r, table, opts, targets, excluded, deadline):
    while True:
        ranked, waiting = _rank(bridge_pools.status_snapshot(r, deadline), table,
                                opts, targets, excluded)
        if ranked or not waiting:
            return ranked
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError
        sleep(min(0.2, remaining))


def _result(opts, code, reason, *, engine=None, account=None):
    return dict(status="done", exit_code=code, cli_rc=None, reason=reason,
                engine=engine or opts["engine"], account=account or opts["account"],
                run_cwd=opts["cwd"], effects="none", safe_retry=False)


def _execute(r, opts, prompt, row, lease, run, seq, work_deadline, d):
    engine, account = row["engine"], _account(row)
    # The adapters bind sessions using the engine stored in the run record.
    with bridge_state._project_lock(run.parent.parent, d):
        record_path = run / "result.json"
        record = bridge_state._read(record_path)
        if record["engine"] != engine:
            bridge_state._write(record_path, {**record, "engine": engine})
    attempt = bridge_state.new_attempt(run, seq, account, opts["cwd"], d)

    adapter_opts = dict(opts)
    if opts.get("plan"):
        adapter_opts["sandbox"] = "read-only"
    if engine == "codex":
        adapter_opts["model"] = row["model"]
        adapter_opts["persist"] = True
    context = routing.Context(r, adapter_opts, prompt, row, lease, attempt, work_deadline)
    try:
        result = _ADAPTERS[engine].execute(context)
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
    parser = _Parser(prog="worker-bridge", allow_abbrev=False,
                     argument_default=argparse.SUPPRESS)
    parser.add_argument("--cwd", type=Path)
    parser.add_argument("--role", choices=_ROLES)
    parser.add_argument("--timeout", type=float)
    parser.add_argument("--thinking", choices=("low", "medium", "high"))
    for flag in ("engine", "account", "requires", "resume", "model", "login"):
        parser.add_argument(f"--{flag}")
    parser.add_argument("--sandbox", choices=("read-only", "workspace-write"))
    parser.add_argument("--max-tool-tokens", type=int)
    parser.add_argument("-i", "--image", action="append")
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--file", type=Path)
    sources.add_argument("--chat", nargs="?", const=True, metavar="PROMPT")
    docs = parser.add_mutually_exclusive_group()
    docs.add_argument("--with-agents-md", action="store_true")
    docs.add_argument("--no-agents-md", dest="with_agents_md", action="store_false")
    for flag in ("plan", "worktree", "json", "status", "capabilities", "usage", "last",
                 "list-engines", "reset-cooldown", "raw", "allow-high", "with-user-config",
                 "persist", "add-account"):
        parser.add_argument(f"--{flag}", action="store_true")
    parser.add_argument("prompt", nargs="?")
    return parser


def _show(r, opts, d):
    if opts.get("status") or opts.get("capabilities") or opts.get("list_engines"):
        snapshot = bridge_pools.status_snapshot(r, d)
        rows = [_runtime_row(row) for row in snapshot["rows"]]
        if opts.get("list_engines") and not any(opts.get(flag) for flag in ("json", "status", "capabilities")):
            for row in rows:
                print("{id} {status} {load}/{capacity} cooldown={cooldown_remaining_seconds}s".format(**row))
            return 0
        table = {"version": snapshot["version"], "order": snapshot["order"], "rows": rows}
        if opts.get("capabilities"):
            caps = bridge_pools.load_capabilities(r, d)
            table.update({key: caps[key] for key in ("entries", "routes", "fingerprint")})
        print(json.dumps(table, ensure_ascii=True))
        return 0
    if opts.get("usage") or opts.get("last"):
        print(bridge_state.view(r, opts["cwd"], "usage" if opts.get("usage") else "last"), end="")
        return 0
    if opts.get("reset_cooldown"):
        for pool in bridge_pools.load_snapshot(r, d)["pools"]:
            bridge_slots.reset(r, pool, d)
        return 0
    return None


def _read_prompt(opts):
    prompt = opts.pop("prompt", None)
    if "file" in opts:
        if prompt is not None:
            raise ValueError("INCOMPATIBLE_OPTIONS")
        source = opts["file"]
        if not source.is_absolute():
            source = Path(opts["cwd"]) / source
        return winfs.read_bytes_safe(source.absolute(), _MAX_PROMPT)
    chat = opts.get("chat")
    if isinstance(chat, str):
        if prompt is not None:
            raise ValueError("INCOMPATIBLE_OPTIONS")
        prompt, opts["chat"] = chat, True
    if prompt is not None:
        return prompt.encode("utf-8")
    return sys.stdin.buffer.read(_MAX_PROMPT + 1)


def _print_result(result, json_output):
    answer = result.get("output") or result.get("final_text")
    if answer is None and "final_text_file" in result:
        data = winfs.read_bytes_safe(Path(result["final_text_file"]), 12 * _MAX_PROMPT)
        answer = json.loads(data)["final_text"]
    if answer is not None:
        if json_output and result["engine"] != "codex":
            answer = json.dumps({"final_text": answer}, ensure_ascii=True)
        print(answer)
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
            if opts["engine"] not in ("auto", "codex") or (opts.get("login") and opts.get("add_account")):
                raise ValueError("INCOMPATIBLE_OPTIONS")
            args = ["--cwd", opts["cwd"], "--timeout", str(opts["timeout"])]
            args += ["--login", opts["login"]] if opts.get("login") else ["--add-account"]
            return codex_bridge.main(args)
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
        safe = {"INVALID_OPTIONS", "INVALID_TIMEOUT", "INVALID_ROLE", "INVALID_CAPABILITY",
                "EXPLICIT_SESSION_REQUIRED", "INCOMPATIBLE_OPTIONS", "INVALID_PROMPT", "INVALID_CWD"}
        code, reason = 1, str(error) if str(error) in safe else "BRIDGE_ERROR"
    except (OSError, sqlite3.Error):
        code, reason = 1, "BRIDGE_ERROR"
    print(reason, file=sys.stderr)
    return code


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
