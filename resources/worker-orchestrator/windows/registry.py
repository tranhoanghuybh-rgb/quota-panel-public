"""Windows pool registry and public priority snapshots."""

from contextlib import contextmanager
import ctypes
import hashlib
from importlib import import_module
import json
from pathlib import Path
import re
import stat
import unicodedata


def _imp(name, optional=False):
    try:
        return import_module(f".{name}", __package__) if __package__ else import_module(name)
    except ImportError:
        if not optional:
            raise
        return None


winfs = _imp("winfs")
_creds = _imp("credentials")
CredentialError, parse_https_endpoint = _creds.CredentialError, _creds.parse_https_endpoint
_locks = _imp("locks")
FileLock, lock_order_guard = _locks.FileLock, _locks.lock_order_guard
native_profiles = _imp("native_profiles", optional=True)

_LIMIT = 65536
_SLUG = re.compile(r"[a-z][a-z0-9-]{0,47}")
_ACCOUNT = re.compile(r"acc([2-9]|[1-9][0-9]+)")
_NATIVE_ID = re.compile(r"(?:codex(?:-acc)?|claude|gemini)[0-9]+|cline(?:[0-9]+|-.*)?")
_NATIVE_CLI_POOLS = ("claude", "gemini")
_DEEPSEEK = "deepseek-official"
_DEEPSEEK_ORIGIN = "https://api.deepseek.com"
_DEFAULT_POOLS = {
    engine: dict(version=1, id=engine, name=name, engine=engine, provider=engine,
                 model=None, base_url=None, key_env=None, max_parallel=4, enabled=True)
    for engine, name in (("codex", "Codex"), ("cline", "Cline"))
}


class RegistryError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _valid_id(value):
    return isinstance(value, str) and _SLUG.fullmatch(value) is not None

def _visible(value, limit):
    return (isinstance(value, str) and 0 < len(value) <= limit and value.strip()
            and not any(unicodedata.category(char).startswith("C") for char in value))

def _invalid_pool():
    return RegistryError("INVALID_REQUEST", "Invalid pool configuration.")


def _validate_pool(pool, pool_id):
    if (not isinstance(pool, dict) or pool.keys() != _DEFAULT_POOLS["codex"].keys()
            or type(pool["version"]) is not int or pool["version"] != 1
            or not _valid_id(pool_id) or pool["id"] != pool_id or pool_id == "auto"
            or not _visible(pool["name"], 80) or type(pool["enabled"]) is not bool
            or type(pool["max_parallel"]) is not int or not 1 <= pool["max_parallel"] <= 64):
        raise _invalid_pool()

    engine, provider = pool["engine"], pool["provider"]
    model, url, key_env = pool["model"], pool["base_url"], pool["key_env"]
    if pool_id in _DEFAULT_POOLS and engine != pool_id:
        raise _invalid_pool()
    if engine == "codex":
        if (pool_id != "codex" or provider != "codex" or pool["name"] != "Codex"
                or pool["max_parallel"] != 4 or any(v is not None for v in (model, url, key_env))):
            raise _invalid_pool()
    elif engine == "cline":
        if (not re.fullmatch(r"cline(?:[0-9]+|-profile-[a-z0-9-]+)?", pool_id)
                or not _valid_id(provider) or key_env is not None
                or (model is not None and not _visible(model, 256))):
            raise _invalid_pool()
    elif engine == "openai-compatible":
        if (_NATIVE_ID.fullmatch(pool_id) or not _valid_id(provider)
                or (pool_id == _DEEPSEEK and provider != "deepseek")
                or (model is not None and (not _visible(model, 256) or re.search(r"\s", model)))):
            raise _invalid_pool()
    else:
        raise _invalid_pool()

    try:
        origin = parse_https_endpoint(url)[0] if url is not None else None
    except CredentialError:
        raise _invalid_pool() from None
    if key_env is not None and (provider, key_env, origin) != (
            "deepseek", "DEEPSEEK_API_KEY", _DEEPSEEK_ORIGIN):
        raise _invalid_pool()
    return dict(pool)


def _decode(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate JSON field.")
            result[key] = value
        return result
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError("Invalid JSON constant.")))


def _read(path):
    try:
        return "ok", winfs.read_bytes_safe(path, _LIMIT)
    except FileNotFoundError:
        return "missing", b""
    except OSError:
        return "unsafe", b""

def _directory(path):
    try:
        with winfs._pinned_directory(path):
            return "present", sorted(path.iterdir(), key=lambda item: item.name)
    except FileNotFoundError:
        return "missing", []
    except OSError:
        return "unsafe", []

