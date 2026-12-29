"""Install and maintain the Windows worker payload."""

import argparse
import errno
import importlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time

if __package__:
    from . import paths, receipt, rule, sync, winfs
    from .locks import FileLock, LockTimeoutError, lock_order_guard
    from .process import run_managed
else:
    # Python -I omits the script directory. The host verifies this payload first.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import paths
    import receipt
    import rule
    import sync
    import winfs
    from locks import FileLock, LockTimeoutError, lock_order_guard
    from process import run_managed


_COMMANDS = {
    "status": "status", "dry-run": "dryRun", "install": "install",
    "repair": "repair", "uninstall": "uninstall", "sync": "sync",
}
_SOURCE = Path(__file__).absolute().parent
_JOURNAL = "journal.json"


def _skill_deploy():
    try:
        return importlib.import_module(".skill_deploy" if __package__ else "skill_deploy", __package__)
    except ImportError as error:
        raise ValueError("Missing skill_deploy module") from error


def _status(state, reason=None):
    return {"installed": state == "ready", "state": state, "reason": reason}


def _result(status, installed=0, skipped=0, *, backed_up=0, reason=None, exit_code=0):
    summary = None if reason else {"installed": installed, "skipped": skipped, "backedUp": backed_up}
    return {"exitCode": exit_code, "reason": reason, "summary": summary, "status": status}


def _hash(path):
    try:
        return sync._sha256(winfs.read_bytes_safe(path))
    except FileNotFoundError:
        return None


