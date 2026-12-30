"""Pool snapshots and capability registry shared by bridge workers and the quota panel."""

from contextlib import suppress
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import fcntl, grp, hashlib, importlib.util, json, os, pwd, re, secrets, shutil, signal, ssl, stat, subprocess, sys, unicodedata
from http.client import HTTPSConnection, HTTPException
from ipaddress import IPv6Address
from pathlib import Path
from threading import Timer
from urllib.parse import unquote, urlsplit


def _sibling(name):
    if name in sys.modules:
        return sys.modules[name]
    sibling = Path(__file__).with_name(name + ".py")
    spec = importlib.util.spec_from_file_location(name, sibling) if sibling.is_file() else None
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    sys.modules[name] = mod
    return mod


DEEPSEEK_POOL_ID = "deepseek-official"
DEFAULT_ORDER = ("codex", "cline", DEEPSEEK_POOL_ID)
JOURNAL_NAME = ".journal.json"
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
CREDENTIAL_ID = re.compile(r"[a-z0-9][a-z0-9_-]*")
SLUG = re.compile(r"[a-z][a-z0-9-]{0,47}")
ACCOUNT = re.compile(r"acc([2-9]|[1-9][0-9]+)")
API_ENV_ORIGINS = {
    ("deepseek", "DEEPSEEK_API_KEY"): ("api.deepseek.com", 443),
}
DEEPSEEK_ORIGIN = "https://api.deepseek.com"
DEEPSEEK_BALANCE_LIMIT = 32 * 1024
BALANCE_AMOUNT = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
CAPABILITIES_VERSION = 1
CAPABILITIES_FILE = "capabilities.json"
CAPABILITIES_LIMIT = 8 * 1024 * 1024
CODEX_PROFILES = {
    "arch": ("gpt-6.3-astra", 4, ("planning", "review", "coding"), "high"),
    "code": ("gpt-6.2-sol", 3, ("coding", "testing", "review"), "medium"),
    "ui": ("gpt-6.1-terra", 3, ("coding", "ui", "visual_review"), "medium"),
    "fast": ("gpt-6-luna", 2, ("coding", "quick_tasks"), "low"),
}
ROLE_REQUIREMENTS = {
    "arch": (2, ("file_read", "shell"), ("planning", "review")),
    "code": (2, ("file_read", "file_edit", "shell"), ("coding", "testing")),
    "ui": (2, ("file_read", "file_edit", "shell", "view_image"), ("ui", "visual_review")),
    "fast": (1, (), ("quick_tasks",)),
}
CAP_FIELDS = ("file_read", "file_edit", "shell", "view_image", "gen_image", "chat_only")
COST_ORDER = {"low": 0, "medium": 1, "high": 2, "unknown": 3}
NATIVE_CLI_PROFILES = {
    "claude": ("claude-sonnet-4-6", 3, ("coding", "testing", "review"), "medium"),
    "gemini": ("gemini-2.5-pro", 3, ("coding", "testing", "review"), "medium"),
}


def _pool(pool_id, name, engine, provider, max_parallel, enabled, base_url=None):
    return dict(version=1, id=pool_id, name=name, engine=engine, provider=provider,
                model=None, base_url=base_url, key_env=None, max_parallel=max_parallel, enabled=enabled)


DEFAULT_POOLS = {
    "codex": _pool("codex", "Codex", "codex", "codex", 4, True),
    "cline": _pool("cline", "Cline", "cline", "cline", 4, True),
}


def _visible(value, limit):
    return (isinstance(value, str) and 0 < len(value) <= limit and value.strip()
            and not any(unicodedata.category(c).startswith("C") for c in value))


def _https_url(value):
    if not _visible(value, 2048) or not value.isascii() or re.search(r"[\s\\?#]", value):
        return False
    try:
        url = urlsplit(value)
        host = url.hostname
        port = url.port
    except ValueError:
        return False
    if url.scheme != "https" or not host or url.username is not None or "%" in host or url.netloc.endswith(":") or port == 0:
        return False
    if url.netloc.startswith("["):
        try:
            IPv6Address(host)
        except ValueError:
            return False
        if not re.fullmatch(r"\[[0-9a-fA-F:.]+\](?::[0-9]+)?", url.netloc):
            return False
    elif any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in host.split(".")):
        return False
    path = url.path
    while True:
        if re.search(r"[\\?#\x00-\x20\x7f]", path) or any(part in {".", ".."} for part in path.split("/")):
            return False
        decoded = unquote(path)
        if decoded == path:
            return True
        path = decoded


def api_credential_origin(pool):
    pool = validate_pool(pool, pool["id"])
    if pool["engine"] not in ("openai-compatible", "cline") or not pool["base_url"]:
        return None
    url = urlsplit(pool["base_url"])
    host = f"[{IPv6Address(url.hostname).compressed}]" if ":" in url.hostname else url.hostname
    port = f":{url.port}" if url.port not in (None, 443) else ""
    return f"https://{host}{port}"


