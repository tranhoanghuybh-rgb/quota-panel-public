"""Filesystem primitives for local Windows paths, with a POSIX test fallback."""

import ctypes
import errno
import os
import re
import stat
import tempfile
import time
from contextlib import ExitStack, contextmanager
from ctypes import wintypes
from pathlib import Path


class WinFsError(OSError):
    """The filesystem operation could not establish its safety requirements."""


_WINDOWS = os.name == "nt"
_REPARSE = 0x400
_DIRECTORY = 0x10
_READ_ATTRIBUTES = 0x80
_READ_CONTROL = 0x20000
_WRITE_DAC = 0x40000
_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_OPEN_EXISTING = 3
_OPEN_ALWAYS = 4
_OWNER_DACL = 0x5
_PROTECTED_DACL = 0x80000000
_SE_DACL_PROTECTED = 0x1000
_DEVICE = re.compile(r"(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])", re.I)


def validate_rel_path(rel):
    """Validate a Windows relative path and return it with backslash separators."""
    rel = os.fspath(rel)
    if not isinstance(rel, str):
        raise TypeError("expected a text path")
    components = re.split(r"[/\\]", rel)
    for part in components:
        if (
            not part
            or part.endswith((".", " "))
            or any(ord(char) < 32 or char in '<>:"|?*' for char in part)
            or _DEVICE.fullmatch(part.split(".", 1)[0].rstrip(" "))
        ):
            raise WinFsError(errno.EINVAL, "Unsafe Windows relative path", rel)
    return "\\".join(components)


if _WINDOWS:
    import msvcrt

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _invalid_handle = ctypes.c_void_p(-1).value
    _dword_p = ctypes.POINTER(wintypes.DWORD)
    _ptr = ctypes.c_void_p
    _ptr_p = ctypes.POINTER(_ptr)
    _handle = wintypes.HANDLE
    _dword = wintypes.DWORD
    _bool = wintypes.BOOL
    _str = wintypes.LPWSTR

    def _bind(library, name, result, *args):
        function = getattr(library, name)
        function.restype = result
        function.argtypes = args
        return function

    class _FileInformation(ctypes.Structure):
        _fields_ = [
            ("attributes", _dword),
            ("created", wintypes.FILETIME),
            ("accessed", wintypes.FILETIME),
            ("modified", wintypes.FILETIME),
            ("volume", _dword),
            ("size_high", _dword),
            ("size_low", _dword),
            ("links", _dword),
            ("index_high", _dword),
            ("index_low", _dword),
        ]

    class _SecurityAttributes(ctypes.Structure):
        _fields_ = [("length", _dword), ("descriptor", _ptr), ("inherit", _bool)]

    _attributes = _bind(_kernel32, "GetFileAttributesW", _dword, _str)
    _create_file = _bind(
        _kernel32, "CreateFileW", _handle, _str, _dword, _dword, _ptr, _dword, _dword, _handle
    )
    _file_info = _bind(_kernel32, "GetFileInformationByHandle", _bool, _handle, _ptr)
    _final_name = _bind(
        _kernel32, "GetFinalPathNameByHandleW", _dword, _handle, _str, _dword, _dword
    )
    _close_handle = _bind(_kernel32, "CloseHandle", _bool, _handle)
    _create_directory = _bind(_kernel32, "CreateDirectoryW", _bool, _str, _ptr)
    _process = _bind(_kernel32, "GetCurrentProcess", _handle)
    _local_free = _bind(_kernel32, "LocalFree", _ptr, _ptr)


def _windows_name(path):
    return "\\\\?\\" + os.fspath(path)


def _absolute_path(path):
    path = Path(path)
    if ".." in path.parts or (_WINDOWS and path.drive and not path.is_absolute()):
        raise WinFsError(errno.EINVAL, "Unsafe path", str(path))
    path = Path(os.path.abspath(path))
    if _WINDOWS:
        if not re.fullmatch(r"[A-Za-z]:\\", path.anchor):
            raise WinFsError(errno.EINVAL, "Expected a local drive path", str(path))
        for part in path.parts[1:]:
            validate_rel_path(part)
    return path


