import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';

const writer = String.raw`
import errno
import fcntl
import grp
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import stat
import struct
import sys
from contextlib import ExitStack, suppress
from uuid import uuid4

home = Path(pwd.getpwuid(os.getuid()).pw_dir)
if home.resolve(strict=True) != home or not home.is_absolute():
    sys.exit("Unsafe registry home")
for parent in home.parents:
    info = parent.stat()
    if info.st_uid not in {0, os.getuid()} or info.st_mode & 0o022:
        sys.exit("Unsafe registry ancestor")

path = home / ".local/bin/bridge_pools.py"
if path.resolve(strict=True) != path:
    sys.exit("Unsafe registry module")
def trusted(entry):
    info = entry.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o002:
        return False
    if not info.st_mode & 0o020:
        return True
    owner = pwd.getpwuid(info.st_uid)
    group = grp.getgrgid(info.st_gid)
    if (owner.pw_gid != group.gr_gid or set(group.gr_mem) - {owner.pw_name}
            or any(user.pw_uid != owner.pw_uid
                   and group.gr_gid in os.getgrouplist(user.pw_name, user.pw_gid)
                   for user in pwd.getpwall())):
        return False
    if not hasattr(os, "getxattr"): return True
    try:
        acl = os.getxattr(entry, "system.posix_acl_access", follow_symlinks=False)
    except OSError as exc:
        return exc.errno in (errno.ENODATA, errno.ENOTSUP)
    return not any(tag in (0x02, 0x08) and perms & 0x02
                   for tag, perms, _ in struct.iter_unpack("<HHI", acl[4:]))

if not all(trusted(entry) for entry in (path, path.parent, path.parent.parent, home)):
    sys.exit("Unsafe registry module")
info = path.stat()
if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
    sys.exit("Unsafe registry module")
spec = importlib.util.spec_from_file_location("bridge_pools", path)
registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(registry)

config = (".config", "agent-bridge")
pools = (*config, "pools.d")
state = (".local", "state", "agent-bridge")

class Rejected(Exception):
    pass


def allowed_target(snapshot, fd, pool, create):
    pool_id = pool["id"]
    if pool["engine"] != "openai-compatible" or registry.native_id(pool_id):
        raise Rejected("Invalid pool or priority schema")
    if create == (pool_id in snapshot["pools"]):
        raise Rejected("Pool ID already exists" if create else "Unknown pool ID")
    name = pool_id + ".json"
    status, raw = registry._read_file(fd, name)
    if status != "missing":
        if create:
            raise Rejected("Pool ID already exists")
        if status != "ok":
            raise Rejected("Unsafe pool target")
        registry.validate_pool(registry._strict_json(raw), pool_id)
    return pool


def open_dir(stack, parts, create=False, private=False):
    if create:
        for index, part in enumerate(parts):
            parent = registry._open_dir(home, parts[:index])
            try:
                try:
                    os.mkdir(part, 0o700, dir_fd=parent)
                    os.fsync(parent)
                except FileExistsError:
                    pass
            finally:
                os.close(parent)
    fd = registry._open_dir(home, parts, private=private)
    stack.callback(os.close, fd)
    return fd


def with_registry_lock(stack, revision, prepare):
    try:
        fd = open_dir(stack, pools, private=True)
    except FileNotFoundError:
        # Reject stale or invalid requests before creating the registry.
        before = registry._read_snapshot(home, None)
        if before["revision"] != revision:
            raise Rejected("Registry revision conflict")
        prepare(before, None)
        parent = open_dir(stack, config, create=True)
        fcntl.flock(parent, fcntl.LOCK_EX)
        try:
            fd = open_dir(stack, pools, private=True)
        except FileNotFoundError:
            before = registry._read_snapshot(home, None)
            if before["revision"] != revision:
                raise Rejected("Registry revision conflict")
            os.mkdir("pools.d", 0o700, dir_fd=parent)
            os.fsync(parent)
            fd = open_dir(stack, pools, private=True)
            fcntl.flock(fd, fcntl.LOCK_EX)
            after = registry._read_snapshot(home, fd)
            if (os.listdir(fd) or registry._read_snapshot(home, None)["revision"] != revision
                    or any(after[key] != before[key] for key in ("pools", "order", "diagnostics", "all_native", "card_order", "hidden"))):
                raise Rejected("Registry revision conflict")
            return fd, prepare(after, fd)

    fcntl.flock(fd, fcntl.LOCK_EX)
    current = open_dir(stack, pools, private=True)
    if not os.path.samestat(os.fstat(fd), os.fstat(current)):
        raise Rejected("Registry revision conflict")
    snapshot = registry._read_snapshot(home, fd)
    if snapshot["revision"] != revision:
        raise Rejected("Registry revision conflict")
    return fd, prepare(snapshot, fd)


def replace_atomic(fd, target, content, exclusive=False):
    temp = "." + target + "." + uuid4().hex + ".tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with os.fdopen(os.open(temp, flags, 0o600, dir_fd=fd), "wb") as stream:
        try:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
            if exclusive:
                os.link(temp, target, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            else:
                os.replace(temp, target, src_dir_fd=fd, dst_dir_fd=fd)
            os.fsync(fd)
        finally:
            with suppress(FileNotFoundError):
                os.unlink(temp, dir_fd=fd)


def write_backup(fd, name):
    status, raw = registry._read_file(fd, name)
    if status == "unsafe":
        raise Rejected("Unsafe write target")
    backup = name + ".bak" if status == "ok" else name + ".bak.absent"
    if registry._read_file(fd, backup)[0] == "unsafe":
        raise Rejected("Unsafe backup target")
    replace_atomic(fd, backup, raw)
    return status, raw


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=True) + "\n").encode("ascii")


def write_atomic(fd, name, value):
    write_backup(fd, name)
    replace_atomic(fd, name, json_bytes(value))


def priority_document(snapshot, order=None, hidden=None):
    if snapshot["priority_status"] not in ("ok", "missing"):
        raise Rejected("Invalid pool or priority schema")
    return {"version": 2,
            "order": snapshot["card_order"] if order is None else order,
            "hidden": snapshot["hidden"] if hidden is None else hidden}


def delete_target(snapshot, fd, pool_id):
    if not isinstance(pool_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", pool_id):
        raise Rejected("Invalid pool ID")
    if pool_id in registry.DEFAULT_POOLS or registry.native_id(pool_id):
        raise Rejected("Pool cannot be deleted")
    name = pool_id + ".json"
    status, _ = registry._read_file(fd, name)
    if status == "unsafe":
        raise Rejected("Unsafe pool target")
    if status != "ok" or pool_id not in snapshot["pools"]:
        raise Rejected("Unknown pool ID")
    directory = home.joinpath(*pools)
    if ((directory / name).resolve(strict=True) != directory / name
            or not os.path.samestat(directory.stat(), os.fstat(fd))):
        raise Rejected("Unsafe pool target")
    order = [item for item in snapshot["card_order"] if item != pool_id]
    hidden = [item for item in snapshot["hidden"] if item != pool_id]
    return name, priority_document(snapshot, order, hidden)


def delete_config(stack, fd, name, priority):
    target = open_dir(stack, state, create=True)
    write_backup(fd, name)
    status, raw = write_backup(target, "priority.json")
    # A priority file that omits a live pool still has a valid effective order.
    try:
        replace_atomic(target, "priority.json", json_bytes(priority))
        os.unlink(name, dir_fd=fd)
    except OSError:
        if status == "ok":
            replace_atomic(target, "priority.json", raw)
        else:
            with suppress(FileNotFoundError):
                os.unlink("priority.json", dir_fd=target)
                os.fsync(target)
        raise
    os.fsync(fd)


def priority_write_error(snapshot):
    status = snapshot["priority_status"]
    if status not in ("ok", "missing"):
        return "priority.json is " + status + "; pool editing is disabled."
    try:
        with ExitStack() as stack:
            for length in range(len(state), -1, -1):
                try:
                    fd = open_dir(stack, state[:length])
                    break
                except FileNotFoundError:
                    continue
            if not os.access(".", os.W_OK | os.X_OK, dir_fd=fd):
                return "Priority directory is not writable; pool editing is disabled."
            if status == "ok" and not os.access("priority.json", os.W_OK, dir_fd=fd):
                return "priority.json is not writable; pool editing is disabled."
            backup = "priority.json.bak" if status == "ok" else "priority.json.bak.absent"
            if length == len(state) and registry._read_file(fd, backup)[0] == "unsafe":
                return "Priority backup target is unsafe; pool editing is disabled."
    except OSError:
        return "Priority directory is unavailable; pool editing is disabled."
    return None


def public_snapshot(snapshot):
    cards = registry.card_rows(snapshot)
    for row in cards:
        pool = snapshot["pools"].get(row["pool"]) if row.get("engine") not in ("claude", "gemini") else None
        row["key_env"] = pool["key_env"] if pool else None
        kind = "unsupported"
        if row["pool"] in ("codex", "cline"):
            kind = row["pool"]
        elif (pool and row["id"] == pool["id"] == "deepseek-official"
              and pool["engine"] == "openai-compatible" and pool["provider"] == "deepseek"
              and registry.api_credential_origin(pool) == "https://api.deepseek.com"):
            kind = "deepseekBalance"
        row["metricKind"] = kind
    rows = [row for row in cards if not row["hidden"]]
    error = priority_write_error(snapshot)
    diagnostics = [*snapshot["diagnostics"], error] if error else snapshot["diagnostics"]
    return dict(version=1, revision=snapshot["revision"], order=[row["id"] for row in rows],
                rows=rows, hidden=[row["id"] for row in cards if row["hidden"]],
                diagnostics=diagnostics, canWrite=error is None)


def run(request):
    action = request["action"]
    if action == "snapshot":
        return public_snapshot(registry.load_snapshot(home))
    if action in ("validate", "credentialOrigin", "clineOrigin"):
        pool = registry.validate_pool(request["pool"], request["pool"]["id"])
        if action == "clineOrigin":
            if pool["engine"] != "cline":
                raise Rejected("Invalid pool or priority schema")
            return registry.api_credential_origin(pool)
        if pool["engine"] != "openai-compatible" or registry.native_id(pool["id"]):
            raise Rejected("Invalid pool or priority schema")
        if action == "credentialOrigin":
            return registry.api_credential_origin(pool)
        return True
    if action not in ("delete", "restore", "priority", "configureCline", "pool"):
        raise Rejected("Invalid pool or priority schema")

    def prepare(snapshot, fd):
        error = priority_write_error(snapshot)
        if error:
            if snapshot["priority_status"] == "invalid":
                with ExitStack() as backup_stack, suppress(OSError):
                    target = open_dir(backup_stack, state)
                    status, raw = registry._read_file(target, "priority.json")
                    if status == "ok" and registry._read_file(target, "priority.json.bak")[0] == "missing":
                        replace_atomic(target, "priority.json.bak", raw, exclusive=True)
            raise Rejected(error)
        if action in ("delete", "restore"):
            card_id = request["id"]
            if (any(entry["id"] == card_id for entry in snapshot["all_native"])
                    or (action == "restore" and card_id in snapshot["hidden"]
                        and card_id in snapshot["pools"])):
                hidden = [item for item in snapshot["hidden"] if item != card_id]
                if action == "delete":
                    hidden.append(card_id)
                return None, priority_document(snapshot, hidden=hidden)
            if action == "restore":
                raise Rejected("Unknown pool ID")
            return delete_target(snapshot, fd, card_id)
        if action == "priority":
            order = request["order"]
            visible = {row["id"] for row in registry.card_rows(snapshot) if not row["hidden"]}
            if (not isinstance(order, list) or not all(isinstance(id, str) for id in order)
                    or len(order) != len(visible) or set(order) != visible):
                raise Rejected("Priority must include every pool ID exactly once")
            ordered = iter(order)
            return priority_document(snapshot, [next(ordered) if item in visible else item
                                                for item in snapshot["card_order"]])
        if action == "configureCline":
            pool = request["pool"]
            card_id = pool["id"]
            if not any(entry["id"] == card_id and entry["pool"] == "cline" for entry in snapshot["all_native"]):
                raise Rejected("Unknown pool ID")
            return registry.validate_pool(pool, card_id)
        patch = request["pool"]
        pool_id = patch["id"]
        # Retain omitted fields from the current pool under the registry lock.
        current = snapshot["pools"].get(pool_id, {}) if not request["create"] else {}
        pool = registry.validate_pool({**current, **patch}, pool_id)
        return allowed_target(snapshot, fd, pool, request["create"])

    with ExitStack() as stack:
        fd, value = with_registry_lock(stack, request["revision"], prepare)
        if action == "priority":
            target = open_dir(stack, state, create=True)
            write_atomic(target, "priority.json", value)
        elif action in ("delete", "restore"):
            name, priority = value
            if name is None:
                target = open_dir(stack, state, create=True)
                write_atomic(target, "priority.json", priority)
            else:
                delete_config(stack, fd, name, priority)
                registry.remove_credential_file(home, request["id"])
        else:
            prefix = ".settings-" if action == "configureCline" else ""
            name = prefix + value["id"] + ".json"
            write_backup(fd, name)
            if request.get("credential"):
                origin = registry.api_credential_origin(value)
                if origin is None or origin != request.get("origin"):
                    raise Rejected("Invalid pool or priority schema")
                registry.store_credential(home, value["id"], origin, request["credential"])
            replace_atomic(fd, name, json_bytes(value))
        return public_snapshot(registry._read_snapshot(home, fd))


try:
    os.umask(0o077)
    limit = 65536
    raw = sys.stdin.buffer.read(limit + 1)
    if len(raw) > limit:
        raise Rejected("Registry request too large")
    print(json.dumps(run(registry._strict_json(raw))))
except Rejected as error:
    sys.exit(str(error))
except (ValueError, TypeError, KeyError, RecursionError):
    sys.exit("Invalid pool or priority schema")
except (OSError, RuntimeError):
    sys.exit("Registry write unavailable")
`;

