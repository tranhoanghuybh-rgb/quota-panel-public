#!/usr/bin/env python3
"""Multi-account profile isolation and discovery for Claude Code & Gemini CLIs."""
from __future__ import annotations

from contextlib import suppress
from pathlib import Path
import argparse, json, os, re, secrets, shutil, signal, stat, subprocess, sys, tempfile, time
sys.dont_write_bytecode = True
sys.path[:0] = [d] if (d := str(Path(__file__).resolve().parent)) not in sys.path else []
import bridge_platform as bplat

VALID_KINDS = ("claude", "gemini")
AUTH_MARKERS = (".credentials.json", "credentials.json", "settings.json", "oauth_creds.json")
NATIVE_CAPS = {"file_read": True, "file_edit": True, "shell": True, "view_image": False, "gen_image": False, "chat_only": False}
NON_QUOTA_RCS = frozenset({None, 0, 78, 124, 125, 126, 127, 130, 137, 143})
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_CARD_RE = re.compile(r"^(claude|gemini)([1-9][0-9]*)$")
_ACC_RE = re.compile(r"^acc([1-9][0-9]*)$")
_CLAUDE_ACC_RE = re.compile(r"^\.claude-acc([2-9]|[1-9][0-9]+)$")
_COOLDOWN_KEY_RE = re.compile(r"^(claude|gemini)-acc[1-9][0-9]*$")
_SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{0,62}$")
_BIN_OVERRIDES = {"claude": "CLAUDE_BIN_OVERRIDE", "gemini": "GEMINI_BIN_OVERRIDE"}
_VALUE_OPTS = frozenset({"--resume", "--timeout", "--thinking", "--role", "--model", "--sandbox", "--max-tool-tokens", "-i", "--image"})
_QUOTA_RE = re.compile(
    r"(?:(?:http(?:/[0-9.]+)?|status(?:[_ ]code)?|error(?:[_ ]code)?|code)\"?\s*[:=]?\s*429\b|\b529\s+overloaded\b"
    r"|\b429\s+(?:too many requests|rate[_ -]?limit(?:ed|[_ -]?exceeded)?|resource_exhausted|quota\s+(?:exceeded|exhausted|limit)|overloaded)\b"
    r"|\b(?:rate_limit_error|rate_limit_exceeded|rate_limit_reached|overloaded_error|insufficient_quota|quota_exhausted|usage_limit_reached|resource_exhausted)\b"
    r"|\b(?:too many requests|quota exceeded|quota exhausted|rate limit(?:ed| exceeded| reached)|usage limit(?: has been)? reached|you(?:'ve| have) hit your usage limit|credit balance is too low)\b)", re.I)

def _kind(kind: str) -> str:
    if kind not in VALID_KINDS:
        raise ValueError(f"Unsupported CLI kind: {kind!r}")
    return kind
def _is_safe_dir(path: Path) -> bool:
    with suppress(OSError):
        return not path.is_symlink() and path.is_dir() and bplat.check_no_symlinks(path)
    return False
def _is_marker(path: Path) -> bool:
    with suppress(OSError):
        return not path.is_symlink() and path.is_file() and path.stat().st_size > 0
    return False
def parse_native_cli_id(card_id: object) -> tuple[str, int] | None:
    m = _CARD_RE.fullmatch(card_id) if isinstance(card_id, str) else None
    return (m.group(1), int(m.group(2))) if m else None
def default_cooldown_dir(home: str | Path | None = None) -> Path:
    xdg = os.environ.get("XDG_STATE_HOME", "")
    base = Path(xdg) if xdg.startswith("/") and "\x00" not in xdg else (Path.home() if home is None else Path(home)) / ".local/state"
    return base / "agent-bridge/cooldowns"
def profile_home(home: str | Path | None, kind: str, number: int) -> Path:
    if isinstance(number, bool) or not isinstance(number, int) or number < 1:
        raise ValueError("Profile number must be a positive integer")
    base = Path.home() if home is None else Path(home)
    return (base / ".claude" if number == 1 else base / f".claude-acc{number}") if _kind(kind) == "claude" else base / ".config/agent-bridge/gemini-profiles" / f"acc{number}"
