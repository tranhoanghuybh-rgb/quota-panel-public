"""Windows pool registry, runtime status, and capability table."""

from contextlib import contextmanager
from hashlib import sha256
from importlib import import_module
import json
import os
import re
from time import monotonic
import unicodedata


def _mod(name, *, optional=False):
    try:
        return import_module(f".{name}", __package__) if __package__ else import_module(name)
    except ImportError:
        if not optional:
            raise
        return None


bridge_slots = _mod("bridge_slots")
credentials = _mod("credentials")
discovery = _mod("discovery")
winfs = _mod("winfs")
native_profiles = _mod("native_profiles", optional=True)
locks = _mod("locks")


DEEPSEEK_POOL_ID = "deepseek-official"
DEEPSEEK_ORIGIN = "https://api.deepseek.com"
DEFAULT_ORDER = ("codex", "cline", DEEPSEEK_POOL_ID)
SLUG = re.compile(r"[a-z][a-z0-9-]{0,47}")
ACCOUNT = re.compile(r"acc([2-9]|[1-9][0-9]+)")
CLINE_ID = re.compile(r"cline(?:[0-9]+|-profile-[a-z0-9-]+)?")
BACKUP = re.compile(r"(?:^|-)(?:bak|backup|old|copy|archive)[0-9]*(?:-|$)")
CAP_FIELDS = ("file_read", "file_edit", "shell", "view_image", "gen_image", "chat_only")
CODEX_PROFILES = (
    ("gpt-6.3-astra", 4, ("planning", "review", "coding"), "high"),
    ("gpt-6.2-sol", 3, ("coding", "testing", "review"), "medium"),
    ("gpt-6.1-terra", 3, ("coding", "ui", "visual_review"), "medium"),
    ("gpt-6-luna", 2, ("coding", "quick_tasks"), "low"),
)
ROLE_REQUIREMENTS = {
    "arch": (2, ("file_read", "shell"), ("planning", "review")),
    "code": (2, ("file_read", "file_edit", "shell"), ("coding", "testing")),
    "ui": (2, ("file_read", "file_edit", "shell", "view_image"), ("ui", "visual_review")),
    "fast": (1, (), ("quick_tasks",)),
}
COST_ORDER = {"low": 0, "medium": 1, "high": 2, "unknown": 3}
NATIVE_CLI_PROFILES = {
    "claude": ("claude-sonnet-4-6", 3, ("coding", "testing", "review"), "medium"),
    "gemini": ("gemini-2.5-pro", 3, ("coding", "testing", "review"), "medium"),
}


def _default_pool(engine, max_parallel=4):
    return dict(version=1, id=engine, name=engine.capitalize(), engine=engine, provider=engine,
                model=None, base_url=None, key_env=None, max_parallel=max_parallel, enabled=True)


def _visible(value, limit):
    return (isinstance(value, str) and 0 < len(value) <= limit and value.strip()
            and not any(unicodedata.category(char).startswith("C") for char in value))


def _slug(value):
    return isinstance(value, str) and SLUG.fullmatch(value) is not None


def native_id(card_id):
    return (card_id == "cline"
            or re.fullmatch(r"(?:codex(?:-acc)?|cline|claude|gemini)[0-9]+|cline-.*", card_id) is not None)


def validate_pool(pool, pool_id):
    """Validate a complete v1 pool and return a copy containing only schema fields."""
    if (not isinstance(pool, dict) or pool.keys() != _default_pool("codex").keys()
            or type(pool["version"]) is not int or pool["version"] != 1
            or not _slug(pool_id) or pool["id"] != pool_id or pool_id == "auto"
            or not _visible(pool["name"], 80) or type(pool["enabled"]) is not bool
            or type(pool["max_parallel"]) is not int or not 1 <= pool["max_parallel"] <= 64):
        raise ValueError("invalid pool schema")

    engine, provider = pool["engine"], pool["provider"]
    model, url, env = pool["model"], pool["base_url"], pool["key_env"]
    if ((pool_id in ("codex", "cline") and engine != pool_id)
            or (re.fullmatch(r"(?:codex|cline)[0-9]+", pool_id) and engine != "cline")
            or (model is not None and not _visible(model, 256))):
        raise ValueError("invalid pool configuration")
    origin = None
    if url is not None:
        if not _visible(url, 2048):
            raise ValueError("invalid pool endpoint")
        try:
            origin, _ = credentials.parse_https_endpoint(url)
        except credentials.CredentialError:
            raise ValueError("invalid pool endpoint") from None

    if engine == "codex":
        if (pool_id != engine or provider != engine or pool["name"] != "Codex"
                or pool["max_parallel"] != 4 or any(v is not None for v in (model, url, env))):
            raise ValueError("invalid Codex pool")
    elif engine == "cline":
        if not CLINE_ID.fullmatch(pool_id) or not _slug(provider) or env is not None:
            raise ValueError("invalid Cline pool")
    elif engine == "openai-compatible":
        if (not _slug(provider) or (pool_id == DEEPSEEK_POOL_ID and provider != "deepseek")
                or (model is not None and re.search(r"\s", model))
                or (env is not None and (provider, env, origin) != ("deepseek", "DEEPSEEK_API_KEY", DEEPSEEK_ORIGIN))):
            raise ValueError("invalid API pool")
    else:
        raise ValueError("unknown pool engine")
    return dict(pool)


