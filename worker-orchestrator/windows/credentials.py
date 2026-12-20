"""Origin-bound credentials in the current user's Windows vault."""

from contextlib import contextmanager
import ctypes
from ctypes import wintypes
from hashlib import sha256
from importlib import import_module
from ipaddress import IPv6Address
import re
import sys
from threading import Lock
from time import monotonic
from urllib.parse import unquote, urlsplit

_GENERIC = 1
_PERSIST_LOCAL_MACHINE = 2  # Same user on this machine, across logon sessions.
_NOT_FOUND = 1168
_MAX_BLOB = 5 * 512
_POOL_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
_HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_UNSAFE_PATH = re.compile(r"[\\?#\x00-\x20\x7f]")


class CredentialError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _sibling(name):
    return import_module(f".{name}", __package__) if __package__ else import_module(name)


def parse_https_endpoint(endpoint):
    """Return a canonical HTTPS origin and a validated request path."""
    if (not isinstance(endpoint, str) or len(endpoint) > 2048 or not endpoint.isascii()
            or _UNSAFE_PATH.search(endpoint)):
        raise CredentialError("INVALID_REQUEST", "Invalid HTTPS endpoint.")
    try:
        url = urlsplit(endpoint)
        host, port = url.hostname, url.port
        if url.scheme != "https" or not host or url.username is not None or port == 0:
            raise ValueError
        authority = url.netloc
        if ":" in host:
            if not re.fullmatch(r"\[[0-9a-fA-F:.]+\](?::[0-9]+)?", authority):
                raise ValueError
            host = f"[{IPv6Address(host).compressed}]"
        elif (len(host) > 253 or not re.fullmatch(r"[a-zA-Z0-9.-]+(?::[0-9]+)?", authority)
              or not all(_HOST_LABEL.fullmatch(label) for label in host.split("."))):
            raise ValueError
        path = url.path
        while True:
            if _UNSAFE_PATH.search(path) or any(part in (".", "..") for part in path.split("/")):
                raise ValueError
            decoded = unquote(path)
            if decoded == path:
                break
            path = decoded
    except ValueError:
        raise CredentialError("INVALID_REQUEST", "Invalid HTTPS endpoint.") from None
    suffix = f":{port}" if port not in (None, 443) else ""
    return f"https://{host}{suffix}", url.path


def _target(pool, origin):
    if not isinstance(pool, str) or not _POOL_ID.fullmatch(pool):
        raise CredentialError("INVALID_REQUEST", "Invalid credential pool.")
    canonical, path = parse_https_endpoint(origin)
    if path not in ("", "/"):
        raise CredentialError("INVALID_REQUEST", "Expected a credential origin.")
    return f"AgentBridge:{pool}:{sha256(canonical.encode('ascii')).hexdigest()}"


def _blob(secret):
    if isinstance(secret, str):
        try:
            secret = secret.encode("utf-8")
        except UnicodeError:
            raise CredentialError("INVALID_REQUEST", "Invalid credential value.") from None
    if not isinstance(secret, bytes) or not 0 < len(secret) <= _MAX_BLOB:
        raise CredentialError("INVALID_REQUEST", "Invalid credential value.")
    return secret


class _Credential(ctypes.Structure):
    _fields_ = [
        ("Flags", wintypes.DWORD), ("Type", wintypes.DWORD),
        ("TargetName", wintypes.LPWSTR), ("Comment", wintypes.LPWSTR),
        ("LastWritten", wintypes.FILETIME), ("CredentialBlobSize", wintypes.DWORD),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)), ("Persist", wintypes.DWORD),
        ("AttributeCount", wintypes.DWORD), ("Attributes", ctypes.c_void_p),
        ("TargetAlias", wintypes.LPWSTR), ("UserName", wintypes.LPWSTR),
    ]


class WinCredStore:
    source = "wincred"

    def __init__(self):
        if sys.platform != "win32":
            raise CredentialError("UNSUPPORTED", "Windows Credential Manager is unavailable.")
        try:
            api = ctypes.WinDLL("advapi32", use_last_error=True)
            pointer = ctypes.POINTER(_Credential)
            api.CredReadW.argtypes = (
                wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(pointer),
            )
            api.CredWriteW.argtypes = (pointer, wintypes.DWORD)
            api.CredDeleteW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD)
            for function in (api.CredReadW, api.CredWriteW, api.CredDeleteW):
                function.restype = wintypes.BOOL
            api.CredFree.argtypes = (ctypes.c_void_p,)
            api.CredFree.restype = None
        except (OSError, AttributeError):
            raise CredentialError("UNAVAILABLE", "Windows Credential Manager is unavailable.") from None
        self._api = api

    @staticmethod
    def _failure(error):
        code = "ACCESS_DENIED" if error == 5 else "UNAVAILABLE"
        return CredentialError(code, "Windows Credential Manager operation failed.")

    def _read(self, target, presence_only):
        result = ctypes.POINTER(_Credential)()
        if not self._api.CredReadW(target, _GENERIC, 0, ctypes.byref(result)):
            error = ctypes.get_last_error()
            if error == _NOT_FOUND:
                return False if presence_only else None
            raise self._failure(error)
        try:
            credential = result.contents
            size, blob = credential.CredentialBlobSize, credential.CredentialBlob
            if not blob or not 0 < size <= _MAX_BLOB:
                raise CredentialError("UNAVAILABLE", "Invalid credential data in Windows Credential Manager.")
            try:
                return True if presence_only else ctypes.string_at(blob, size)
            finally:
                ctypes.memset(blob, 0, size)
        finally:
            self._api.CredFree(result)

    def read(self, pool, origin):
        """Return the credential bytes to a trusted caller, or None."""
        return self._read(_target(pool, origin), False)

    def write(self, pool, origin, secret):
        target, secret = _target(pool, origin), _blob(secret)
        buffer = (ctypes.c_ubyte * len(secret)).from_buffer_copy(secret)
        try:
            credential = _Credential(
                Type=_GENERIC, TargetName=target, CredentialBlobSize=len(secret),
                CredentialBlob=buffer, Persist=_PERSIST_LOCAL_MACHINE,
            )
            if not self._api.CredWriteW(ctypes.byref(credential), 0):
                raise self._failure(ctypes.get_last_error())
        finally:
            ctypes.memset(buffer, 0, len(buffer))

    def delete(self, pool, origin):
        if self._api.CredDeleteW(_target(pool, origin), _GENERIC, 0):
            return True
        error = ctypes.get_last_error()
        if error == _NOT_FOUND:
            return False
        raise self._failure(error)

    def status(self, pool, origin):
        return {"source": self.source, "present": self._read(_target(pool, origin), True)}