def _secret_service(pool_id, origin, credential=None, *, presence_only=False):
    try:
        import gi
        gi.require_version("Secret", "1")
        from gi.repository import Gio, GLib, Secret
    except (ImportError, ValueError):
        return None
    attributes = {"pool": pool_id, "origin": origin}
    schema = Secret.Schema.new("org.agentbridge.ApiCredential", Secret.SchemaFlags.NONE,
                               dict.fromkeys(attributes, Secret.SchemaAttributeType.STRING))
    cancel = Gio.Cancellable()
    timer = Timer(1 if credential is None else 4, cancel.cancel)
    timer.start()
    try:
        if presence_only:
            service = Secret.Service.get_sync(Secret.ServiceFlags.NONE, cancel)
            return bool(service and service.search_sync(schema, attributes, Secret.SearchFlags(0), cancel))
        if credential is None:
            return Secret.password_lookup_sync(schema, attributes, cancel)
        return Secret.password_store_sync(schema, attributes, Secret.COLLECTION_DEFAULT,
                                          "Agent Bridge API", credential, cancel)
    except GLib.Error:
        return None
    finally:
        timer.cancel()


def _valid_credential(credential):
    return (isinstance(credential, str) and len(credential) <= 4096
            and re.fullmatch(r"[\x21-\x7e]{1,4096}", credential))


def _credential_dir(home, create=False):
    parts = (".config", "agent-bridge")
    if create:
        parent = _open_dir(home, parts, private=False)
        try:
            with suppress(FileExistsError):
                os.mkdir("secrets", 0o700, dir_fd=parent)
        finally:
            os.close(parent)
    return _open_dir(home, (*parts, "secrets"), private=True)


def remove_credential_file(home, pool_id):
    if not CREDENTIAL_ID.fullmatch(pool_id):
        raise ValueError("invalid credential ID")
    try:
        fd = _credential_dir(home)
    except FileNotFoundError:
        return
    try:
        with suppress(FileNotFoundError):
            os.unlink(pool_id + ".key", dir_fd=fd)
            os.fsync(fd)
    finally:
        os.close(fd)


def store_credential(home, pool_id, origin, credential):
    if not CREDENTIAL_ID.fullmatch(pool_id) or not _https_url(origin) or not _valid_credential(credential):
        raise ValueError("invalid credential binding")
    if _secret_service(pool_id, origin, credential):
        remove_credential_file(home, pool_id)
        return
    fd = _credential_dir(home, create=True)
    temp = ".key-" + secrets.token_hex(16)
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd), "w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(json.dumps([origin, credential]))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, pool_id + ".key", src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
    finally:
        try:
            with suppress(FileNotFoundError):
                os.unlink(temp, dir_fd=fd)
        finally:
            os.close(fd)


def _file_credential(home, pool_id, origin):
    if not CREDENTIAL_ID.fullmatch(pool_id):
        return None
    try:
        fd = _credential_dir(home)
        try:
            name = pool_id + ".key"
            if stat.S_IMODE(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode) != 0o600:
                return None
            status, raw = _read_file(fd, name)
        finally:
            os.close(fd)
        if status == "ok":
            bound, credential = _strict_json(raw)
            if bound == origin and _valid_credential(credential):
                return credential
    except (OSError, ValueError, TypeError, RecursionError):
        pass
    return None


def _stored_api_credential(home, pool_id, origin):
    stored = _file_credential(home, pool_id, origin)
    if stored is not None:
        return stored
    stored = _secret_service(pool_id, origin)
    return stored if _valid_credential(stored) else None


def api_credential(pool):
    origin = api_credential_origin(pool)
    if origin is None:
        return None
    stored = _stored_api_credential(Path.home(), pool["id"], origin)
    if stored is not None:
        return stored
    legacy = os.environ.get(pool["key_env"], "") if pool["key_env"] else ""
    return legacy if _valid_credential(legacy) else None


def validate_pool(pool, pool_id):
    """Return a copy of a complete schema-v1 object or raise ValueError."""
    if (not isinstance(pool, dict) or pool.keys() != DEFAULT_POOLS["codex"].keys()
            or type(pool["version"]) is not int or pool["version"] != 1
            or not isinstance(pool_id, str) or not SLUG.fullmatch(pool_id)
            or pool["id"] != pool_id
            or pool_id == "auto" or (re.fullmatch(r"(?:codex|cline)[0-9]+", pool_id) and pool["engine"] != "cline")
            or not _visible(pool["name"], 80)
            or type(pool["enabled"]) is not bool
            or type(pool["max_parallel"]) is not int
            or not 1 <= pool["max_parallel"] <= 64):
        raise ValueError("invalid pool schema")

    engine, provider = pool["engine"], pool["provider"]
    model, url = pool["model"], pool["base_url"]
    env = pool["key_env"]
    if pool_id in DEFAULT_POOLS and engine != DEFAULT_POOLS[pool_id]["engine"]:
        raise ValueError("reserved pool engine")
    if engine == "codex":
        if (pool_id != engine or provider != engine
                or pool["name"] != DEFAULT_POOLS[pool_id]["name"]
                or any(v is not None for v in (model, url, env))
                or (engine == "codex" and pool["max_parallel"] != 4)):
            raise ValueError("invalid native pool")
    elif engine == "cline":
        if (not re.fullmatch(r"cline(?:[0-9]+|-profile-[a-z0-9-]+)?", pool_id)
                or not isinstance(provider, str) or not SLUG.fullmatch(provider)
                or (model is not None and not _visible(model, 256))
                or (url is not None and not _https_url(url)) or env is not None):
            raise ValueError("invalid Cline configuration")
    elif engine == "openai-compatible":
        if (not isinstance(provider, str) or not SLUG.fullmatch(provider)
                or (pool_id == "deepseek-official" and provider != "deepseek")
                or (model is not None and (not _visible(model, 256) or re.search(r"\s", model)))
                or (url is not None and not _https_url(url))):
            raise ValueError("invalid API pool")
        if env is not None:
            if not isinstance(env, str) or url is None:
                raise ValueError("invalid API credential binding")
            origin = urlsplit(url)
            if API_ENV_ORIGINS.get((provider, env)) != (origin.hostname, origin.port or 443):
                raise ValueError("invalid API credential binding")
    else:
        raise ValueError("unknown pool engine")
    return dict(pool)


