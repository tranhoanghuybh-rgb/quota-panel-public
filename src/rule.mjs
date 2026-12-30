import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withFileLock } from './file-lock.mjs';
import { augmentPosixPath } from './platform-paths.mjs';

const worker = String.raw`
import ctypes, errno, fcntl, grp, hashlib, json, os, pwd, secrets, stat, struct, sys, time
from contextlib import ExitStack, suppress

uid, home = os.getuid(), os.path.expanduser("~")
group, rules = ".config/agent-bridge", ".gemini/config/rules"
active, disabled = "worker-orchestrator.md", "rule.disabled.md"
limit, directory = 1024 * 1024, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

def trusted_dir(fd, info, leaf):
    if info.st_uid != uid or info.st_mode & 0o002:
        return False
    if not leaf or not (info.st_mode & 0o020):
        return True
    if not hasattr(os, "getxattr"):
        return False
    try:
        owner = pwd.getpwuid(info.st_uid)
        gr = grp.getgrgid(info.st_gid)
    except KeyError:
        return False
    if (owner.pw_gid != gr.gr_gid or set(gr.gr_mem) - {owner.pw_name}
            or any(user.pw_uid != owner.pw_uid
                   and gr.gr_gid in os.getgrouplist(user.pw_name, user.pw_gid)
                   for user in pwd.getpwall())):
        return False
    try:
        acl = os.getxattr(fd, "system.posix_acl_access")
    except OSError as exc:
        return exc.errno in (errno.ENODATA, errno.ENOTSUP)
    if len(acl) < 4 or (len(acl) - 4) % 8:
        return False
    return not any(tag in (0x02, 0x08) and perms & 0x02
                   for tag, perms, _ in struct.iter_unpack("<HHI", acl[4:]))

def open_dir(stack, parent, path, create=False):
    parts = path.split("/")
    for idx, name in enumerate(parts):
        if create:
            with suppress(FileExistsError):
                os.mkdir(name, 0o700, dir_fd=parent)
                os.fsync(parent)
        try:
            child = os.open(name, directory, dir_fd=parent)
        except FileNotFoundError:
            return None
        stack.callback(os.close, child)
        info = os.fstat(child)
        if not trusted_dir(child, info, idx == len(parts) - 1):
            raise ValueError("Unsafe rule directory")
        parent = child
    return parent

def read_file(parent, name):
    if parent is None:
        return None
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or
                info.st_nlink != 1 or info.st_mode & 0o022):
            raise ValueError("Unsafe rule file")
        if len(data := source.read(limit + 1)) > limit:
            raise ValueError("Rule is too large")
        return data

def read_rule(rule_dir, group_dir):
    current, parked = read_file(rule_dir, active), read_file(group_dir, disabled)
    state = ("conflict" if current is not None and parked is not None else
             "enabled" if current is not None else "disabled" if parked is not None else "missing")
    data = current if state == "enabled" else parked if state == "disabled" else None
    digest = hashlib.sha256(state.encode())
    for raw in (current, parked):
        digest.update(b"-" if raw is None else len(raw).to_bytes(8, "big") + raw)
    text = None if data is None else data.decode("utf-8")
    return {"state": state, "revision": digest.hexdigest(), "text": text}, data

def rename_exclusive(source_dir, source, target_dir, target):
    rename = None if sys.platform == "darwin" else getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if rename is not None:
        with suppress(AttributeError):
            rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
            rename.restype = ctypes.c_int
        if rename(source_dir, os.fsencode(source), target_dir, os.fsencode(target), 1) == 0:
            return
        code = ctypes.get_errno()
        if code in (errno.EXDEV, errno.EEXIST):
            raise ValueError("Rule conflict" if code == errno.EEXIST else "Rule paths are on different devices")
        if code not in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
            raise OSError(code, "Rule rename failed")
    try:
        os.link(source, target, src_dir_fd=source_dir, dst_dir_fd=target_dir, follow_symlinks=False)
    except OSError as err:
        if isinstance(err, FileExistsError) or err.errno in (errno.EEXIST, errno.EXDEV):
            raise ValueError("Rule paths are on different devices" if err.errno == errno.EXDEV else "Rule conflict")
        raise
    try:
        os.unlink(source, dir_fd=source_dir)
    except OSError:
        with suppress(OSError):
            os.unlink(target, dir_fd=target_dir)
        raise

def write_atomic(parent, name, data, exclusive=False):
    temporary = ".rule-" + secrets.token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, "wb") as target:
            target.write(data)
            target.flush()
            os.fsync(target.fileno())
        if exclusive:
            rename_exclusive(parent, temporary, parent, name)
        else:
            os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=parent)

def write_backup(parent, name, data):
    base = f"{name}.bak.{time.strftime('%Y%m%d-%H%M')}"
    for idx in range(1000):
        cand = base if idx == 0 else f"{base}-{idx}"
        try:
            write_atomic(parent, cand, data, exclusive=True)
            break
        except ValueError as err:
            if str(err) != "Rule conflict":
                raise
            with suppress(FileNotFoundError):
                if not stat.S_ISREG(os.lstat(cand, dir_fd=parent).st_mode):
                    raise ValueError("Unsafe rule file")
    else:
        raise ValueError("Rule backup limit exceeded")
    write_atomic(parent, name + ".bak", data)

def save_rule(parent, name, previous, text):
    data = text.encode("utf-8")
    if not data.strip() or len(data) > limit:
        raise ValueError("Invalid rule text")
    if previous is not None:
        write_backup(parent, name, previous)
    write_atomic(parent, name, data, exclusive=previous is None)

def set_rule_enabled(source_dir, name, target_dir, target, data):
    if os.fstat(source_dir).st_dev != os.fstat(target_dir).st_dev:
        raise ValueError("Rule paths are on different devices")
    write_backup(source_dir, name, data)
    rename_exclusive(source_dir, name, target_dir, target)
    os.fsync(source_dir)
    os.fsync(target_dir)

def run(request):
    action = request["action"]
    writing = action != "read"
    with ExitStack() as stack:
        root = os.open(home, directory)
        stack.callback(os.close, root)
        if os.fstat(root).st_uid != uid:
            raise ValueError("Unsafe rule home")
        group_dir = open_dir(stack, root, group, create=writing)
        if group_dir is not None:
            fcntl.flock(group_dir, fcntl.LOCK_EX if writing else fcntl.LOCK_SH)
        rule_dir = open_dir(stack, root, rules)
        result, data = read_rule(rule_dir, group_dir)
        if group_dir is None and (group_dir := open_dir(stack, root, group)) is not None:
            fcntl.flock(group_dir, fcntl.LOCK_SH)
            rule_dir = open_dir(stack, root, rules)
            result, data = read_rule(rule_dir, group_dir)
        if not writing:
            return result
        state = result["state"]
        if state == "conflict" or result["revision"] != request["revision"]:
            raise ValueError("Rule conflict")
        parked = state == "disabled"
        if action == "save":
            if not parked and rule_dir is None:
                rule_dir = open_dir(stack, root, rules, create=True)
            save_rule(group_dir if parked else rule_dir, disabled if parked else active, data, request["text"])
        elif state == "missing":
            raise ValueError("Rule is missing")
        elif request["enabled"] == parked:
            if parked and rule_dir is None:
                rule_dir = open_dir(stack, root, rules, create=True)
            move = (group_dir, disabled, rule_dir, active) if parked else (rule_dir, active, group_dir, disabled)
            set_rule_enabled(*move, data)
        return read_rule(rule_dir, group_dir)[0]

try:
    print(json.dumps({"result": run(json.load(sys.stdin))}))
except (UnicodeError, ValueError, OSError) as error:
    msg = ("Invalid rule UTF-8" if isinstance(error, UnicodeError) else
           str(error) if isinstance(error, ValueError) else "Rule filesystem operation failed")
    print(json.dumps({"error": msg}))
`;

