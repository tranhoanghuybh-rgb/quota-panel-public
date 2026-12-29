import { spawn } from 'node:child_process';
import { augmentPosixPath } from './platform-paths.mjs';

const worker = String.raw`
import ctypes, errno, fcntl, hashlib, json, os, secrets, stat, sys
from contextlib import ExitStack

uid = os.getuid()
home = os.path.expanduser("~")
group = ".config/agent-bridge"
rules = ".gemini/config/rules"
active, disabled = "worker-orchestrator.md", "rule.disabled.md"
limit = 1024 * 1024
directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

def open_dir(stack, parent, path, create=False):
    for name in path.split("/"):
        if create:
            try:
                os.mkdir(name, 0o700, dir_fd=parent)
                os.fsync(parent)
            except FileExistsError:
                pass
        try:
            child = os.open(name, directory, dir_fd=parent)
        except FileNotFoundError:
            return None
        stack.callback(os.close, child)
        info = os.fstat(child)
        if info.st_uid != uid or info.st_mode & (0o022 if name == path.split("/")[-1] else 0o002):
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
        data = source.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Rule is too large")
        return data

def state_revision(state, current, parked):
    digest = hashlib.sha256(state.encode())
    for data in (current, parked):
        digest.update(b"-" if data is None else len(data).to_bytes(8, "big") + data)
    return digest.hexdigest()

def read_rule(rule_dir, group_dir):
    current = read_file(rule_dir, active)
    parked = read_file(group_dir, disabled)
    if current is not None and parked is not None:
        state, data = "conflict", None
    elif current is not None:
        state, data = "enabled", current
    elif parked is not None:
        state, data = "disabled", parked
    else:
        state, data = "missing", None
    result = {"state": state, "revision": state_revision(state, current, parked),
              "text": None if data is None else data.decode("utf-8")}
    return result, data

def rename_exclusive(source_dir, source, target_dir, target):
    rename = None if sys.platform == "darwin" else getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if rename is not None:
        if not rename(source_dir, os.fsencode(source), target_dir, os.fsencode(target), 1): return
        code = ctypes.get_errno()
        if code == errno.EXDEV: raise ValueError("Rule paths are on different devices")
        if code == errno.EEXIST: raise ValueError("Rule conflict")
        if code not in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP): raise OSError(code, "Rule rename failed")
    try:
        os.link(source, target, src_dir_fd=source_dir, dst_dir_fd=target_dir, follow_symlinks=False)
    except FileExistsError:
        raise ValueError("Rule conflict")
    except OSError as err:
        if err.errno == errno.EXDEV: raise ValueError("Rule paths are on different devices")
        raise
    os.unlink(source, dir_fd=source_dir)

def write_atomic(parent, name, data, exclusive=False):
    temporary = ".rule-" + secrets.token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600, dir_fd=parent)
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
        try:
            os.unlink(temporary, dir_fd=parent)
        except FileNotFoundError:
            pass

def save_rule(parent, name, previous, text):
    data = text.encode("utf-8")
    if not data.strip() or len(data) > limit:
        raise ValueError("Invalid rule text")
    backup = name + ".bak"
    if previous is not None:
        write_atomic(parent, backup, previous)
    write_atomic(parent, name, data, exclusive=previous is None)

def set_rule_enabled(source_dir, name, target_dir, target, data):
    if os.fstat(source_dir).st_dev != os.fstat(target_dir).st_dev:
        raise ValueError("Rule paths are on different devices")
    write_atomic(source_dir, name + ".bak", data)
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
        if group_dir is None:
            group_dir = open_dir(stack, root, group)
            if group_dir is not None:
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
            parent = group_dir if parked else rule_dir
            if parent is None:
                parent = open_dir(stack, root, rules, create=True)
                rule_dir = parent
            save_rule(parent, disabled if parked else active, data, request["text"])
        elif state == "missing":
            raise ValueError("Rule is missing")
        elif request["enabled"] == parked:
            if parked:
                if rule_dir is None:
                    rule_dir = open_dir(stack, root, rules, create=True)
                set_rule_enabled(group_dir, disabled, rule_dir, active, data)
            else:
                set_rule_enabled(rule_dir, active, group_dir, disabled, data)
        return read_rule(rule_dir, group_dir)[0]

try:
    print(json.dumps({"result": run(json.load(sys.stdin))}))
except UnicodeError:
    print(json.dumps({"error": "Invalid rule UTF-8"}))
except ValueError as error:
    print(json.dumps({"error": str(error)}))
except OSError:
    print(json.dumps({"error": "Rule filesystem operation failed"}))
`;

function requestRule(request) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: augmentPosixPath(process.env) };
    const child = spawn('python3', ['-B', '-c', worker], { stdio: ['pipe', 'pipe', 'ignore'], env });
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
  const { state, revision, text } = result;
  return { state, revision, text };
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
