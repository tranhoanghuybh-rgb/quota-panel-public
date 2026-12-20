"""One UTF-8 request and response per Windows worker process."""

import errno
from importlib import import_module
import json
import math
import os
import re
import sys
from time import monotonic

LIMIT = 8 * 1024 * 1024
REGISTRY_LIMIT = 65536
ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
REVISION = re.compile(r"[a-f0-9]{64}")
SPACE = re.compile(r"[ \t\r]*")
POOL_FIELDS = set("version id name engine provider model base_url key_env max_parallel enabled".split())
ORIGIN_ARGS = {"revision": str, "id": str, "origin": str}
ACTIONS = {
    "rule.read": {},
    "rule.save": {"revision": str, "text": str},
    "rule.enable": {"revision": str, "enabled": bool},
    "pools.snapshot": {},
    "pools.save": {"revision": str, "pool": dict, "create": bool},
    "pools.delete": {"revision": str, "id": str},
    "pools.restore": {"revision": str, "id": str},
    "pools.configureCline": {"revision": str, "pool": dict, "origin": str},
    "pools.validate": {"pool": dict},
    "priority.read": {},
    "priority.save": {"revision": str, "order": list},
    "credentials.apiOrigin": {"pool": dict},
    "credentials.clineOrigin": {"pool": dict},
    "credentials.status": ORIGIN_ARGS,
    "credentials.balance": ORIGIN_ARGS,
    "credentials.set": {},
    "credentials.delete": {},
    "bridge.status": {},
    "bridge.capabilities": {},
    **{f"setup.{verb}": {} for verb in ("status", "dryRun", "install", "repair", "uninstall", "sync")},
}
DISABLED = {"credentials.set", "credentials.delete", "pools.configureCline"}
MESSAGES = {
    "INVALID_REQUEST": "Yêu cầu không hợp lệ.",
    "VERSION": "Phiên bản giao thức không được hỗ trợ.",
    "UNKNOWN_ACTION": "Thao tác không xác định.",
    "TOO_LARGE": "Dữ liệu vượt giới hạn kích thước.",
    "PROTOCOL": "Khung giao thức không hợp lệ.",
    "UNSUPPORTED": "Thao tác chưa được hỗ trợ.",
    "PYTHON_MISSING": "Không tìm thấy Python phù hợp.",
    "INTEGRITY": "Không xác minh được tính toàn vẹn.",
    "ACCESS_DENIED": "Không đủ quyền truy cập.",
    "UNSAFE_PATH": "Đường dẫn không an toàn.",
    "NOT_FOUND": "Không tìm thấy dữ liệu.",
    "CONFLICT": "Dữ liệu đã thay đổi.",
    "BUSY": "Tài nguyên đang được sử dụng.",
    "CREDENTIAL_MISSING": "Chưa có thông tin xác thực.",
    "ORIGIN_MISMATCH": "Nguồn xác thực không khớp.",
    "UNAVAILABLE": "Dịch vụ hiện không khả dụng.",
    "TIMEOUT": "Thao tác đã quá thời hạn.",
    "CANCELLED": "Thao tác đã bị hủy.",
    "INTERNAL": "Lỗi nội bộ của bộ điều phối.",
}


class Rejected(Exception):
    def __init__(self, code):
        self.code = code


def _module(name, optional=False):
    qualified = f"{__package__}.{name}" if __package__ else name
    try:
        return import_module(qualified)
    except ModuleNotFoundError as error:
        if not optional or error.name != qualified:
            raise
        return None


def _error(request_id, code):
    return {"id": request_id, "ok": False, "data": None,
            "error": {"code": code, "message": MESSAGES[code]}}


def _request_id(request):
    value = request.get("id") if type(request) is dict else None
    return value if type(value) is str and ID.fullmatch(value) else None


def _check_deadline(d):
    if monotonic() >= d:
        raise Rejected("TIMEOUT")


def _encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Rejected("INVALID_REQUEST")
        result[key] = value
    return result


def _invalid_constant(_):
    raise Rejected("INVALID_REQUEST")


def _finite_float(value):
    result = float(value)
    if not math.isfinite(result):
        _invalid_constant(value)
    return result


DECODER = json.JSONDecoder(object_pairs_hook=_unique, parse_constant=_invalid_constant,
                           parse_float=_finite_float)


def _raw_args_size(source):
    index = SPACE.match(source).end() + 1
    while True:
        key, index = DECODER.raw_decode(source, SPACE.match(source, index).end())
        index = SPACE.match(source, index).end() + 1
        begin = SPACE.match(source, index).end()
        _, index = DECODER.raw_decode(source, begin)
        if key == "args":
            return len(source[begin:index].encode("utf-8"))
        index = SPACE.match(source, index).end() + 1


def _registry_action(action):
    return action.startswith(("pools.", "priority.", "credentials."))