def _exists(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def _rule_state(r):
    # Keep even non-UTF-8 user content. Only existence matters to setup.
    active, parked = _exists(r.active), _exists(r.parked)
    if active and parked:
        raise rule.RuleConflictError()
    return "enabled" if active else "disabled" if parked else "missing"


def _remove(path, expected=None):
    try:
        with winfs._pinned_directory(path.parent):
            if expected is not None and _hash(path) != expected:
                return False
            winfs._retry_sharing(path.unlink)
    except FileNotFoundError:
        return False
    return True


def _prune(base, digest, owned):
    version = base / "versions" / digest
    prefix = "versions/" + digest + "/"
    dirs = sync._directories({name.removeprefix(prefix) for name in owned if name.startswith(prefix)})
    for directory in sorted((version / name for name in dirs), key=lambda p: -len(p.parts)) + [version]:
        try:
            with winfs._pinned_directory(directory.parent):
                directory.rmdir()
        except FileNotFoundError:
            pass
        except OSError as error:
            if error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                raise


def _record(digest, manifest, shim_hash, previous, rule_hash):
    prefix = "versions/" + digest + "/"
    owned = {prefix + e["path"]: e["sha256"] for e in manifest["files"]}
    owned[prefix + "manifest.json"] = digest
    owned["launch.py"] = shim_hash
    return {
        "schema": 1, "protocol": 1, "version": manifest["version"], "digest": digest, "previous": previous,
        "files": [{"path": p, "sha256": h} for p, h in sorted(owned.items())], "ruleHash": rule_hash,
    }


def _owned(record, *, allow_legacy=False):
    digest = record["digest"]
    owned = receipt._validate_receipt(record, digest)
    prefix = "versions/" + digest + "/"
    if owned.get(prefix + "manifest.json") == digest:
        for modules in ((sync._MODULES, sync._LEGACY_MODULES_V103) if allow_legacy else (sync._MODULES,)):
            allowed = {prefix + name for name in modules} | {prefix + "manifest.json", "launch.py"}
            if allowed <= owned.keys() and all(n.startswith(prefix + "runtime/") for n in owned.keys() - allowed):
                return owned
    raise ValueError("Invalid installer ownership")


def _receipt_path(base, digest):
    return base / "receipts" / (digest + ".json")


def _clean_version(base, record, d):
    digest = record["digest"]
    owned = _owned(record, allow_legacy=True)
    version = base / "versions" / digest
    if not _exists(version):
        return 0, 0
    manifest_path = version / "manifest.json"
    if os.name == "nt":
        # An installed setup process or a loaded bundled runtime may still use this tree.
        if _SOURCE == version:
            return 0, len(owned) - 1
        try:
            with winfs._windows_handle(version, directory=True, access=0x10000):
                pass
            runtime = version / "runtime" / "python.exe"
            if _exists(runtime):
                with winfs._windows_handle(runtime, access=0x10000):
                    pass
        except OSError as error:
            if getattr(error, "winerror", None) in (5, 32, 33):
                return 0, len(owned) - 1
            raise
    try:
        raw = winfs.read_bytes_safe(manifest_path)
    except FileNotFoundError:
        retained = sum(_exists(base / name) for name in owned if name != "launch.py")
        if not retained:
            _prune(base, digest, owned)
        return 0, retained
    if sync._sha256(raw) != digest:
        return 0, len(owned) - 1
    manifest = sync._decode(raw)
    sync._package_files(manifest, sync._entries(manifest), allow_legacy=True)
    expected = _record(digest, manifest, owned["launch.py"], record["previous"], record["ruleHash"])
    if _owned(expected, allow_legacy=True) != owned or expected["version"] != record["version"]:
        raise ValueError("Receipt does not match the installed manifest")
    count = skipped = 0
    for name, expected in owned.items():
        if name in ("launch.py", manifest_path.relative_to(base).as_posix()):
            continue
        sync._deadline(d)
        try:
            count += _remove(base / name, expected)
        except OSError as error:
            if getattr(error, "winerror", None) not in (32, 33):
                raise
        skipped += _exists(base / name)
    if not skipped:
        count += _remove(manifest_path, digest)
    _prune(base, digest, owned)
    return count, skipped


def _recover(r, d):
    base = r.base
    journal = base / _JOURNAL
    try:
        tx = sync._decode(winfs.read_bytes_safe(journal))
    except FileNotFoundError:
        return
    sync._object(tx, "record oldReceipt oldCurrent newShim newVersion staging rulePending")
    record, old, old_receipt = tx["record"], tx["oldCurrent"], tx["oldReceipt"]
    owned = _owned(record, allow_legacy=True)
    digest = record["digest"]
    if old is not None:
        receipt._digest(old)
    if old_receipt is not None:
        receipt._validate_receipt(old_receipt, digest)
    if any(type(tx[key]) is not bool for key in ("newShim", "newVersion", "rulePending")):
        raise ValueError("Invalid installer journal")
    staging_name = sync._relative(tx["staging"])
    if not staging_name.startswith(".stage-") or "/" in staging_name:
        raise ValueError("Invalid staging directory")
    staging = base / "versions" / staging_name

    if old is not None:
        old_shim = _owned(receipt.read_receipt(base, old), allow_legacy=True)["launch.py"]
        if _hash(base / "launch.py") != old_shim:
            receipt.restore_shim(base, old, old_shim)
    current = receipt.read_current(base)
    if current != old:
        if current != digest:
            raise ValueError("Current version changed during the transaction")
        if old is None:
            _remove(base / "current.json")
        else:
            receipt.verify(base, old, d, allow_legacy=True)
            receipt._write(base / "current.json", {"schema": 1, "digest": old})
    target = _receipt_path(base, digest)
    if old_receipt is None and _exists(target):
        actual = receipt.read_receipt(base, digest)
        if any(actual.get(k) != v for k, v in record.items()):
            raise ValueError("Receipt changed during the transaction")
        _remove(target)
    elif old_receipt is not None and receipt.read_receipt(base, digest) != old_receipt:
        receipt._write(target, old_receipt)
    if tx["newVersion"]:
        _clean_version(base, record, d)
    if tx["newShim"]:
        _remove(base / "launch.py", owned["launch.py"])
    if tx["rulePending"] and record["ruleHash"] is not None and _rule_state(r) == "enabled":
        _remove(r.active, record["ruleHash"])
    if _exists(staging):
        sync._load_manifest(staging, staging / "manifest.json", d)
        shutil.rmtree(staging)
    _remove(journal)


# Resolve the worker's isolated test roots before executing either launcher.
_PROBE = """
import os, pathlib, runpy, sys
version, entry, home, local, base, command = sys.argv[1:]
sys.path.insert(0, version)
import paths
from dataclasses import replace
roots = paths.roots
paths.roots = lambda *a, **k: replace(roots(home=home, local=local), base=pathlib.Path(base))
sys.argv = [entry, 'worker-bridge', command]
runpy.run_path(entry, run_name='__main__')
"""


def _probe(base, version, entry, manifest, d):
    python = version / "runtime" / "python.exe" if manifest["runtime"] else Path(sys.executable)
    with tempfile.TemporaryDirectory(prefix=".setup-test-", dir=version.parent) as work:
        home = Path(work) / "home"
        local = home / "AppData" / "Local"
        (local / "AgentBridge").mkdir(parents=True)
        env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ}
        env.update(USERPROFILE=str(home), HOME=str(home), LOCALAPPDATA=str(local), TEMP=work, TMP=work)
        for command in ("--status", "--capabilities"):
            sync._deadline(d)
            result = run_managed(
                [str(python), "-I", "-B", "-X", "utf8", "-c", _PROBE, str(version),
                 str(entry), str(home), str(local), str(base), command],
                cwd=work, env=env, timeout_s=max(0, d - time.monotonic()),
                max_stdout=1024 * 1024, max_stderr=64 * 1024,
            )
            if result.timed_out:
                raise TimeoutError("Installer self-test timed out")
            if result.returncode != 0 or result.truncated_stdout or not isinstance(json.loads(result.stdout), dict):
                raise ValueError("Installer self-test failed")