def _owned_mode(path, info, private=False):
    if info.st_uid != os.getuid() or info.st_mode & (0o077 if private else 0o002):
        return False
    if not info.st_mode & 0o020:
        return True
    try:
        owner = pwd.getpwuid(info.st_uid)
        group = grp.getgrgid(info.st_gid)
        if (owner.pw_gid != group.gr_gid or set(group.gr_mem) - {owner.pw_name}
                or any(user.pw_uid != owner.pw_uid
                       and group.gr_gid in os.getgrouplist(user.pw_name, user.pw_gid)
                       for user in pwd.getpwall())):
            return False
    except (KeyError, OSError):
        return False
    bp = _sibling("bridge_platform")
    return not bp.has_posix_acl_xattr(path) if bp is not None else True


def _safe_dir(path, private=False):
    info = path.lstat()
    return stat.S_ISDIR(info.st_mode) and _owned_mode(path, info, private)


def _auth_present(path, private=True):
    info = path.lstat()
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size > 0
            and _owned_mode(path, info, private))


def _has_auth_file(path, private=True):
    try:
        return _auth_present(path, private)
    except OSError:
        return False


def _api_auth_present(home, pool):
    """Check credential presence without fetching a credential."""
    origin = api_credential_origin(pool)
    if origin is None:
        return False
    try:
        fd = _credential_dir(home)
        try:
            info = os.stat(pool["id"] + ".key", dir_fd=fd, follow_symlinks=False)
        finally:
            os.close(fd)
        if (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size):
            return True
    except OSError:
        pass
    # Iteration uses only environment names. Membership on os.environ can fetch a value.
    return (pool["key_env"] in set(os.environ)
            or bool(_secret_service(pool["id"], origin, presence_only=True)))


def discover_native(home=None, *, include_unavailable=False):
    """Return native resources in account order using only filesystem metadata."""
    home = Path.home() if home is None else Path(home)
    codex = []
    cline = []
    seen = set()
    for directory in sorted(home.iterdir()):
        name = directory.name
        if name == ".codex":
            rank = 1
        elif name.startswith(".codex-") and (account := ACCOUNT.fullmatch(name[7:])):
            rank = int(account[1])
        elif name == ".cline" or name.startswith(".cline-"):
            rank = None
        else:
            continue
        try:
            if not _safe_dir(directory):
                continue
            real = directory.resolve(strict=True)
            if real in seen:
                continue
            if rank is not None:
                auth = _has_auth_file(directory / "auth.json")
                if not auth and not include_unavailable:
                    continue
                codex.append((rank, dict(id=f"codex{rank}", pool="codex",
                                         aliases=[f"acc{rank}"], home=str(real),
                                         verified=auth)))
            else:
                suffix = name.removeprefix(".cline-") if name != ".cline" else ""
                account = ACCOUNT.fullmatch(suffix)
                if name != ".cline" and (not suffix
                        or not SLUG.fullmatch("cline-profile-" + suffix)
                        or re.search(r"(?:^|-)(?:bak|backup|old|copy|archive)(?:[0-9]*)(?:-|$)", suffix)
                        or suffix == "acc1"):
                    continue
                data = directory / "data"
                try:
                    auth = (_safe_dir(data) and _has_auth_file(data / "globalState.json", private=False)
                            and _has_auth_file(data / "secrets.json"))
                except OSError:
                    auth = False
                if not auth and not include_unavailable:
                    continue
                resource = ("cline" if name == ".cline" else
                            f"cline{account[1]}" if account else f"cline-profile-{suffix}")
                cline.append((int(account[1]) if account else 1 if not suffix else float("inf"),
                              dict(id=resource, pool="cline", home=str(real),
                                   aliases=["cline1"] if not suffix else [],
                                   verified=auth and not suffix)))
            if include_unavailable:
                (codex if rank is not None else cline)[-1][1]["auth_present"] = auth
            seen.add(real)
        except OSError:
            continue
    cli = []
    for prof in discover_native_cli(home):
        auth = bool(prof.get("has_auth"))
        if not auth and not include_unavailable:
            continue
        entry = dict(id=prof["id"], pool=prof["kind"], aliases=[f"acc{prof['number']}"],
                     home=prof["home"], verified=auth, **({"auth_present": auth} if include_unavailable else {}))
        cli.append((prof["number"], entry))
    order = {"codex": 0, "cline": 1, "claude": 2, "gemini": 3}
    return [row for _, row in sorted(codex + cline + cli,
            key=lambda entry: (order.get(entry[1]["pool"], 4), entry[0], entry[1]["id"]))]


def _strict_json(raw):
    def pairs(items):
        obj = {}
        for key, value in items:
            if key in obj:
                raise ValueError("duplicate JSON field")
            obj[key] = value
        return obj

    def reject_constant(_):
        raise ValueError("invalid JSON constant")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=reject_constant)


