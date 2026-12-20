"""Resolve shared paths for the Windows host and bridge CLIs."""

import ctypes
from dataclasses import dataclass
import hashlib
import json
import ntpath
import os
from pathlib import Path, PureWindowsPath
import uuid

if __package__:
    from .winfs import read_bytes_safe
else:
    from winfs import read_bytes_safe


@dataclass(frozen=True)
class BridgePaths:
    home: Path
    base: Path
    state: Path
    config: Path
    priority: Path
    active: Path
    parked: Path


Roots = BridgePaths


class PriorityConflictError(ValueError):
    code = "CONFLICT"


def _known_folder(folder_id):
    identifier = (ctypes.c_ubyte * 16).from_buffer_copy(uuid.UUID(folder_id).bytes_le)
    result = ctypes.c_void_p()
    get_folder = ctypes.windll.shell32.SHGetKnownFolderPath
    status = get_folder(ctypes.byref(identifier), 0, None, ctypes.byref(result))
    try:
        if status:
            raise OSError(f"SHGetKnownFolderPath failed (0x{status & 0xffffffff:08x})")
        return Path(ctypes.wstring_at(result.value))
    finally:
        if result.value:
            ctypes.windll.ole32.CoTaskMemFree(result)


def _root_path(explicit, environment, fallback, folder_id):
    if explicit is not None:
        path = Path(explicit)
    elif folder_id is not None:
        path = _known_folder(folder_id)
        if environment and Path(environment) != path:
            raise ValueError("Windows environment disagrees with the user Known Folder")
    else:
        path = Path(environment) if environment else fallback
    if not path.is_absolute():
        raise ValueError("Bridge roots must be absolute")
    return path


def _read_priority(path):
    try:
        return read_bytes_safe(path)
    except FileNotFoundError:
        return None


def _valid_priority(data):
    if data is None:
        return False
    try:
        value = json.loads(data)
    except (UnicodeError, ValueError):
        return False
    if not isinstance(value, dict) or type(value.get("version")) is not int:
        return False
    fields = {1: ("order",), 2: ("order", "hidden")}.get(value["version"])
    return (fields is not None and value.keys() == {"version", *fields}
            and all(isinstance(value[key], list)
                    and all(isinstance(item, str) for item in value[key])
                    and len(set(value[key])) == len(value[key]) for key in fields))


def roots(home=None, local=None, *, local_appdata=None, env=None):
    """Resolve roots without creating directories or migrating configuration."""
    if local is not None and local_appdata is not None:
        raise TypeError("Specify only one Local AppData override")
    env = os.environ if env is None else env
    native = os.name == "nt"
    home = _root_path(
        home, env.get("USERPROFILE") or (env.get("HOME") if not native else None),
        Path.home(), "5e6c858f-0e22-4760-9afe-ea3317b67173" if native else None,
    )
    local = _root_path(
        local if local is not None else local_appdata, env.get("LOCALAPPDATA"),
        home / "AppData" / "Local",
        "f1b32785-6fba-4fcf-9d55-7b8e7f157091" if native else None,
    )
    base = local / "AgentBridge"
    state = base / "state"
    config = home / ".config" / "agent-bridge"
    priority = state / "priority.json"
    legacy = home / ".local" / "state" / "agent-bridge" / "priority.json"
    old_data = _read_priority(legacy)
    if old_data is not None:
        new_data = _read_priority(priority)
        if new_data is not None and new_data != old_data:
            raise PriorityConflictError("Bridge priority files differ")
        if _valid_priority(old_data):
            priority = legacy
    return BridgePaths(home, base, state, config, priority,
                       home / ".gemini" / "config" / "rules" / "worker-orchestrator.md",
                       config / "rule.disabled.md")


def project_hash(cwd):
    """Hash the canonical directory, also accepting Windows paths in POSIX tests."""
    raw = os.fsdecode(cwd)
    windows = os.name == "nt"
    if windows or not PureWindowsPath(raw).is_absolute():
        resolved = Path(raw).resolve(strict=True)
        if not resolved.is_dir():
            raise ValueError("cwd must be a directory")
        raw = str(resolved)
    else:
        windows = True
    if windows:
        raw = ntpath.normcase(ntpath.normpath(raw))
        if raw.startswith("\\\\?\\unc\\"):
            raw = "\\\\" + raw[8:]
        elif raw.startswith("\\\\?\\") and PureWindowsPath(raw[4:]).is_absolute():
            raw = raw[4:]
    return hashlib.sha256(os.fsencode(raw)).hexdigest()


def project(r, cwd):
    return r.state / "projects" / project_hash(cwd)
