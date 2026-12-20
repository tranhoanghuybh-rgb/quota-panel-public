"""Process identities and lease ownership under the scheduler lock."""

import json
import os
import time
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from functools import lru_cache
from pathlib import Path

if __package__:
    from .locks import FileLock, lock_order_guard
    from .process import get_process_creation_time
    from .winfs import atomic_write_bytes, ensure_private_dir, read_bytes_safe
else:
    from locks import FileLock, lock_order_guard
    from process import get_process_creation_time
    from winfs import atomic_write_bytes, ensure_private_dir, read_bytes_safe


@lru_cache(maxsize=1)
def _boot_id():
    if os.name != "nt":
        return Path("/proc/sys/kernel/random/boot_id").read_text().strip()

    import ctypes

    class BootEnvironment(ctypes.Structure):
        _fields_ = [
            ("identifier", ctypes.c_ubyte * 16),
            ("firmware_type", ctypes.c_uint32),
            ("boot_flags", ctypes.c_uint64),
        ]

    info = BootEnvironment()
    query = ctypes.WinDLL("ntdll").NtQuerySystemInformation
    status = query(90, ctypes.byref(info), ctypes.sizeof(info), None)
    if status < 0 or not any(info.identifier):
        raise OSError(f"Cannot determine Windows boot identity (NTSTATUS {status:#x})")
    return bytes(info.identifier).hex()


@dataclass(frozen=True)
class Identity:
    pid: int
    created: int
    boot: str


@dataclass(frozen=True, init=False)
class Lease:
    pool: str
    slot_id: int
    pid: int
    creation_time: int
    nonce: str
    started_at: float
    deadline_at: float
    boot: str

    def __init__(self, pool, slot_id=None, pid=None, creation_time=None, nonce=None,
                 started_at=0.0, deadline_at=0.0, boot=None, *, slot=None, owner=None):
        # The contract's compact (pool, slot, nonce, owner) form carries no timing.
        if isinstance(creation_time, Identity) and isinstance(pid, str):
            nonce, owner = pid, creation_time
        if owner is not None:
            pid, creation_time, boot = owner.pid, owner.created, owner.boot
        fields = (
            ("pool", pool), ("slot_id", slot if slot_id is None else slot_id),
            ("pid", pid), ("creation_time", creation_time), ("nonce", nonce),
            ("started_at", started_at), ("deadline_at", deadline_at),
            ("boot", _boot_id() if boot is None else boot),
        )
        for name, value in fields:
            object.__setattr__(self, name, value)

    @property
    def slot(self):
        return self.slot_id

    @property
    def owner(self):
        return Identity(self.pid, self.creation_time, self.boot)


def alive(owner: Identity) -> bool:
    """Keep the lease when the OS cannot conclusively identify a dead process."""
    if owner.boot != _boot_id() or not 0 < owner.pid <= 0xFFFFFFFF:
        return False

    created = get_process_creation_time(owner.pid)
    if created is not None and created != owner.created:
        return False
    if os.name == "nt":
        import _winapi

        try:
            handle = _winapi.OpenProcess(0x00100000, False, owner.pid)  # SYNCHRONIZE
        except OSError as error:
            return error.winerror != 87  # ERROR_INVALID_PARAMETER for a missing PID
        try:
            return _winapi.WaitForSingleObject(handle, 0) != _winapi.WAIT_OBJECT_0
        finally:
            _winapi.CloseHandle(handle)

    if created is not None:
        return True
    if owner.pid > 0x7FFFFFFF:
        return False
    try:
        os.kill(owner.pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


@contextmanager
def _locked_state(r, d):
    root = Path(r.state)
    slots, locks = root / "slots", root / "locks"
    ensure_private_dir(root)
    ensure_private_dir(slots)
    ensure_private_dir(locks)
    with lock_order_guard("scheduler"), FileLock(
        locks / "scheduler.lock", timeout_s=max(0.0, d - time.monotonic())
    ):
        path = slots / "scheduler.json"
        try:
            pools = json.loads(read_bytes_safe(path))
        except FileNotFoundError:
            pools = {}
        yield path, pools


def _save(path, pools):
    atomic_write_bytes(path, json.dumps(pools, allow_nan=False).encode("utf-8"))


def _entry_alive(entry):
    lease = Lease(**entry["lease"])
    return alive(lease.owner) or _children_alive(entry)


def _children_alive(entry):
    return any(alive(Identity(**child)) for child in entry["children"])


def _matching_entry(pools, lease):
    pool = pools.get(lease.pool)
    if pool is None:
        return None
    entry = pool["leases"].get(str(lease.slot_id))
    if entry is not None:
        saved = Lease(**entry["lease"])
        if saved.nonce == lease.nonce and saved.owner == lease.owner:
            return entry
    return None


def valid(r, lease: Lease, d) -> bool:
    with _locked_state(r, d) as (_, pools):
        entry = _matching_entry(pools, lease)
        return entry is not None and _entry_alive(entry)


def register(r, lease: Lease, child: Identity, d) -> None:
    with _locked_state(r, d) as (path, pools):
        entry = _matching_entry(pools, lease)
        if entry is None or not alive(lease.owner):
            raise ValueError("Slot lease is stale")
        if not alive(child):
            raise ValueError("Child process identity is stale")
        children = [saved for saved in entry["children"] if alive(Identity(**saved))]
        child_data = asdict(child)
        if child_data not in children:
            children.append(child_data)
        if children != entry["children"]:
            entry["children"] = children
            _save(path, pools)


def release(r, lease: Lease, d) -> None:
    with _locked_state(r, d) as (path, pools):
        entry = _matching_entry(pools, lease)
        if entry is not None and not _children_alive(entry):
            del pools[lease.pool]["leases"][str(lease.slot_id)]
            _save(path, pools)
