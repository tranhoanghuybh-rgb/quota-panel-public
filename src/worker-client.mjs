import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const MAX_FRAME = 8 * 1024 * 1024;
const MAX_ARGS = 65536;
const MAX_STDERR = 64 * 1024;
const BACKEND_CODES = new Set([
  'INVALID_REQUEST', 'VERSION', 'UNKNOWN_ACTION', 'TOO_LARGE', 'PROTOCOL',
  'UNSUPPORTED', 'PYTHON_MISSING', 'INTEGRITY', 'ACCESS_DENIED', 'UNSAFE_PATH',
  'NOT_FOUND', 'CONFLICT', 'BUSY', 'CREDENTIAL_MISSING', 'ORIGIN_MISMATCH',
  'UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'INTERNAL',
]);

class WorkerClientError extends Error {
  constructor(code, message) {
    super(message.replace(/\b(?:sk-[\w-]+|Bearer[ \t]+[^\s,;"']+)/gi, '[REDACTED]'));
    this.name = 'WorkerClientError';
    this.code = code;
  }
}

export function isWorkerClientError(err) {
  return err instanceof WorkerClientError;
}

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

function finiteNumbers(_key, value) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Non-finite JSON number');
  }
  return value;
}

function parseResponse(frame, id) {
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(frame);
  const response = JSON.parse(json, finiteNumbers);
  // JSON.parse validates syntax but silently overwrites duplicate keys.
  const objects = [];
  for (const [token, string, colon] of json.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gs)) {
    if (token === '{') {
      objects.push(new Set());
    } else if (token === '}') {
      objects.pop();
    } else if (colon) {
      const key = JSON.parse(string);
      const keys = objects.at(-1);
      if (keys.has(key)) throw new Error('Duplicate response key');
      keys.add(key);
    }
  }
  if (!hasFields(response, ['id', 'ok', 'data', 'error']) || response.id !== id) {
    throw new Error('Invalid response envelope');
  }
  if (response.ok === true && response.error === null) return response;
  if (response.ok === false && response.data === null
      && hasFields(response.error, ['code', 'message'])
      && BACKEND_CODES.has(response.error.code) && typeof response.error.message === 'string') {
    return response;
  }
  throw new Error('Invalid response payload');
}

function killWorker(child) {
  const kill = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // The process may have already exited.
    }
  };
  if (process.platform !== 'win32' || !child.pid) {
    kill();
    return;
  }
  try {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      shell: false, stdio: 'ignore', windowsHide: true,
    });
    killer.once('error', kill);
    killer.once('exit', (code) => {
      if (code !== 0) kill();
    });
  } catch {
    kill();
  }
}

export function createWorkerClient({
  pythonExe, launchPy, env, timeoutMs = 60000, spawnFn = spawn,
}) {
  async function call(action, args = {}, options = {}) {
    const started = performance.now();
    const budget = options.timeoutMs ?? timeoutMs;
    const { signal } = options;
    const timeoutError = () => new WorkerClientError('RPC_TIMEOUT', 'Worker RPC timed out.');
    const abortError = () => new WorkerClientError('RPC_ABORTED', 'Worker RPC was aborted.');
    const spawnError = () => new WorkerClientError('RPC_SPAWN_ERROR', 'Could not start the worker.');
    const protocolError = (message) => new WorkerClientError('RPC_PROTOCOL_ERROR', message);
    const remaining = () => budget - (performance.now() - started);
    if (signal?.aborted) throw abortError();
    if (!Number.isInteger(budget) || budget < 1 || budget > 600000
        || typeof action !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) {
      throw protocolError('Invalid worker request.');
    }

    let argsJson;
    try {
      argsJson = JSON.stringify(args, finiteNumbers);
    } catch {
      throw protocolError('Could not encode worker arguments.');
    }
    if (!argsJson?.startsWith('{') || Buffer.byteLength(argsJson) > MAX_ARGS) {
      throw protocolError('Invalid or oversized worker arguments.');
    }

    const id = randomUUID();
    const actionJson = JSON.stringify(action);
    if (remaining() <= 0) throw timeoutError();
    const frame = `{"id":"${id}","version":1,"action":${actionJson},"args":${argsJson},"timeoutMs":${Math.ceil(remaining())}}\n`;
    if (Buffer.byteLength(frame) > MAX_FRAME) throw protocolError('Worker request is too large.');
    if (signal?.aborted) throw abortError();
    if (remaining() <= 0) throw timeoutError();

    return new Promise((resolve, reject) => {
      let child;
      let timer;
      let settled = false;
      let response;
      let stdoutSize = 0;
      let stderrSize = 0;
      const chunks = [];
      const abort = () => finish(abortError(), true);
      function finish(error, terminate = false) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (terminate && child) {
          killWorker(child);
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }
        if (error) reject(error);
        else resolve(response.data);
      }

      try {
        child = spawnFn(pythonExe, ['-I', '-B', '-X', 'utf8', launchPy, 'rpc'], {
          env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        });
      } catch {
        finish(spawnError());
        return;
      }

      child.on('error', () => finish(spawnError(), true));
      const streamError = () => finish(protocolError('Worker pipe failed.'), true);
      child.stdin.on('error', streamError);
      child.stdout.on('error', streamError);
      child.stderr.on('error', streamError);
      child.stderr.on('data', (chunk) => {
        stderrSize += Buffer.byteLength(chunk);
        if (stderrSize > MAX_STDERR) finish(protocolError('Worker stderr exceeded its limit.'), true);
      });
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stdoutSize += bytes.length;
        if (stdoutSize > MAX_FRAME) {
          finish(protocolError('Worker response exceeded its limit.'), true);
          return;
        }
        const lf = bytes.indexOf(10);
        if (response || (lf !== -1 && lf !== bytes.length - 1)) {
          finish(protocolError('Unexpected bytes after the worker response.'), true);
          return;
        }
        chunks.push(bytes);
        if (lf === -1) return;
        try {
          response = parseResponse(Buffer.concat(chunks, stdoutSize).subarray(0, -1), id);
        } catch {
          finish(protocolError('Invalid worker response.'), true);
          return;
        }
        chunks.length = 0;
        child.stdin.end();
      });
      child.once('close', (code) => {
        if (remaining() <= 0) finish(timeoutError());
        else if (!response) finish(protocolError('Worker exited without a valid response.'));
        else if (!response.ok) finish(new WorkerClientError(response.error.code, response.error.message));
        else if (code !== 0) finish(protocolError('Worker exited unsuccessfully.'));
        else finish();
      });

      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      if (remaining() <= 0) {
        finish(timeoutError(), true);
        return;
      }
      timer = setTimeout(() => finish(timeoutError(), true), Math.ceil(remaining()));
      try {
        child.stdin.write(frame, 'utf8');
      } catch {
        streamError();
      }
    });
  }

  return { call };
}
