"""Stable isolated entry point for an installed or staged bridge."""

import importlib
import json
from pathlib import Path
import re
import stat
import sys


_COMMANDS = {
    "worker-bridge": "worker_bridge",
    "codex-bridge": "codex_bridge",
    "cline-bridge": "cline_bridge",
    "claude-bridge": "claude_bridge",
    "gemini-bridge": "gemini_bridge",
    "api-bridge": "api_bridge",
    "orch": "orch",
    "repo-map": "repo_map",
    "rpc": "rpc",
    "setup": "setup",
}


def _check_entry(info, predicate):
    attrs = getattr(info, "st_file_attributes", 0)
    if not predicate(info.st_mode) or (attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError("Invalid bridge layout")


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate pointer key")
    return result


def _version_dir(base):
    pointer = base / "current.json"
    try:
        info = pointer.lstat()
    except FileNotFoundError:
        try:
            (base / "versions").lstat()
        except FileNotFoundError:
            return base
        raise ValueError("Missing version pointer") from None

    _check_entry(info, stat.S_ISREG)
    with pointer.open("rb") as stream:
        raw = stream.read(4097)
    if len(raw) > 4096:
        raise ValueError("Oversized version pointer")
    current = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    if (not isinstance(current, dict) or current.keys() != {"schema", "digest"}
            or type(current["schema"]) is not int or current["schema"] != 1
            or not (isinstance(current["digest"], str) and re.fullmatch(r"[0-9a-f]{64}", current["digest"]))):
        raise ValueError("Invalid version pointer")

    versions = base / "versions"
    version = versions / current["digest"]
    for directory in (versions, version):
        _check_entry(directory.lstat(), stat.S_ISDIR)
    return version


def main(argv):
    if not argv or argv[0] not in _COMMANDS:
        print("Usage: launch.py {" + ",".join(_COMMANDS) + "} [args...]", file=sys.stderr)
        return 2

    command, *args = argv
    try:
        version = _version_dir(Path(__file__).resolve().parent)
        module = _COMMANDS[command]
        _check_entry((version / (module + ".py")).lstat(), stat.S_ISREG)
        sys.path.insert(0, str(version))
        try:
            return importlib.import_module(module).main(args)
        finally:
            sys.path.remove(str(version))
    except KeyboardInterrupt:
        return 130
    except (OSError, ImportError, ValueError):
        print("Bridge launcher failed", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