def _ensure_directory(path):
    try:
        with winfs._pinned_directory(path):
            return
    except FileNotFoundError:
        pass
    except OSError:
        raise RegistryError("UNSAFE_PATH", "Unsafe registry directory.") from None
    _ensure_directory(path.parent)
    winfs.ensure_private_dir(path)

@contextmanager
def _lock(paths):
    lock_dir = Path(paths.state) / "locks"
    with lock_order_guard("registry"):
        _ensure_directory(lock_dir)
        with FileLock(lock_dir / "registry.lock"):
            yield


def _priority_document(raw):
    value = _decode(raw)
    if not isinstance(value, dict) or type(value.get("version")) is not int:
        raise ValueError("Invalid priority.")
    version = value["version"]
    fields = {1: {"version", "order"}, 2: {"version", "order", "hidden"}}
    if version not in fields or value.keys() != fields[version]:
        raise ValueError("Invalid priority.")
    for key in fields[version] - {"version"}:
        ids = value[key]
        if (not isinstance(ids, list) or not all(_valid_id(item) for item in ids)
                or len(ids) != len(set(ids))):
            raise ValueError("Invalid priority.")
    if version == 1 and not _DEFAULT_POOLS.keys() <= set(value["order"]):
        raise ValueError("Invalid pool order.")
    if version == 2 and not all(_NATIVE_ID.fullmatch(item) or item == _DEEPSEEK
                                for item in value["hidden"]):
        raise ValueError("Invalid hidden IDs.")
    return value


def _read_priority(paths):
    target = Path(paths.priority)
    canonical = Path(paths.state) / "priority.json"
    legacy = Path(paths.home) / ".local" / "state" / "agent-bridge" / "priority.json"
    duplicate = None
    if target in (canonical, legacy):
        current, old = _read(canonical), _read(legacy)
        if "unsafe" in (current[0], old[0]):
            return target, duplicate, "unsafe", b"", None
        if current[0] == old[0] == "ok" and current[1] != old[1]:
            return target, duplicate, "conflict", b"", None
        target, (status, raw) = (legacy, old) if old[0] == "ok" else (canonical, current)
        if target == legacy and current[0] == "ok":
            duplicate = canonical
    else:
        status, raw = _read(target)
    document = None
    if status == "ok":
        try:
            document = _priority_document(raw)
        except (ValueError, RecursionError):
            status = "invalid"
    return target, duplicate, status, raw, document


def _regular_metadata(path):
    try:
        with winfs._pinned_directory(path.parent):
            info = path.lstat()
            return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0
                    and not winfs.is_reparse_point(path))
    except OSError:
        return False


def _discover_native(home):
    _, entries = _directory(home)
    cards, duplicates = {}, []
    for path in entries:
        name = path.name
        if name == ".codex" or (name.startswith(".codex-") and _ACCOUNT.fullmatch(name[7:])):
            rank = 1 if name == ".codex" else int(name[10:])
            pool, card_id, aliases = "codex", f"codex{rank}", [f"acc{rank}"]
            verified = _regular_metadata(path / "auth.json")
        elif name == ".cline" or name.startswith(".cline-"):
            suffix = name[7:]
            account = _ACCOUNT.fullmatch(suffix)
            rank = int(account[1]) if account else (1 if name == ".cline" else float("inf"))
            card_id = "cline" if name == ".cline" else (
                f"cline{rank}" if account else f"cline-profile-{suffix}")
            if name != ".cline" and (
                    not suffix or not _valid_id(card_id) or suffix == "acc1"
                    or re.search(r"(?:^|-)(?:bak|backup|old|copy|archive)[0-9]*(?:-|$)", suffix)):
                continue
            pool, aliases = "cline", ["cline1"] if name == ".cline" else []
            data = path / "data"
            if not all(_regular_metadata(data / filename) for filename in
                       ("globalState.json", "secrets.json")):
                continue
            verified = name == ".cline"
        else:
            continue
        if pool == "codex" and not verified:
            continue
        if card_id in cards:
            duplicates.append(card_id)
            continue
        cards[card_id] = (rank, dict(id=card_id, pool=pool, aliases=aliases,
                                    home=str(path), verified=verified))
    if native_profiles is not None:
        for kind in native_profiles.VALID_KINDS:
            for prof in native_profiles.discover_cli_profiles(home, kind):
                if not prof["has_auth"]:
                    continue
                cards[prof["id"]] = (prof["number"], dict(
                    id=prof["id"], pool=kind, aliases=[f"acc{prof['number']}"], home=prof["home"], verified=True))
    for card_id in duplicates:
        cards.pop(card_id, None)
    pool_order = {"codex": 0, "cline": 1, "claude": 2, "gemini": 3}
    ranked = sorted(cards.values(), key=lambda item: (pool_order.get(item[1]["pool"], 4), item[0], item[1]["id"]))
    return [entry for _, entry in ranked], duplicates