def _state_base(home):
    xdg = os.environ.get("XDG_STATE_HOME", "")
    if xdg.startswith("/") and "\x00" not in xdg and Path(home) == Path.home():
        base = Path(xdg)
        try:
            return Path(home), (*base.relative_to(home).parts, "agent-bridge")
        except ValueError:
            return base, ("agent-bridge",)
    return Path(home), (".local", "state", "agent-bridge")


def _open_dir(home, parts, private=False):
    fd = os.open(home, DIR_FLAGS)
    try:
        for index, part in enumerate(("", *parts)):
            if part:
                child = os.open(part, DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
            info = os.fstat(fd)
            protected = private and index == len(parts)
            if (not _owned_mode(fd, info, protected)
                    or (protected and stat.S_IMODE(info.st_mode) != 0o700)):
                raise PermissionError("unsafe registry directory")
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read_file(fd, name, limit=65536):
    if fd is None:
        return "missing", b""
    try:
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                               dir_fd=fd), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600
                    or info.st_size > limit):
                return "unsafe", b""
            raw = stream.read(limit + 1)
            return ("ok", raw) if len(raw) <= limit else ("unsafe", b"")
    except FileNotFoundError:
        return "missing", b""
    except OSError:
        return "unsafe", b""


def effective_order(priority, pool_ids):
    """Apply valid saved order, appending pools absent from the saved file."""
    ids = set(pool_ids)
    if (isinstance(priority, dict) and priority.keys() == {"version", "order"}
            and type(priority["version"]) is int and priority["version"] == 1
            and isinstance(priority["order"], list)):
        order = priority["order"]
        if all(isinstance(item, str) for item in order):
            listed = set(order)
            if len(listed) == len(order) and DEFAULT_POOLS.keys() <= listed <= ids | {DEEPSEEK_POOL_ID}:
                return [pool_id for pool_id in order if pool_id in ids] + sorted(ids - listed)
    if priority is not None:
        raise ValueError("invalid priority")
    return [pool_id for pool_id in DEFAULT_ORDER if pool_id in ids] + sorted(ids - set(DEFAULT_ORDER))


def discover_native_cli(home=None):
    """Discover Claude Code & Gemini CLI profiles via native_profiles.py when installed."""
    np = _sibling("native_profiles")
    if np is None:
        return []
    return [prof for kind in np.VALID_KINDS for prof in np.discover_cli_profiles(home, kind)]


def native_id(card_id):
    return (card_id == "cline"
            or re.fullmatch(r"(?:codex(?:-acc)?|cline|claude|gemini)[0-9]+|cline-.*", card_id) is not None)


def card_priority(priority, pools, native):
    """Read v1 pool order or v2 card order without discarding absent IDs."""
    by_pool = {pool_id: [] for pool_id in pools}
    cli_cards = []
    for entry in native:
        (cli_cards if entry["pool"] in NATIVE_CLI_PROFILES else by_pool[entry["pool"]]).append(entry["id"])
    for pool_id, pool in pools.items():
        if pool["engine"] == "openai-compatible" and not native_id(pool_id):
            by_pool[pool_id].append(pool_id)
    defaults = [card for pool in effective_order(None, pools) for card in by_pool[pool]] + cli_cards
    if isinstance(priority, dict) and type(priority.get("version")) is int and priority["version"] == 2:
        order = priority.get("order")
        hidden = priority.get("hidden", [])
        if (priority.keys() - {"version", "order", "hidden"}
                or any(not isinstance(items, list)
                       or not all(isinstance(item, str) and SLUG.fullmatch(item) for item in items)
                       or len(items) != len(set(items)) for items in (order, hidden))
                or not all(native_id(item) or item == DEEPSEEK_POOL_ID for item in hidden)):
            raise ValueError("invalid card priority")
        listed = set(order)
        return order + [card for card in defaults if card not in listed], hidden
    return [card for pool in effective_order(priority, pools) for card in by_pool[pool]] + cli_cards, []