class MemoryCredStore:
    """Explicit, process-local substitute for tests on any platform."""

    source = "memory"

    def __init__(self):
        self._values = {}
        self._lock = Lock()

    def read(self, pool, origin):
        with self._lock:
            return self._values.get(_target(pool, origin))

    def write(self, pool, origin, secret):
        with self._lock:
            self._values[_target(pool, origin)] = _blob(secret)

    def delete(self, pool, origin):
        with self._lock:
            return self._values.pop(_target(pool, origin), None) is not None

    def status(self, pool, origin):
        with self._lock:
            return {"source": self.source, "present": _target(pool, origin) in self._values}


def _pool_origin(pool):
    if pool.get("engine") in ("openai-compatible", "cline") and pool.get("base_url"):
        return parse_https_endpoint(pool["base_url"])[0]
    return None


def _checked_pool(snapshot, pool_id, origin):
    pool = snapshot["pools"].get(pool_id)
    if pool is None or pool_id in snapshot["hidden"] or not pool["enabled"]:
        raise CredentialError("NOT_FOUND", "Credential pool is unavailable.")
    if _pool_origin(pool) != origin:
        raise CredentialError("ORIGIN_MISMATCH", "Credential origin has changed.")
    return pool


def request(r, action, a, d):
    if action in ("credentials.apiOrigin", "credentials.clineOrigin"):
        pool = a["pool"]
        pool = _sibling("bridge_pools").validate_pool(pool, pool["id"])
        engine = "openai-compatible" if action == "credentials.apiOrigin" else "cline"
        return _pool_origin(pool) if pool["engine"] == engine else None
    if action == "credentials.balance":
        return _sibling("api_bridge").balance(r, a["id"], a["revision"], a["origin"], d)
    if action == "credentials.status":
        pools = _sibling("bridge_pools")
        snapshot = pools.load_snapshot(r, d)
        if snapshot["revision"] != a["revision"]:
            raise CredentialError("CONFLICT", "Credential pool revision has changed.")
        _checked_pool(snapshot, a["id"], a["origin"])
        status = WinCredStore().status(a["id"], a["origin"])
        if pools.load_snapshot(r, d)["revision"] != snapshot["revision"]:
            raise CredentialError("CONFLICT", "Credential pool revision has changed.")
        return status
    raise CredentialError("UNKNOWN_ACTION", "Unknown credential action.")


@contextmanager
def open_secret(r, id, origin, d):
    pools = _sibling("bridge_pools")
    snapshot = pools.load_snapshot(r, d)
    _checked_pool(snapshot, id, origin)
    secret = WinCredStore().read(id, origin)
    if pools.load_snapshot(r, d)["revision"] != snapshot["revision"]:
        raise CredentialError("CONFLICT", "Credential pool revision has changed.")
    if secret is None:
        raise CredentialError("CREDENTIAL_MISSING", "Credential is missing.")
    if monotonic() >= d:
        raise CredentialError("TIMEOUT", "Credential request timed out.")
    try:
        yield secret
    finally:
        del secret


def add(r, id, d):
    from getpass import getpass, GetPassWarning
    import warnings

    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise CredentialError("INVALID_REQUEST", "A terminal is required to add a credential.")
    pools = _sibling("bridge_pools")
    snapshot = pools.load_snapshot(r, d)
    pool = snapshot["pools"].get(id)
    origin = _pool_origin(pool) if pool else None
    if origin is None:
        raise CredentialError("NOT_FOUND", "Credential pool is unavailable.")
    _checked_pool(snapshot, id, origin)
    try:
        if input(f"Confirm credential origin by typing {origin}: ") != origin:
            raise CredentialError("ORIGIN_MISMATCH", "Credential origin was not confirmed.")
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            secret = getpass("API credential: ")
    except (EOFError, KeyboardInterrupt, GetPassWarning):
        raise CredentialError("CANCELLED", "Credential entry was cancelled.") from None
    if pools.load_snapshot(r, d)["revision"] != snapshot["revision"]:
        raise CredentialError("CONFLICT", "Credential pool revision has changed.")
    if monotonic() >= d:
        raise CredentialError("TIMEOUT", "Credential request timed out.")
    WinCredStore().write(id, origin, secret)
