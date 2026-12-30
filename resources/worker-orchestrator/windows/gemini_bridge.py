"""Windows parity adapter for multi-account Gemini CLI workers."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
from time import monotonic

sys.dont_write_bytecode = True
if __package__:
    from . import bridge_events, native_profiles, paths, process, winfs
else:
    import bridge_events
    import native_profiles
    import paths
    import process
    import winfs

KIND = "gemini"
ENV_KEY = "GEMINI_CLI_HOME"
_ROLES = {"arch": "gemini-2.5-pro", "code": "gemini-2.5-pro",
          "ui": "gemini-2.5-pro", "fast": "gemini-2.5-flash"}
_ACC_RE = re.compile(r"^acc([1-9][0-9]*)$")
_MAX_PROMPT = 2 * 1024 * 1024
_ENV_LAUNCHER = (
    "import os, subprocess, sys\n"
    "for k in ('CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME', 'CODEX_HOME', 'CLINE_DIR'):\n"
    "    os.environ.pop(k, None)\n"
    "os.environ[sys.argv[1]] = sys.argv[2]\n"
    "cmd = sys.argv[3:]\n"
    "if not cmd or cmd[0].lower().endswith(('.cmd', '.bat', '.ps1')):\n"
    "    raise SystemExit(126)\n"
    "raise SystemExit(subprocess.call(cmd, shell=False))\n"
)

def _remaining(deadline: float) -> float:
    left = deadline - monotonic()
    if not math.isfinite(left) or left <= 0:
        raise TimeoutError("Deadline expired")
    return left

def _read_prompt(opts: dict) -> str:
    source = opts.get("file")
    if source is not None:
        text = winfs.read_bytes_safe(Path(source).resolve(strict=True), _MAX_PROMPT).decode("utf-8")
    else:
        prompt = opts.get("prompt", "")
        text = prompt.decode("utf-8") if isinstance(prompt, (bytes, bytearray)) else str(prompt)
    if not text.strip() or "\x00" in text or len(text.encode("utf-8")) > _MAX_PROMPT:
        raise ValueError("INVALID_PROMPT")
    return text

def status(r, d=None, env: dict | None = None) -> dict:
    roots = paths.roots() if r is None else r
    if d is not None:
        _remaining(d)
    entries = native_profiles.capability_entries(roots.home, KIND, cooldown_fn=lambda cid: native_profiles.read_cooldown(roots, f"gemini-acc{cid[6:]}"), env=env)
    return {"engine": KIND, "binary": native_profiles.find_cli_binary(KIND, home=roots.home, env=env), "entries": entries}

def _candidates(roots, account: str, env: dict | None) -> tuple[list[tuple[str, Path]], str]:
    if account == "auto":
        rows = native_profiles.capability_entries(roots.home, KIND, cooldown_fn=lambda cid: native_profiles.read_cooldown(roots, f"gemini-acc{cid[6:]}"), env=env)
        ready = [(row["account"], Path(row["home"])) for row in rows if row["status"] == "READY"]
        return ready, ("COOLDOWN" if any(row["status"] == "COOLDOWN" for row in rows) else "UNAVAILABLE")
    match = _ACC_RE.fullmatch(account)
    if not match:
        raise ValueError("INVALID_ACCOUNT")
    profile = native_profiles.profile_home(roots.home, KIND, int(match.group(1)))
    if not native_profiles.is_safe_dir(profile):
        raise ValueError("INVALID_PROFILE")
    return ([], "COOLDOWN") if native_profiles.read_cooldown(roots, f"gemini-{account}") > 0 else ([(account, profile)], "UNAVAILABLE")

def execute(r, opts: dict, d=None) -> dict:
    roots = paths.roots() if r is None else r
    options = dict(opts or {})
    deadline = monotonic() + float(options.get("timeout", 600.0)) if d is None else float(d)
    account = str(options.get("account") or "auto")
    role = str(options.get("role") or "code")
    base = {"status": "done", "engine": KIND, "account": account, "exit_code": 1,
            "cli_rc": None, "reason": "ERROR", "output": "", "stderr": "", "safe_retry": False}
    try:
        _remaining(deadline)
        if options.get("worktree"):
            return dict(base, reason="WORKTREE_UNSUPPORTED", stderr="[gemini-bridge] --worktree is not supported.\n")
        if role not in _ROLES:
            return dict(base, reason="INVALID_ROLE")
        cwd = Path(options.get("cwd") or Path.cwd()).resolve(strict=True)
        if not cwd.is_dir():
            return dict(base, reason="INVALID_CWD")
        prompt_text = _read_prompt(options)
        env_opt = options.get("env")
        cmd_prefix = native_profiles.find_cli_command(KIND, home=roots.home, env=env_opt)
        if not cmd_prefix:
            return dict(base, exit_code=75, reason="UNAVAILABLE", run_cwd=str(cwd))
        picked, empty_reason = _candidates(roots, account, env_opt)
        if not picked:
            return dict(base, exit_code=75, reason=empty_reason, run_cwd=str(cwd))
        wrapped = bridge_events.wrap_prompt(prompt_text, raw=bool(options.get("raw")))
        wrapped_b = wrapped.encode("utf-8")
        use_stdin = len(wrapped_b) > 8192 or wrapped.lstrip().startswith("-")
        cooldown_s = int(os.environ.get("BRIDGE_COOLDOWN_SEC", "1800"))
        for acc, profile in picked:
            cmd = [*cmd_prefix, "-p", "" if use_stdin else wrapped, "--model", _ROLES[role]]
            if options.get("plan") or options.get("sandbox") == "read-only":
                cmd.extend(["--approval-mode", "plan"])
            if options.get("json"):
                cmd.extend(["--output-format", "json"])
            managed = [sys.executable, "-I", "-B", "-c", _ENV_LAUNCHER, ENV_KEY, str(profile), *cmd]
            res = process.run_managed(managed, cwd=cwd, env=env_opt,
                                      stdin_bytes=wrapped_b if use_stdin else None, timeout_s=_remaining(deadline))
            raw_out = res.stdout.decode("utf-8", "replace")
            raw_err = res.stderr.decode("utf-8", "replace")
            out_txt = bridge_events.redact_value(raw_out)
            err_txt = bridge_events.redact_value(raw_err)
            if res.timed_out:
                return dict(base, account=acc, exit_code=124, cli_rc=res.returncode, reason="TIMEOUT", output=out_txt, stderr=err_txt, run_cwd=str(cwd))
            is_quota, safe_retry = native_profiles.classify_quota_failure(res.returncode, raw_out, raw_err)
            if is_quota:
                native_profiles.write_cooldown(roots, f"{KIND}-{acc}", cooldown_s)
                if account == "auto" and safe_retry:
                    continue
                return dict(base, account=acc, exit_code=75, cli_rc=res.returncode, reason="QUOTA", output=out_txt,
                            stderr=err_txt, run_cwd=str(cwd), effects="none" if safe_retry else "unknown", safe_retry=safe_retry)
            code = 0 if res.returncode == 0 else (res.returncode or 1)
            return dict(base, account=acc, card_id=f"gemini{acc[3:]}", exit_code=code, cli_rc=res.returncode,
                        reason=None if code == 0 else "GEMINI_FAILED", output=out_txt, stderr=err_txt, run_cwd=str(cwd))
        return dict(base, exit_code=75, reason="QUOTA", run_cwd=str(cwd), effects="none", safe_retry=True)
    except TimeoutError:
        return dict(base, exit_code=124, reason="TIMEOUT")
    except (OSError, ValueError) as exc:
        return dict(base, reason=str(exc) if str(exc).isupper() else "ERROR")

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="gemini-bridge", allow_abbrev=False)
    parser.add_argument("prompt", nargs="*")
    parser.add_argument("--account", default="auto")
    parser.add_argument("--role", choices=tuple(_ROLES), default="code")
    parser.add_argument("--cwd", type=Path, default=Path.cwd())
    parser.add_argument("--file", type=Path)
    parser.add_argument("--timeout", type=float, default=600.0)
    parser.add_argument("--login")
    parser.add_argument("--sandbox", choices=("read-only", "workspace-write", "danger-full-access"))
    parser.add_argument("--reset-cooldown", nargs="?", const="")
    for flag in ("plan", "worktree", "raw", "json", "status", "add-account"):
        parser.add_argument("--" + flag, action="store_true")
    try:
        ns = parser.parse_args(argv)
    except SystemExit as exc:
        return 0 if exc.code == 0 else 1
    if ns.worktree:
        print("[gemini-bridge] --worktree is not supported.", file=sys.stderr)
        return 1
    roots = paths.roots()
    deadline = monotonic() + ns.timeout
    if ns.status:
        info = status(roots, deadline)
        lines = [f"Gemini binary: {info['binary'] or 'UNAVAILABLE'}"] + [
            f"  - {e['id']} [{e['home']}] => {'LOGGED_IN' if e['has_auth'] else 'NOT_LOGGED_IN'} | {e['status']}" for e in info["entries"]]
        print(json.dumps(info, ensure_ascii=True) if ns.json else "\n".join(lines))
        return 0
    if ns.reset_cooldown is not None:
        try:
            native_profiles.reset_cooldown(roots.state / "cooldowns", KIND, ns.reset_cooldown)
        except (OSError, ValueError):
            return 1
        return 0
    if ns.add_account or ns.login:
        if (ns.add_account and ns.login) or (ns.login and not _ACC_RE.fullmatch(ns.login)):
            return 1
        cmd_prefix = native_profiles.find_cli_command(KIND, home=roots.home)
        if not cmd_prefix:
            return 75
        try:
            acc = native_profiles.reserve_next_profile(roots.home, KIND)["account"] if ns.add_account else ns.login
            match = _ACC_RE.fullmatch(acc or "")
            if not match:
                return 1
            native_profiles.ensure_gemini_parent(roots.home)
            prof = native_profiles.profile_home(roots.home, KIND, int(match.group(1)))
            if not native_profiles.is_safe_path(prof):
                return 1
            winfs.ensure_private_dir(prof)
            if cmd_prefix[0].lower().endswith((".cmd", ".bat", ".ps1")):
                return 126
            child_env = {k: v for k, v in os.environ.items()
                         if k not in ("CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "CODEX_HOME", "CLINE_DIR")}
            child_env[ENV_KEY] = str(prof)
            res = subprocess.run(cmd_prefix, cwd=prof, env=child_env, timeout=_remaining(deadline))
            return res.returncode or 0
        except (TimeoutError, subprocess.TimeoutExpired):
            return 124
        except (OSError, ValueError):
            return 1
    prompt_val = "" if ns.file is not None else (" ".join(ns.prompt) if ns.prompt else ("" if sys.stdin.isatty() else sys.stdin.read()))
    res = execute(roots, dict(vars(ns), prompt=prompt_val), deadline)
    if res.get("output"):
        print(res["output"], end="" if res["output"].endswith("\n") else "\n")
    if res.get("stderr"):
        print(res["stderr"], file=sys.stderr, end="")
    return int(res["exit_code"])

if __name__ == "__main__":
    raise SystemExit(main())