const windowsRegistryActions = new Map([
  ['snapshot', ['pools.snapshot']],
  ['validate', ['pools.validate', 'pool']],
  ['pool', ['pools.save', 'revision', 'pool', 'create']],
  ['delete', ['pools.delete', 'revision', 'id']],
  ['restore', ['pools.restore', 'revision', 'id']],
  ['configureCline', ['pools.configureCline', 'revision', 'pool', 'origin']],
  ['credentialOrigin', ['credentials.apiOrigin', 'pool']],
  ['clineOrigin', ['credentials.clineOrigin', 'pool']],
  ['priorityRead', ['priority.read']],
  ['priority', ['priority.save', 'revision', 'order']],
]);
const publicPoolFields = new Set([
  'version', 'id', 'name', 'engine', 'provider', 'model', 'base_url',
  'key_env', 'max_parallel', 'enabled',
]);

function requestWindowsRegistry(request, workerClient) {
  const operation = windowsRegistryActions.get(request.action);
  if (!operation || request.credential !== undefined) {
    throw Object.assign(new Error('Registry operation unavailable on Windows'), { code: 'UNSUPPORTED' });
  }
  if (typeof workerClient?.call !== 'function') {
    throw Object.assign(new Error('Registry worker unavailable'), { code: 'UNAVAILABLE' });
  }

  const [action, ...fields] = operation;
  const args = {};
  for (const field of fields) {
    const value = request[field];
    if (field === 'pool') {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([key, entry]) => !publicPoolFields.has(key) ||
            (entry !== null && !['string', 'number', 'boolean'].includes(typeof entry)))) {
        throw new Error('Invalid pool schema');
      }
      args.pool = { ...value };
    } else {
      args[field] = value;
    }
  }
  return workerClient.call(action, args);
}

