"""Windows CLI to inspect or toggle the Worker Orchestrator rule."""

import json
from pathlib import Path
import sys

sys.dont_write_bytecode = True

if __package__:
    from . import paths, rule
else:
    _SCRIPT_DIR = str(Path(__file__).resolve().parent)
    if _SCRIPT_DIR not in sys.path:
        sys.path.insert(0, _SCRIPT_DIR)
    import paths
    import rule

USAGE = "Usage: orch [status | on | off] [--json] [-h|--help]"


def _reconfigure_utf8():
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _ok(action, snap, changed, r):
    return {
        "ok": True, "action": action, "state": snap["state"], "changed": changed,
        "revision": snap["revision"], "activePath": str(r.active), "disabledPath": str(r.parked),
    }


def _err(action, message, snap=None):
    return {
        "ok": False, "action": action, "state": snap["state"] if snap else None,
        "changed": False, "revision": snap["revision"] if snap else None, "error": message,
    }


def parse_args(argv):
    action, as_json = None, False
    for arg in argv:
        if arg in ("-h", "--help"):
            return "help", False
        if arg == "--json":
            as_json = True
        elif arg in ("status", "on", "off") and action is None:
            action = arg
        else:
            raise ValueError(f"Unknown argument: {arg}")
    return action or "status", as_json


def _error_message(err):
    if isinstance(err, UnicodeError):
        return "Invalid rule UTF-8"
    if isinstance(err, FileNotFoundError):
        return err.strerror or str(err) or "Rule is missing"
    if isinstance(err, OSError):
        return err.strerror or str(err) or "Rule filesystem operation failed"
    return str(err) or "Rule conflict"


def run_orch(action, *, r=None):
    if action not in ("status", "on", "off"):
        raise ValueError(f"Unknown action: {action}")
    try:
        roots = paths.roots() if r is None else r
        lock_path = Path(roots.state) / "locks" / "rule.lock"
        current = rule.read_rule(roots.active, roots.parked, lock_path)
        state = current["state"]
        if action == "status":
            return _ok(action, current, False, roots)
        if state in ("conflict", "missing"):
            msg = "Rule conflict" if state == "conflict" else "Rule is missing"
            return _err(action, msg, current)
        enabled = action == "on"
        if enabled == (state == "enabled"):
            return _ok(action, current, False, roots)
        updated = rule.set_rule_enabled(
            roots.active, roots.parked, lock_path, enabled, current["revision"]
        )
        return _ok(action, updated, True, roots)
    except (rule.RuleConflictError, FileNotFoundError, ValueError, OSError) as err:
        return _err(action, _error_message(err))


def main(argv=None):
    _reconfigure_utf8()
    try:
        action, as_json = parse_args(sys.argv[1:] if argv is None else argv)
    except ValueError as err:
        print(f"orch: {err}\n{USAGE}", file=sys.stderr)
        return 2
    if action == "help":
        print(USAGE)
        return 0
    res = run_orch(action)
    if as_json:
        print(json.dumps(res, ensure_ascii=False))
    elif res["ok"]:
        suffix = " (unchanged)" if action in ("on", "off") and not res["changed"] else ""
        print(f"orchestrator: {res['state']}{suffix}")
    else:
        print(f"orch: {res['error']}", file=sys.stderr)
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
