"""Run subprocesses with bounded byte capture and process-tree cleanup."""

import ctypes
import math
import os
import signal
import subprocess
import threading
import time
from dataclasses import dataclass


_ENV_NAMES = {
    name.upper(): name for name in (
        "PATH", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP",
        "USERPROFILE", "LOCALAPPDATA", "APPDATA", "HOMEDRIVE", "HOMEPATH",
        "PATHEXT", "CODEX_HOME", "CLINE_DIR", "HOME", "TMPDIR",
        "LANG", "LC_ALL", "LC_CTYPE", "TERM", "XDG_CONFIG_HOME",
        "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
        "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
    )
}


def safe_env(base=None, extra=None):
    """Merge allowlisted variables, with extra taking precedence."""
    result = {}
    for source in (os.environ if base is None else base, extra or {}):
        for name, value in source.items():
            if isinstance(name, str) and isinstance(value, str) and "\0" not in value:
                allowed = _ENV_NAMES.get(name.upper())
                if allowed and (os.name == "nt" or name == allowed):
                    result[allowed] = value
    if os.name == "nt" and "SystemRoot" not in result:
        system_root = os.environ.get("SystemRoot")
        if system_root:
            result["SystemRoot"] = system_root
    return result


@dataclass
class ProcessResult:
    returncode: int | None
    stdout: bytes
    stderr: bytes
    timed_out: bool
    truncated_stdout: bool
    truncated_stderr: bool
    duration_s: float


