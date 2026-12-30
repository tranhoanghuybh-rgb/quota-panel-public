"""Read and update the active or parked Worker Orchestrator rule."""

from contextlib import contextmanager, suppress
import ctypes
from datetime import datetime
import errno
import hashlib
import os
from pathlib import Path
import sys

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
    state, data = (
        ("conflict", None) if current is not None and parked is not None else
        ("enabled", current) if current is not None else
        ("disabled", parked) if parked is not None else ("missing", None)
    )
    digest = hashlib.sha256(state.encode("utf-8"))
    for raw in (current, parked):
        digest.update(b"-" if raw is None else len(raw).to_bytes(8, "big") + raw)
    return {"state": state, "revision": digest.hexdigest(), "text": None if data is None else data.decode("utf-8")}, data


def _check_revision(result, expected_revision):
    if result["state"] == "conflict" or result["revision"] != expected_revision:
        raise RuleConflictError()


def _ensure_parent(path):
    parent = winfs._absolute_path(path).parent
    try:
        with winfs._pinned_directory(parent):
            return
    except FileNotFoundError:
        if parent == parent.parent:
            raise
    _ensure_parent(parent)
    winfs.ensure_private_dir(parent)


@contextmanager
def _rule_lock(lock_path):
    with lock_order_guard("rule"):
        _ensure_parent(lock_path)
        with FileLock(lock_path):
            yield


def _backup(path, data):
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    winfs.atomic_write_bytes(path.with_name(path.name + ".bak"), data)
    for idx in range(1000):
        name = f"{path.name}.bak.{stamp}" + (f"-{idx}" if idx else "")
        try:
            winfs.atomic_write_bytes(path.with_name(name), data, create_new=True)
            return
        except FileExistsError:
            pass
    raise FileExistsError(f"Backup collision limit exceeded for {path.name}")


if winfs._WINDOWS:
    from ctypes import wintypes

    _set_file_info = winfs._bind(
        winfs._kernel32, "SetFileInformationByHandle",
        wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)

    def _rename_exclusive(source, target, volume):
        name = winfs._windows_name(target).encode("utf-16-le")
        class RenameInfo(ctypes.Structure):
            _fields_ = [("replace", wintypes.DWORD), ("root", wintypes.HANDLE),
                        ("name_length", wintypes.DWORD), ("name", ctypes.c_ubyte * (len(name) + 2))]
        info = RenameInfo(name_length=len(name))
        info.name[:len(name)] = name
        with winfs._windows_handle(source, volume=volume, access=winfs._READ_ATTRIBUTES | 0x00010000) as (handle, _):
            if not _set_file_info(handle, 3, ctypes.byref(info), ctypes.sizeof(info)):
                raise ctypes.WinError(ctypes.get_last_error())
else:
    def _rename_exclusive(source, target, volume):
        rename = None if sys.platform == "darwin" else getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
        with winfs._open_regular(source):
            if rename is not None:
                if hasattr(rename, "argtypes"):
                    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
                    rename.restype = ctypes.c_int
                if not rename(-100, os.fsencode(source), -100, os.fsencode(target), 1):
                    return
                code = ctypes.get_errno()
                if code not in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
                    raise OSError(code, "Rule rename failed")
            os.link(source, target, follow_symlinks=False)
            try:
                os.unlink(source)
            except OSError:
                with suppress(OSError):
                    os.unlink(target)
                raise


def read_rule(active_path, disabled_path, lock_path):
    """Return the current state, revision and UTF-8 text."""
    with _rule_lock(lock_path):
        return _snapshot(active_path, disabled_path)[0]


def save_rule(active_path, disabled_path, lock_path, content, expected_revision):
    """Save UTF-8 text in place, creating an active rule if both paths are absent."""
    active, disabled = Path(active_path), Path(disabled_path)
    with _rule_lock(lock_path):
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
    with _rule_lock(lock_path):
        result, data = _snapshot(active, disabled)
        _check_revision(result, expected_revision)
        if result["state"] == "missing":
            raise FileNotFoundError(errno.ENOENT, "Rule is missing")
        if enabled == (result["state"] == "enabled"):
            return result
        source, target = (disabled, active) if enabled else (active, disabled)
        _ensure_parent(target)
        with (winfs._pinned_directory(source.parent) as source_volume,
              winfs._pinned_directory(target.parent) as target_volume):
            if not winfs._WINDOWS:
                source_volume, target_volume = source.parent.stat().st_dev, target.parent.stat().st_dev
            if source_volume != target_volume:
                raise ValueError("Rule paths are on different devices")
            _backup(source, data)
            try:
                winfs._retry_sharing(lambda: _rename_exclusive(source, target, source_volume))
            except FileExistsError as error:
                raise RuleConflictError() from error
        return _snapshot(active, disabled)[0]