def is_reparse_point(path):
    """Return whether an existing path is a reparse point or POSIX symlink."""
    if not _WINDOWS:
        return os.path.islink(path)
    value = _attributes(_windows_name(_absolute_path(path)))
    if value != 0xFFFFFFFF:
        return bool(value & _REPARSE)
    error = ctypes.get_last_error()
    if error in (2, 3):
        return False
    raise ctypes.WinError(error)


def _inspect_windows_handle(handle, path, *, directory, volume=None):
    info = _FileInformation()
    if not _file_info(handle, ctypes.byref(info)):
        raise ctypes.WinError(ctypes.get_last_error())
    if (
        info.attributes & _REPARSE
        or bool(info.attributes & _DIRECTORY) != directory
        or (not directory and info.links != 1)
        or (volume is not None and info.volume != volume)
        or not (info.index_high or info.index_low)
    ):
        raise WinFsError(errno.EPERM, "Unsafe filesystem object", str(path))
    name = ctypes.create_unicode_buffer(32768)
    length = _final_name(handle, name, len(name), 0)
    if not length:
        raise ctypes.WinError(ctypes.get_last_error())
    if length >= len(name) or os.path.normcase(name.value) != os.path.normcase(_windows_name(path)):
        raise WinFsError(errno.EPERM, "Unexpected final path", str(path))
    return info.volume, info.index_high, info.index_low


@contextmanager
def _windows_handle(path, *, directory=False, volume=None, access=_READ_ATTRIBUTES,
                    disposition=_OPEN_EXISTING):
    # Share read and write, and hold off deletion/renaming for this handle's lifetime.
    flags = 0x00200000 | 0x02000000  # OPEN_REPARSE_POINT | BACKUP_SEMANTICS
    handle = _create_file(_windows_name(path), access, 3, None, disposition, flags, None)
    if handle == _invalid_handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        identity = _inspect_windows_handle(handle, path, directory=directory, volume=volume)
        yield handle, identity
    finally:
        _close_handle(handle)


@contextmanager
def _pinned_directory(path):
    with ExitStack() as stack:
        volume = None
        for part in (*reversed(path.parents), path):
            if _WINDOWS:
                _, identity = stack.enter_context(
                    _windows_handle(part, directory=True, volume=volume)
                )
                volume = identity[0]
            elif not stat.S_ISDIR(part.lstat().st_mode):
                raise WinFsError(errno.EPERM, "Unsafe directory", str(part))
        yield volume


