"""Windows multi-account profile isolation and discovery for Claude Code & Gemini CLIs."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sys
import time

sys.dont_write_bytecode = True
if __package__:
    from . import winfs
else:
    import winfs

VALID_KINDS = ("claude", "gemini")
AUTH_MARKERS = (".credentials.json", "credentials.json", "settings.json", "oauth_creds.json")
NATIVE_CAPS = {"file_read": True, "file_edit": True, "shell": True, "view_image": False, "gen_image": False, "chat_only": False}
_CARD_RE = re.compile(r"^(claude|gemini)([1-9][0-9]*)$")
_ACC_RE = re.compile(r"^acc([1-9][0-9]*)$", re.IGNORECASE)
_CLAUDE_ACC_RE = re.compile(r"^\.claude-acc([2-9]|[1-9][0-9]+)$", re.IGNORECASE)
_BIN_OVERRIDES = {"claude": "CLAUDE_BIN_OVERRIDE", "gemini": "GEMINI_BIN_OVERRIDE"}
_JS_SUFFIXES = {".js", ".mjs", ".cjs"}
_SHELL_SUFFIXES = {".cmd", ".bat", ".ps1"}
_NPM_PACKAGES = {"claude": ("@anthropic-ai/claude-code", ("cli.js", "bin/cli.js")),
                 "gemini": ("@google/gemini-cli", ("dist/index.js", "bundle/gemini.js", "bin/gemini.js"))}
_COOLDOWN_KEY_RE = re.compile(r"^(claude|gemini)-acc[1-9][0-9]*$")
NON_QUOTA_RCS = frozenset({None, 0, 78, 124, 125, 126, 127, 130, 137, 143})
_QUOTA_RE = re.compile(
    r"(?:(?:http(?:/[0-9.]+)?|status(?:[_ ]code)?|error(?:[_ ]code)?|code)\"?\s*[:=]?\s*429\b"
    r"|\b429\s+(?:too many requests|rate[_ -]?limit(?:ed|[_ -]?exceeded)?|resource_exhausted|quota\s+(?:exceeded|exhausted|limit)|overloaded)\b"
    r"|\b529\s+overloaded\b"
    r"|\b(?:rate_limit_error|rate_limit_exceeded|rate_limit_reached|overloaded_error|insufficient_quota|quota_exhausted|usage_limit_reached|resource_exhausted)\b"
    r"|\b(?:too many requests|quota exceeded|quota exhausted|rate limit(?:ed| exceeded| reached)|usage limit(?: has been)? reached|you(?:'ve| have) hit your usage limit|credit balance is too low)\b)",
    re.IGNORECASE,
)

def _kind(kind: str) -> str:
    if kind not in VALID_KINDS:
        raise ValueError(f"Unsupported CLI kind: {kind!r}")
    return kind

def is_safe_path(path: Path) -> bool:
    try:
        target = Path(path)
        return target.is_absolute() and ".." not in target.parts and not any(
            os.path.lexists(p) and winfs.is_reparse_point(p) for p in (*reversed(target.parents), target))
    except OSError:
        return False

def is_safe_dir(path: Path) -> bool:
    try:
        return is_safe_path(path) and Path(path).is_dir() and not winfs.is_reparse_point(path)
    except OSError:
        return False

def _is_marker_file(path: Path) -> bool:
    try:
        return not winfs.is_reparse_point(path) and path.is_file() and path.stat().st_size > 0
    except OSError:
        return False

def parse_native_cli_id(card_id: object) -> tuple[str, int] | None:
    match = _CARD_RE.fullmatch(card_id) if isinstance(card_id, str) else None
    return (match.group(1), int(match.group(2))) if match else None

def profile_home(home: str | Path | None, kind: str, number: int) -> Path:
    _kind(kind)
    if isinstance(number, bool) or not isinstance(number, int) or number < 1:
        raise ValueError("Profile number must be a positive integer")
    base = Path.home() if home is None else Path(home)
    return (base / ".claude" if number == 1 else base / f".claude-acc{number}") if kind == "claude" else base / ".config" / "agent-bridge" / "gemini-profiles" / f"acc{number}"

def ensure_gemini_parent(base: Path) -> None:
    cur = base
    for idx, seg in enumerate((".config", "agent-bridge", "gemini-profiles")):
        cur = cur / seg
        if os.path.lexists(cur) and winfs.is_reparse_point(cur):
            raise ValueError("Reparse point refused in profile ancestor")
        cur.mkdir(mode=0o700, exist_ok=True) if idx == 0 else winfs.ensure_private_dir(cur)
        if not is_safe_dir(cur):
            raise ValueError("Unsafe profile ancestor")

def _iter_profiles(base: Path, kind: str, include_unsafe: bool = False) -> list[tuple[int, Path]]:
    found: list[tuple[int, Path]] = []
    root = base if kind == "claude" else base / ".config" / "agent-bridge" / "gemini-profiles"
    pattern = _CLAUDE_ACC_RE if kind == "claude" else _ACC_RE
    if kind == "claude":
        first = base / ".claude"
        if os.path.lexists(first) if include_unsafe else is_safe_dir(first):
            found.append((1, first))
    elif not is_safe_dir(root):
        return found
    try:
        for entry in root.iterdir():
            if (match := pattern.fullmatch(entry.name)) and (include_unsafe or is_safe_dir(entry)):
                found.append((int(match.group(1)), entry))
    except OSError:
        return []
    return sorted(found, key=lambda item: item[0])

def discover_cli_profiles(home: str | Path | None, kind: str) -> list[dict]:
    _kind(kind)
    base = Path.home() if home is None else Path(home)
    if not is_safe_dir(base):
        return []
    return [{"id": f"{kind}{n}", "kind": kind, "number": n, "home": str(p),
             "has_auth": any(_is_marker_file(d / m) for d in ((p, p / ".gemini") if kind == "gemini" else (p,)) if is_safe_dir(d) for m in (AUTH_MARKERS if kind == "gemini" else (".credentials.json", "credentials.json", "oauth_creds.json")))}
            for n, p in _iter_profiles(base, kind)]

def reserve_next_profile(home: str | Path | None, kind: str) -> dict:
    _kind(kind)
    base = Path.home() if home is None else Path(home)
    if not is_safe_dir(base):
        raise ValueError("Unsafe or missing home directory")
    if kind == "gemini":
        ensure_gemini_parent(base)
    num = max((n for n, _ in _iter_profiles(base, kind, include_unsafe=True)), default=0) + 1
    while True:
        target = profile_home(base, kind, num)
        try:
            if os.path.lexists(target):
                raise FileExistsError
            target.mkdir(mode=0o700, exist_ok=False)
        except FileExistsError:
            num += 1
            continue
        winfs.ensure_private_dir(target)
        if not is_safe_dir(target):
            raise ValueError("Unsafe reserved profile directory")
        return {"id": f"{kind}{num}", "kind": kind, "number": num, "account": f"acc{num}", "home": str(target), "has_auth": False}

def _abs_paths(values) -> list[Path]:
    paths = [Path(text) for raw in values if raw and (text := str(raw).strip().strip('"'))]
    return list(dict.fromkeys(p for p in paths if p.is_absolute()))

def _resolve_exe(path: Path) -> str | None:
    try:
        res = path.resolve(strict=True) if path.is_absolute() else None
        sfx = res.suffix.casefold() if res and res.is_file() else None
        ok = sfx == ".exe" if os.name == "nt" else (sfx is not None and sfx not in _JS_SUFFIXES | _SHELL_SUFFIXES and os.access(res, os.X_OK))
        return str(res) if sfx is not None and ok else None
    except (OSError, RuntimeError, ValueError):
        return None

def _resolve_js(path: Path) -> str | None:
    try:
        res = path.resolve(strict=True) if path.is_absolute() else None
        return str(res) if res and res.is_file() and res.suffix.casefold() in _JS_SUFFIXES else None
    except (OSError, RuntimeError, ValueError):
        return None

def _find_node(environ: dict, directory: Path | None = None) -> str | None:
    name = "node.exe" if os.name == "nt" else "node"
    raw_path = environ.get("PATH") or environ.get("Path") or ""
    dirs = ([directory] if directory is not None else []) + _abs_paths(raw_path.split(os.pathsep))
    dirs.extend(root / "nodejs" for root in _abs_paths(environ.get(k) for k in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)")))
    dirs.extend(p for local in _abs_paths((environ.get("LOCALAPPDATA"),)) for p in (local / "Programs" / "nodejs", local / "nodejs"))
    return next((exe for d in dict.fromkeys(dirs) if (exe := _resolve_exe(d / name))), None)

def _npm_entry_command(pkg_dir: Path, kind: str, fallback_rel: tuple[str, ...], bin_dir: Path, environ: dict) -> list[str] | None:
    try:
        pkg_root = pkg_dir.resolve(strict=True)
        if not pkg_root.is_dir():
            return None
    except (OSError, RuntimeError, ValueError):
        return None
    rels: list[str] = []
    pkg_json = pkg_root / "package.json"
    try:
        if pkg_json.is_file() and not winfs.is_reparse_point(pkg_json) and pkg_json.stat().st_size <= 262144:
            data = json.loads(pkg_json.read_text(encoding="utf-8"))
            bv = data.get("bin") if isinstance(data, dict) else None
            rel = bv if isinstance(bv, str) else (bv.get(kind) if isinstance(bv, dict) else None)
            if (isinstance(rel, str) and rel and "\x00" not in rel and not rel.startswith(("/", "\\"))
                    and not Path(rel).is_absolute() and not Path(rel).drive and ".." not in re.split(r"[/\\]", rel)):
                rels.append(rel)
    except (OSError, ValueError, UnicodeError):
        pass
    for rel in (*rels, *fallback_rel):
        entry = _resolve_js(pkg_root / rel)
        if entry and Path(entry).is_relative_to(pkg_root) and (node := _find_node(environ, bin_dir)):
            return [node, entry]
    return None

def _npm_locations(base: Path, path_dirs: list[Path], environ: dict) -> list[tuple[Path, Path]]:
    locs = [pair for p in _abs_paths((environ.get("npm_config_prefix"), environ.get("NPM_CONFIG_PREFIX")))
            for pair in ((p / "node_modules", p), (p / "lib" / "node_modules", p / "bin"))]
    locs.extend((p / "node_modules", p) for p in (*[r / "npm" for r in _abs_paths((environ.get("APPDATA"),))], base / "AppData" / "Roaming" / "npm"))
    locs.extend((p / "nodejs" / "node_modules", p / "nodejs") for p in _abs_paths(environ.get(k) for k in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)")))
    locs.extend(pair for d in path_dirs for pair in (((d / "node_modules", d), (d.parent / "lib" / "node_modules", d)) if d.name.casefold() == "bin" else ((d / "node_modules", d),)))
    if os.name != "nt":
        locs.extend((p / "lib" / "node_modules", p / "bin") for p in (base / ".npm-global", base / ".local", Path("/usr/local"), Path("/usr")))
    return list(dict.fromkeys(locs))

def find_cli_command(kind: str, home: str | Path | None = None, env: dict | None = None) -> list[str] | None:
    _kind(kind)
    environ = os.environ if env is None else env
    if override := environ.get(_BIN_OVERRIDES[kind]):
        p = Path(override)
        sfx = p.suffix.casefold()
        if sfx in _SHELL_SUFFIXES:
            return None
        if sfx in _JS_SUFFIXES:
            return [node, entry] if (entry := _resolve_js(p)) and (node := _find_node(environ, p.parent)) else None
        return [exe] if (exe := _resolve_exe(p)) else None
    base = Path.home() if home is None else Path(home)
    path_dirs = _abs_paths((environ.get("PATH") or environ.get("Path") or "").split(os.pathsep))
    exe_dirs = [*path_dirs, *[p / "npm" for p in _abs_paths((environ.get("APPDATA"),))],
                base / "AppData" / "Roaming" / "npm", base / ".local" / "bin", base / ".npm-global" / "bin"]
    if os.name == "nt":
        exe_dirs.extend([*(p / "Programs" / kind for p in _abs_paths((environ.get("LOCALAPPDATA"),))), base / "AppData" / "Local" / "Programs" / kind])
    exe_name = f"{kind}.exe" if os.name == "nt" else kind
    if exe := next((e for d in dict.fromkeys(exe_dirs) if (e := _resolve_exe(d / exe_name))), None):
        return [exe]
    pkg_name, fallback_rel = _NPM_PACKAGES[kind]
    return next((c for nm, b in _npm_locations(base, path_dirs, environ)
                 if (c := _npm_entry_command(nm / Path(*pkg_name.split("/")), kind, fallback_rel, b, environ))), None)

def find_cli_binary(kind: str, home: str | Path | None = None, env: dict | None = None) -> str | None:
    cmd = find_cli_command(kind, home=home, env=env)
    return cmd[-1] if cmd else None

def _is_json_quota_error(out: str) -> bool:
    try:
        obj = json.loads(out) if out.startswith("{") and len(out) <= 65536 else None
    except (ValueError, RecursionError):
        return False
    if not isinstance(obj, dict) or obj.get("is_error") is False or not (obj.get("is_error") is True or bool(obj.get("error"))):
        return False
    turns = obj.get("num_turns")
    if (isinstance(turns, (int, float)) and not isinstance(turns, bool) and turns > 0) or obj.get("tool_uses"):
        return False
    parts = [v if isinstance(v, str) else json.dumps(v, ensure_ascii=True)
             for k in ("error", "result", "message") if (v := obj.get(k)) is not None]
    return bool(parts and _QUOTA_RE.search("\n".join(parts)))

def classify_quota_failure(rc: int | None, stdout_text: str, stderr_text: str) -> tuple[bool, bool]:
    if rc in NON_QUOTA_RCS:
        return False, False
    out = (stdout_text or "").strip()
    err = (stderr_text or "").strip()
    if not out:
        return (True, True) if _QUOTA_RE.search(err) else (False, False)
    return (True, True) if _is_json_quota_error(out) else ((True, False) if _QUOTA_RE.search(err) else (False, False))

def read_cooldown(r, key: str) -> int:
    if not isinstance(key, str) or not _COOLDOWN_KEY_RE.fullmatch(key):
        return 0
    try:
        raw = winfs.read_bytes_safe(r.state / "cooldowns" / f"{key}.until", max_bytes=64).decode("ascii").strip()
        return max(0, int(raw) - int(time.time())) if re.fullmatch(r"[1-9][0-9]{0,11}", raw) else 0
    except (OSError, UnicodeError):
        return 0

def write_cooldown(r, key: str, seconds: int) -> None:
    if not isinstance(key, str) or not _COOLDOWN_KEY_RE.fullmatch(key):
        raise ValueError("Invalid cooldown key")
    cooldowns = r.state / "cooldowns"
    if not is_safe_path(cooldowns):
        raise ValueError("Unsafe cooldown directory")
    r.base.parent.mkdir(parents=True, exist_ok=True)
    for folder in (r.base, r.state, cooldowns):
        winfs.ensure_private_dir(folder)
    winfs.atomic_write_bytes(cooldowns / f"{key}.until", f"{int(time.time()) + max(0, int(seconds))}\n".encode("ascii"))

def reset_cooldown(folder: Path, kind: str, target: str = "") -> None:
    _kind(kind)
    key = ""
    if target:
        m = re.fullmatch(rf"(?:{kind}-acc|{kind}|acc)([1-9][0-9]*)", target) if isinstance(target, str) else None
        if not m:
            raise ValueError("Invalid cooldown target")
        key = f"{kind}-acc{m.group(1)}"
    target_dir = Path(folder)
    if not is_safe_path(target_dir) or (os.path.lexists(target_dir) and not is_safe_dir(target_dir)):
        raise ValueError("Unsafe cooldown directory")
    if not os.path.lexists(target_dir):
        return
    for item in ([target_dir / f"{key}.until"] if key else list(target_dir.glob(f"{kind}-acc*.until"))):
        if not winfs.is_reparse_point(item) and item.is_file():
            item.unlink(missing_ok=True)

def capability_entries(home: str | Path | None, kind: str, cooldown_fn=None, env: dict | None = None) -> list[dict]:
    _kind(kind)
    binary = find_cli_binary(kind, home=home, env=env)
    rows: list[dict] = []
    for prof in discover_cli_profiles(home, kind):
        raw_cd = cooldown_fn(prof["id"]) if callable(cooldown_fn) else 0
        rem = (int(raw_cd) if raw_cd > 0 else 0) if isinstance(raw_cd, (int, float)) and not isinstance(raw_cd, bool) else int(bool(raw_cd))
        status = "UNAVAILABLE" if (not binary or not prof["has_auth"]) else ("COOLDOWN" if rem > 0 else "READY")
        rows.append({"id": prof["id"], "pool": kind, "engine": kind, "account": f"acc{prof['number']}", "home": prof["home"],
                     "has_auth": prof["has_auth"], "status": status, "cooldown_remaining_seconds": rem, "caps": dict(NATIVE_CAPS)})
    return rows
