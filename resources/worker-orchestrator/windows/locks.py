"""Cross-process byte locks and lock-order checking for the orchestrator."""

import errno
import math
import os
import time
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

if __package__:
    from .winfs import _open_regular
else:
    from winfs import _open_regular

if os.name == "nt":
    import msvcrt
else:
    import fcntl


class LockTimeoutError(TimeoutError):
    """The lock was still held when its acquisition deadline elapsed."""


_ORDER = ("install", "registry", "rule", "scheduler", "project")
_held_orders = ContextVar("held_lock_orders", default=())


@contextmanager
def lock_order_guard(kind):
    """Reject acquisition at a rank below the last guarded lock."""
    rank = _ORDER.index(kind)
    held = _held_orders.get()
    if held and rank < held[-1]:
        raise RuntimeError(f"Lock order violation: {kind} after {_ORDER[held[-1]]}")
    token = _held_orders.set((*held, rank))
    try:
        yield
    finally:
        _held_orders.reset(token)


class FileLock:
    """Lock a stable, dedicated .lock file for the lifetime of a context."""

    def __init__(self, lock_path, timeout_s=10.0):
        self.lock_path = Path(lock_path)
        if self.lock_path.suffix.lower() != ".lock":
            raise ValueError("FileLock requires a dedicated .lock path")
        self.timeout_s = float(timeout_s)
        if self.timeout_s < 0 or not math.isfinite(self.timeout_s):
            raise ValueError("timeout_s must be finite and nonnegative")
        self._active = None

    def __enter__(self):
        if self._active is not None:
            raise RuntimeError("FileLock instances are not reentrant")
        active = self._acquire()
        next(active)
        self._active = active
        return self

    def __exit__(self, exc_type, exc, traceback):
        active, self._active = self._active, None
        active.close()

    def _acquire(self):
        deadline = time.monotonic() + self.timeout_s
        with _open_regular(self.lock_path, writable=True) as fd:
            while True:
                try:
                    if os.name == "nt":
                        os.lseek(fd, 0, os.SEEK_SET)
                        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                    else:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except OSError as error:
                    if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                        raise
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise LockTimeoutError(errno.ETIMEDOUT, "Lock acquisition timed out",
                                               str(self.lock_path)) from error
                    time.sleep(min(0.05, remaining))
            try:
                # Windows allows locking a range beyond EOF. Initialize under the lock.
                if os.fstat(fd).st_size == 0:
                    os.lseek(fd, 0, os.SEEK_SET)
                    os.write(fd, b"\0")
                yield
            finally:
                if os.name == "nt":
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(fd, fcntl.LOCK_UN)
