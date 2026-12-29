"""Cross-platform 0-token repository map generator (Windows parity with repo_map.mjs)."""

import json
import os
import re
import stat
import sys

SKIP_DIRS = frozenset({
    ".git", "node_modules", "dist", "build", "out", ".next",
    "__pycache__", ".venv", "venv", "target", ".cache", "coverage",
})
_MAX_FILE_BYTES, _NUL_SCAN_BYTES, _MAX_SYMBOLS = 512 * 1024, 4096, 20
_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
_USAGE = "Usage: repo-map [dir] [--max-depth N] [--max-files N] [--json] [-h|--help]"
_JS_EXTS = frozenset({".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"})
_JS_DECL_RE = re.compile(r"^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)")
_JS_BRACE_RE = re.compile(r"^export\s*\{([^}]+)\}")
_JS_IDENT_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")
_PY_PAT = (re.compile(r"^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)"),)
_GO_PAT = (
    re.compile(r"^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\("),
    re.compile(r"^(?:type|const|var)\s+([A-Z][A-Za-z0-9_]*)\b", re.ASCII),
)
_RS_PAT = (re.compile(r"^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)"),)
_INT_RE, _LINE_SPLIT_RE, _AS_SPLIT_RE = re.compile(r"[0-9]+"), re.compile(r"\r?\n"), re.compile(r"\s+as\s+")
_LANG_PATTERNS = {".py": _PY_PAT, ".pyw": _PY_PAT, ".pyi": _PY_PAT, ".go": _GO_PAT, ".rs": _RS_PAT}

def _is_link_or_reparse(target):
    try:
        is_entry = isinstance(target, os.DirEntry)
        if target.is_symlink() if is_entry else os.path.islink(target):
            return True
        is_junc = getattr(target, "is_junction", None) if is_entry else getattr(os.path, "isjunction", None)
        if is_junc and (is_junc() if is_entry else is_junc(target)):
            return True
        st = target.stat(follow_symlinks=False) if is_entry else os.lstat(target)
    except OSError:
        return True
    return bool(getattr(st, "st_file_attributes", 0) & _REPARSE_POINT)

def _add_symbol(seen, out, name):
    if name and name not in seen and len(out) < _MAX_SYMBOLS:
        seen.add(name)
        out.append(name)

def _extract_js_line(line, seen, out):
    if decl := _JS_DECL_RE.match(line):
        _add_symbol(seen, out, decl.group(1))
        return
    if not (braced := _JS_BRACE_RE.match(line)):
        return
    for part in braced.group(1).split(","):
        pieces = _AS_SPLIT_RE.split(part.strip())
        name = pieces[1] if len(pieces) == 2 else (pieces[0] if len(pieces) == 1 else "")
        if _JS_IDENT_RE.fullmatch(name):
            _add_symbol(seen, out, name)

def extract_symbols(content, file_path):
    _, ext = os.path.splitext(file_path)
    ext = (ext or (file_path if file_path.startswith(".") and "/" not in file_path and "\\" not in file_path else "")).lower()
    is_js, patterns = ext in _JS_EXTS, _LANG_PATTERNS.get(ext)
    if not content or (not is_js and not patterns):
        return []
    seen, out = set(), []
    for line in _LINE_SPLIT_RE.split(content):
        if len(out) >= _MAX_SYMBOLS:
            break
        if is_js:
            _extract_js_line(line, seen, out)
            continue
        for pat in patterns:
            if match := pat.match(line):
                _add_symbol(seen, out, match.group(1))
                break
    return out

def _inspect_file(full_path, rel_path):
    empty = {"path": rel_path, "lines": 0, "symbols": []}
    if _is_link_or_reparse(full_path):
        return empty
    try:
        if os.lstat(full_path).st_size > _MAX_FILE_BYTES:
            return empty
        with open(full_path, "rb") as fh:
            raw = fh.read(_MAX_FILE_BYTES + 1)
    except OSError:
        return empty
    if len(raw) > _MAX_FILE_BYTES or b"\x00" in raw[:_NUL_SCAN_BYTES]:
        return empty
    content = raw.decode("utf-8", errors="replace")
    trimmed = content[:-2] if content.endswith("\r\n") else (content[:-1] if content.endswith("\n") else content)
    lines = len(_LINE_SPLIT_RE.split(trimmed)) if content else 0
    return {"path": rel_path, "lines": lines, "symbols": extract_symbols(content, rel_path)}