function spawnRuleWorker(request) {
  return new Promise((resolve, reject) => {
    const cleaned = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^PYTHON/i.test(key)),
    );
    const env = { ...cleaned, PATH: augmentPosixPath(process.env) };
    const child = spawn('python3', ['-IB', '-c', worker], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env,
      timeout: 10_000,
      killSignal: 'SIGKILL',
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      try {
        if (code !== 0) throw new Error();
        const response = JSON.parse(output);
        if (response.error) { reject(new Error(response.error)); return; }
        resolve(response.result);
      } catch {
        reject(new Error('Rule operation unavailable'));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function requestRule(request) {
  const lockPath = join(homedir(), '.config', 'agent-bridge', '.rule.lock');
  return withFileLock(lockPath, () => spawnRuleWorker(request), { timeoutMs: 10_000 });
}

const conflictCodes = new Set(['CONFLICT', 'REVISION_MISMATCH']);
const unavailCodes = new Set(['ORCHESTRATOR_UNAVAILABLE', 'UNAVAILABLE', 'PYTHON_MISSING', 'RPC_SPAWN_ERROR']);

async function requestWindowsRule(workerClient, action, args) {
  const unavailable = () => Object.assign(new Error('ORCHESTRATOR_UNAVAILABLE'), { code: 'ORCHESTRATOR_UNAVAILABLE' });
  if (typeof workerClient?.call !== 'function') throw unavailable();
  let result;
  try {
    result = await workerClient.call(action, args);
  } catch (error) {
    if (conflictCodes.has(error?.code)) throw new Error('Rule conflict');
    if (unavailCodes.has(error?.code)) throw unavailable();
    throw error;
  }
  return { state: result.state, revision: result.revision, text: result.text };
}

export function readRule({ platform = process.platform, workerClient } = {}) {
  if (platform === 'win32') return requestWindowsRule(workerClient, 'rule.read', {});
  return requestRule({ action: 'read' });
}

export function saveRule(revision, text, { platform = process.platform, workerClient } = {}) {
  if (platform === 'win32') return requestWindowsRule(workerClient, 'rule.save', { revision, text });
  return requestRule({ action: 'save', revision, text });
}

export function setRuleEnabled(revision, enabled, { platform = process.platform, workerClient } = {}) {
  if (platform === 'win32') return requestWindowsRule(workerClient, 'rule.enable', { revision, enabled });
  return requestRule({ action: 'enable', revision, enabled });
}