def _rows(pools, native, settings):
    rows = {}
    for entry in native:
        card_id, pool_id = entry["id"], entry["pool"]
        row = (dict(version=1, id=pool_id, name=pool_id.capitalize(), engine=pool_id, provider=pool_id,
                    model=None, base_url=None, key_env=None, max_parallel=2, enabled=True)
               if pool_id in _NATIVE_CLI_POOLS else dict(pools[pool_id]))
        if pool_id == "cline" and card_id in settings:
            for key in ("provider", "model", "base_url", "max_parallel"):
                row[key] = settings[card_id][key]
        reason = "disabled" if not row["enabled"] else (None if entry["verified"] else "native-auth-unavailable")
        resource = {key: entry[key] for key in ("id", "aliases", "verified")}
        metric = pool_id if pool_id in ("codex", "cline") else "unsupported"
        rows[card_id] = dict(row, id=card_id, name=card_id, pool=pool_id, runtimeId=card_id,
                             resources=[resource], reason=reason, canDelete=True, metricKind=metric)
    for pool_id, pool in pools.items():
        if pool["engine"] != "openai-compatible":
            continue
        metric = "unsupported"
        if pool_id == _DEEPSEEK and pool["base_url"] and (
                parse_https_endpoint(pool["base_url"])[0] == _DEEPSEEK_ORIGIN):
            metric = "deepseekBalance"
        reason = "api-config-unavailable" if pool["enabled"] else "disabled"
        rows[pool_id] = dict(pool, pool=pool_id, runtimeId=pool_id, resources=[],
                             reason=reason, canDelete=True, metricKind=metric)
    return rows


def _snapshot(paths):
    directory = Path(paths.config) / "pools.d"
    pools = {pool_id: dict(pool) for pool_id, pool in _DEFAULT_POOLS.items()}
    settings, diagnostics, file_status = {}, [], {}
    revision = hashlib.sha256()

    def record(name, status, raw=b""):
        revision.update(json.dumps([name, status, raw.hex()], ensure_ascii=True).encode("ascii"))

    directory_status, files = _directory(directory)
    record("pools.d", directory_status)
    if directory_status == "unsafe":
        diagnostics.append("Unsafe pool directory.")
    for file in files:
        name = file.name
        is_settings = name.startswith(".settings-")
        if not name.endswith(".json") or (name.startswith(".") and not is_settings):
            continue
        pool_id = (name.removeprefix(".settings-") if is_settings else name)[:-5]
        status, raw = _read(file)
        if status == "ok":
            try:
                pool = _validate_pool(_decode(raw), pool_id)
                if is_settings and pool["engine"] == "cline":
                    settings[pool_id] = pool
                elif not is_settings and (pool["engine"] != "cline" or pool_id == "cline"):
                    pools[pool_id] = pool
                else:
                    raise _invalid_pool()
            except (ValueError, RecursionError):
                status = "invalid"
        if status != "ok":
            diagnostics.append("Invalid pool configuration.")
            if not is_settings and pool_id in _DEFAULT_POOLS:
                pools[pool_id]["enabled"] = False
        file_status[name] = status
        record("pool/" + name, status, raw)

    native, duplicates = _discover_native(Path(paths.home))
    for _ in duplicates:
        diagnostics.append("Duplicate native pool ID.")
    record("native", "present", json.dumps(native, sort_keys=True).encode("utf-8"))
    priority_path, duplicate_path, status, raw, priority = _read_priority(paths)
    record("priority.json", status, raw)
    if status not in ("ok", "missing"):
        diagnostics.append("Priority configuration is " + status + ".")

    rows = _rows(pools, native, settings)
    default_pools = ["codex", "cline", "claude", "gemini", _DEEPSEEK,
                     *sorted(pools.keys() - {"codex", "cline", "claude", "gemini", _DEEPSEEK})]
    pool_order = default_pools
    if priority and priority["version"] == 1:
        pool_order = priority["order"] + [pool_id for pool_id in default_pools
                                          if pool_id not in priority["order"]]
    defaults = [card_id for pool_id in pool_order
                for card_id, row in rows.items() if row["pool"] == pool_id]
    stored_order = priority["order"] if priority and priority["version"] == 2 else []
    hidden = set(priority["hidden"]) if priority and priority["version"] == 2 else set()
    card_order = stored_order + [item for item in defaults if item not in stored_order]
    present = [item for item in card_order if item in rows]
    order = [item for item in present if item not in hidden]
    writable = directory_status != "unsafe" and status in ("missing", "ok")
    public = dict(version=1, revision=revision.hexdigest(), order=order,
                  rows=[dict(rows[item], hidden=False) for item in order],
                  hidden=[item for item in present if item in hidden],
                  diagnostics=diagnostics, canWrite=writable)
    return public, file_status, card_order, hidden, priority_path, duplicate_path, status


