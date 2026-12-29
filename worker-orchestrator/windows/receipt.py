"""Manage ownership receipts and the active Windows installer version."""

from datetime import datetime, timezone
import json

if __package__:
    from . import sync, winfs
else:
    import sync
    import winfs


def _digest(value):
    if not sync._is_hash(value):
        raise ValueError("Invalid version digest")
    return value


def _write(path, value, *, create_new=False):
    data = (json.dumps(value, ensure_ascii=True, sort_keys=True) + "\n").encode("utf-8")
    winfs.atomic_write_bytes(path, data, create_new=create_new)


def _shim_hash(base):
    try:
        return sync._sha256(winfs.read_bytes_safe(base / "launch.py"))
    except FileNotFoundError:
        return None


def read_current(base):
    """Return the active digest, or None when the pointer is absent."""
    base = winfs._absolute_path(base)
    try:
        pointer = sync._decode(winfs.read_bytes_safe(base / "current.json"))
    except FileNotFoundError:
        return None
    sync._object(pointer, "schema digest")
    if not sync._one(pointer["schema"]):
        raise ValueError("Invalid current schema")
    return _digest(pointer["digest"])


def _validate_receipt(receipt, digest):
    fields = "schema version protocol digest previous files ruleHash"
    if isinstance(receipt, dict) and "timestamp" in receipt:
        fields += " timestamp"
        value = receipt["timestamp"]
        if not isinstance(value, str) or datetime.fromisoformat(value).utcoffset() is None:
            raise ValueError("Invalid receipt timestamp")
    sync._object(receipt, fields)
    if (not sync._one(receipt["schema"]) or not sync._one(receipt["protocol"])
            or _digest(receipt["digest"]) != digest
            or not isinstance(receipt["version"], str) or not receipt["version"]
            or not isinstance(receipt["files"], list)):
        raise ValueError("Invalid receipt")
    previous = receipt["previous"]
    if previous is not None and _digest(previous) == digest:
        raise ValueError("Receipt points to itself")
    if receipt["ruleHash"] is not None:
        _digest(receipt["ruleHash"])
    owned = {}
    for entry in receipt["files"]:
        sync._object(entry, "path sha256")
        path = sync._relative(entry["path"])
        if path in owned:
            raise ValueError("Duplicate owned file")
        owned[path] = _digest(entry["sha256"])
    return owned


def read_receipt(base, digest):
    """Read and structurally validate a version receipt."""
    path = winfs._absolute_path(base) / "receipts" / (_digest(digest) + ".json")
    receipt = sync._decode(winfs.read_bytes_safe(path))
    _validate_receipt(receipt, digest)
    return receipt


def _verify_receipt(base, digest, receipt, d, *, check_shim=True, allow_legacy=False):
    sync._deadline(d)
    owned = _validate_receipt(receipt, digest)
    prefix = "versions/" + digest + "/"
    version = base / "versions" / digest
    manifest, data = sync._load_manifest(version, version / "manifest.json", d)
    files = sync._entries(manifest)
    sync._package_files(manifest, files, allow_legacy=allow_legacy)
    expected = {prefix + path: entry["sha256"] for path, entry in files.items()}
    expected[prefix + "manifest.json"] = _digest(digest)
    shim_hash = owned.pop("launch.py", None)
    if (owned != expected or sync._sha256(data) != digest
            or manifest["version"] != receipt["version"] or shim_hash is None):
        raise ValueError("Receipt does not match installed manifest")
    if check_shim:
        sync._deadline(d)
        if sync._sha256(winfs.read_bytes_safe(base / "launch.py")) != shim_hash:
            raise ValueError("Installed shim integrity check failed")
    return shim_hash


def verify(base, digest, d=None, *, check_shim=True, allow_legacy=False):
    """Verify receipt ownership, manifest digest and every installed file."""
    base = winfs._absolute_path(base)
    sync._deadline(d)
    receipt = read_receipt(base, digest)
    _verify_receipt(base, digest, receipt, d, check_shim=check_shim, allow_legacy=allow_legacy)
    return receipt


def restore_shim(base, digest, expected_hash, *, create_new=False):
    """Restore the verified launch.py shim from an installed version directory."""
    base = winfs._absolute_path(base)
    def candidates():
        yield digest
        try:
            for path in (base / "receipts").iterdir():
                if path.suffix == ".json" and sync._is_hash(path.stem) and path.stem != digest:
                    yield path.stem
        except FileNotFoundError:
            pass
    for candidate in candidates():
        try:
            data = winfs.read_bytes_safe(base / "versions" / _digest(candidate) / "launch.py")
        except FileNotFoundError:
            continue
        if sync._sha256(data) == expected_hash:
            winfs.atomic_write_bytes(base / "launch.py", data, create_new=create_new)
            return
    raise ValueError("Cannot restore the original shim")


def publish(base, receipt, d=None):
    """Persist a verified receipt before switching current, under the install lock."""
    base = winfs._absolute_path(base)
    sync._deadline(d)
    digest = _digest(receipt["digest"])
    _verify_receipt(base, digest, receipt, d)
    active = read_current(base)
    if active is not None:
        current = verify(base, active, d, check_shim=(active == digest), allow_legacy=(active != digest))
        if active == digest:
            if any(current.get(key) != value for key, value in receipt.items()):
                raise ValueError("Published receipt differs")
            return
    if active != receipt["previous"]:
        raise ValueError("Current version changed before publication")

    directory = base / "receipts"
    winfs.ensure_private_dir(directory)
    record = dict(receipt)
    record.setdefault("timestamp", datetime.now(timezone.utc).isoformat())
    try:
        _write(directory / (digest + ".json"), record, create_new=True)
    except FileExistsError:
        existing = verify(base, digest, d)
        if any(existing.get(key) != value for key, value in receipt.items()):
            raise ValueError("Existing receipt differs") from None
    sync._deadline(d)
    _write(base / "current.json", {"schema": 1, "digest": digest}, create_new=active is None)


def rollback(base, d=None):
    """Restore a verified previous version under the install lock."""
    base = winfs._absolute_path(base)
    sync._deadline(d)
    active = read_current(base)
    if active is None:
        return
    active_rec = verify(base, active, d, allow_legacy=True)
    previous = active_rec["previous"]
    if previous is None:
        sync._deadline(d)
        with winfs._pinned_directory(base):
            (base / "current.json").unlink()
        return
    active_shim = _validate_receipt(active_rec, active)["launch.py"]
    prev_rec = verify(base, previous, d, check_shim=False, allow_legacy=True)
    prev_shim = _validate_receipt(prev_rec, previous)["launch.py"]
    replaced = False
    if _shim_hash(base) != prev_shim:
        sync._deadline(d)
        restore_shim(base, previous, prev_shim)
        replaced = True
    try:
        verify(base, previous, d, allow_legacy=True)
        sync._deadline(d)
        _write(base / "current.json", {"schema": 1, "digest": previous})
    except BaseException:
        if replaced:
            try:
                restore_shim(base, active, active_shim)
            except Exception:
                pass
        raise