def _secure_windows_directory(path, volume):
    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    open_token = _bind(advapi, "OpenProcessToken", _bool, _handle, _dword, _ptr_p)
    token_info = _bind(advapi, "GetTokenInformation", _bool, _handle, _dword, _ptr, _dword, _dword_p)
    sid_string = _bind(advapi, "ConvertSidToStringSidW", _bool, _ptr, _ptr_p)
    make_sd = _bind(
        advapi, "ConvertStringSecurityDescriptorToSecurityDescriptorW",
        _bool, _str, _dword, _ptr_p, _dword_p,
    )
    get_sd = _bind(
        advapi, "GetSecurityInfo", _dword, _handle, _dword, _dword,
        _ptr_p, _ptr_p, _ptr_p, _ptr_p, _ptr_p,
    )
    set_sd = _bind(
        advapi, "SetSecurityInfo", _dword, _handle, _dword, _dword, _ptr, _ptr, _ptr, _ptr
    )
    get_dacl = _bind(
        advapi, "GetSecurityDescriptorDacl", _bool, _ptr,
        ctypes.POINTER(_bool), _ptr_p, ctypes.POINTER(_bool),
    )
    get_control = _bind(
        advapi, "GetSecurityDescriptorControl", _bool, _ptr,
        ctypes.POINTER(wintypes.WORD), _dword_p,
    )
    get_acl_info = _bind(advapi, "GetAclInformation", _bool, _ptr, _ptr, _dword, _dword)

    def checked(success):
        if not success:
            raise ctypes.WinError(ctypes.get_last_error())

    def sid_text(sid):
        result = _ptr()
        checked(sid_string(sid, ctypes.byref(result)))
        try:
            return ctypes.wstring_at(result)
        finally:
            _local_free(result)

    def acl_entries(acl):
        if not acl:
            raise WinFsError(errno.EPERM, "Missing private DACL", str(path))
        # ACL_SIZE_INFORMATION provides the used size, excluding allocation padding.
        info = (_dword * 3)()
        checked(get_acl_info(acl, info, ctypes.sizeof(info), 2))
        return ctypes.string_at(acl.value + 8, info[1] - 8)

    with ExitStack() as stack:
        token = _ptr()
        checked(open_token(_process(), 8, ctypes.byref(token)))  # TOKEN_QUERY
        stack.callback(_close_handle, token)
        size = _dword()
        if token_info(token, 1, None, 0, ctypes.byref(size)) or ctypes.get_last_error() != 122:
            raise WinFsError(errno.EPERM, "Cannot determine current user SID", str(path))
        buffer = ctypes.create_string_buffer(size.value)
        checked(token_info(token, 1, buffer, size, ctypes.byref(size)))  # TokenUser
        user = sid_text(_ptr.from_buffer(buffer))

        descriptor = _ptr()
        sddl = f"D:P(A;OICI;FA;;;{user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
        checked(make_sd(sddl, 1, ctypes.byref(descriptor), None))
        stack.callback(_local_free, descriptor)
        desired = _ptr()
        present, defaulted = _bool(), _bool()
        checked(get_dacl(descriptor, ctypes.byref(present), ctypes.byref(desired),
                         ctypes.byref(defaulted)))
        expected = acl_entries(desired)
        attributes = _SecurityAttributes(ctypes.sizeof(_SecurityAttributes), descriptor, False)
        if not _create_directory(_windows_name(path), ctypes.byref(attributes)):
            error = ctypes.get_last_error()
            if error != 183:  # ERROR_ALREADY_EXISTS
                raise ctypes.WinError(error)

        handle, _ = stack.enter_context(_windows_handle(
            path, directory=True, volume=volume, access=_READ_CONTROL | _WRITE_DAC | _READ_ATTRIBUTES
        ))

        def has_private_dacl():
            owner, acl, current = _ptr(), _ptr(), _ptr()
            result = get_sd(handle, 1, _OWNER_DACL, ctypes.byref(owner), None,
                            ctypes.byref(acl), None, ctypes.byref(current))
            if result:
                raise ctypes.WinError(result)
            try:
                if not owner or sid_text(owner) not in {user, "S-1-5-18", "S-1-5-32-544"}:
                    raise WinFsError(errno.EPERM, "Unexpected directory owner", str(path))
                control, revision = wintypes.WORD(), _dword()
                checked(get_control(current, ctypes.byref(control), ctypes.byref(revision)))
                return bool(control.value & _SE_DACL_PROTECTED and acl
                            and acl_entries(acl) == expected)
            finally:
                _local_free(current)

        if not has_private_dacl():
            result = set_sd(handle, 1, 4 | _PROTECTED_DACL, None, None, desired, None)
            if result:
                raise ctypes.WinError(result)
            if not has_private_dacl():
                raise WinFsError(errno.EPERM, "Private DACL verification failed", str(path))


def ensure_private_dir(path):
    """Create or secure a directory whose parent already exists."""
    path = _absolute_path(path)
    if path == path.parent:
        raise WinFsError(errno.EPERM, "Cannot make a filesystem root private", str(path))
    try:
        with _pinned_directory(path.parent) as volume:
            if _WINDOWS:
                _secure_windows_directory(path, volume)
            else:
                path.mkdir(mode=0o700, exist_ok=True)
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
                try:
                    if os.fstat(fd).st_uid != os.geteuid():
                        raise WinFsError(errno.EPERM, "Unexpected directory owner", str(path))
                    os.fchmod(fd, 0o700)
                finally:
                    os.close(fd)
    except WinFsError:
        raise
    except (AttributeError, OSError) as error:
        code = getattr(error, "winerror", None) or getattr(error, "errno", None)
        raise WinFsError(errno.EACCES, f"Cannot establish private directory (code {code})",
                         str(path), getattr(error, "winerror", None)) from error


