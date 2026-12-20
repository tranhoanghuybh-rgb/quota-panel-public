"""Read and update the active or parked Worker Orchestrator rule."""

import ctypes
import errno
import hashlib
from pathlib import Path

if __package__:
    from . import winfs
    from .locks import FileLock, lock_order_guard
else:
    import winfs
    from locks import FileLock, lock_order_guard


_LIMIT = 1024 * 1024


class RuleConflictError(ValueError):
    """The rule has changed or both rule files exist."""

    code = "CONFLICT"

    def __init__(self):
        super().__init__("Rule conflict")


def _read_bytes(path):
    try:
        return winfs.read_bytes_safe(path, max_bytes=_LIMIT)
    except FileNotFoundError:
        return None


def _snapshot(active, disabled):
    current, parked = _read_bytes(active), _read_bytes(disabled)
    if current is not None and parked is not None:
        state, data = "conflict", None
    elif current is not None:
        state, data = "enabled", current
    elif parked is not None:
        state, data = "disabled", parked
    else:
        state, data = "missing", None

    digest = hashlib.sha256(state.encode("utf-8"))
    for raw in (current, parked):
        if raw is None:
            digest.update(b"-")
        else:
            digest.update(len(raw).to_bytes(8, "big"))
            digest.update(raw)
    text = None if data is None else data.decode("utf-8")
    return {"state": state, "revision": digest.hexdigest(), "text": text}, data


def _check_revision(result, expected_revision):
    if result["state"] == "conflict" or result["revision"] != expected_revision:
        raise RuleConflictError()


def _ensure_parent(path):
    parent = winfs._absolute_path(path).parent
    try:
        with winfs._pinned_directory(parent):
            pass
    except FileNotFoundError:
        if parent == parent.parent:
            raise
        _ensure_parent(parent)
        winfs.ensure_private_dir(parent)


def _backup(path, data):
    winfs.atomic_write_bytes(path.with_name(path.name + ".bak"), data)


if winfs._WINDOWS:
    from ctypes import wintypes

    _set_file_info = winfs._bind(
        winfs._kernel32, "SetFileInformationByHandle",
        wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
    )

    def _rename_exclusive(source, target, volume):
        name = winfs._windows_name(target).encode("utf-16-le")

        class RenameInfo(ctypes.Structure):
            _fields_ = [
                ("replace", wintypes.DWORD),
                ("root", wintypes.HANDLE),
                ("name_length", wintypes.DWORD),
                ("name", ctypes.c_ubyte * (len(name) + 2)),
            ]

        info = RenameInfo()
        info.name_length = len(name)
        info.name[:len(name)] = name
        delete_access = 0x00010000
        file_rename_info = 3
        with winfs._windows_handle(
            source, volume=volume, access=winfs._READ_ATTRIBUTES | delete_access,
        ) as (handle, _):
            if not _set_file_info(handle, file_rename_info, ctypes.byref(info), ctypes.sizeof(info)):
                raise ctypes.WinError(ctypes.get_last_error())
else:
    import os

    def _rename_exclusive(source, target, volume):
        rename = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
        if rename is None:
            raise ValueError("Exclusive rule rename unavailable")
        with winfs._open_regular(source):
            at_fdcwd, rename_noreplace = -100, 1
            if rename(at_fdcwd, os.fsencode(source), at_fdcwd, os.fsencode(target), rename_noreplace):
                code = ctypes.get_errno()
                raise OSError(code, "Rule rename failed")


def read_rule(active_path, disabled_path, lock_path):
    """Return the current state, revision and UTF-8 text."""
    with lock_order_guard("rule"):
        _ensure_parent(lock_path)
        with FileLock(lock_path):
            return _snapshot(active_path, disabled_path)[0]


def save_rule(active_path, disabled_path, lock_path, content, expected_revision):
    """Save UTF-8 text in place, creating an active rule if both paths are absent."""
    active, disabled = Path(active_path), Path(disabled_path)
    with lock_order_guard("rule"):
        _ensure_parent(lock_path)
        with FileLock(lock_path):
            result, previous = _snapshot(active, disabled)
            _check_revision(result, expected_revision)
            data = content.encode("utf-8")
            if not data.strip() or len(data) > _LIMIT:
                raise ValueError("Invalid rule text")
            target = disabled if result["state"] == "disabled" else active
            _ensure_parent(target)
            if previous is not None:
                _backup(target, previous)
            try:
                winfs.atomic_write_bytes(target, data, create_new=previous is None)
            except FileExistsError as error:
                raise RuleConflictError() from error
            return _snapshot(active, disabled)[0]


def set_rule_enabled(active_path, disabled_path, lock_path, enabled, expected_revision):
    """Move the rule between its active and parked paths without rewriting it."""
    active, disabled = map(winfs._absolute_path, (active_path, disabled_path))
    with lock_order_guard("rule"):
        _ensure_parent(lock_path)
        with FileLock(lock_path):
            result, data = _snapshot(active, disabled)
            _check_revision(result, expected_revision)
            if result["state"] == "missing":
                raise FileNotFoundError(errno.ENOENT, "Rule is missing")
            if enabled == (result["state"] == "enabled"):
                return result

            source, target = (disabled, active) if enabled else (active, disabled)
            _ensure_parent(target)
            with (
                winfs._pinned_directory(source.parent) as source_volume,
                winfs._pinned_directory(target.parent) as target_volume,
            ):
                if not winfs._WINDOWS:
                    source_volume = source.parent.stat().st_dev
                    target_volume = target.parent.stat().st_dev
                if source_volume != target_volume:
                    raise ValueError("Rule paths are on different devices")
                _backup(source, data)
                try:
                    winfs._retry_sharing(lambda: _rename_exclusive(source, target, source_volume))
                except FileExistsError as error:
                    raise RuleConflictError() from error
            return _snapshot(active, disabled)[0]