def _read_snapshot(home, pools_fd, *, capabilities=False):
    pools = {pool_id: dict(pool) for pool_id, pool in DEFAULT_POOLS.items()}
    cline_settings = {}
    revision = hashlib.sha256()
    diagnostics = []

    def record(name, status, raw=b""):
        # Canonical JSON framing keeps file boundaries and missing states distinct.
        revision.update(json.dumps([name, status, raw.hex()], ensure_ascii=True).encode("ascii"))

    record("pools.d", "missing" if pools_fd is None else "present")
    if pools_fd is not None:
        try:
            os.stat(JOURNAL_NAME, dir_fd=pools_fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise RuntimeError("pool transaction pending")
        for name in sorted(os.listdir(pools_fd)):
            settings_file = name.startswith(".settings-") and name.endswith(".json")
            if (name.startswith(".") and not settings_file) or not name.endswith(".json"):
                continue
            status, raw = _read_file(pools_fd, name)
            try:
                if status != "ok":
                    raise ValueError("unreadable pool")
                pool_id = name.removeprefix(".settings-")[:-5] if settings_file else name[:-5]
                pool = validate_pool(_strict_json(raw), pool_id)
                if settings_file:
                    if pool["engine"] != "cline":
                        raise ValueError("invalid Cline configuration")
                    cline_settings[pool_id] = pool
                else:
                    if pool["engine"] == "cline" and pool_id != "cline":
                        raise ValueError("invalid native pool")
                    pools[pool_id] = pool
            except (ValueError, RecursionError):
                if status == "ok":
                    status = "invalid"
                diagnostics.append("invalid pool configuration")
                # A broken native override must not silently enable dispatch.
                if name[:-5] in pools:
                    pools[name[:-5]]["enabled"] = False
            if not capabilities:
                record("pool/" + name, status, raw)

    state_fd = None
    try:
        state_fd = _open_dir(*_state_base(home))
        status, raw = _read_file(state_fd, "priority.json")
    except FileNotFoundError:
        status, raw = "missing", b""
    except OSError:
        status, raw = "unsafe", b""
    finally:
        if state_fd is not None:
            os.close(state_fd)
    native = discover_native(home, include_unavailable=capabilities)
    if capabilities:
        known = {entry["id"] for entry in native}
        for card_id in sorted({"codex1", "cline", *cline_settings} - known):
            native.append(dict(id=card_id, pool="codex" if card_id == "codex1" else "cline",
                               aliases=[], verified=False, auth_present=False))
    record("native", "present", json.dumps(native, sort_keys=True).encode("utf-8"))
    for pool_id in pools:
        if pools[pool_id]["engine"] == "openai-compatible" and native_id(pool_id):
            diagnostics.append("API pool ID conflicts with native namespace")
            pools[pool_id]["enabled"] = False
    try:
        if status != "ok":
            raise ValueError("unreadable priority")
        priority = _strict_json(raw)
        if priority is None:
            raise ValueError("invalid priority")
        card_order, hidden = card_priority(priority, pools, native)
        order = effective_order(priority if priority["version"] == 1 else None, pools)
    except (ValueError, RecursionError):
        if status == "ok":
            status = "invalid"
        diagnostics.append("priority.json " + status + "; using default order")
        order = effective_order(None, pools)
        card_order, hidden = card_priority(None, pools, native)
    record("priority.json", status, raw if not capabilities or status == "ok" else b"")
    return dict(pools=pools, cline_settings=cline_settings, order=order, revision=revision.hexdigest(),
                native=[entry for entry in native if entry["id"] not in hidden],
                all_native=native, card_order=card_order, hidden=hidden,
                priority_status=status, diagnostics=diagnostics)


def _with_snapshot_lock(home, read, lock):
    if home.resolve(strict=True) != home.absolute():
        raise PermissionError("unsafe registry home")
    for parent in home.absolute().parents:
        info = parent.stat()
        if (info.st_uid not in {0, os.getuid()}
                or info.st_mode & 0o022):
            raise PermissionError("unsafe registry ancestor")
    parts = (".config", "agent-bridge", "pools.d")
    while True:
        try:
            fd = _open_dir(home, parts, private=True)
        except FileNotFoundError:
            snapshot = read(None)
            try:
                fd = _open_dir(home, parts, private=True)
            except FileNotFoundError:
                break
        try:
            fcntl.flock(fd, lock)
            try:
                current = _open_dir(home, parts, private=True)
            except FileNotFoundError:
                continue
            try:
                if not os.path.samestat(os.fstat(fd), os.fstat(current)):
                    continue
                snapshot = read(fd)
                break
            finally:
                os.close(current)
        finally:
            os.close(fd)
    return snapshot


def load_snapshot(home=None):
    """Read a coherent snapshot under a shared flock on the pools directory."""
    home = Path.home() if home is None else Path(home)
    snapshot = _with_snapshot_lock(home, lambda fd: _read_snapshot(home, fd), fcntl.LOCK_SH)
    for diagnostic in snapshot["diagnostics"]:
        print(diagnostic, file=sys.stderr)
    return snapshot


def public_rows(snapshot, *, api_auth=None):
    """Expose public configuration and credential availability."""
    rows = []
    for pool_id in snapshot["order"]:
        pool = snapshot["pools"][pool_id]
        resources = [
            {key: entry[key] for key in ("id", "aliases", "verified")}
            for entry in snapshot["native"] if entry["pool"] == pool_id
        ]
        row = {key: pool[key] for key in ("id", "name", "engine", "provider",
                                          "model", "base_url", "max_parallel", "enabled")}
        row["resources"] = resources
        row["reason"] = ("disabled" if not pool["enabled"] else
                         "api-config-unavailable" if pool["engine"] == "openai-compatible"
                         and (not pool["model"] or not pool["base_url"]
                              or not (api_credential(pool) if api_auth is None
                                      else api_auth[pool_id])) else
                         "native-auth-unavailable" if pool["engine"] != "openai-compatible"
                         and not any(entry["verified"] for entry in resources) else None)
        rows.append(row)
    return rows


def card_rows(snapshot, *, api_auth=None):
    """Return account cards and API cards with public configuration only."""
    pools = {row["id"]: row for row in public_rows(snapshot, api_auth=api_auth)}
    cards = {}
    for entry in snapshot["all_native"]:
        card_id, pool_id = entry["id"], entry["pool"]
        row = (dict(id=card_id, name=card_id, engine=pool_id, provider=pool_id, model=None, base_url=None,
                    max_parallel=2, enabled=True) if pool_id in NATIVE_CLI_PROFILES else dict(pools[pool_id]))
        if pool_id == "cline" and card_id in snapshot.get("cline_settings", {}):
            row.update({key: snapshot["cline_settings"][card_id][key] for key in ("provider", "model", "base_url", "max_parallel")})
        row.update(id=card_id, pool=pool_id, name=card_id, runtimeId=card_id,
                   resources=[{key: entry[key] for key in ("id", "aliases", "verified")}],
                   reason=("disabled" if not row["enabled"] else
                           "native-auth-unavailable" if not entry["verified"] else None),
                   hidden=card_id in snapshot["hidden"], canDelete=True)
        cards[card_id] = row
    for pool_id, row in pools.items():
        if row["engine"] == "openai-compatible" and not native_id(pool_id):
            cards[pool_id] = dict(row, pool=pool_id, runtimeId=pool_id, hidden=pool_id in snapshot["hidden"],
                                  canDelete=True)
    return [cards[card] for card in snapshot["card_order"] if card in cards]


def _capability_programs(home):
    """Collect local CLI versions and bridge deployment identities."""
    local_bin = home / ".local/bin"
    bp = _sibling("bridge_platform")
    np = _sibling("native_profiles")
    codex = bp.find_codex_cli(home) if bp is not None else shutil.which("codex")
    cline = bp.find_cline_cli(home) if bp is not None else (local_bin / "cline")
    claude = np.find_cli_binary("claude", home=home) if np is not None else shutil.which("claude")
    gemini = np.find_cli_binary("gemini", home=home) if np is not None else shutil.which("gemini")
    programs = {}
    for name, path in {
        "codex": codex, "cline": cline, "claude": claude, "gemini": gemini,
        "worker-bridge": local_bin / "worker-bridge", "codex-bridge": local_bin / "codex-bridge",
        "cline-bridge": local_bin / "cline-bridge", "claude-bridge": local_bin / "claude-bridge",
        "gemini-bridge": local_bin / "gemini-bridge", "api-bridge": local_bin / "api-bridge",
        "bridge_pools": Path(__file__),
    }.items():
        try:
            if path is None or not os.access(path, os.X_OK):
                continue
            path = Path(path).resolve(strict=True)
            info = path.stat()
        except OSError:
            continue
        deployment = [str(path), info.st_ino, info.st_size, info.st_mtime_ns]
        if name in ("codex", "cline"):
            try:
                env = {"PATH": bp.augmented_path(home) if bp is not None else os.defpath, "HOME": "/nonexistent"}
                output = subprocess.check_output([str(path), "--version"], stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=2)
                version = re.search(rb"\b[0-9]+\.[0-9]+\.[0-9]+\b", output)
                deployment.append(version[0].decode("ascii") if version else None)
            except (OSError, subprocess.SubprocessError):
                deployment.append(None)
        programs[name] = deployment
    return programs


def _codex_models(programs):
    models = {role: profile[0] for role, profile in CODEX_PROFILES.items()}
    bridge = programs.get("codex-bridge")
    if bridge:
        try:
            with open(bridge[0], encoding="utf-8") as stream:
                for line in stream:
                    if line.strip() == 'case "${EFFECTIVE_ROLE}" in':
                        break
                role = None
                for line in stream:
                    if line.strip() == "esac":
                        break
                    arm = re.fullmatch(r"  ([a-z]+)\)\n", line)
                    if arm:
                        role = arm[1]
                    model = re.fullmatch(r'    ROLE_MODEL="([a-zA-Z0-9._:/-]+)"\n', line)
                    if model and role in models:
                        models[role] = model[1]
        except (OSError, UnicodeError):
            pass
    return models


def _capability_entries(snapshot, cards, programs, models, cli_profiles=()):
    pools = snapshot["pools"]
    native = {entry["id"]: entry for entry in snapshot["all_native"]}
    codex_profiles = {model: (tier, skills, cost)
                      for model, tier, skills, cost in CODEX_PROFILES.values()}
    entries = {}
    for card in cards:
        card_id, engine = card["id"], card["engine"]
        if engine in NATIVE_CLI_PROFILES:
            continue
        chat_only = engine == "openai-compatible"
        settings = snapshot["cline_settings"].get(card_id)
        model_profiles = [(card["model"], 1 if chat_only or not card["model"] else 2,
                           ("quick_tasks",) if chat_only else (), "unknown")]
        if engine == "codex":
            model_profiles = [(model, *codex_profiles.get(model, (1, (), "unknown")))
                              for model in dict.fromkeys(models.values())]
        for model, tier, skills, cost in model_profiles:
            if not card["enabled"] or card["hidden"] or (settings and not settings["enabled"]):
                status = "disabled"
            elif chat_only:
                status = ("unconfigured" if not (model and pools[card["pool"]]["base_url"]) else
                          "auth_unavailable" if card["reason"] else
                          "configured" if "api-bridge" in programs else "cli_unavailable")
            elif not native[card_id]["auth_present"]:
                status = "auth_unavailable"
            elif not native[card_id]["verified"]:
                status = "profile_unverified"
            elif not model:
                status = "unconfigured"
            else:
                status = "configured" if engine in programs else "cli_unavailable"
            tools = not chat_only
            entries[(card_id, model)] = dict(
                id=card_id, pool=card["pool"], engine=engine, model=model, tier=tier, skills=list(skills),
                caps=dict(zip(CAP_FIELDS, (tools, tools, tools, engine == "codex", False, chat_only))),
                max_parallel=card["max_parallel"], cost_class=cost, status=status, verified_at=None,
            )
    for prof in cli_profiles:
        kind = prof["kind"]
        model, tier, skills, cost = NATIVE_CLI_PROFILES[kind]
        status = ("disabled" if prof["id"] in snapshot["hidden"] else
                  "auth_unavailable" if not prof["has_auth"] else
                  "configured" if kind in programs else "cli_unavailable")
        entries[(prof["id"], model)] = dict(
            id=prof["id"], pool=kind, engine=kind, model=model, tier=tier, skills=list(skills),
            caps=dict(zip(CAP_FIELDS, (True, True, True, False, False, False))),
            max_parallel=2, cost_class=cost, status=status, verified_at=None,
        )
    return list(entries.values())


def _capability_routes(entries, card_order):
    priority = {card: index for index, card in enumerate(card_order)}
    routes = {}
    for role, (min_tier, required, skills) in ROLE_REQUIREMENTS.items():
        eligible = [
            e for e in entries if e["status"] == "configured" and e["tier"] >= min_tier
            and (role == "fast" or not e["caps"]["chat_only"]) and all(e["caps"][c] for c in required)
        ]
        if role == "arch" and eligible:
            strongest = max(e["tier"] for e in eligible)
            eligible = [e for e in eligible if e["tier"] >= strongest - 1]
        eligible.sort(key=lambda e: (-e["tier"] if role == "arch" else 0, priority.get(e["id"], len(priority)),
                                     -len(set(e["skills"]).intersection(skills)), COST_ORDER[e["cost_class"]]))
        routes[role] = [[e["id"], e["model"]] for e in eligible]
    return routes


def _cached_capabilities(state_fd, fingerprint):
    status, raw = _read_file(state_fd, CAPABILITIES_FILE, CAPABILITIES_LIMIT)
    if status != "ok":
        return None
    try:
        table = _strict_json(raw)
        if (type(table["version"]) is not int or table["version"] != CAPABILITIES_VERSION
                or table["fingerprint"] != fingerprint
                or table.keys() != {"version", "fingerprint", "entries", "routes", "diagnostics"}
                or not isinstance(table["entries"], list) or not table["entries"]
                or not isinstance(table["diagnostics"], list)
                or not all(isinstance(item, str) for item in table["diagnostics"])
                or set(table["routes"]) != ROLE_REQUIREMENTS.keys()):
            return None
        pairs = set()
        for entry in table["entries"]:
            if (entry.keys() != {"id", "pool", "engine", "model", "tier", "skills", "caps",
                                 "max_parallel", "cost_class", "status", "verified_at"}
                    or type(entry["tier"]) is not int or not 1 <= entry["tier"] <= 4
                    or entry["caps"].keys() != set(CAP_FIELDS)
                    or any(type(value) is not bool for value in entry["caps"].values())
                    or not isinstance(entry["skills"], list)
                    or not all(isinstance(skill, str) for skill in entry["skills"])
                    or entry["cost_class"] not in COST_ORDER
                    or type(entry["max_parallel"]) is not int or not 1 <= entry["max_parallel"] <= 64
                    or not isinstance(entry["id"], str)
                    or (entry["model"] is not None and not isinstance(entry["model"], str))
                    or (entry["id"], entry["model"]) in pairs):
                return None
            pairs.add((entry["id"], entry["model"]))
        for route in table["routes"].values():
            if (not isinstance(route, list)
                    or any(not isinstance(pair, list) or tuple(pair) not in pairs for pair in route)
                    or len(route) != len({tuple(pair) for pair in route})):
                return None
        return table
    except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
        return None


def _write_capabilities(state_fd, table):
    temp = ".capabilities-" + secrets.token_hex(16)
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                               0o600, dir_fd=state_fd), "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(table, stream, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, CAPABILITIES_FILE, src_dir_fd=state_fd, dst_dir_fd=state_fd)
        os.fsync(state_fd)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temp, dir_fd=state_fd)