def _validate(request):
    if _request_id(request) is None or set(request) != {"id", "version", "action", "args", "timeoutMs"}:
        raise Rejected("INVALID_REQUEST")
    version, timeout = request["version"], request["timeoutMs"]
    action, args = request["action"], request["args"]
    if (type(version) is not int or type(timeout) is not int or not 1 <= timeout <= 600000
            or type(action) is not str or type(args) is not dict):
        raise Rejected("INVALID_REQUEST")
    if version != 1:
        raise Rejected("VERSION")
    if action not in ACTIONS:
        raise Rejected("UNKNOWN_ACTION")
    schema = ACTIONS[action]
    if set(args) != set(schema) or any(type(args[key]) is not kind for key, kind in schema.items()):
        raise Rejected("INVALID_REQUEST")
    if "revision" in args and not REVISION.fullmatch(args["revision"]):
        raise Rejected("INVALID_REQUEST")
    if "order" in args and any(type(item) is not str for item in args["order"]):
        raise Rejected("INVALID_REQUEST")
    if "pool" in args:
        pool = args["pool"]
        if (set(pool) != POOL_FIELDS
                or any(type(pool[key]) is not str for key in ("id", "name", "engine", "provider"))
                or any(pool[key] is not None and type(pool[key]) is not str
                       for key in ("model", "base_url", "key_env"))
                or type(pool["version"]) is not int or type(pool["max_parallel"]) is not int
                or type(pool["enabled"]) is not bool):
            raise Rejected("INVALID_REQUEST")
    if "text" in args:
        text = args["text"].encode("utf-8")
        if len(text) > 1024 * 1024:
            raise Rejected("TOO_LARGE")
        if not text.strip():
            raise Rejected("INVALID_REQUEST")
    encoded = _encode(args)
    if _registry_action(action) and len(encoded) > REGISTRY_LIMIT:
        raise Rejected("TOO_LARGE")
    return action, args


def _legacy_registry(registry, r, action, a, d):
    if action == "pools.validate":
        registry._validate_pool(a["pool"], a["pool"]["id"])
        return True
    if action == "pools.snapshot":
        return registry.read_pools(r)
    if action == "priority.read":
        return registry.read_priority(r)
    if action == "pools.delete":
        return registry.delete_pool(r, a["id"], a["revision"])
    if action == "priority.save":
        return registry.save_priority(r, a["order"], a["revision"])

    if action == "pools.save":
        pool_id = a["pool"]["id"]
        pool = registry._validate_pool(a["pool"], pool_id)
        if pool["engine"] == "cline" and pool_id != "cline":
            raise Rejected("INVALID_REQUEST")
        data = registry._encoded(pool)
    else:
        pool_id = a["id"]

    # Check revision and existence under the write lock.
    with _module("bridge_pools")._registry_lock(r, d):
        snapshot = registry._snapshot(r)
        registry._check_write(snapshot, a["revision"])
        public, files, order, hidden = snapshot[:4]
        _check_deadline(d)
        if action == "pools.restore":
            if pool_id not in public["hidden"]:
                raise Rejected("NOT_FOUND")
            registry._write_priority(snapshot, order, hidden - {pool_id})
        else:
            path = r.config / "pools.d" / (pool_id + ".json")
            status = files.get(path.name, "missing")
            if status == "unsafe":
                raise Rejected("UNSAFE_PATH")
            present = status != "missing" or pool_id in public["order"] or pool_id in public["hidden"]
            if a["create"] and present:
                raise Rejected("CONFLICT")
            if not a["create"] and not present:
                raise Rejected("NOT_FOUND")
            registry._ensure_directory(path.parent)
            _check_deadline(d)
            registry.winfs.atomic_write_bytes(path, data, create_new=status == "missing")
        return registry._snapshot(r)[0]


def _status(state, reason=None):
    return {"installed": False, "state": state, "reason": reason}


def _bridge_status(r, d):
    try:
        bridge = _module("worker_bridge", optional=True)
        if bridge is not None:
            return bridge.status(r, d)
        if _module("receipt").read_current(r.base) is None:
            return _status("absent")
    except TimeoutError:
        raise
    except (ImportError, AttributeError, OSError, ValueError):
        pass
    return _status("damaged", "Không xác minh được bản cài đặt.")


def _credentials(r, action, a, d):
    credentials = _module("credentials")
    if action not in {"credentials.status", "credentials.balance"}:
        return credentials.request(r, action, a, d)
    registry = _module("registry")
    if hasattr(registry, "request"):
        return credentials.request(r, action, a, d)

    # The legacy public and credential snapshots hash different records.
    pools = _module("bridge_pools")
    with pools._registry_lock(r, d):
        if registry._snapshot(r)[0]["revision"] != a["revision"]:
            if action == "credentials.balance":
                return _module("api_bridge")._balance_result("stale")
            raise Rejected("CONFLICT")
        credential_revision = pools._read_snapshot(r)["revision"]
    _check_deadline(d)
    result = credentials.request(r, action, {**a, "revision": credential_revision}, d)
    with pools._registry_lock(r, d):
        if registry._snapshot(r)[0]["revision"] != a["revision"]:
            if action == "credentials.balance":
                return _module("api_bridge")._balance_result("stale")
            raise Rejected("CONFLICT")
    return result


