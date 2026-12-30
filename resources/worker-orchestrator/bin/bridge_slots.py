"""Shared native bridge leases. All slot mutations hold the scheduler lock."""
from contextlib import contextmanager
import fcntl, json, os, re, secrets, shutil, stat, sys, time
from pathlib import Path

import bridge_platform
from bridge_pools import _sibling, card_rows, load_snapshot
from bridge_state import atomic, read, state_root

ROOT = state_root()
SLOTS = ROOT / "slots"
NATIVE_LIMITS = {"codex": 4, "cline": 2}


@contextmanager
def locked():
    SLOTS.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(SLOTS, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def identity(pid):
    ident = bridge_platform.proc_identity(pid)
    return [ident[1], ident[2]] if ident is not None else None


def alive(process):
    return identity(process[0]) == process


def _remove_slot_dir(slot):
    if slot.is_symlink() or not slot.is_dir():
        return
    fd = os.open(slot, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in os.listdir(fd):
            if stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                shutil.rmtree(slot / name)
            else:
                os.unlink(name, dir_fd=fd)
    finally:
        os.close(fd)
    slot.rmdir()


def reap(resource):
    busy = set()
    for slot in (SLOTS / resource).glob("[0-9]*"):
        if not slot.name.isdecimal():
            continue
        try:
            owner = read(slot / "owner.json")
            live = owner["boot"] == bridge_platform.boot_id() and any(alive(p) for p in [owner["owner"], *owner["children"]])
        except (FileNotFoundError, ValueError, KeyError, TypeError):
            live = False
        busy.add(int(slot.name)) if live else _remove_slot_dir(slot)
    return busy


def capacities(snapshot):
    pools = snapshot["pools"]
    return {name: min(pool["max_parallel"], NATIVE_LIMITS.get(name, pool["max_parallel"]))
            for name, pool in pools.items() if pool["enabled"]}


def pool(resource):
    if re.fullmatch(r"codex-acc[1-9][0-9]*", resource): return "codex"
    if resource == "cline": return "cline"
    if re.fullmatch(r"api-[a-z0-9][a-z0-9-]*", resource): return resource[4:]
    raise ValueError("invalid slot resource")


def cooldown_remaining(resource):
    try:
        until = (ROOT / "cooldowns" / f"{resource}.until").read_text().strip()
    except FileNotFoundError:
        return 0
    return max(0, int(until) - int(time.time())) if re.fullmatch(r"[1-9][0-9]{0,11}", until) else 0


def cooling(resource):
    return cooldown_remaining(resource) > 0


def scheduler_rows(snapshot):
    limits = capacities(snapshot)
    cli = Path.home() / ".local/bin"
    np = _sibling("native_profiles")
    for card in card_rows(snapshot):
        if card["hidden"]:
            continue
        card_id, name, engine = card["id"], card["pool"], card["engine"]
        reason = card["reason"]
        resource = None
        if engine == "openai-compatible":
            resource = f"api-{card_id}"
        elif engine == "codex":
            resource = f"codex-{card['resources'][0]['aliases'][0]}"
        elif card_id == "cline":
            resource = "cline"
        elif engine in ("claude", "gemini"):
            cd_key = f"{engine}-{card['resources'][0]['aliases'][0]}"
            if not os.access(cli / f"{engine}-bridge", os.X_OK) or (np and np.find_cli_binary(engine, home=Path.home()) is None):
                reason = reason or "native-cli-unavailable"
            remaining = np.read_cooldown(np.default_cooldown_dir(Path.home()), cd_key) if np else cooldown_remaining(cd_key)
            status = "UNAVAILABLE" if reason else ("COOLDOWN" if remaining else "READY")
            yield dict(engine=engine, id=card_id, pool=name, status=status, cooldown_remaining_seconds=remaining,
                       load=0, capacity=card["max_parallel"], reason=reason or ("quota" if status == "COOLDOWN" else None)), None, None
            continue
        else:
            if reason != "disabled":
                reason = "native-profile-unavailable"
        if engine != "openai-compatible" and (
                not os.access(cli / f"{engine}-bridge", os.X_OK)
                or (engine == "cline" and bridge_platform.find_cline_cli(Path.home()) is None)):
            reason = reason or "native-cli-unavailable"

        capacity = limits.get(name, card["max_parallel"]) if resource else 0
        busy = reap(resource) if resource else set()
        remaining = cooldown_remaining(resource) if resource else 0
        status = ("UNAVAILABLE" if reason else "COOLDOWN" if remaining
                  else "BUSY" if len(busy) >= capacity else "READY")
        index = next((i for i in range(capacity) if i not in busy), None) if status == "READY" else None
        row = dict(engine=card_id, id=card_id, pool=name, status=status,
                   cooldown_remaining_seconds=remaining, load=len(busy), capacity=capacity,
                   reason=reason or {"BUSY": "capacity", "COOLDOWN": "quota"}.get(status))
        yield row, resource, index


def status_rows():
    with locked():
        return [row for row, _, _ in scheduler_rows(load_snapshot())]


def choose(rows):
    waiting = False
    for row, resource, index in rows:
        if row["status"] == "BUSY":
            waiting = True
        elif index is not None:
            return (resource, index), 0
    return None, 124 if waiting else 75


def reserve_next(pid, run, seq, deadline, matches, excluded):
    return acquire(pid, run, seq, deadline, (), selection=(matches, excluded))


def acquire(pid, run, seq, deadline, resources, nonce=None, selection=None):
    supervisor = identity(pid)
    if supervisor is None:
        raise ValueError("slot supervisor exited")
    delay = 0.05
    while alive(supervisor):
        with locked():
            snapshot = load_snapshot()
            if selection is None:
                rows = [entry for entry in scheduler_rows(snapshot) if entry[1] in resources]
            else:
                matches, excluded = selection
                rows = [(row, resource, index) for row, resource, index in scheduler_rows(snapshot)
                        if matches(row, resource) and
                        (resource not in excluded or row["status"] == "COOLDOWN")]
            selected, rc = choose(rows)
            if selected and time.monotonic() < deadline:
                resource, index = selected
                nonce = nonce or secrets.token_hex(16)
                slot = SLOTS / resource / str(index)
                slot.parent.mkdir(mode=0o700, exist_ok=True)
                slot.mkdir(mode=0o700)
                atomic(slot / "owner.json", dict(owner=supervisor, boot=bridge_platform.boot_id(), run=run, seq=seq,
                                                nonce=nonce, children=[], acquired_at=time.monotonic()))
                lease = resource, index, nonce
                return (lease, 0) if selection is None else (lease, 0, snapshot["pools"][pool(resource)])
        if rc == 75 or time.monotonic() >= deadline:
            return (None, rc or 124) if selection is None else (None, rc or 124, [row for row, _, _ in rows])
        time.sleep(min(delay, max(0, deadline - time.monotonic())))
        delay = min(delay * 1.5, 0.25)
    return (None, 130) if selection is None else (None, 130, [])


def lease_owner(lease, run, seq):
    resource, index, nonce = lease
    pool(resource)
    if type(index) is not int or not 0 <= index < 64 or not re.fullmatch(r"[0-9a-f]{32}", nonce):
        raise ValueError("invalid slot lease")
    path = SLOTS / resource / str(index) / "owner.json"
    owner = read(path)
    if (owner["boot"], owner["run"], owner["seq"], owner["nonce"]) != (bridge_platform.boot_id(), run, seq, nonce):
        raise ValueError("stale slot lease")
    return path, owner


def validate(lease, run, seq, resources, parent):
    with locked():
        _, owner = lease_owner(lease, run, seq)
        if (lease[0] not in resources or owner["owner"] != identity(parent)
                or lease[2] != os.environ.get("BRIDGE_ATTEMPT_NONCE")):
            raise ValueError("lease does not belong to the parent attempt")


def register(lease, run, seq, attempt, initial):
    with locked():
        path, owner = lease_owner(lease, run, seq)
        if not alive(owner["owner"]):
            raise ValueError("slot supervisor exited")
        resource, index, _ = lease
        if initial:
            cap = capacities(load_snapshot()).get(pool(resource), 0)
            if index >= cap or len(reap(resource)) > cap:
                return 124
            if cooling(resource):
                return 75
            atomic(attempt / "slot.json", {"resource": resource, "slot": index,
                                          "acquired_at": owner["acquired_at"]})
        owner["children"].append(identity(os.getpid()))
        atomic(path, owner)
    return 0


def release(lease, run, seq, pid, attempt=None):
    with locked():
        path, owner = lease_owner(lease, run, seq)
        if owner["owner"] != identity(pid) or any(alive(child) for child in owner["children"]):
            return
        if attempt is not None and (attempt / "slot.json").exists():
            timing = read(attempt / "slot.json")
            timing["released_at"] = time.monotonic()
            atomic(attempt / "slot.json", timing)
        _remove_slot_dir(path.parent)


def deadline_for(duration):
    match = re.fullmatch(r"(\d+(?:\.\d*)?|\.\d+)([smhd]?)", duration)
    if not match:
        raise ValueError("invalid timeout duration")
    seconds = float(match[1]) * {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[match[2]]
    return time.monotonic() + seconds if seconds else float("inf")


def main(action, *args):
    if action in ("status", "list"):
        rows = status_rows()
        if args == ("json",):
            print(json.dumps(rows))
        elif action == "status":
            for row in rows:
                print("  - {id} => {status} ({load}/{capacity}, {cooldown_remaining_seconds}s)".format(**row))
        else:
            for row in rows:
                print("{engine}\t{status}\t{cooldown_remaining_seconds}".format(**row))
        return 0
    if action == "select":
        pid, parent, run, seq, seconds, supplied, *resources = args
        if supplied:
            lease = json.loads(supplied)
            validate(lease, run, int(seq), resources, int(parent))
        else:
            lease, rc = acquire(int(pid), run, int(seq), deadline_for(seconds), resources)
            if rc:
                reason = {75: "COOLDOWN or UNAVAILABLE", 124: "BUSY timeout", 130: "CANCELLED"}[rc]
                print(f"[bridge-slots] {reason}", file=sys.stderr)
                return rc
        print(json.dumps(lease, separators=(",", ":")) + "\n" + lease[0])
        return 0

    supplied, run, seq, attempt, *rest = args
    lease = json.loads(supplied)
    attempt = Path(attempt) if attempt else None
    if action == "release":
        release(lease, run, int(seq), int(rest[0]), attempt)
        return 0
    if action not in ("spawn", "child"):
        raise ValueError("invalid slot action")
    rc = register(lease, run, int(seq), attempt, action == "spawn")
    if rc:
        print("[bridge-slots] capacity or cooldown changed before spawn", file=sys.stderr)
        return rc
    if action == "spawn":
        timeout, *command = rest
        wrapper = [sys.executable, "-B", __file__, "child", supplied, run, seq, str(attempt)]
        rest = [*bridge_platform.timeout_prefix(timeout), *wrapper, *command]
    elif lease[0] == "cline":
        (attempt / "cli.pid").write_text(f"{os.getpid()}\n")
    os.execvp(rest[0], rest)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main(*sys.argv[1:]))
    except (OSError, ValueError) as error:
        print(f"[bridge-slots] {error}", file=sys.stderr)
        sys.exit(1)
