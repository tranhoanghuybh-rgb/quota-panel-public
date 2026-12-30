#!/usr/bin/env python3
"""Cross-OS POSIX/macOS platform primitives for bridge CLIs and installers."""
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path
import errno, hashlib, os, platform, re
import shutil, signal, subprocess, sys, time

sys.dont_write_bytecode = True
_BOOT_ID = None
_DURATION_RE = re.compile(r"(\d+(?:\.\d*)?|\.\d+)([smhd]?)")
_UNITS = {"": 1.0, "s": 1.0, "m": 60.0, "h": 3600.0, "d": 86400.0}
_EXT_DIRS = (".antigravity", ".antigravity-ide", ".vscode", ".vscode-oss")
_DARWIN_SIP = {"/var": "/private/var", "/tmp": "/private/tmp", "/etc": "/private/etc"}
_NVM_VER_RE = re.compile(r"^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([^+]+))?(?:\+.*)?$", re.IGNORECASE)
_ARCH_MAP = {
    (True, True): ("darwin-arm64", "darwin-aarch64", "macos-aarch64"), (True, False): ("darwin-x64", "macos-x86_64"),
    (False, True): ("linux-arm64", "linux-aarch64"), (False, False): ("linux-x86_64",),
}
_NODE_MGR_DIRS = (".volta/bin", ".fnm/current/bin", ".fnm/aliases/default/bin",
                  ".local/share/fnm/aliases/default/bin", "Library/Application Support/fnm/aliases/default/bin")

class _ForwardedSignal(BaseException):
    pass

def _raise_sig(sig, _frame):
    raise _ForwardedSignal(sig)

def _is_exec(path):
    return bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)

def _killpg(pgid, sig):
    with suppress(ProcessLookupError, PermissionError):
        os.killpg(pgid, sig)

def boot_id():
    global _BOOT_ID
    if _BOOT_ID is None:
        with suppress(OSError):
            _BOOT_ID = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip() or None
        if _BOOT_ID is None:
            sysctl = shutil.which("sysctl") or next((p for p in ("/usr/sbin/sysctl", "/sbin/sysctl") if _is_exec(p)), None)
            for key in ("kern.bootsessionuuid", "kern.boottime") if sysctl else ():
                with suppress(OSError, subprocess.SubprocessError):
                    _BOOT_ID = subprocess.check_output([sysctl, "-n", key], text=True, stderr=subprocess.DEVNULL).strip() or None
                if _BOOT_ID is not None:
                    break
        _BOOT_ID = _BOOT_ID or "unknown"
    return _BOOT_ID

def proc_identity(pid):
    try:
        num = -1 if isinstance(pid, bool) else int(pid)
    except (TypeError, ValueError):
        return None
    if num <= 0:
        return None
    if Path("/proc").is_dir():
        with suppress(OSError, IndexError):
            fields = Path(f"/proc/{num}/stat").read_text(encoding="utf-8").rsplit(")", 1)[1].split()
            return None if len(fields) <= 19 or fields[0] in ("Z", "X") else (boot_id(), num, fields[19])
        return None
    with suppress(OSError, subprocess.SubprocessError):
        out = subprocess.check_output(["ps", "-o", "state=", "-o", "lstart=", "-p", str(num)], text=True,
                                      stderr=subprocess.DEVNULL, env=dict(os.environ, LC_ALL="C", TZ="UTC")).strip()
        parts = out.split(None, 1)
        return None if len(parts) < 2 or parts[0][:1] in ("Z", "X") else (boot_id(), num, parts[1].strip())
    return None

def has_posix_acl_xattr(path):
    if not hasattr(os, "getxattr"):
        return False
    try:
        return bool(os.getxattr(path, "system.posix_acl_access", **({} if isinstance(path, int) else {"follow_symlinks": False})))
    except OSError as exc:
        return exc.errno in (errno.EACCES, errno.EPERM)

def _is_gnu_timeout(binary):
    with suppress(OSError, subprocess.SubprocessError):
        return b"GNU" in subprocess.check_output([binary, "--version"], stderr=subprocess.DEVNULL, timeout=2)
    return False