def _run(r, action, a, d):
    family, verb = action.split(".")
    if action in DISABLED:
        raise Rejected("UNSUPPORTED")
    if family == "rule":
        rule = _module("rule")
        handler = getattr(rule, verb, None)
        if handler is not None:
            return handler(r, *(a[key] for key in ACTIONS[action]), d)
        paths = (r.active, r.parked, r.state / "locks" / "rule.lock")
        if verb == "read":
            return rule.read_rule(*paths)
        if verb == "save":
            return rule.save_rule(*paths, a["text"], a["revision"])
        return rule.set_rule_enabled(*paths, a["enabled"], a["revision"])
    if family in {"pools", "priority"}:
        registry = _module("registry")
        handler = getattr(registry, "request", None)
        return handler(r, action, a, d) if handler else _legacy_registry(registry, r, action, a, d)
    if family == "credentials":
        return _credentials(r, action, a, d)
    if action == "bridge.status":
        return _bridge_status(r, d)
    if action == "bridge.capabilities":
        return _module("bridge_pools").load_capabilities(r, d)
    setup = _module("setup", optional=True)
    if setup is not None:
        return setup.request(r, action, a, d)
    if action == "setup.status":
        return _status("unsupported", "SETUP_NOT_READY")
    raise Rejected("UNSUPPORTED")


def _error_code(error):
    code = getattr(error, "code", None)
    if isinstance(code, str) and code in MESSAGES:
        return code
    kind = type(error).__name__
    if kind in {"RuleConflictError", "PriorityConflictError"}:
        return "CONFLICT"
    if kind == "LockTimeoutError":
        return "BUSY"
    if isinstance(error, TimeoutError):
        return "TIMEOUT"
    if isinstance(error, PermissionError):
        return "ACCESS_DENIED"
    if isinstance(error, FileNotFoundError):
        return "NOT_FOUND"
    if isinstance(error, FileExistsError):
        return "CONFLICT"
    if isinstance(error, OSError):
        if kind == "WinFsError" or error.errno in {errno.ELOOP, errno.EXDEV}:
            return "UNSAFE_PATH"
        return "UNAVAILABLE"
    if isinstance(error, (ValueError, RecursionError)):
        return "INVALID_REQUEST"
    return "INTERNAL"


def dispatch(r, request, d):
    """Return an RPC envelope using the caller's monotonic deadline."""
    request_id = _request_id(request)
    try:
        action, args = _validate(request)
        d = min(d, monotonic() + request["timeoutMs"] / 1000)
        _check_deadline(d)
        if r is None and action not in DISABLED:
            r = _module("paths").roots()
        _check_deadline(d)
        data = _run(r, action, args, d)
        _check_deadline(d)
        return {"id": request_id, "ok": True, "data": data, "error": None}
    except Exception as error:
        return _error(request_id, _error_code(error))


def _pending_input(stream):
    """Check for bytes currently in the pipe without waiting for EOF."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        import msvcrt

        peek = ctypes.WinDLL("kernel32", use_last_error=True).PeekNamedPipe
        peek.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                         wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD]
        available = wintypes.DWORD()
        handle = msvcrt.get_osfhandle(stream.fileno())
        return bool(peek(handle, None, 0, None, ctypes.byref(available), None) and available.value)

    import select

    if select.select([stream], [], [], 0)[0]:
        return bool(stream.read1(1))
    return False


def _read_frame(stream):
    frame = bytearray()
    while len(frame) < LIMIT:
        chunk = stream.read1(min(65536, LIMIT - len(frame)))
        if not chunk:
            raise Rejected("PROTOCOL")
        line, lf, trailing = chunk.partition(b"\n")
        frame.extend(line)
        if lf:
            return frame, bool(trailing) or _pending_input(stream)
    raise Rejected("TOO_LARGE")


def main(argv):
    request_id = None
    try:
        if argv:
            raise Rejected("INVALID_REQUEST")
        frame, extra = _read_frame(sys.stdin.buffer)
        started = monotonic()
        source = frame.decode("utf-8")
        request = DECODER.decode(source)
        request_id = _request_id(request)
        if extra:
            raise Rejected("PROTOCOL")
        action, _ = _validate(request)
        if _registry_action(action) and _raw_args_size(source) > REGISTRY_LIMIT:
            raise Rejected("TOO_LARGE")
        response = dispatch(None, request, started + request["timeoutMs"] / 1000)
        output = _encode(response) + b"\n"
        if len(output) > LIMIT:
            raise Rejected("TOO_LARGE")
    except Exception as error:
        output = _encode(_error(request_id, _error_code(error))) + b"\n"
    try:
        sys.stdout.buffer.write(output)
        sys.stdout.buffer.flush()
    except OSError:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
