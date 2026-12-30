"""Deploy, upgrade, retire, and uninstall the Windows Worker Orchestrator playbook skill."""

from datetime import datetime, timezone
import errno
import json
import os
from pathlib import Path
import stat

if __package__:
    from . import rule, sync, winfs
else:
    import rule
    import sync
    import winfs


_MAX_SKILL_BYTES = 1024 * 1024
_MAX_RECEIPT_BYTES = 64 * 1024


def skill_path(r):
    """Return the managed playbook SKILL.md target path."""
    return r.home / ".gemini" / "config" / "skills" / "worker-orchestrator-playbook" / "SKILL.md"


def receipt_path(r):
    """Return the separate skill ownership receipt path under config."""
    return r.config / "skill-receipt.json"


def legacy_skill_dir(r):
    """Return the legacy skill directory path to retire safely."""
    return r.home / ".gemini" / "config" / "skills" / "worker-orchestrator"


def _read_existing(path, max_bytes=_MAX_SKILL_BYTES):
    try:
        return winfs.read_bytes_safe(path, max_bytes)
    except FileNotFoundError:
        return None


def _read_receipt(r):
    raw = _read_existing(receipt_path(r), _MAX_RECEIPT_BYTES)
    if raw is None:
        return None
    try:
        data = sync._decode(raw)
    except (UnicodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    digest = data.get("managedSha256")
    return digest if sync._is_hash(digest) else None


def _write_receipt(r, digest):
    path = receipt_path(r)
    rule._ensure_parent(path)
    payload = {
        "managedSha256": digest,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    encoded = (json.dumps(payload, ensure_ascii=True, sort_keys=True) + "\n").encode("utf-8")
    winfs.atomic_write_bytes(path, encoded)


def _backup_skill(target, existing):
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    base_name = f"{target.name}.bak.{stamp}"
    for idx in range(1000):
        name = base_name if idx == 0 else f"{base_name}-{idx}"
        try:
            backup = target.with_name(name)
            winfs.atomic_write_bytes(backup, existing, create_new=True)
            return backup
        except FileExistsError:
            continue
    raise FileExistsError(f"Backup collision limit exceeded for {target.name}")


def _remove_file(path, expected_hash=None):
    try:
        with winfs._pinned_directory(path.parent):
            if expected_hash is not None:
                existing = _read_existing(path)
                if existing is None or sync._sha256(existing) != expected_hash:
                    return False
            winfs._retry_sharing(path.unlink)
    except FileNotFoundError:
        return False
    return True


def retire_legacy_skill(r):
    """Move a real legacy worker-orchestrator skill directory into backups without following links."""
    legacy = legacy_skill_dir(r)
    try:
        info = legacy.lstat()
    except FileNotFoundError:
        return None
    if winfs.is_reparse_point(legacy) or not stat.S_ISDIR(info.st_mode):
        return None
    backups_dir = r.home / ".gemini" / "config" / "backups"
    rule._ensure_parent(backups_dir / "retired")
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    with winfs._pinned_directory(legacy.parent), winfs._pinned_directory(backups_dir):
        if winfs.is_reparse_point(legacy) or not stat.S_ISDIR(legacy.lstat().st_mode):
            return None
        for idx in range(1000):
            suffix = stamp if idx == 0 else f"{stamp}-{idx}"
            dest = backups_dir / f"skills-worker-orchestrator-retired-{suffix}"
            if os.path.lexists(dest):
                continue
            try:
                winfs._retry_sharing(lambda: os.rename(legacy, dest))
                return dest
            except OSError as error:
                if error.errno in (errno.EEXIST, errno.ENOTEMPTY):
                    continue
                raise
    raise FileExistsError("Legacy skill backup collision limit exceeded")


def deploy_skill(r, version_dir, expected_sha256):
    """Deploy or safely upgrade the managed playbook SKILL.md.

    Returns (installed, backed_up) as a tuple of ints (0 or 1 each).
    """
    if not sync._is_hash(expected_sha256):
        raise ValueError("Invalid skill digest")
    source = Path(version_dir) / "SKILL.md"
    data = winfs.read_bytes_safe(source, _MAX_SKILL_BYTES)
    if sync._sha256(data) != expected_sha256:
        raise ValueError("Skill payload integrity check failed")

    target = skill_path(r)
    existing = _read_existing(target)
    managed = _read_receipt(r)
    installed = backed_up = 0
    if existing is None:
        rule._ensure_parent(target)
        winfs.atomic_write_bytes(target, data, create_new=True)
        _write_receipt(r, expected_sha256)
        installed = 1
    else:
        existing_hash = sync._sha256(existing)
        if existing_hash == expected_sha256:
            if managed != expected_sha256:
                _write_receipt(r, expected_sha256)
        elif managed is not None and existing_hash == managed:
            _backup_skill(target, existing)
            winfs.atomic_write_bytes(target, data)
            _write_receipt(r, expected_sha256)
            installed, backed_up = 1, 1

    retire_legacy_skill(r)
    return installed, backed_up


def uninstall_skill(r):
    """Remove the managed playbook SKILL.md only if unchanged from its receipt, plus the receipt."""
    managed = _read_receipt(r)
    removed = 0
    if managed is not None:
        target = skill_path(r)
        if _remove_file(target, expected_hash=managed):
            removed = 1
            try:
                with winfs._pinned_directory(target.parent.parent):
                    target.parent.rmdir()
            except OSError:
                pass
    _remove_file(receipt_path(r))
    return removed