def api_credential_origin(pool):
    pool = validate_pool(pool, pool["id"])
    return credentials.parse_https_endpoint(pool["base_url"])[0] if pool["engine"] in ("openai-compatible", "cline") and pool["base_url"] else None


def _auth_present(path):
    try:
        with winfs._open_regular(path) as fd:
            return os.fstat(fd).st_size > 0
    except OSError:
        return False


def discover_native(home, *, diagnostics=None):
    """Discover distinct native profiles through metadata checks only."""
    diagnostics = [] if diagnostics is None else diagnostics
    profiles, duplicates = {}, set()
    try:
        with winfs._pinned_directory(home):
            for path in sorted(home.iterdir()):
                name = path.name.lower()
                suffix = name.removeprefix(".cline-")
                account = ACCOUNT.fullmatch(name.removeprefix(".codex-"))
                if name == ".codex" or (name.startswith(".codex-") and account):
                    rank = int(account[1]) if account else 1
                    card_id, pool, aliases = f"codex{rank}", "codex", [f"acc{rank}"]
                    files = ("auth.json",)
                elif name == ".cline":
                    rank, card_id, pool, aliases = 1, "cline", "cline", ["cline1"]
                    files = ("data/globalState.json", "data/secrets.json")
                elif (name.startswith(".cline-") and _slug("cline-profile-" + suffix)
                      and suffix and suffix != "acc1" and not BACKUP.search(suffix)):
                    account = ACCOUNT.fullmatch(suffix)
                    rank = int(account[1]) if account else float("inf")
                    card_id = f"cline{account[1]}" if account else f"cline-profile-{suffix}"
                    pool, aliases = "cline", []
                    files = ("data/globalState.json", "data/secrets.json")
                else:
                    continue
                if not _slug(card_id):
                    continue
                try:
                    with winfs._pinned_directory(path):
                        present = all(_auth_present(path / file) for file in files)
                except OSError:
                    continue
                if card_id in profiles:
                    duplicates.add(card_id)
                    continue
                profiles[card_id] = (rank, dict(
                    id=card_id, pool=pool, aliases=aliases, home=str(path),
                    auth_present=present, verified=present and (pool == "codex" or card_id == "cline"),
                ))
    except OSError:
        diagnostics.append("native profile discovery unavailable")
    if native_profiles is not None:
        for kind in native_profiles.VALID_KINDS:
            for prof in native_profiles.discover_cli_profiles(home, kind):
                profiles[prof["id"]] = (prof["number"], dict(
                    id=prof["id"], pool=kind, aliases=[f"acc{prof['number']}"], home=prof["home"],
                    auth_present=prof["has_auth"], verified=prof["has_auth"],
                ))
    for card_id in sorted(duplicates):
        diagnostics.append(f"duplicate native profile ID: {card_id}")
        del profiles[card_id]
    order = {"codex": 0, "cline": 1}
    return [entry for _, entry in sorted(
        profiles.values(), key=lambda pair: (order.get(pair[1]["pool"], 2), pair[1]["pool"], pair[0], pair[1]["id"]),
    )]


def _strict_json(raw):
    def pairs(items):
        obj = dict(items)
        if len(obj) != len(items):
            raise ValueError("duplicate JSON field")
        return obj

    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError("invalid JSON constant")))