def load_capabilities(home=None):
    """Load status entries and static candidate routes without an inference call."""
    home = Path.home() if home is None else Path(home)
    s_base, parts = _state_base(home)

    def read(pools_fd):
        snapshot = _read_snapshot(home, pools_fd, capabilities=True)
        if s_base != home:
            s_base.mkdir(mode=0o700, parents=True, exist_ok=True)
        for index, part in enumerate(parts):
            parent_fd = _open_dir(s_base, parts[:index])
            try:
                with suppress(FileExistsError):
                    os.mkdir(part, 0o700, dir_fd=parent_fd)
            finally:
                os.close(parent_fd)
        state_fd = _open_dir(s_base, parts)
        try:
            fcntl.flock(state_fd, fcntl.LOCK_EX)
            api_auth = {pid: _api_auth_present(home, p) for pid, p in snapshot["pools"].items() if p["engine"] == "openai-compatible"}
            programs = _capability_programs(home)
            models = _codex_models(programs)
            cli_profiles = discover_native_cli(home)
            fp_src = [CAPABILITIES_VERSION, snapshot["revision"], snapshot["pools"], snapshot["cline_settings"],
                      api_auth, programs, models, cli_profiles, snapshot["diagnostics"], CODEX_PROFILES, NATIVE_CLI_PROFILES, ROLE_REQUIREMENTS]
            fingerprint = hashlib.sha256(json.dumps(fp_src, ensure_ascii=True, sort_keys=True).encode("ascii")).hexdigest()
            table = _cached_capabilities(state_fd, fingerprint)
            if table is None:
                entries = _capability_entries(snapshot, card_rows(snapshot, api_auth=api_auth), programs, models, cli_profiles)
                table = dict(version=CAPABILITIES_VERSION, fingerprint=fingerprint, entries=entries,
                             routes=_capability_routes(entries, snapshot["card_order"]), diagnostics=snapshot["diagnostics"])
                _write_capabilities(state_fd, table)
            return table
        finally:
            os.close(state_fd)

    return _with_snapshot_lock(home, read, fcntl.LOCK_EX)