def _installed_status(r, d, *, probe=True):
    _rule_state(r)
    base = r.base
    if _exists(base / _JOURNAL):
        return _status("installing")
    current = receipt.read_current(base)
    if current is None:
        return _status("damaged", "INTEGRITY") if _exists(base / "launch.py") else _status("absent")
    receipt.verify(base, current, d, allow_legacy=True)
    if probe:
        version = base / "versions" / current
        manifest = sync._decode(winfs.read_bytes_safe(version / "manifest.json"))
        _probe(base, version, base / "launch.py", manifest, d)
    return _status("ready")


def _repair_version(base, version, staging, record, d):
    owned = _owned(record)
    prefix = "versions/" + record["digest"] + "/"
    files = {name.removeprefix(prefix): h for name, h in owned.items() if name.startswith(prefix)}
    restored = 0
    if not _exists(version):
        with winfs._pinned_directory(version.parent):
            winfs._retry_sharing(lambda: staging.rename(version))
        restored = len(files)
    else:
        sync._scan(version, set(files), d)
        for name, h in files.items():
            sync._deadline(d)
            path = version / name
            existing = _hash(path)
            if existing != h:
                rule._ensure_parent(path)
                winfs.atomic_write_bytes(path, winfs.read_bytes_safe(staging / name), create_new=existing is None)
                restored += 1
    if not _exists(base / "launch.py"):
        receipt.restore_shim(base, record["digest"], owned["launch.py"], create_new=True)
        restored += 1
    return restored