def _read_file(path):
    try:
        return "ok", winfs.read_bytes_safe(path, max_bytes=65536)
    except FileNotFoundError:
        return "missing", b""
    except (OSError, ValueError):
        return "unsafe", b""


def _priority_order(priority, pools, native):
    pool_order = [item for item in DEFAULT_ORDER if item in pools] + sorted(pools.keys() - set(DEFAULT_ORDER))
    by_pool = {pid: [pid] if p["engine"] == "openai-compatible" and not native_id(pid) else [] for pid, p in pools.items()}
    for entry in native:
        by_pool[entry["pool"]].append(entry["id"])
    hidden = []
    card_order = []
    if priority is not None:
        version = priority.get("version") if isinstance(priority, dict) else None
        order = priority.get("order") if isinstance(priority, dict) else None
        hidden = priority.get("hidden", []) if isinstance(priority, dict) else []
        expected_keys = {"version", "order"} if version == 1 else {"version", "order", "hidden"}
        if (type(version) is not int or version not in (1, 2) or priority.keys() - expected_keys
                or any(not isinstance(items, list) or not all(_slug(i) for i in items)
                       or len(items) != len(set(items)) for items in (order, hidden))):
            raise ValueError("invalid priority schema")
        if version == 1:
            listed = set(order)
            if not {"codex", "cline"} <= listed <= pools.keys() | {DEEPSEEK_POOL_ID}:
                raise ValueError("invalid pool priority")
            pool_order = [item for item in order if item in pools] + sorted(pools.keys() - listed)
        else:
            if not all(native_id(item) or item == DEEPSEEK_POOL_ID for item in hidden):
                raise ValueError("invalid hidden cards")
            card_order = list(order)
    listed = set(card_order)
    return pool_order, card_order + [c for pid in pool_order for c in by_pool[pid] if c not in listed], hidden


@contextmanager
def _registry_lock(r, d):
    locks_dir = r.state / "locks"
    for directory in (r.base, r.state, locks_dir):
        winfs.ensure_private_dir(directory)
    with locks.lock_order_guard("registry"), locks.FileLock(locks_dir / "registry.lock", timeout_s=max(0.0, d - monotonic())):
        yield


def _read_snapshot(r):
    pools = {engine: _default_pool(engine) for engine in ("codex", "cline")}
    settings = {}
    diagnostics = []
    revision = sha256()

    def record(name, status, raw=b""):
        revision.update(json.dumps([name, status, raw.hex()], ensure_ascii=True).encode("ascii"))

    directory_status = "present"
    files = []
    try:
        with winfs._pinned_directory(r.config / "pools.d"):
            files = sorted((r.config / "pools.d").iterdir())
    except FileNotFoundError:
        directory_status = "missing"
    except OSError:
        directory_status = "unsafe"
    if any(path.name.lower() == ".journal.json" for path in files):
        directory_status = "transaction pending"
        files = []
    if directory_status != "present":
        diagnostics.append(f"pools.d {directory_status}; using default pools")
    record("pools.d", directory_status)
    for path in files:
        name = path.name
        setting = name.startswith(".settings-")
        if (name.startswith(".") and not setting) or not name.endswith(".json"):
            continue
        pool_id = name.removeprefix(".settings-")[:-5]
        status, raw = _read_file(path)
        try:
            if status != "ok":
                raise ValueError("unreadable pool")
            pool = validate_pool(_strict_json(raw), pool_id)
            if setting:
                if pool["engine"] != "cline":
                    raise ValueError("invalid Cline settings")
                settings[pool_id] = pool
            else:
                if (pool["engine"] == "cline" and pool_id != "cline") or (
                        pool["engine"] == "openai-compatible" and native_id(pool_id)):
                    raise ValueError("invalid native override")
                pools[pool_id] = pool
        except (ValueError, RecursionError):
            status = "invalid" if status == "ok" else status
            diagnostics.append(f"pool configuration {status}")
            if not setting and pool_id in pools:
                pools[pool_id]["enabled"] = False
            elif setting and CLINE_ID.fullmatch(pool_id):
                settings[pool_id] = dict(pools["cline"], enabled=False)
        record(name, status, raw)

    native = discover_native(r.home, diagnostics=diagnostics)
    for entry in native:
        if entry["pool"] in NATIVE_CLI_PROFILES:
            pools.setdefault(entry["pool"], _default_pool(entry["pool"], max_parallel=2))
    record("native", "present", json.dumps(native, sort_keys=True).encode("utf-8"))
    status, raw = _read_file(r.priority)
    try:
        priority = _strict_json(raw) if status == "ok" else None
        if priority is None:
            raise ValueError("unreadable priority")
        order, card_order, hidden = _priority_order(priority, pools, native)
    except (ValueError, RecursionError):
        status = "invalid" if status == "ok" else status
        diagnostics.append(f"priority.json {status}; using default order")
        order, card_order, hidden = _priority_order(None, pools, native)
    record("priority.json", status, raw)
    return dict(pools=pools, cline_settings=settings, order=order, revision=revision.hexdigest(),
                native=[e for e in native if e["id"] not in hidden], all_native=native,
                card_order=card_order, hidden=hidden, priority_status=status, diagnostics=diagnostics,
                canWrite=(directory_status in {"present", "missing"} and status in {"ok", "missing"}))