def export_snapshot(home=None):
    """Export the public snapshot as JSON."""
    s = load_snapshot(home)
    return json.dumps(dict(version=1, revision=s["revision"], order=s["order"],
                           rows=public_rows(s), diagnostics=s["diagnostics"]), ensure_ascii=True, sort_keys=True)


def _balance_result(state, **fields):
    return dict(state=state, asOf=None, isAvailable=None, balances=[], **fields)


def _balance_payload(raw):
    try:
        data = _strict_json(raw)
        available = data["is_available"]
        entries = data["balance_infos"]
        if type(available) is not bool or not isinstance(entries, list):
            return _balance_result("invalid")
        balances = []
        for entry in entries:
            currency = entry["currency"]
            amounts = [entry[f] for f in ("total_balance", "granted_balance", "topped_up_balance")]
            if currency not in ("CNY", "USD") or any(
                not isinstance(v, str) or len(v) > 64 or not BALANCE_AMOUNT.fullmatch(v) for v in amounts
            ):
                return _balance_result("invalid")
            balances.append(dict(zip(("currency", "total", "granted", "toppedUp"), (currency, *amounts))))
    except (KeyError, TypeError, ValueError, RecursionError):
        return _balance_result("invalid")
    return dict(state="ok", asOf=datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                isAvailable=available, balances=balances)


