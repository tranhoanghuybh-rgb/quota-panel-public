"""Locate native tools. CLI resolvers return argv prefixes or None.

Executable prefixes are [absolute_exe]. JavaScript prefixes are
[absolute_node, absolute_js]. Append CLI arguments as separate list elements.
Overrides must be absolute and are tried before installed copies.
"""

import os
import platform
import re
import sys
from pathlib import Path


_EDITORS = (".vscode", ".antigravity", ".vscode-oss", ".antigravity-ide")
_WINDOWS_TRIPLES = {
    "x64": "x86_64-pc-windows-msvc",
    "arm64": "aarch64-pc-windows-msvc",
    "x86": "i686-pc-windows-msvc",
}
_JS_SUFFIXES = {".js", ".mjs", ".cjs"}


def detect_arch():
    machine = platform.machine().casefold()
    if os.name == "nt":
        machine = (os.environ.get("PROCESSOR_ARCHITEW6432") or
                   os.environ.get("PROCESSOR_ARCHITECTURE") or machine).casefold()
    if machine in {"amd64", "x86_64", "x64"}:
        return "x64"
    if machine in {"arm64", "aarch64"}:
        return "arm64"
    if machine in {"x86", "i386", "i486", "i586", "i686", "win32"}:
        return "x86"
    return "unknown"


def _file(path, *, script=False):
    if not path.is_absolute():
        return None
    try:
        resolved = path.resolve(strict=True)
        if not resolved.is_file():
            return None
        suffix = resolved.suffix.casefold()
        if script:
            return str(resolved) if suffix in _JS_SUFFIXES else None
        if os.name == "nt":
            return str(resolved) if suffix == ".exe" else None
        if suffix not in _JS_SUFFIXES | {".cmd", ".bat", ".ps1"} and os.access(resolved, os.X_OK):
            return str(resolved)
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def _absolute_paths(values):
    for value in values:
        if value:
            path = Path(value.strip('"') if os.name == "nt" else value)
            if path.is_absolute():
                yield path


def _path_dirs():
    return _absolute_paths(os.environ.get("PATH", "").split(os.pathsep))