def load_snapshot(r, d):
    """Read registry inputs under the registry lock without entering the scheduler."""
    with _registry_lock(r, d):
        return _read_snapshot(r)


def _api_auth_present(pool):
    if not pool["model"] or not pool["base_url"]:
        return False
    try:
        return credentials.WinCredStore().status(pool["id"], api_credential_origin(pool))["present"]
    except credentials.CredentialError:
        return False


def _programs(home):
    finders = [("codex", discovery.find_codex_cli), ("cline", discovery.find_cline_cli)]
    if native_profiles is not None:
        finders.extend((k, lambda home=home, kind=k: native_profiles.find_cli_binary(kind, home=home))
                       for k in native_profiles.VALID_KINDS)
    programs = {}
    for engine, finder in finders:
        try:
            programs[engine] = bool(finder(home=home))
        except OSError:
            programs[engine] = False
    return programs


def _caps(engine):
    native = engine != "openai-compatible"
    return dict(zip(CAP_FIELDS, (native, native, native, engine == "codex", False, not native)))


def card_rows(snapshot, *, programs=None, slots=(), roots=None):
    """Return public cards with optional CLI and scheduler availability."""
    slot_map = {row["pool"]: row for row in slots}
    cards = {}
    hidden = set(snapshot["hidden"])
    pools = snapshot["pools"]
    entries = [(e["id"], e["pool"], e) for e in snapshot["all_native"]]
    entries.extend((pid, pid, None) for pid, p in pools.items() if p["engine"] == "openai-compatible")
    for card_id, pool_id, entry in entries:
        src = _default_pool(pool_id, max_parallel=2) if entry and pool_id in NATIVE_CLI_PROFILES else pools[pool_id]
        row = {k: v for k, v in src.items() if k != "version"}
        setting = snapshot["cline_settings"].get(card_id) if entry and pool_id == "cline" else None
        if setting:
            row.update({k: setting[k] for k in ("provider", "model", "base_url", "max_parallel")})
            row["enabled"] = row["enabled"] and setting["enabled"]
        engine = row["engine"]
        reason = (
            "disabled" if not row["enabled"] or card_id in hidden else
            "api-config-unavailable" if entry is None and not _api_auth_present(pools[pool_id]) else
            "native-auth-unavailable" if entry is not None and not entry["verified"] else
            "cli-unavailable" if entry is not None and programs is not None and not programs.get(engine) else None
        )
        slot = slot_map.get(pool_id, {})
        caps = _caps(engine)
        metric = (
            pool_id if entry and pool_id in ("codex", "cline") else
            "deepseekBalance" if (card_id == DEEPSEEK_POOL_ID and engine == "openai-compatible"
                                  and row["provider"] == "deepseek"
                                  and api_credential_origin(pools[pool_id]) == DEEPSEEK_ORIGIN) else "unsupported"
        )
        cd = (native_profiles.read_cooldown(roots, f"{pool_id}-acc{card_id[len(pool_id):]}")
              if roots is not None and native_profiles is not None and pool_id in NATIVE_CLI_PROFILES else 0)
        status = "UNAVAILABLE" if reason else ("COOLDOWN" if cd > 0 else slot.get("status", "READY"))
        row.update(id=card_id, pool=pool_id, name=card_id if entry else row["name"], runtimeId=card_id,
                   resources=[{k: entry[k] for k in ("id", "aliases", "verified")}] if entry else [],
                   hidden=card_id in hidden, canDelete=True, reason=reason, metricKind=metric,
                   capabilities=[cap for cap, available in caps.items() if available], status=status)
        row.update({k: slot[k] for k in ("capacity", "load", "running", "free", "cooldown_remaining_seconds") if k in slot})
        if cd > row.get("cooldown_remaining_seconds", 0):
            row["cooldown_remaining_seconds"] = cd
        cards[card_id] = row
    return [cards[card_id] for card_id in snapshot["card_order"] if card_id in cards]