if os.name == "nt":
    import _winapi
    import msvcrt
    from contextlib import ExitStack
    from ctypes import wintypes as wt

    class _BasicLimits(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_longlong),
            ("PerJobUserTimeLimit", ctypes.c_longlong),
            ("LimitFlags", wt.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wt.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wt.DWORD),
            ("SchedulingClass", wt.DWORD),
        ]

    class _IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
        )]

    class _ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _BasicLimits),
            ("IoInfo", _IoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _kernel = ctypes.WinDLL("kernel32", use_last_error=True)

    def _bind(name, result, *args):
        function = getattr(_kernel, name)
        function.restype = result
        function.argtypes = args
        return function

    _create_job = _bind("CreateJobObjectW", wt.HANDLE, wt.LPVOID, wt.LPCWSTR)
    _set_job = _bind("SetInformationJobObject", wt.BOOL, wt.HANDLE, ctypes.c_int,
                     wt.LPVOID, wt.DWORD)
    _assign_job = _bind("AssignProcessToJobObject", wt.BOOL, wt.HANDLE, wt.HANDLE)
    _resume = _bind("ResumeThread", wt.DWORD, wt.HANDLE)
    _open_process = _bind("OpenProcess", wt.HANDLE, wt.DWORD, wt.BOOL, wt.DWORD)
    _filetime_pointer = ctypes.POINTER(wt.FILETIME)
    _process_times = _bind("GetProcessTimes", wt.BOOL, wt.HANDLE,
                           *([_filetime_pointer] * 4))
    _spawn_lock = threading.Lock()

    def _windows_executable(program, env):
        if not os.path.splitext(program)[1]:
            program += ".exe"
        if not program.lower().endswith(".exe"):
            raise ValueError("Windows subprocesses require an .exe")
        if os.path.isabs(program) and os.path.splitdrive(program)[0]:
            return program
        if os.path.basename(program) == program:
            for raw_directory in env.get("PATH", "").split(os.pathsep):
                directory = raw_directory.strip('"')
                if os.path.isabs(directory) and os.path.splitdrive(directory)[0]:
                    candidate = os.path.join(directory, program)
                    if os.path.isfile(candidate):
                        return candidate
        raise FileNotFoundError("Windows executable requires an absolute path or an absolute PATH entry")

    class _WindowsProcess:
        def __init__(self, argv, cwd, env):
            program = _windows_executable(argv[0], env)
            with _spawn_lock, ExitStack() as rollback, ExitStack() as child_ends:
                job = _create_job(None, None)
                if not job:
                    raise ctypes.WinError(ctypes.get_last_error())
                rollback.callback(_winapi.CloseHandle, job)
                limits = _ExtendedLimits()
                limits.BasicLimitInformation.LimitFlags = 0x2000  # KILL_ON_JOB_CLOSE
                if not _set_job(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
                    raise ctypes.WinError(ctypes.get_last_error())

                startup = subprocess.STARTUPINFO(dwFlags=subprocess.STARTF_USESTDHANDLES)
                handles = []
                for name, std_handle in (("stdin", "hStdInput"), ("stdout", "hStdOutput"),
                                         ("stderr", "hStdError")):
                    read_fd, write_fd = os.pipe()
                    child_fd, parent_fd = (
                        (read_fd, write_fd) if name == "stdin" else (write_fd, read_fd)
                    )
                    child_ends.callback(os.close, child_fd)
                    rollback.callback(os.close, parent_fd)
                    msvcrt.setmode(parent_fd, os.O_BINARY)
                    handle = msvcrt.get_osfhandle(child_fd)
                    os.set_handle_inheritable(handle, True)
                    handles.append(handle)
                    setattr(startup, std_handle, handle)
                    setattr(self, name, parent_fd)
                startup.lpAttributeList = {"handle_list": handles}
                process, thread, _, _ = _winapi.CreateProcess(
                    program, subprocess.list2cmdline([program, *argv[1:]]), None, None, True,
                    0x00000004 | 0x08000000, env, cwd, startup,  # suspended, no console
                )
                rollback.callback(_winapi.CloseHandle, process)
                try:
                    if not _assign_job(job, process):
                        error = ctypes.WinError(ctypes.get_last_error())
                        raise OSError("AssignProcessToJobObject failed for suspended child") from error
                    if _resume(thread) == 0xFFFFFFFF:
                        raise ctypes.WinError(ctypes.get_last_error())
                except BaseException:
                    _winapi.TerminateProcess(process, 1)
                    raise
                finally:
                    _winapi.CloseHandle(thread)
                self.job = job
                self.process = process
                rollback.pop_all()

        def poll(self):
            if _winapi.WaitForSingleObject(self.process, 0) == _winapi.WAIT_OBJECT_0:
                return _winapi.GetExitCodeProcess(self.process)
            return None

        def kill_tree(self):
            if self.job is not None:
                _winapi.CloseHandle(self.job)
                self.job = None

        def close(self):
            _winapi.CloseHandle(self.process)


class _Capture:
    def __init__(self, limit):
        self.data = bytearray()
        self.limit = limit
        self.truncated = False

    def append(self, chunk):
        available = self.limit - len(self.data)
        self.data.extend(chunk[:available])
        if len(chunk) > available:
            self.truncated = True


def _pipe_worker(pipe, action, stop, done, errors):
    fd = pipe if isinstance(pipe, int) else pipe.fileno()
    try:
        if os.name != "nt":
            os.set_blocking(fd, False)
        action(fd)
    except OSError as error:
        if not stop.is_set():
            errors.append(error)
    finally:
        try:
            if isinstance(pipe, int):
                os.close(pipe)
            else:
                pipe.close()
        finally:
            done.set()


def _read_pipe(fd, capture, stop):
    while not stop.is_set():
        try:
            chunk = os.read(fd, 65536)
        except BlockingIOError:
            stop.wait(0.005)
            continue
        if not chunk:
            return
        capture.append(chunk)


def _write_pipe(fd, data, stop):
    remaining = memoryview(data)
    while remaining and not stop.is_set():
        try:
            written = os.write(fd, remaining[:65536])
        except BlockingIOError:
            stop.wait(0.005)
            continue
        except BrokenPipeError:
            return
        remaining = remaining[written:]


def run_managed(argv, *, cwd=None, env=None, stdin_bytes=None, timeout_s=60.0,
                max_stdout=4_194_304, max_stderr=1_048_576):
    """Run an argv list directly. Returncode is None if exit is unconfirmed at deadline."""
    started = time.monotonic()
    if not isinstance(argv, list) or not argv or not all(isinstance(arg, str) for arg in argv):
        raise ValueError("argv must be a nonempty list of strings")
    if not argv[0] or any("\0" in arg for arg in argv):
        raise ValueError("argv must contain a program and no NUL bytes")
    if cwd is not None:
        cwd = os.path.abspath(cwd)
    if not math.isfinite(timeout_s) or timeout_s < 0 or min(max_stdout, max_stderr) < 0:
        raise ValueError("timeout and capture limits must be finite and nonnegative")
    if stdin_bytes is not None and not isinstance(stdin_bytes, bytes):
        raise TypeError("stdin_bytes must be bytes or None")
    deadline = started + timeout_s
    if time.monotonic() >= deadline:
        return ProcessResult(None, b"", b"", True, False, False, time.monotonic() - started)
    windows = os.name == "nt"
    child_env = safe_env(env)
    if windows:
        child = _WindowsProcess(argv, cwd, child_env)
    else:
        child = subprocess.Popen(
            argv, cwd=cwd, env=child_env, shell=False, start_new_session=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            bufsize=0,
        )

    stdout, stderr = _Capture(max_stdout), _Capture(max_stderr)
    stop = threading.Event()
    done = []
    errors = []
    pipes = (
        (child.stdin, lambda fd: _write_pipe(fd, stdin_bytes or b"", stop)),
        (child.stdout, lambda fd: _read_pipe(fd, stdout, stop)),
        (child.stderr, lambda fd: _read_pipe(fd, stderr, stop)),
    )
    completed = False
    try:
        for pipe, action in pipes:
            event = threading.Event()
            threading.Thread(target=_pipe_worker, args=(pipe, action, stop, event, errors),
                             daemon=True).start()
            done.append(event)
        while time.monotonic() < deadline:
            if errors:
                raise errors[0]
            if all(event.is_set() for event in done) and child.poll() is not None:
                if errors:
                    raise errors[0]
                completed = True
                break
            stop.wait(min(0.005, max(0.0, deadline - time.monotonic())))
    finally:
        stop.set()
        if windows:
            try:
                child.kill_tree()
                returncode = child.poll()
            finally:
                child.close()
        else:
            if not completed:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            returncode = child.poll()
            if returncode is None:
                threading.Thread(target=child.wait, daemon=True).start()
    return ProcessResult(returncode, bytes(stdout.data), bytes(stderr.data), not completed,
                         stdout.truncated, stderr.truncated, time.monotonic() - started)


def get_process_creation_time(pid):
    """Return native start ticks (FILETIME on Windows, boot-relative on Linux)."""
    if not isinstance(pid, int) or not 0 < pid <= 0xFFFFFFFF:
        return None
    if os.name == "nt":
        handle = _open_process(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
        if not handle:
            return None
        try:
            times = [wt.FILETIME() for _ in range(4)]
            if _process_times(handle, *(ctypes.byref(value) for value in times)):
                return (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime
        finally:
            _winapi.CloseHandle(handle)
        return None
    try:
        with open(f"/proc/{pid}/stat", "rb") as stat:
            return int(stat.read().rsplit(b")", 1)[1].split()[19])
    except (OSError, IndexError, ValueError):
        return None