def _retry_after_ms(value):
    if value is None or len(value) > 128:
        return None
    if re.fullmatch(r"[0-9]+", value):
        return min(int(value), 10**12) * 1000
    try:
        until = parsedate_to_datetime(value)
        if until.tzinfo is None:
            until = until.replace(tzinfo=timezone.utc)
        return max(0, int((until - datetime.now(timezone.utc)).total_seconds() * 1000 + 0.999))
    except (TypeError, ValueError, OverflowError):
        return None


def _balance_timeout(_signum, _frame):
    raise TimeoutError()


def _fetch_deepseek_balance(credential):
    previous = signal.signal(signal.SIGALRM, _balance_timeout)
    signal.setitimer(signal.ITIMER_REAL, 5)
    connection = None
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_default_certs()
        connection = HTTPSConnection(urlsplit(DEEPSEEK_ORIGIN).hostname, timeout=5, context=context)
        connection.request("GET", "/user/balance", headers={"Authorization": f"Bearer {credential}"})
        with connection.getresponse() as response:
            status = response.status
            if status == 429:
                delay = _retry_after_ms(response.getheader("Retry-After"))
                return _balance_result("limited", **({} if delay is None else {"retryAfterMs": delay}))
            if status == 402:
                return _balance_result("invalid", reason="payment")
            if status != 200:
                return _balance_result({401: "auth", 403: "forbidden"}.get(status) or ("offline" if 500 <= status <= 599 else "invalid"))
            raw = response.read(DEEPSEEK_BALANCE_LIMIT + 1)
            return _balance_result("invalid") if len(raw) > DEEPSEEK_BALANCE_LIMIT else _balance_payload(raw)
    except (OSError, HTTPException):
        return _balance_result("offline")
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        if connection is not None:
            connection.close()


def read_account_balance(pool_id, revision, home=None):
    if pool_id != "deepseek-official" or not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{64}", revision):
        return _balance_result("invalid")
    home = Path(pwd.getpwuid(os.getuid()).pw_dir) if home is None else Path(home)
    try:
        snapshot = load_snapshot(home)
        if snapshot["revision"] != revision:
            return _balance_result("stale")
        pool = snapshot["pools"].get(pool_id)
        if pool is None or not pool["enabled"] or pool_id in snapshot["hidden"]:
            return _balance_result("disabled")
        if (pool["id"] != pool_id or pool["provider"] != "deepseek"
                or pool["engine"] != "openai-compatible" or api_credential_origin(pool) != DEEPSEEK_ORIGIN):
            return _balance_result("invalid")
        credential = _stored_api_credential(home, pool_id, DEEPSEEK_ORIGIN)
        if credential is None:
            return _balance_result("missing")
        if load_snapshot(home)["revision"] != revision:
            return _balance_result("stale")
        result = _fetch_deepseek_balance(credential)
        return result if load_snapshot(home)["revision"] == revision else _balance_result("stale")
    except (OSError, RuntimeError):
        return _balance_result("offline")


def _cli_main(argv):
    if len(argv) == 3 and argv[0] == "--balance":
        try:
            result = read_account_balance(argv[1], argv[2])
        except Exception:
            result = _balance_result("invalid")
        print(json.dumps(result))
    elif len(argv) == 3 and argv[0] == "--store-api-credential":
        try:
            store_credential(Path.home(), argv[1], argv[2], sys.stdin.buffer.read(4097).decode("ascii", errors="replace"))
        except (OSError, ValueError):
            sys.exit("API credential store unavailable")
    elif argv in (["--capabilities"], ["--snapshot"]):
        try:
            print(json.dumps(load_capabilities(), ensure_ascii=True, sort_keys=True) if argv == ["--capabilities"] else export_snapshot())
        except (OSError, RuntimeError):
            sys.exit("capability registry unavailable" if argv == ["--capabilities"] else "pool snapshot unavailable")
    else:
        sys.exit("usage: bridge_pools.py --snapshot | --capabilities | --balance ID REVISION")
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli_main(sys.argv[1:]))
