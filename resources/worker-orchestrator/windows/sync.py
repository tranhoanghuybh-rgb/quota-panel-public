"""Validate and stage Windows installer payloads."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import time

if __package__:
    from . import winfs
else:
    import winfs


_LEGACY_MODULES_V103 = frozenset(name + ".py" for name in (
    "api_bridge bridge_pools bridge_slots bridge_state cline_bridge codex_bridge credentials "
    "discovery launch lease locks paths process receipt registry routing rpc rule setup sync "
    "winfs worker_bridge"
).split()) | {"worker-orchestrator.md"}
_MODULES = _LEGACY_MODULES_V103 | {
    "SKILL.md", "anthropic_adapter.py", "bridge_budget.py", "bridge_events.py", "claude_bridge.py",
    "cline_profiles.py", "gemini_bridge.py", "native_profiles.py", "orch.py", "repo_map.py", "skill_deploy.py",
}


def _deadline(d):
    if d is not None and time.monotonic() >= d:
        raise TimeoutError("Installer deadline expired")


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _is_hash(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def _object(value, keys):
    if not isinstance(value, dict) or value.keys() != set(keys.split()):
        raise ValueError("Unexpected JSON object")


def _one(value):
    return type(value) is int and value == 1


def _decode(data):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate JSON key")
            result[key] = value
        return result

    def invalid_constant(_):
        raise ValueError("Invalid JSON constant")

    return json.loads(data.decode("utf-8"), object_pairs_hook=unique,
                      parse_constant=invalid_constant)


def _relative(value):
    if not isinstance(value, str) or "\\" in value:
        raise ValueError("Expected a slash-separated relative path")
    value.encode("utf-8")
    winfs.validate_rel_path(value)
    return value


def _entries(manifest):
    keys = "schema protocol version arch runtime files"
    has_digest = isinstance(manifest, dict) and "digest" in manifest
    _object(manifest, keys + " digest" if has_digest else keys)
    if (not _one(manifest["schema"]) or not _one(manifest["protocol"])
            or not isinstance(manifest["version"], str) or not manifest["version"]
            or manifest["arch"] not in ("x64", "arm64")
            or not isinstance(manifest["files"], list) or not manifest["files"]):
        raise ValueError("Invalid payload manifest")
    files = {}
    aliases = {"manifest.json": "manifest.json"}
    previous = b""
    for entry in manifest["files"]:
        _object(entry, "path size sha256")
        path = _relative(entry["path"])
        encoded = path.encode("utf-8")
        if (encoded <= previous or path.casefold() == "manifest.json"
                or type(entry["size"]) is not int or entry["size"] < 0
                or not _is_hash(entry["sha256"])):
            raise ValueError("Invalid manifest file entry")
        previous = encoded
        for part in (Path(path), *Path(path).parents):
            if part == Path("."):
                continue
            name = part.as_posix()
            if aliases.setdefault(name.casefold(), name) != name:
                raise ValueError("Case-insensitive path collision")
        files[path] = entry
    directories = _directories(files)
    if (directories & files.keys()
            or any(path.casefold() == "manifest.json" for path in directories)):
        raise ValueError("File/directory path collision")
    runtime = manifest["runtime"]
    if runtime is not None:
        _object(runtime, "version url sha256 license")
        if (not all(isinstance(runtime[key], str) and runtime[key] for key in ("version", "url"))
                or not _is_hash(runtime["sha256"])
                or _relative(runtime["license"]) not in files):
            raise ValueError("Invalid runtime metadata")
    if has_digest:
        declared_digest = manifest["digest"]
        if not _is_hash(declared_digest):
            raise ValueError("Invalid manifest digest")
        unsigned = {key: manifest[key] for key in keys.split()}
        canonical = json.dumps(unsigned, ensure_ascii=False, sort_keys=True,
                               separators=(",", ":")).encode("utf-8")
        if declared_digest != _sha256(canonical):
            raise ValueError("Manifest digest mismatch")
    return files


def _package_files(manifest, files, *, allow_legacy=False):
    runtime = manifest["runtime"]
    for modules in ((_MODULES, _LEGACY_MODULES_V103) if allow_legacy else (_MODULES,)):
        if not modules <= files.keys():
            continue
        extra = files.keys() - modules
        if (not extra if runtime is None else
                "runtime/python.exe" in extra and all(p.startswith("runtime/") for p in extra)):
            return
    raise ValueError("Unexpected Windows package contents")


def _directories(files):
    return {parent.as_posix() for path in files for parent in Path(path).parents
            if parent != Path(".")}


def _reject_streams(path):
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes

    class StreamData(ctypes.Structure):
        _fields_ = [("size", ctypes.c_longlong), ("name", wintypes.WCHAR * 296)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    def api(name, argtypes, restype):
        fn = getattr(kernel, name)
        fn.argtypes, fn.restype = argtypes, restype
        return fn

    ptr = ctypes.POINTER(StreamData)
    first = api("FindFirstStreamW", (wintypes.LPCWSTR, wintypes.INT, ptr, wintypes.DWORD), wintypes.HANDLE)
    following = api("FindNextStreamW", (wintypes.HANDLE, ptr), wintypes.BOOL)
    close = api("FindClose", (wintypes.HANDLE,), wintypes.BOOL)

    stream = StreamData()
    handle = first(winfs._windows_name(path), 0, ctypes.byref(stream), 0)
    if handle == ctypes.c_void_p(-1).value:
        if (error := ctypes.get_last_error()) == 38:  # ERROR_HANDLE_EOF
            return
        raise ctypes.WinError(error)
    try:
        while stream.name == "::$DATA":
            if not following(handle, ctypes.byref(stream)):
                if (error := ctypes.get_last_error()) == 38:
                    return
                raise ctypes.WinError(error)
        raise ValueError("Alternate data stream in payload")
    finally:
        close(handle)


def _scan(root, allowed, d=None):
    directories = _directories(allowed)
    found = set()
    pending = [root]
    while pending:
        _deadline(d)
        folder = pending.pop()
        with winfs._pinned_directory(folder), os.scandir(folder) as children:
            _reject_streams(folder)
            for child in children:
                _deadline(d)
                path = Path(child.path)
                relative = _relative(path.relative_to(root).as_posix())
                if winfs.is_reparse_point(path):
                    raise ValueError("Reparse point in payload")
                mode = child.stat(follow_symlinks=False).st_mode
                if relative in directories and stat.S_ISDIR(mode):
                    pending.append(path)
                elif relative in allowed and stat.S_ISREG(mode):
                    _reject_streams(path)
                    found.add(relative)
                else:
                    raise ValueError("Unexpected payload entry")
    return found


def _file_bytes(root, entry, d):
    _deadline(d)
    data = winfs.read_bytes_safe(root / entry["path"], entry["size"])
    if len(data) != entry["size"] or _sha256(data) != entry["sha256"]:
        raise ValueError("Payload file integrity check failed")
    return data


def _verify_tree(root, files, manifest_bytes, d=None, *, manifest=None):
    embedded = root / "manifest.json"
    allowed = set(files) | {"manifest.json"}
    found = _scan(root, allowed, d)
    if not files.keys() <= found:
        raise ValueError("Missing payload file")
    if "manifest.json" in found:
        data = winfs.read_bytes_safe(embedded)
        if (data != manifest_bytes if manifest_bytes is not None else _decode(data) != manifest):
            raise ValueError("Payload manifest changed")
    for entry in files.values():
        _file_bytes(root, entry, d)
    return found


def _load_manifest(src_dir, manifest_path, d=None):
    _deadline(d)
    manifest_path = winfs._absolute_path(manifest_path)
    _reject_streams(manifest_path)
    data = winfs.read_bytes_safe(manifest_path)
    manifest = _decode(data)
    files = _entries(manifest)
    found = _verify_tree(src_dir, files, data, d)
    if manifest_path == src_dir / "manifest.json" and "manifest.json" not in found:
        raise ValueError("Missing embedded manifest")
    return manifest, data


def verify_manifest(src_dir, manifest_path):
    """Return the decoded manifest after verifying all source entries."""
    return _load_manifest(winfs._absolute_path(src_dir), manifest_path)[0]


def _sync(src, dst, manifest, d):
    files = _entries(manifest)
    with winfs._pinned_directory(src):
        _verify_tree(src, files, None, d, manifest=manifest)
        winfs.ensure_private_dir(dst)
        with winfs._pinned_directory(dst):
            present = _scan(dst, set(files), d)
            for path in present:
                _file_bytes(dst, files[path], d)
            for directory in sorted(_directories(files), key=lambda path: path.count("/")):
                winfs.ensure_private_dir(dst / directory)
            for path, entry in files.items():
                if path not in present:
                    winfs.atomic_write_bytes(dst / path, _file_bytes(src, entry, d), create_new=True)
            _verify_tree(dst, files, None, d)
    return {"synced": len(files) - len(present), "skipped": len(present)}


def sync_allowlist(src_dir, dst_dir, manifest):
    """Copy verified files into a private destination, leaving identical files in place."""
    src = winfs._absolute_path(src_dir)
    dst = winfs._absolute_path(dst_dir)
    if src == dst or src in dst.parents or dst in src.parents:
        raise ValueError("Source and destination overlap")
    return _sync(src, dst, manifest, None)


def stage(source, base, manifest, d):
    """Create a verified same-volume staging directory for the installer transaction."""
    source = winfs._absolute_path(source)
    base = winfs._absolute_path(base)
    verified, raw = _load_manifest(source, source / "manifest.json", d)
    if verified != manifest:
        raise ValueError("Payload manifest changed")
    _package_files(verified, _entries(verified))
    versions = base / "versions"
    winfs.ensure_private_dir(versions)
    with winfs._pinned_directory(versions):
        staging = Path(tempfile.mkdtemp(prefix=".stage-", dir=versions))
        try:
            _sync(source, staging, verified, d)
            winfs.atomic_write_bytes(staging / "manifest.json", raw, create_new=True)
            _load_manifest(staging, staging / "manifest.json", d)
        except BaseException:
            shutil.rmtree(staging)
            raise
    return staging