def _iter_profiles(base: Path, kind: str, include_unsafe: bool = False) -> list[tuple[int, Path]]:
    root = base if kind == "claude" else base / ".config/agent-bridge/gemini-profiles"
    pat = _CLAUDE_ACC_RE if kind == "claude" else _ACC_RE
    first = base / ".claude"
    found = [(1, first)] if kind == "claude" and (os.path.lexists(first) if include_unsafe else _is_safe_dir(first)) else []
    if kind == "gemini" and not _is_safe_dir(root):
        return found
    with suppress(OSError):
        found.extend((int(m.group(1)), e) for e in root.iterdir() if (m := pat.fullmatch(e.name)) and (include_unsafe or _is_safe_dir(e)))
    return sorted(found, key=lambda item: item[0])
def discover_cli_profiles(home: str | Path | None, kind: str) -> list[dict]:
    base = Path.home() if home is None else Path(home)
    return [] if (_kind(kind) and not _is_safe_dir(base)) else [
        {"id": f"{kind}{n}", "kind": kind, "number": n, "home": str(p),
         "has_auth": any(_is_marker(d / m) for d in ((p, p / ".gemini") if kind == "gemini" else (p,)) if _is_safe_dir(d) for m in (AUTH_MARKERS if kind == "gemini" else (".credentials.json", "credentials.json", "oauth_creds.json")))}
        for n, p in _iter_profiles(base, kind)]