def timeout_prefix(timeout_s):
    for candidate in ("timeout", "gtimeout"):
        found = shutil.which(candidate)
        if found and _is_gnu_timeout(found):
            return [found, "--foreground", "--signal=TERM", "--kill-after=5", str(timeout_s)]
    return [sys.executable, "-B", str(Path(__file__).resolve()), "run-timeout", str(timeout_s), "--"]

def _terminate_pg(proc, sig, grace=5.0):
    pgid, deadline = proc.pid, time.monotonic() + grace
    _killpg(pgid, sig)
    try:
        proc.wait(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        _killpg(pgid, signal.SIGKILL)
        proc.wait()
    killed = False
    while True:
        try:
            os.killpg(pgid, 0)
        except (ProcessLookupError, PermissionError):
            return
        if time.monotonic() >= deadline:
            if killed:
                return
            _killpg(pgid, signal.SIGKILL)
            killed, deadline = True, time.monotonic() + 0.5
        time.sleep(min(0.02, max(0.0, deadline - time.monotonic())))

def run_timeout(timeout_s, cmd):
    if not cmd:
        return 125
    match = _DURATION_RE.fullmatch(str(timeout_s).strip())
    if not match:
        raise ValueError("invalid timeout duration")
    seconds = float(match[1]) * _UNITS[match[2]]
    proc = None
    prev = {s: signal.signal(s, _raise_sig) for s in (signal.SIGINT, signal.SIGTERM)}
    try:
        try:
            proc = subprocess.Popen(cmd, start_new_session=True)
        except OSError as exc:
            return 127 if isinstance(exc, FileNotFoundError) else 126
        rc = proc.wait(timeout=None if seconds == 0 else seconds)
        return 128 - rc if rc < 0 else rc
    except (subprocess.TimeoutExpired, _ForwardedSignal) as exc:
        for s in prev:
            signal.signal(s, signal.SIG_IGN)
        fwd = isinstance(exc, _ForwardedSignal)
        sig = exc.args[0] if fwd else signal.SIGTERM
        if proc is not None:
            _terminate_pg(proc, sig)
        return (128 + sig) if fwd else 124
    finally:
        for s, handler in prev.items():
            signal.signal(s, handler)

def _tok_key(text):
    return [(0, int(t)) if t.isdigit() else (1, t) for t in re.findall(r"\d+|[^\d.]+", text)]

def _nvm_ver_key(bin_dir):
    name = bin_dir.parent.name
    match = _NVM_VER_RE.fullmatch(name)
    if not match:
        return (0, (0, 0, 0), 0, [], name)
    nums = tuple(int(p) if p else 0 for p in match.groups()[:3])
    pre = match.group(4)
    return (1, nums, int(pre is None), _tok_key(pre or ""), name)

def _latest_nvm_bin(base):
    with suppress(OSError):
        bins = [p for p in (base / ".nvm/versions/node").glob("*/bin") if p.is_dir()]
        return [str(max(bins, key=_nvm_ver_key))] if bins else []
    return []

def _aug_path(home=None, local_first=False):
    base = Path.home() if home is None else Path(home)
    local = [str(base / ".local/bin")]
    cur = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    extras = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin",
              *(str(base / rel) for rel in _NODE_MGR_DIRS), *_latest_nvm_bin(base)]
    std = [p for p in os.defpath.split(os.pathsep) if p]
    return os.pathsep.join(dict.fromkeys((local + cur if local_first else cur + local) + extras + std))
augmented_path = _aug_path

def _ver_key(path):
    return (_tok_key(path.parents[2].name.removeprefix("openai.chatgpt-")), str(path))

def find_codex_cli(home=None):
    if _is_exec(override := os.environ.get("CODEX_BIN_OVERRIDE")):
        return override
    if _is_exec(found := shutil.which("codex", path=_aug_path(home, local_first=False))):
        return found
    base = Path.home() if home is None else Path(home)
    arches = _ARCH_MAP[(sys.platform == "darwin", platform.machine().lower() in ("arm64", "aarch64"))]
    cands = [p for ed in _EXT_DIRS for a in arches
             for p in (base / ed / "extensions").glob(f"openai.chatgpt-*/bin/{a}/codex") if _is_exec(p)]
    return str(max(cands, key=_ver_key)) if cands else None