def _regular_file(fd, path):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise WinFsError(errno.EPERM, "Expected a regular file with one link", str(path))
    return info


@contextmanager
def _open_regular(path, *, writable=False):
    path = _absolute_path(path)
    with _pinned_directory(path.parent) as volume:
        if _WINDOWS:
            access = _GENERIC_READ | (_GENERIC_WRITE if writable else 0)
            disposition = _OPEN_ALWAYS if writable else _OPEN_EXISTING
            with _windows_handle(path, volume=volume, access=access,
                                 disposition=disposition) as (handle, _):
                # The duplicate is owned by the CRT descriptor.
                import _winapi

                process = _process()
                duplicate = _winapi.DuplicateHandle(process, handle, process, 0, False, 2)
                try:
                    flags = os.O_BINARY | (os.O_RDWR if writable else os.O_RDONLY)
                    fd = msvcrt.open_osfhandle(duplicate, flags)
                except BaseException:
                    _close_handle(duplicate)
                    raise
                try:
                    yield fd
                finally:
                    os.close(fd)
        else:
            flags = os.O_NOFOLLOW | os.O_NONBLOCK
            flags |= os.O_RDWR | os.O_CREAT if writable else os.O_RDONLY
            fd = os.open(path, flags, 0o600)
            try:
                _regular_file(fd, path)
                yield fd
            finally:
                os.close(fd)


def read_bytes_safe(path, max_bytes=16 * 1024 * 1024):
    """Read a bounded regular file from the handle that passed validation."""
    if max_bytes < 0:
        raise ValueError("max_bytes must be nonnegative")
    with _open_regular(path) as fd, os.fdopen(fd, "rb", closefd=False) as stream:
        if os.fstat(fd).st_size > max_bytes:
            raise WinFsError(errno.EFBIG, "File exceeds max_bytes", os.fspath(path))
        data = stream.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise WinFsError(errno.EFBIG, "File exceeds max_bytes", os.fspath(path))
        return data


def _retry_sharing(operation):
    deadline = time.monotonic() + 2.0
    while True:
        try:
            return operation()
        except OSError as error:
            if not isinstance(error, PermissionError) and getattr(error, "winerror", 0) not in (5, 32):
                raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise
            time.sleep(min(0.05, remaining))


def atomic_write_bytes(path, data, create_new=False):
    """Flush a private temporary file and publish it by a same-directory operation."""
    path = _absolute_path(path)
    with _pinned_directory(path.parent) as volume:
        parent = _windows_name(path.parent) if _WINDOWS else path.parent
        fd, temporary_name = tempfile.mkstemp(prefix=".bridge-", suffix=".tmp", dir=parent)
        temporary = path.parent / Path(temporary_name).name
        destination = _windows_name(path) if _WINDOWS else path
        try:
            with os.fdopen(fd, "wb") as stream:
                if _WINDOWS:
                    identity = _inspect_windows_handle(msvcrt.get_osfhandle(fd), temporary,
                                                       directory=False, volume=volume)
                else:
                    info = _regular_file(fd, temporary)
                    identity = info.st_dev, info.st_ino
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())

            def publish():
                if _WINDOWS:
                    with _windows_handle(temporary, volume=volume) as (_, current):
                        pass
                else:
                    info = temporary.lstat()
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        raise WinFsError(errno.EPERM, "Unsafe temporary file", str(temporary))
                    current = info.st_dev, info.st_ino
                if current != identity:
                    raise WinFsError(errno.EPERM, "Temporary file identity changed", str(temporary))
                if create_new:
                    if _WINDOWS:
                        os.rename(temporary_name, destination)
                    else:
                        os.link(temporary, path, follow_symlinks=False)
                    return
                try:
                    if _WINDOWS:
                        with _windows_handle(path, volume=volume):
                            pass
                    else:
                        info = path.lstat()
                        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                            raise WinFsError(errno.EPERM, "Unsafe replacement target", str(path))
                except FileNotFoundError:
                    pass
                os.replace(temporary_name, destination)

            _retry_sharing(publish)
        finally:
            try:
                _retry_sharing(lambda: os.unlink(temporary_name))
            except FileNotFoundError:
                pass