def _install(r, d, action):
    base = r.base
    manifest_path = _SOURCE / "manifest.json"
    manifest, raw = sync._load_manifest(_SOURCE, manifest_path, d)
    sync._package_files(manifest, sync._entries(manifest))
    if raw != winfs.read_bytes_safe(manifest_path):
        raise ValueError("Payload manifest changed")
    # Installed versions and receipts use the hash of the complete manifest file.
    digest = sync._sha256(raw)
    version = base / "versions" / digest
    old = receipt.read_current(base)
    rule_state = _rule_state(r)
    try:
        record = receipt.read_receipt(base, digest)
    except FileNotFoundError:
        record = None
    old_record = receipt.read_receipt(base, old) if old is not None else None
    shim = base / "launch.py"
    shim_hash = _hash(shim)
    hashes = {e["path"]: e["sha256"] for e in manifest["files"]}
    payload_shim, template_hash, skill_hash = hashes["launch.py"], hashes["worker-orchestrator.md"], hashes["SKILL.md"]
    owner = old_record or record
    if shim_hash is not None and (owner is None or _owned(owner, allow_legacy=owner is old_record)["launch.py"] != shim_hash):
        raise rule.RuleConflictError()
    if old is not None and (old != digest or action != "repair"):
        receipt.verify(base, old, d, allow_legacy=(old != digest))
    if record is None and _exists(version):
        raise rule.RuleConflictError()
    previous = old if old != digest else record["previous"]
    rule_hash = template_hash if rule_state == "missing" else (record or {}).get("ruleHash")
    target_shim = payload_shim if record is None else _owned(record)["launch.py"]
    expected = _record(digest, manifest, target_shim, previous, rule_hash)
    if record is not None and (_owned(record) != _owned(expected) or record["version"] != manifest["version"]):
        raise ValueError("Receipt does not match the payload")
    count = len(expected["files"])
    if action == "dryRun":
        return _result(_installed_status(r, d, probe=False), 0 if old == digest else count,
                       count if old == digest else 0)
    if old == digest and rule_state != "missing":
        try:
            receipt.verify(base, digest, d)
        except (FileNotFoundError, ValueError):
            if action != "repair":
                raise
        else:
            _probe(base, version, shim, manifest, d)
            skill_installed, backed_up = _skill_deploy().deploy_skill(r, version, skill_hash)
            return _result(_status("ready"), installed=skill_installed, skipped=count, backed_up=backed_up)

    staging = sync.stage(_SOURCE, base, manifest, d)
    try:
        if _hash(staging / "manifest.json") != digest:
            raise ValueError("Staged digest changed")
        _probe(staging, staging, staging / "launch.py", manifest, d)
        journal = base / _JOURNAL
        transaction = {
            "record": expected, "oldReceipt": record, "oldCurrent": old, "staging": staging.name,
            "newShim": shim_hash is None and old is None, "newVersion": record is None, "rulePending": False,
        }
        receipt._write(journal, transaction, create_new=True)
        restored = 0
        try:
            if record is None:
                with winfs._pinned_directory(version.parent):
                    if _exists(version):
                        raise rule.RuleConflictError()
                    winfs._retry_sharing(lambda: staging.rename(version))
                if shim_hash != payload_shim:
                    winfs.atomic_write_bytes(shim, winfs.read_bytes_safe(version / "launch.py"),
                                             create_new=shim_hash is None)
            else:
                if action == "repair":
                    restored = _repair_version(base, version, staging, record, d)
                if _hash(shim) != target_shim:
                    receipt.restore_shim(base, digest, target_shim)
                receipt.verify(base, digest, d)
                if any(record.get(k) != v for k, v in expected.items()):
                    receipt._write(_receipt_path(base, digest), expected)
            receipt.publish(base, expected, d)
            _probe(base, version, shim, manifest, d)
            created = False
            if rule_state == "missing" and _rule_state(r) == "missing":
                template = winfs.read_bytes_safe(version / "worker-orchestrator.md", rule._LIMIT)
                if sync._sha256(template) != template_hash:
                    raise ValueError("Rule template changed")
                rule._ensure_parent(r.active)
                transaction["rulePending"] = True
                receipt._write(journal, transaction)
                try:
                    winfs.atomic_write_bytes(r.active, template, create_new=True)
                except FileExistsError:
                    transaction["rulePending"] = False
                    receipt._write(journal, transaction)
                    raise
                created = True
            try:
                _rule_state(r)
                skill_installed, backed_up = _skill_deploy().deploy_skill(r, version, skill_hash)
                _remove(journal)
            except BaseException:
                if created:
                    _remove(r.active, template_hash)
                raise
        except BaseException:
            _recover(r, time.monotonic() + 10)
            raise
    finally:
        if _exists(staging):
            shutil.rmtree(staging)
    installed = (count - (shim_hash == payload_shim)) if record is None else restored
    return _result(_status("ready"), installed + created + skill_installed, count - installed, backed_up=backed_up)


def _records(base):
    directory = base / "receipts"
    records = []
    try:
        with winfs._pinned_directory(directory):
            for path in directory.iterdir():
                if path.suffix == ".json" and sync._is_hash(path.stem):
                    record = receipt.read_receipt(base, path.stem)
                    _owned(record, allow_legacy=True)
                    records.append(record)
    except FileNotFoundError:
        if _exists(directory):
            raise
    return records