export async function registryRequest(request, { platform = process.platform, workerClient } = {}) {
  if (platform === 'win32') return requestWindowsRegistry(request, workerClient);

  if (request.action === 'balance') {
    // The bridge binds the credential to the registered ID and revision.
    const { id, revision } = request;
    if (id !== 'deepseek-official' || typeof revision !== 'string' ||
        !/^[a-f0-9]{64}$/.test(revision)) {
      throw new Error('Invalid registry request');
    }
    request = { action: 'balance', id, revision };
  }
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > 65_536) throw new Error('Registry request too large');
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-IB', '-c', writer], { timeout: 5_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        const message = stderr.trim();
        const known = /^(Registry revision conflict|Pool ID already exists|Unknown pool ID|Invalid pool ID|Pool cannot be deleted|Invalid pool or priority schema|Unsafe (pool|write|backup) target|Priority must include every pool ID exactly once|priority\.json is (?:invalid|unsafe|not writable); pool editing is disabled\.|Priority (?:directory is (?:not writable|unavailable)|backup target is unsafe); pool editing is disabled\.)$/;
        reject(new Error(known.test(message) ? message : 'Registry write unavailable'));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('Invalid registry response'));
      }
    });
    child.stdin.end(input);
  });
}

export function apiCredentialOrigin(pool, backend) {
  return registryRequest({ action: 'credentialOrigin', pool }, backend);
}