def _program_files():
    return _absolute_paths(os.environ.get(name) for name in
                           ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"))


def _first_exe(paths):
    for path in paths:
        if executable := _file(path):
            return executable
    return None


def _exe_name(name):
    return name + ".exe" if os.name == "nt" else name


def find_python_exe():
    return _file(Path(sys.executable))


def find_node_exe():
    name = _exe_name("node")
    executable = _first_exe(directory / name for directory in _path_dirs())
    if executable:
        return executable
    candidates = [root / "nodejs" / name for root in _program_files()]
    for local in _absolute_paths((os.environ.get("LOCALAPPDATA"),)):
        candidates.extend((local / "Programs" / "nodejs" / name, local / "nodejs" / name))
    return _first_exe(candidates)


def find_git_exe():
    name = _exe_name("git")
    executable = _first_exe(directory / name for directory in _path_dirs())
    if executable:
        return executable
    roots = [root / "Git" for root in _program_files()]
    roots.extend(local / "Programs" / "Git"
                 for local in _absolute_paths((os.environ.get("LOCALAPPDATA"),)))
    return _first_exe(root / folder / name for root in roots for folder in ("cmd", "bin"))


def _version_key(path):
    return tuple(int(part) if part.isascii() and part.isdigit() else part.casefold()
                 for part in re.split(r"([0-9]+)", path.name))


def _extension_bins(home, cli, arch):
    if cli == "codex":
        patterns = ("openai.chatgpt-*",)
    else:
        patterns = ("saoudrizwan.claude-dev-*", "cline.cline-*")
    machine = {"x64": "x86_64", "arm64": "aarch64", "x86": "i686"}.get(arch, arch)
    if os.name == "nt":
        arch_dirs = (f"win32-{arch}", f"windows-{machine}", f"windows-{arch}",
                     _WINDOWS_TRIPLES[arch]) if arch in _WINDOWS_TRIPLES else ()
    else:
        arch_dirs = (f"{sys.platform}-{machine}", f"{sys.platform}-{arch}")
    name = _exe_name(cli)
    extensions = [
        extension for editor in _EDITORS for pattern in patterns
        for extension in (home / editor / "extensions").glob(pattern)
    ]
    for extension in sorted(extensions, key=_version_key, reverse=True):
        for arch_dir in dict.fromkeys(arch_dirs):
            yield extension / "bin" / arch_dir / name


def _npm_locations(home):
    prefixes = list(_absolute_paths((os.environ.get("npm_config_prefix"),
                                     os.environ.get("NPM_CONFIG_PREFIX"))))
    if os.name == "nt":
        prefixes.extend(root / "npm" for root in _absolute_paths((os.environ.get("APPDATA"),)))
        prefixes.append(home / "AppData" / "Roaming" / "npm")
        prefixes.extend(root / "nodejs" for root in _program_files())
        yield from ((prefix / "node_modules", prefix) for prefix in prefixes)
        yield from ((directory / "node_modules", directory) for directory in _path_dirs())
    else:
        prefixes.extend((home / ".npm-global", home / ".local", Path("/usr/local"), Path("/usr")))
        prefixes.extend(directory.parent for directory in _path_dirs() if directory.name == "bin")
        yield from ((prefix / "lib" / "node_modules", prefix / "bin") for prefix in prefixes)


def _js_command(script, directory=None):
    entry = _file(script, script=True)
    if entry:
        node = _file(directory / _exe_name("node")) if directory is not None else None
        node = node or find_node_exe()
        if node:
            return [node, entry]
    return None


def _find_cli(cli, override, home):
    if override is not None:
        path = Path(override)
        if path.suffix.casefold() in _JS_SUFFIXES:
            command = _js_command(path, path.parent)
            if command:
                return command
        elif executable := _file(path):
            return [executable]

    home = Path.home() if home is None else Path(home)
    if not home.is_absolute():
        raise ValueError("home must be an absolute path")
    arch = detect_arch()
    executable = _first_exe(_extension_bins(home, cli, arch))
    if executable:
        return [executable]
    name = _exe_name(cli)
    for directory in _path_dirs():
        if executable := _file(directory / name):
            return [executable]

    locations = list(dict.fromkeys(_npm_locations(home)))
    triple = _WINDOWS_TRIPLES.get(arch)
    if cli == "codex" and os.name == "nt" and triple:
        for root, _ in locations:
            package = root / "@openai" / "codex"
            for base in (root, package / "node_modules"):
                vendor = base / "@openai" / f"codex-win32-{arch}" / "vendor" / triple
                if executable := _first_exe(vendor / folder / name for folder in ("bin", "codex")):
                    return [executable]
            vendor = package / "vendor" / triple
            if executable := _first_exe(vendor / folder / name for folder in ("bin", "codex")):
                return [executable]

    if cli == "cline" and arch in {"x64", "arm64"}:
        target = "windows" if os.name == "nt" else sys.platform
        package = f"cli-{target}-{arch}"
        for root, _ in locations:
            for base in (root, root / "cline" / "node_modules"):
                if executable := _file(base / "@cline" / package / "bin" / name):
                    return [executable]

    entries = (
        (("@openai/codex", "bin/codex.js"),) if cli == "codex" else
        (("cline", "dist/cli.js"), ("cline", "bin/cline.js"),
         ("@cline/cli", "dist/cli.js"))
    )
    for root, directory in locations:
        for package, entry in entries:
            if command := _js_command(root / package / entry, directory):
                return command
    return None


def find_codex_cli(override=None, home=None):
    """Return the Codex argv prefix, or None when discovery fails."""
    return _find_cli("codex", override, home)


def find_cline_cli(override=None, home=None):
    """Return the Cline argv prefix, or None when discovery fails."""
    return _find_cli("cline", override, home)