def _uninstall(r, d):
    base = r.base
    current = receipt.read_current(base)
    records = _records(base)
    if current is not None and not any(row["digest"] == current for row in records):
        raise ValueError("Current version has no ownership receipt")
    removed = skipped = 0
    if current is not None:
        removed += _remove(base / "current.json")
    shim = base / "launch.py"
    shim_hash = _hash(shim)
    if shim_hash is not None and any(_owned(row, allow_legacy=True)["launch.py"] == shim_hash for row in records):
        removed += _remove(shim, shim_hash)
    for row in records:
        count, retained = _clean_version(base, row, d)
        removed += count
        skipped += retained
        if row["ruleHash"] is not None and (rule_file := {"enabled": r.active, "disabled": r.parked}.get(_rule_state(r))):
            removed += _remove(rule_file, row["ruleHash"])
        if not retained:
            removed += _remove(_receipt_path(base, row["digest"]))
    removed += _skill_deploy().uninstall_skill(r)
    skipped += _exists(shim)
    status = _status("damaged", "INTEGRITY") if _exists(shim) else _status("absent")
    return _result(status, removed, skipped)


_ERROR_MAP = (
    ((rule.RuleConflictError, paths.PriorityConflictError, FileExistsError), "conflict", "CONFLICT"),
    (LockTimeoutError, "installing", "BUSY"),
    (TimeoutError, "damaged", "TIMEOUT"),
    (winfs.WinFsError, "damaged", "UNSAFE_PATH"),
    (PermissionError, "damaged", "ACCESS_DENIED"),
)


def _error_status(error):
    return next((_status(s, r) for t, s, r in _ERROR_MAP if isinstance(error, t)), _status("damaged", "INTEGRITY"))


def request(r, action, a, d):
    """Handle trusted setup requests using the same result shape as the CLI."""
    if a != {} or action not in {"setup." + name for name in _COMMANDS.values()}:
        raise ValueError("Invalid setup request")
    command = action.removeprefix("setup.")
    try:
        sync._deadline(d)
        if command == "status":
            return _installed_status(r, d)
        if command == "dryRun":
            return _install(r, d, command)
        rule_lock = r.state / "locks" / "rule.lock"
        rule._ensure_parent(r.base / "install.lock")
        rule._ensure_parent(rule_lock)
        timeout = max(0, min(10, d - time.monotonic()))
        with (lock_order_guard("install"), FileLock(r.base / "install.lock", timeout),
              lock_order_guard("rule"), FileLock(rule_lock, timeout)):
            _rule_state(r)
            _recover(r, d)
            return _uninstall(r, d) if command == "uninstall" else _install(r, d, command)
    except (OSError, ValueError) as error:
        status = _error_status(error)
        return status if command == "status" else _result(status, reason=status["reason"], exit_code=1)


def _cli_roots():
    # Use the shared Known Folder resolver without loading priority configuration.
    native = os.name == "nt"
    home_env = os.environ.get("USERPROFILE") or (os.environ.get("HOME") if not native else None)
    home = paths._root_path(None, home_env, Path.home(), "5e6c858f-0e22-4760-9afe-ea3317b67173" if native else None)
    local = paths._root_path(None, os.environ.get("LOCALAPPDATA"), home / "AppData" / "Local",
                             "f1b32785-6fba-4fcf-9d55-7b8e7f157091" if native else None)
    base = local / "AgentBridge"
    state, config = base / "state", home / ".config" / "agent-bridge"
    return paths.Roots(home, base, state, config, state / "priority.json",
                       home / ".gemini" / "config" / "rules" / "worker-orchestrator.md", config / "rule.disabled.md")


def main(argv):
    parser = argparse.ArgumentParser(prog="setup.py")
    parser.add_argument("command", choices=_COMMANDS)
    try:
        command = parser.parse_args(argv).command
    except SystemExit as error:
        return error.code
    try:
        data = request(_cli_roots(), "setup." + _COMMANDS[command], {}, time.monotonic() + 55)
    except (OSError, ValueError) as error:
        status = _error_status(error)
        data = status if command == "status" else _result(status, reason=status["reason"], exit_code=1)
    except KeyboardInterrupt:
        status = _status("damaged", "CANCELLED")
        data = status if command == "status" else _result(status, reason="CANCELLED", exit_code=130)
        print(json.dumps(data, separators=(",", ":")))
        return 130
    print(json.dumps(data, separators=(",", ":")))
    return data.get("exitCode", 0)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
