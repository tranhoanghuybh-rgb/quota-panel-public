"""Pool capacity, cooldowns, and timed reservations for Windows workers."""

import math
import os
import re
import secrets
import time
from contextlib import contextmanager
from dataclasses import asdict
from importlib import import_module

if __package__:
    from .lease import Lease, _boot_id, _entry_alive, _locked_state, _save, release
    from .process import get_process_creation_time
else:
    from lease import Lease, _boot_id, _entry_alive, _locked_state, _save, release
    from process import get_process_creation_time


class SlotUnavailableError(RuntimeError):
    def __init__(self, reason="COOLDOWN", exit_code=75):
        super().__init__(reason)
        self.reason, self.exit_code = reason, exit_code


def _configured_capacities(r, d):
    name = f"{__package__}.bridge_pools" if __package__ else "bridge_pools"
    try:
        module = import_module(name)
    except ModuleNotFoundError as error:
        if error.name != name:
            raise
        return {}
    snapshot = module.load_snapshot(r, d)
    return {
        pool_id: pool["max_parallel"] if pool["enabled"] else 0
        for pool_id, pool in snapshot["pools"].items()
    }


def _pool(pools, pool_id):
    return pools.setdefault(pool_id, {"capacity": 0, "leases": {}, "cooldown": None})


def _reap(pools):
    changed = False
    for pool in pools.values():
        for slot, entry in list(pool["leases"].items()):
            if not _entry_alive(entry):
                del pool["leases"][slot]
                changed = True
    return changed


def _free_slots(pool, capacity):
    remaining = capacity - len(pool["leases"])
    if remaining <= 0:
        return []
    return [slot for slot in range(capacity) if str(slot) not in pool["leases"]][:remaining]


def _cooldown_remaining(pool, boot, now):
    marker = pool["cooldown"]
    if marker is None or marker["boot"] != boot:
        return 0
    return max(0, math.ceil(marker["until"] - now))


def _candidates(r, ranked, d):
    configured = _configured_capacities(r, d)
    capacities, cards = {}, {}
    for row in ranked:
        pool_id = row["pool"] if "pool" in row else row["id"]
        capacity = configured.get(pool_id, row.get("capacity", row.get("max_parallel")))
        if type(capacity) is not int or not 0 <= capacity <= 64:
            raise ValueError("Pool capacity must be an integer from 0 to 64")
        capacities.setdefault(pool_id, capacity)
        if "id" in row:
            cards.setdefault(pool_id, []).append(row["id"])
    return capacities, cards


@contextmanager
def acquire(r, ranked, d):
    """Reserve a slot in candidate order until the shared monotonic deadline."""
    if not math.isfinite(d):
        raise ValueError("Slot deadline must be finite")
    if time.monotonic() >= d:
        raise TimeoutError("Slot acquisition timed out")
    capacities, cards = _candidates(r, ranked, d)
    pid = os.getpid()
    created = get_process_creation_time(pid)
    if created is None:
        raise OSError("Cannot determine the slot owner's process creation time")
    boot = _boot_id()
    lease = None

    try:
        while lease is None:
            if time.monotonic() >= d:
                raise TimeoutError("Slot acquisition timed out")
            with _locked_state(r, d) as (path, pools):
                now = time.monotonic()
                if now >= d:
                    raise TimeoutError("Slot acquisition timed out")
                changed = _reap(pools)
                for pool_id, capacity in capacities.items():
                    pool = _pool(pools, pool_id)
                    if pool["capacity"] != capacity:
                        pool["capacity"] = capacity
                        changed = True
                waitable = False
                any_cooldown = False
                for pool_id, capacity in capacities.items():
                    pool = pools[pool_id]
                    if capacity <= 0:
                        continue
                    cids = cards.get(pool_id, ())
                    cards_cooling = bool(cids) and all(
                        cid in pools and _cooldown_remaining(pools[cid], boot, now) > 0 for cid in cids)
                    if _cooldown_remaining(pool, boot, now) or cards_cooling:
                        any_cooldown = True
                        continue
                    free = _free_slots(pool, capacity)
                    if free:
                        started = time.monotonic()
                        if started >= d:
                            raise TimeoutError("Slot acquisition timed out")
                        reserved = Lease(pool_id, free[0], pid, created, secrets.token_hex(16),
                                         started, d, boot)
                        pool["leases"][str(reserved.slot_id)] = {
                            "lease": asdict(reserved), "children": [],
                        }
                        _save(path, pools)
                        lease = reserved
                        break
                    waitable = True
                if lease is None:
                    if changed:
                        _save(path, pools)
                    if not waitable:
                        raise SlotUnavailableError("COOLDOWN" if any_cooldown else "UNAVAILABLE", 75)
            if lease is None:
                time.sleep(max(0.0, min(0.05, d - time.monotonic())))
        if time.monotonic() >= d:
            raise TimeoutError("Slot acquisition timed out")
        yield lease
    finally:
        if lease is not None:
            release(r, lease, d)


def status_rows(r, d):
    """Return capacity, running slot IDs and free slot IDs for each pool."""
    configured = _configured_capacities(r, d)
    boot = _boot_id()
    with _locked_state(r, d) as (path, pools):
        if _reap(pools):
            _save(path, pools)
        now = time.monotonic()
        rows = []
        for pool_id in dict.fromkeys((*configured, *pools)):
            pool = pools.get(pool_id, {"capacity": 0, "leases": {}, "cooldown": None})
            base = "codex" if re.fullmatch(r"codex[1-9][0-9]*", pool_id) else pool_id
            capacity = configured.get(pool_id, configured.get(base, pool["capacity"]))
            running = sorted(map(int, pool["leases"]))
            free = _free_slots(pool, capacity)
            remaining = _cooldown_remaining(pool, boot, now)
            status = ("COOLDOWN" if remaining else "UNAVAILABLE" if not capacity
                      else "READY" if free else "BUSY")
            rows.append(dict(id=pool_id, pool=pool_id, capacity=capacity, load=len(running),
                             running=running, free=free, status=status,
                             cooldown_remaining_seconds=remaining))
        return rows


def cooldown(r, id, seconds: int, d) -> None:
    if type(seconds) is not int or seconds < 0:
        raise ValueError("Cooldown seconds must be a nonnegative integer")
    with _locked_state(r, d) as (path, pools):
        _pool(pools, id)["cooldown"] = {
            "boot": _boot_id(), "until": time.monotonic() + seconds,
        }
        _save(path, pools)


def reset(r, id, d) -> None:
    with _locked_state(r, d) as (path, pools):
        changed = False
        for pool_id, pool in pools.items():
            match = (id is None or pool_id == id
                     or (id == "codex" and re.fullmatch(r"codex[1-9][0-9]*", pool_id)))
            if match and pool["cooldown"] is not None:
                pool["cooldown"] = None
                changed = True
        if changed:
            _save(path, pools)