def find_cline_cli(home=None):
    if _is_exec(override := os.environ.get("CLINE_BIN_OVERRIDE")):
        return override
    found = shutil.which("cline", path=_aug_path(home, local_first=True))
    return found if _is_exec(found) else None

def realpath_m(path):
    return os.path.realpath(path)

def realpath_e(path):
    try:
        return str(Path(path).resolve(strict=True))
    except RuntimeError as exc:
        raise OSError(errno.ELOOP, "Too many levels of symbolic links", os.fspath(path)) from exc

def check_no_symlinks(path):
    try:
        raw = os.fspath(path)
        if not isinstance(raw, str) or not raw or "\x00" in raw:
            return False
        parts = raw.split("/") if raw.startswith("/") else os.getcwd().split("/") + raw.split("/")
        cur = "/"
        for seg in parts:
            if not seg or seg == ".":
                continue
            elif seg == "..":
                cur = os.path.dirname(cur)
            else:
                cur = f"/{seg}" if cur == "/" else f"{cur}/{seg}"
                if os.path.islink(cur):
                    expected = _DARWIN_SIP.get(cur) if sys.platform == "darwin" else None
                    if not expected or os.readlink(cur) not in (expected.lstrip("/"), expected) or os.path.realpath(cur) != expected:
                        return False
                    cur = expected
        return not os.path.islink(cur) and os.path.realpath(cur) == cur
    except (OSError, TypeError):
        return False

def move_replace(src, dst):
    os.replace(src, dst)

def move_noreplace(src, dst):
    if not os.path.isdir(src) or os.path.islink(src):
        kw = {"follow_symlinks": False} if os.link in os.supports_follow_symlinks else {}
        os.link(src, dst, **kw)
        try:
            os.unlink(src)
        except OSError:
            with suppress(OSError):
                os.unlink(dst)
            raise
        return
    if os.path.lexists(dst):
        raise FileExistsError(dst)
    os.rename(src, dst)

def iso_now(utc=False):
    return (datetime.now(timezone.utc) if utc else datetime.now().astimezone()).isoformat(timespec="seconds")

def stamp_ns():
    sec, rem = divmod(time.time_ns(), 1_000_000_000)
    return f"{datetime.fromtimestamp(sec).strftime('%Y%m%d-%H%M%S')}-{rem:09d}"

def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()

def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    cmd, rest = (args[0], args[1:]) if args else ("", [])
    try:
        if cmd in ("realpath-m", "sha256") and len(rest) == 1:
            print((realpath_m if cmd == "realpath-m" else sha256_file)(rest[0]))
        elif cmd == "realpath-e" and (len(rest) == 1 or (len(rest) == 2 and rest[0] == "-z")):
            sys.stdout.write(realpath_e(rest[-1]) + ("\0" if len(rest) == 2 else "\n"))
        elif cmd == "check-path" and len(rest) == 1:
            return 0 if check_no_symlinks(rest[0]) else 1
        elif cmd in ("move-replace", "move-noreplace") and len(rest) == 2:
            (move_replace if cmd == "move-replace" else move_noreplace)(rest[0], rest[1])
        elif cmd == "iso-now" and (not rest or rest == ["--utc"]):
            print(iso_now(utc=bool(rest)))
        elif cmd == "stamp-ns" and not rest:
            print(stamp_ns())
        elif cmd in ("find-codex", "find-cline") and len(rest) <= 1:
            found = (find_codex_cli if cmd == "find-codex" else find_cline_cli)(rest[0] if rest else None)
            if not found:
                return 1
            print(found)
        elif cmd == "run-timeout" and len(rest) >= 3 and rest[1] == "--":
            return run_timeout(rest[0], rest[2:])
        else:
            return 2
        return 0
    except (OSError, ValueError) as exc:
        print(f"[bridge-platform] {exc}", file=sys.stderr)
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