def _check_write(snapshot, expected):
    public = snapshot[0]
    if ((expected is not None and expected != public["revision"]) or snapshot[-1] == "conflict"):
        raise RegistryError("CONFLICT", "Registry revision conflict.")
    if not public["canWrite"]:
        raise RegistryError("UNSAFE_PATH" if snapshot[-1] != "invalid" else "INVALID_REQUEST",
                            "Registry configuration is unavailable for writing.")

def _encoded(value):
    data = (json.dumps(value, ensure_ascii=True, indent=2) + "\n").encode("utf-8")
    if len(data) > _LIMIT:
        raise RegistryError("TOO_LARGE", "Registry document is too large.")
    return data

def _write_priority(snapshot, order, hidden):
    path, duplicate = snapshot[4:6]
    data = _encoded(dict(version=2, order=order, hidden=sorted(hidden)))
    _ensure_directory(path.parent)
    if duplicate is not None:
        # A matching legacy file remains authoritative if publishing fails.
        _delete_file(duplicate)
    winfs.atomic_write_bytes(path, data)


def _delete_file(path):
    with winfs._pinned_directory(path.parent) as volume:
        if winfs._WINDOWS:
            with winfs._windows_handle(path, volume=volume, access=winfs._READ_ATTRIBUTES | 0x10000) as (handle, _):
                disposition = ctypes.c_ubyte(1)
                if not _set_file_info(handle, 4, ctypes.byref(disposition), ctypes.sizeof(disposition)):
                    raise ctypes.WinError(ctypes.get_last_error())
        else:
            with winfs._open_regular(path):
                path.unlink()

if winfs._WINDOWS:
    from ctypes import wintypes
    _set_file_info = winfs._bind(
        winfs._kernel32, "SetFileInformationByHandle",
        wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)


def read_pools(paths):
    """Read the public registry snapshot under the shared lock."""
    with _lock(paths):
        return _snapshot(paths)[0]

def save_pool(paths, pool_id, config, expected_revision=None):
    """Create or replace one validated pool and return the updated snapshot."""
    pool = _validate_pool(config, pool_id)
    if pool["engine"] == "cline" and pool_id != "cline":
        raise _invalid_pool()
    data = _encoded(pool)
    with _lock(paths):
        snapshot = _snapshot(paths)
        _check_write(snapshot, expected_revision)
        path = Path(paths.config) / "pools.d" / (pool_id + ".json")
        status = snapshot[1].get(path.name, "missing")
        if status == "unsafe":
            raise RegistryError("UNSAFE_PATH", "Unsafe pool target.")
        _ensure_directory(path.parent)
        winfs.atomic_write_bytes(path, data, create_new=status == "missing")
        return _snapshot(paths)[0]

def delete_pool(paths, pool_id, expected_revision=None):
    """Hide a native card or remove a custom pool, returning the updated snapshot."""
    if not _valid_id(pool_id):
        raise _invalid_pool()
    with _lock(paths):
        snapshot = _snapshot(paths)
        _check_write(snapshot, expected_revision)
        public, files, card_order, hidden = snapshot[:4]
        if _NATIVE_ID.fullmatch(pool_id) and pool_id in public["order"]:
            _write_priority(snapshot, card_order, hidden | {pool_id})
        elif pool_id in _DEFAULT_POOLS or _NATIVE_ID.fullmatch(pool_id):
            raise RegistryError("NOT_FOUND", "Unknown native card.")
        else:
            path = Path(paths.config) / "pools.d" / (pool_id + ".json")
            status = files.get(path.name)
            if status == "unsafe":
                raise RegistryError("UNSAFE_PATH", "Unsafe pool target.")
            if status not in ("ok", "invalid"):
                raise RegistryError("NOT_FOUND", "Unknown pool ID.")
            _delete_file(path)
        return _snapshot(paths)[0]


def read_priority(paths):
    """Read priority with the same revision as the pool snapshot."""
    return read_pools(paths)

def save_priority(paths, order, expected_revision=None):
    """Reorder visible cards while preserving the positions of absent and hidden cards."""
    with _lock(paths):
        snapshot = _snapshot(paths)
        _check_write(snapshot, expected_revision)
        visible = set(snapshot[0]["order"])
        if (not isinstance(order, list) or not all(_valid_id(item) for item in order)
                or len(order) != len(visible) or set(order) != visible):
            raise RegistryError("INVALID_REQUEST", "Priority must include every visible ID exactly once.")
        ordered = iter(order)
        _write_priority(snapshot, [next(ordered) if item in visible else item for item in snapshot[2]],
                        snapshot[3])
        return _snapshot(paths)[0]