def public_snapshot(snapshot, *, programs=None, slots=(), roots=None):
    cards = card_rows(snapshot, programs=programs, slots=slots, roots=roots)
    rows = [row for row in cards if not row["hidden"]]
    return dict(version=1, revision=snapshot["revision"], order=[r["id"] for r in rows], rows=rows,
                hidden=[r["id"] for r in cards if r["hidden"]], diagnostics=snapshot["diagnostics"], canWrite=snapshot["canWrite"])
def status_snapshot(r, d):
    """Return ordered public cards enriched with CLI, load, and cooldown state."""
    return public_snapshot(load_snapshot(r, d), programs=_programs(r.home), slots=bridge_slots.status_rows(r, d), roots=r)


def status_rows(r, d):
    return status_snapshot(r, d)["rows"]


def _capability_table(snapshot, programs):
    cards = card_rows(snapshot, programs=programs)
    entries = []
    native = {entry["id"]: entry for entry in snapshot["all_native"]}
    for card in cards:
        card_id, pool_id, engine = card["id"], card["pool"], card["engine"]
        chat = engine == "openai-compatible"
        models = (CODEX_PROFILES if engine == "codex" else
                  (NATIVE_CLI_PROFILES[engine],) if engine in NATIVE_CLI_PROFILES else
                  ((card["model"], 1 if chat or not card["model"] else 2, ("quick_tasks",) if chat else (), "unknown"),))
        for model, tier, skills, cost in models:
            status = (
                "disabled" if not card["enabled"] or card["hidden"] else
                ("unconfigured" if not (model and card["base_url"]) else
                 "auth_unavailable" if card["reason"] else "configured") if chat else
                "auth_unavailable" if not native[card_id]["auth_present"] else
                "profile_unverified" if not native[card_id]["verified"] else
                "unconfigured" if not model else
                ("configured" if programs.get(engine) else "cli_unavailable")
            )
            entries.append(dict(id=card_id, pool=pool_id, engine=engine, model=model, tier=tier,
                                skills=list(skills), caps=_caps(engine), max_parallel=card["max_parallel"],
                                cost_class=cost, status=status, verified_at=None))

    routes = {}
    priority = {card["id"]: index for index, card in enumerate(cards)}
    for role, (min_tier, required, skills) in ROLE_REQUIREMENTS.items():
        eligible = [e for e in entries if e["status"] == "configured" and e["tier"] >= min_tier
                    and all(e["caps"][c] for c in required) and (role == "fast" or not e["caps"]["chat_only"])]
        if role == "arch" and eligible:
            strongest = max(e["tier"] for e in eligible)
            eligible = [e for e in eligible if e["tier"] >= strongest - 1]
        eligible.sort(key=lambda e: (-e["tier"] if role == "arch" else 0, priority[e["id"]],
                                     -len(set(skills).intersection(e["skills"])), COST_ORDER[e["cost_class"]]))
        routes[role] = [[e["id"], e["model"]] for e in eligible]
    table = dict(version=1, entries=entries, routes=routes, diagnostics=snapshot["diagnostics"])
    table["fingerprint"] = sha256(json.dumps([snapshot["revision"], table], sort_keys=True, ensure_ascii=True).encode("ascii")).hexdigest()
    return table


def load_capabilities(r, d):
    """Return the capability table and update the local state cache when it changes."""
    programs = _programs(r.home)
    with _registry_lock(r, d):
        table = _capability_table(_read_snapshot(r), programs)
        path = r.state / "capabilities.json"
        raw = json.dumps(table, sort_keys=True, ensure_ascii=True).encode("ascii")
        try:
            existing = winfs.read_bytes_safe(path, max_bytes=8 * 1024 * 1024)
        except OSError:
            existing = None
        if existing != raw:
            try:
                winfs.atomic_write_bytes(path, raw)
            except OSError:
                table["diagnostics"].append("capabilities cache unavailable")
        return table