def _ensure_dir_fd(folder: Path, private_tail: int = 1) -> int:
    if not bplat.check_no_symlinks(folder) or not (parts := Path(os.path.realpath(folder)).parts[1:]):
        raise ValueError("Symlink or unsafe directory refused")
    fd = os.open("/", _DIR_FLAGS)
    try:
        for idx, seg in enumerate(parts):
            created = False
            try:
                child = os.open(seg, _DIR_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                with suppress(FileExistsError):
                    os.mkdir(seg, 0o700, dir_fd=fd)
                    created = True
                child = os.open(seg, _DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            if created or idx >= len(parts) - private_tail:
                if os.fstat(fd).st_uid != os.getuid():
                    raise ValueError("Unsafe directory ownership")
                os.fchmod(fd, 0o700)
        return fd
    except BaseException:
        os.close(fd)
        raise
def prepare_profile(home: str | Path | None, kind: str, number: int) -> Path:
    if not _is_safe_dir(base := Path.home() if home is None else Path(home)):
        raise ValueError("Unsafe or missing home directory")
    os.close(_ensure_dir_fd(target := profile_home(base, kind, number), private_tail=3 if kind == "gemini" else 1))
    return target
def reserve_next_profile(home: str | Path | None, kind: str) -> dict:
    base = Path.home() if home is None else Path(home)
    if not (_kind(kind) and _is_safe_dir(base)):
        raise ValueError("Unsafe or missing home directory")
    if kind == "gemini":
        os.close(_ensure_dir_fd(base / ".config/agent-bridge/gemini-profiles", private_tail=2))
    num = max((n for n, _ in _iter_profiles(base, kind, include_unsafe=True)), default=0) + 1
    while True:
        target = profile_home(base, kind, num)
        try:
            target.mkdir(mode=0o700, exist_ok=False)
        except FileExistsError:
            num += 1
            continue
        os.chmod(target, 0o700)
        if not bplat.check_no_symlinks(target):
            raise ValueError("Symlink detected in reserved profile path")
        return {"id": f"{kind}{num}", "kind": kind, "number": num, "account": f"acc{num}", "home": str(target), "has_auth": False}
def find_cli_binary(kind: str, home: str | Path | None = None, env: dict | None = None) -> str | None:
    environ = os.environ if env is None else env
    base = Path.home() if home is None else Path(home)
    if (ov := environ.get(_BIN_OVERRIDES[_kind(kind)])) and os.path.isfile(ov) and os.access(ov, os.X_OK):
        return str(ov)
    src = bplat.augmented_path(home=base) if env is None else str(env.get("PATH", ""))
    raw = [p for p in src.split(os.pathsep) if p] + [str(base / ".local/bin"), str(base / ".npm-global/bin")]
    found = shutil.which(kind, path=os.pathsep.join(dict.fromkeys(raw)))
    return found if (found and os.path.isfile(found) and os.access(found, os.X_OK)) else None
def read_cooldown(cooldown_dir: str | Path, key: str) -> int:
    if not isinstance(key, str) or not _COOLDOWN_KEY_RE.fullmatch(key) or not _is_safe_dir(Path(cooldown_dir)):
        return 0
    path = Path(cooldown_dir) / f"{key}.until"
    with suppress(OSError):
        raw = path.read_text(encoding="utf-8").strip() if (_is_marker(path) and bplat.check_no_symlinks(path)) else ""
        return max(0, int(raw) - int(time.time())) if re.fullmatch(r"[1-9][0-9]{0,11}", raw) else 0
    return 0
def write_cooldown(cooldown_dir: str | Path, key: str, seconds: int) -> None:
    if not isinstance(key, str) or not _COOLDOWN_KEY_RE.fullmatch(key):
        raise ValueError("Invalid cooldown key")
    tmp = f".{key}.{secrets.token_hex(12)}.tmp"
    dest = f"{key}.until"
    dir_fd = _ensure_dir_fd(Path(cooldown_dir), private_tail=1)
    try:
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd), "wb", buffering=0) as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(f"{int(time.time()) + max(0, int(seconds))}\n".encode("ascii"))
            os.fsync(stream.fileno())
        with suppress(FileNotFoundError):
            if not stat.S_ISREG(os.stat(dest, dir_fd=dir_fd, follow_symlinks=False).st_mode):
                raise ValueError("Refusing non-regular cooldown target")
        os.replace(tmp, dest, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        os.fsync(dir_fd)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(tmp, dir_fd=dir_fd)
        os.close(dir_fd)
def _reset_spec(kind: str, target: str) -> tuple[list[str] | None, re.Pattern[str] | None]:
    if kind in (*VALID_KINDS, "codex"):
        if not target:
            return None, re.compile(rf"^{re.escape(kind)}-acc[1-9][0-9]*\.until$")
        if m := re.fullmatch(rf"(?:{re.escape(kind)}-acc|{re.escape(kind)}|acc)([1-9][0-9]*)", target):
            return [f"{kind}-acc{m.group(1)}.until"], None
    elif kind == "cline" and target in ("", "cline"):
        return ["cline.until"], None
    elif kind == "all" and not target:
        return None, re.compile(r"^[^/]+\.until$")
    elif not target and isinstance(kind, str) and _SLUG_RE.fullmatch(kind):
        return [f"api-{kind}.until"], None
    raise ValueError("Invalid cooldown target")
def reset_cooldown(cooldown_dir: str | Path, kind: str, target: str = "") -> None:
    exact, pat = _reset_spec(kind, target)
    if not bplat.check_no_symlinks(folder := Path(cooldown_dir)):
        raise ValueError("Unsafe cooldown directory")
    if not os.path.lexists(folder):
        return
    dir_fd = os.open(folder, _DIR_FLAGS)
    try:
        if os.fstat(dir_fd).st_uid != os.getuid():
            raise ValueError("Unsafe cooldown directory ownership")
        names = exact if exact is not None else [n for n in os.listdir(dir_fd) if pat and pat.fullmatch(n)]
        targets: list[str] = []
        for name in names:
            with suppress(FileNotFoundError):
                if not stat.S_ISREG(os.stat(name, dir_fd=dir_fd, follow_symlinks=False).st_mode):
                    raise ValueError("Refusing non-regular cooldown file")
                targets.append(name)
        for name in targets:
            with suppress(FileNotFoundError):
                os.unlink(name, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
def _json_quota_error(text: str) -> bool:
    if not text.startswith("{") or len(text) > 65536:
        return False
    with suppress(ValueError, RecursionError):
        obj = json.loads(text)
        turns = obj.get("num_turns") if isinstance(obj, dict) else None
        if (not isinstance(obj, dict) or obj.get("is_error") is False or not (obj.get("is_error") is True or bool(obj.get("error")))
                or (isinstance(turns, (int, float)) and not isinstance(turns, bool) and turns > 0) or obj.get("tool_uses")):
            return False
        parts = [v if isinstance(v, str) else json.dumps(v, ensure_ascii=True)
                 for k in ("error", "result", "message") if isinstance(v := obj.get(k), (str, dict))]
        return bool(parts and _QUOTA_RE.search("\n".join(parts)))
    return False
def classify_quota_failure(rc: int | None, stdout_text: str, stderr_text: str) -> tuple[bool, bool]:
    if rc in NON_QUOTA_RCS or (isinstance(rc, int) and rc < 0):
        return (False, False)
    out = (stdout_text or "").strip()
    err = (stderr_text or "").strip()
    return ((True, True) if (out or _QUOTA_RE.search(err)) else (False, False)) if (not out or _json_quota_error(out)) else ((True, False) if _QUOTA_RE.search(err) else (False, False))
def capability_entries(home: str | Path | None, kind: str, cooldown_fn=None, env: dict | None = None) -> list[dict]:
    binary = find_cli_binary(_kind(kind), home=home, env=env)
    return [{"id": p["id"], "pool": kind, "engine": kind, "account": f"acc{p['number']}", "home": p["home"], "has_auth": p["has_auth"],
             "status": "UNAVAILABLE" if (not binary or not p["has_auth"]) else ("COOLDOWN" if rem > 0 else "READY"),
             "cooldown_remaining_seconds": rem, "caps": dict(NATIVE_CAPS)}
            for p in discover_cli_profiles(home, kind) for raw in (cooldown_fn(p["id"]) if callable(cooldown_fn) else 0,)
            for rem in ((int(raw) if raw > 0 else 0) if isinstance(raw, (int, float)) and not isinstance(raw, bool) else int(bool(raw)),)]
def wait_child(child: subprocess.Popen) -> tuple[int, int | None]:
    interrupted: int | None = None
    def forward(sig: int, _f: object) -> None:
        nonlocal interrupted
        interrupted = sig
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(child.pid, sig)
    handlers = {s: signal.signal(s, forward) for s in (signal.SIGINT, signal.SIGTERM)}
    try:
        return child.wait(), interrupted
    finally:
        for s, h in handlers.items():
            signal.signal(s, h)
def run_native_bridge(bridge_path: str | Path, card_id: str, cwd: str | Path, prompt_path: str | Path,
                      x_args: list[str], remaining: float | None, cooldown_dir: str | Path | None = None) -> tuple[int, dict, bytes, bytes]:
    if (parsed := parse_native_cli_id(card_id)) is None:
        raise ValueError(f"Invalid native card ID: {card_id!r}")
    kind, num = parsed
    acc = f"acc{num}"
    flags: list[str] = []
    plan = False
    it = iter(x_args)
    for arg in it:
        val = next(it, "") if arg in _VALUE_OPTS else ""
        plan = plan or arg == "--plan" or (arg == "--sandbox" and val == "read-only")
        flags.extend(["--role", val] if arg == "--role" and val else ([arg] if arg in ("--raw", "--json") else []))
    flags += (["--plan"] if plan else []) + ["--timeout", "0" if remaining is None else f"{max(remaining, 0.000001):.6f}"]
    if not (os.path.isfile(bridge_path) and os.access(bridge_path, os.X_OK)):
        return 75, dict(engine=kind, pool=kind, account=acc, rc=75, reason="UNAVAILABLE", effects="none", safe_retry=True), b"", b""
    cmd = [str(bridge_path), "--account", acc, "--cwd", str(cwd), "--file", str(prompt_path), *flags]
    with tempfile.TemporaryFile() as out_f, tempfile.TemporaryFile() as err_f:
        rc, interrupted = wait_child(subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=out_f, stderr=err_f, start_new_session=True))
        out_f.seek(0)
        err_f.seek(0)
        out_b = out_f.read()
        err_b = err_f.read()
    rc = 128 + interrupted if interrupted is not None else (128 - rc if rc < 0 else rc)
    safe_q = interrupted is None and rc == 75 and (not (ot := out_b.decode("utf-8", "replace").strip()) or _json_quota_error(ot))
    reason = "CANCELLED" if interrupted is not None else ("OK" if rc == 0 else "TIMEOUT" if rc == 124 else "QUOTA" if rc == 75 else "ERROR")
    return rc, dict(engine=kind, pool=kind, account=acc, rc=rc, reason=reason, effects="none" if safe_q else "unknown", safe_retry=safe_q), out_b, err_b
def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    for spec in ("cmd", "kind", "--home", "--cooldown-dir"):
        p.add_argument(spec)
    p.add_argument("rest", nargs="*")
    p.add_argument("--json", action="store_true", dest="as_json")
    try:
        ns = p.parse_args(argv)
        if ns.cmd == "reset-cooldown" and len(ns.rest) <= 1:
            return reset_cooldown(ns.cooldown_dir or default_cooldown_dir(ns.home), ns.kind, ns.rest[0] if ns.rest else "") or 0
        kind = _kind(ns.kind)
        cd_fn = (lambda cid: read_cooldown(ns.cooldown_dir, f"{kind}-acc{cid[len(kind):]}")) if ns.cooldown_dir else None
        if ns.cmd == "list" and not ns.rest:
            items = discover_cli_profiles(ns.home, kind)
            print(json.dumps(items, ensure_ascii=True) if ns.as_json else "\n".join(f"acc{i['number']}" for i in items))
        elif ns.cmd in ("home", "prepare") and len(ns.rest) == 1 and (m := _ACC_RE.fullmatch(ns.rest[0])):
            print((profile_home if ns.cmd == "home" else prepare_profile)(ns.home, kind, int(m.group(1))))
        elif ns.cmd == "reserve" and not ns.rest:
            res = reserve_next_profile(ns.home, kind)
            print(json.dumps(res, ensure_ascii=True) if ns.as_json else res["account"])
        elif ns.cmd == "find" and not ns.rest:
            return 1 if not (found := find_cli_binary(kind, home=ns.home)) else (print(found) or 0)
        elif ns.cmd == "ready" and not ns.rest:
            print("\n".join(r["account"] for r in capability_entries(ns.home, kind, cooldown_fn=cd_fn) if r["status"] == "READY"))
        elif ns.cmd == "cooldown" and ns.cooldown_dir and len(ns.rest) in (1, 2) and _ACC_RE.fullmatch(ns.rest[0]):
            print(read_cooldown(ns.cooldown_dir, f"{kind}-{ns.rest[0]}")) if len(ns.rest) == 1 else write_cooldown(ns.cooldown_dir, f"{kind}-{ns.rest[0]}", int(ns.rest[1]))
        elif ns.cmd == "classify-quota" and len(ns.rest) == 3:
            res = classify_quota_failure(int(ns.rest[0]), *(Path(f).read_text("utf-8", "replace") if Path(f).is_file() else "" for f in ns.rest[1:]))
            print("safe" if res == (True, True) else ("unsafe" if res[0] else "none"))
        elif ns.cmd == "status" and not ns.rest:
            rows = capability_entries(ns.home, kind, cooldown_fn=cd_fn)
            binary = find_cli_binary(kind, home=ns.home)
            print(json.dumps({"engine": kind, "binary": binary, "entries": rows}, ensure_ascii=True) if ns.as_json else "\n".join(
                [f"{kind.capitalize()} binary: {binary or 'UNAVAILABLE'}"] + [f"  - {r['id']} [{r['home']}] => {'LOGGED_IN' if r['has_auth'] else 'NOT_LOGGED_IN'} | {r['status']}" for r in rows]))
        else:
            return 2
        return 0
    except SystemExit:
        return 2
    except (OSError, ValueError) as exc:
        print(f"[native-profiles] {exc}", file=sys.stderr)
        return 1
if __name__ == "__main__":
    raise SystemExit(main())