export async function storeApiCredential(pool, confirmedOrigin, credential, { platform = process.platform } = {}) {
  if (platform === 'win32') {
    throw Object.assign(new Error('API credential store unavailable'), { code: 'UNSUPPORTED' });
  }
  const origin = await apiCredentialOrigin(pool);
  if (!origin || origin !== confirmedOrigin || typeof credential !== 'string' ||
      credential.length > 4096 || !/^[A-Za-z0-9._~+/\-]+={0,2}$/.test(credential) ||
      credential.includes('\n')) {
    throw new Error('Invalid API credential binding');
  }
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(new Error('API credential store unavailable'));
    const child = spawn('/usr/bin/python3', [
      '-IB', join(userInfo().homedir, '.local', 'bin', 'bridge_pools.py'),
      '--store-api-credential', pool.id, origin,
    ], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 5_000 });
    child.on('error', unavailable);
    child.stdin.on('error', unavailable);
    child.on('close', code => code === 0 ? resolve() : unavailable());
    child.stdin.end(credential);
  });
}

export function validatePool(pool, backend) {
  return registryRequest({ action: 'validate', pool }, backend);
}

export function savePool(revision, pool, { create = false, credential, origin, platform, workerClient } = {}) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof create !== 'boolean') {
    throw new Error('Invalid registry request');
  }
  return registryRequest({ action: 'pool', revision, pool, create, credential, origin }, { platform, workerClient });
}

export async function deletePool(revision, id, backend) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw new Error('Invalid registry request');
  }
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
    throw new Error('Invalid pool ID');
  }
  return registryRequest({ action: 'delete', revision, id }, backend);
}

export function restoreCard(revision, id, backend) {
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
      typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id)) {
    throw new Error('Invalid registry request');
  }
  return registryRequest({ action: 'restore', revision, id }, backend);
}

export function clineCredentialOrigin(pool, backend) {
  return registryRequest({ action: 'clineOrigin', pool }, backend);
}

export function configureCline(revision, pool, credential, origin, backend) {
  return registryRequest({ action: 'configureCline', revision, pool, credential, origin }, backend);
}