def _walk_dir(directory, prefix, depth, max_depth, max_files, state):
    try:
        with os.scandir(directory) as it:
            entries = sorted(it, key=lambda e: e.name.encode("utf-16-be", "surrogatepass"))
    except OSError:
        if depth == 0:
            raise
        return
    for entry in entries:
        if state["truncated"]:
            return
        if _is_link_or_reparse(entry):
            continue
        rel = f"{prefix}/{entry.name}" if prefix else entry.name
        if entry.is_dir(follow_symlinks=False):
            if entry.name not in SKIP_DIRS and depth < max_depth:
                _walk_dir(entry.path, rel, depth + 1, max_depth, max_files, state)
        elif entry.is_file(follow_symlinks=False):
            if len(state["files"]) >= max_files:
                state["truncated"] = True
                return
            state["files"].append(_inspect_file(entry.path, rel))

def build_repo_map(target_dir=".", max_depth=4, max_files=200):
    root = os.path.abspath(target_dir)
    if not os.path.exists(root):
        raise FileNotFoundError(f"Directory not found: {root}")
    if not os.path.isdir(root):
        raise NotADirectoryError(f"Not a directory: {root}")
    state = {"files": [], "truncated": False}
    _walk_dir(root, "", 0, max_depth, max_files, state)
    files = state["files"]
    return {
        "root": root, "maxDepth": max_depth, "maxFiles": max_files, "truncated": state["truncated"],
        "fileCount": len(files), "totalLines": sum(f["lines"] for f in files), "files": files,
    }

def format_repo_map(data, as_json=False):
    if as_json:
        return json.dumps(data, ensure_ascii=False, indent=2)
    name = os.path.basename(data["root"]) or data["root"]
    trunc = f", truncated at {data['maxFiles']}" if data["truncated"] else ""
    rows = [f"# repo-map: {name} ({data['fileCount']} files, {data['totalLines']} lines{trunc})"]
    rows.extend(f"{i['path']} ({i['lines']}L){': ' + ', '.join(i['symbols']) if i['symbols'] else ''}" for i in data["files"])
    return "\n".join(rows)

def _parse_int_flag(args, idx, flag, minimum):
    arg = args[idx]
    inline = arg.startswith(f"{flag}=")
    raw = arg[len(flag) + 1:] if inline else (args[idx + 1] if idx + 1 < len(args) else None)
    if raw is None or not _INT_RE.fullmatch(raw):
        raise ValueError(f"Invalid integer for {flag}: {raw or '(missing)'}")
    value = int(raw)
    if value < minimum or value > (1 << 53) - 1:
        raise ValueError(f"{flag} must be an integer >= {minimum}")
    return value, (idx if inline else idx + 1)

def parse_args(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    opts = {"dir": ".", "max_depth": 4, "max_files": 200, "json": False, "help": False}
    has_dir, pos_only, i = False, False, 0
    while i < len(args):
        arg = args[i]
        if not pos_only and arg == "--":
            pos_only = True
        elif not pos_only and arg in ("-h", "--help"):
            opts["help"] = True
        elif not pos_only and arg == "--json":
            opts["json"] = True
        elif not pos_only and (arg == "--max-depth" or arg.startswith("--max-depth=")):
            opts["max_depth"], i = _parse_int_flag(args, i, "--max-depth", 0)
        elif not pos_only and (arg == "--max-files" or arg.startswith("--max-files=")):
            opts["max_files"], i = _parse_int_flag(args, i, "--max-files", 1)
        elif not pos_only and arg.startswith("-"):
            raise ValueError(f"Unknown flag: {arg}")
        elif has_dir:
            raise ValueError(f"Unexpected extra argument: {arg}")
        else:
            opts["dir"], has_dir = arg, True
        i += 1
    return opts

def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace", newline="\n")
    try:
        opts = parse_args(argv)
    except ValueError as err:
        print(f"repo-map: {err}", file=sys.stderr)
        return 2
    if opts["help"]:
        print(_USAGE)
        return 0
    try:
        data = build_repo_map(opts["dir"], opts["max_depth"], opts["max_files"])
    except OSError as err:
        print(f"repo-map: {err}", file=sys.stderr)
        return 1
    print(format_repo_map(data, as_json=opts["json"]))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
