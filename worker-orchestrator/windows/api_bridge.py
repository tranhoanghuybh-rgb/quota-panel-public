"""HTTPS-only transport for API balance and stateless chat."""
from __future__ import annotations

from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from http.client import HTTPSConnection
import json
from math import isfinite
from queue import Empty, Queue
import re
from socket import SHUT_RDWR
import sys
from threading import Thread
from time import monotonic
from urllib.parse import urlsplit

if __package__:
    from .credentials import CredentialError, _checked_pool, _sibling, open_secret, parse_https_endpoint
else:
    from credentials import CredentialError, _checked_pool, _sibling, open_secret, parse_https_endpoint

_MAX_CHAT_BODY = 2 * 1024 * 1024
_MAX_BALANCE_BODY = 32 * 1024
_DEEPSEEK_ORIGIN = "https://api.deepseek.com"
_BEARER = re.compile(r"[\x21-\x7e]{1,4096}")
_BALANCE_AMOUNT = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
_COOLDOWN_S = 1800
_CHAT_OPTIONS = {"engine", "account", "role", "cwd", "timeout", "chat", "requires", "raw", "json"}


def _bearer(api_key):
    if isinstance(api_key, bytes):
        api_key = api_key.decode("ascii")
    if not isinstance(api_key, str) or len(api_key) > 4096 or not _BEARER.fullmatch(api_key):
        raise ValueError("Invalid API credential.")
    return api_key


def _https_request(origin, method, path, key, timeout, limit, body=None, headers=None):
    """Return a single bounded response and never follow redirects."""
    if type(timeout) not in (float, int) or not isfinite(timeout) or timeout <= 0:
        raise TimeoutError
    deadline = monotonic() + timeout
    url = urlsplit(origin)
    results = Queue(maxsize=1)
    sockets = []

    def exchange():
        try:
            connection = HTTPSConnection(url.hostname, url.port or 443, timeout=timeout)
            connection.set_debuglevel(0)
            try:
                connection.connect()
                sockets.append(connection.sock)
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise TimeoutError
                connection.sock.settimeout(remaining)
                req_headers = dict(headers) if headers is not None else {"Authorization": "Bearer " + key}
                if headers is None and body is not None:
                    req_headers["Content-Type"] = "application/json"
                connection.request(method, path, body=body, headers=req_headers)
                with connection.getresponse() as response:
                    status = response.status
                    retry_after = response.getheader("Retry-After") if status == 429 else None
                    read_body = status == 200 or (status == 429 and method == "POST")
                    payload = response.read(limit + 1) if read_body else b""
                    result = status, retry_after, payload
            finally:
                connection.close()
        except TimeoutError:
            result = None
        except Exception:
            # Transport exceptions may contain headers. Only pass a fixed error across threads.
            result = ()
        results.put(result)

    Thread(target=exchange, name="agentbridge-https", daemon=True).start()
    try:
        result = results.get(timeout=max(0, deadline - monotonic()))
    except Empty:
        result = None
    if result is None or monotonic() >= deadline:
        if sockets:
            try:
                sockets[0].shutdown(SHUT_RDWR)
            except OSError:
                pass
        raise TimeoutError
    if not result:
        raise OSError("HTTPS request failed.")
    return result


def _decode(payload, limit):
    if len(payload) > limit:
        raise ValueError("API response exceeds limit.")
    def unique_object(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("Duplicate API response field.")
        return obj
    def reject_constant(_value):
        raise ValueError("Invalid API response constant.")
    return json.loads(payload, object_pairs_hook=unique_object, parse_constant=reject_constant)


def _balance_result(state, **fields):
    return dict(state=state, asOf=None, isAvailable=None, balances=[], **fields)


def _retry_after_ms(header):
    if not header or len(header) > 128:
        return None
    if re.fullmatch(r"[0-9]+", header):
        return min(int(header), 10**12) * 1000
    try:
        date = parsedate_to_datetime(header)
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        delta = date - datetime.now(timezone.utc)
        return max(0, int(delta.total_seconds() * 1000 + 0.999))
    except (ValueError, TypeError, OverflowError):
        return None


def check_balance(endpoint, api_key, timeout_s=15.0):
    """Fetch the DeepSeek-compatible balance schema from the endpoint's origin."""
    try:
        origin, _ = parse_https_endpoint(endpoint)
        key = _bearer(api_key)
    except (CredentialError, ValueError):
        return _balance_result("invalid")
    try:
        status, retry_after, payload = _https_request(origin, "GET", "/user/balance", key, timeout_s, _MAX_BALANCE_BODY)
    except (OSError, OverflowError):
        return _balance_result("offline")
    if status == 429:
        delay = _retry_after_ms(retry_after)
        return _balance_result("limited", **({} if delay is None else {"retryAfterMs": delay}))
    if status == 402:
        return _balance_result("invalid", reason="payment")
    if status != 200:
        state = {401: "auth", 403: "forbidden"}.get(status)
        return _balance_result(state or ("offline" if 500 <= status <= 599 else "invalid"))
    try:
        data = _decode(payload, _MAX_BALANCE_BODY)
        available, entries = data["is_available"], data["balance_infos"]
        if type(available) is not bool or not isinstance(entries, list):
            return _balance_result("invalid")
        balances = []
        for entry in entries:
            currency = entry["currency"]
            amounts = [entry[field] for field in ("total_balance", "granted_balance", "topped_up_balance")]
            if currency not in ("CNY", "USD") or any(
                not isinstance(value, str) or len(value) > 64 or not _BALANCE_AMOUNT.fullmatch(value)
                for value in amounts
            ):
                return _balance_result("invalid")
            balances.append(dict(zip(("currency", "total", "granted", "toppedUp"), (currency, *amounts))))
    except (ValueError, KeyError, TypeError, RecursionError):
        return _balance_result("invalid")
    return dict(state="ok", asOf=datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                isAvailable=available, balances=balances)


def run_chat(endpoint, api_key, model, prompt, timeout_s=120.0, provider=None):
    """Send a single user message and return (exit_code, reason, answer)."""
    if not isinstance(model, str) or not model.strip() or not isinstance(prompt, str):
        return 1, "ERROR", None
    adapter = _sibling("anthropic_adapter")
    if adapter.is_anthropic_pool(endpoint, provider):
        return adapter.run_anthropic_chat(endpoint, api_key, model, prompt, timeout_s, _https_request, _MAX_CHAT_BODY)
    try:
        origin, path = parse_https_endpoint(endpoint)
        key = _bearer(api_key)
    except (CredentialError, ValueError):
        return 75, "UNAVAILABLE", None
    path = path.rstrip("/")
    if not path.endswith("/chat/completions"):
        path += "/chat/completions"
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": prompt}]})
    try:
        status, _, payload = _https_request(origin, "POST", path, key, timeout_s, _MAX_CHAT_BODY, body)
        if status in (401, 403):
            return 1, "AUTH", None
        if status == 429:
            error = _decode(payload, _MAX_CHAT_BODY).get("error")
            if isinstance(error, dict) and error.get("code") in ("insufficient_quota", "rate_limit_exceeded"):
                return 75, "QUOTA", None
        if status != 200:
            return 1, "ERROR", None
        answer = _decode(payload, _MAX_CHAT_BODY)["choices"][0]["message"]["content"]
        if isinstance(answer, str):
            return 0, "OK", answer.replace(key, "[REDACTED]")
    except TimeoutError:
        return 124, "TIMEOUT", None
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, RecursionError):
        return 1, "ERROR", None
    return 1, "ERROR", None


def _chat_allowed(options, pool_id):
    engine = options.get("engine", "auto")
    return (options.get("role") == "fast" and options.get("account", "auto") == "auto"
            and options.keys() <= _CHAT_OPTIONS
            and (engine == pool_id or (engine == "auto" and options.get("chat") is True)))


def execute(ctx):
    """Adapter for a reserved API worker slot."""
    options, pool = ctx.options, ctx.pool
    record = dict(status="done", exit_code=75, cli_rc=75, reason="UNAVAILABLE",
                  engine="openai-compatible", account="default", run_cwd=options.get("cwd"),
                  effects="none", safe_retry=False, log=str(ctx.attempt / "worker.log"))
    if (not pool.get("id") or not _chat_allowed(options, pool["id"])
            or pool.get("engine") != "openai-compatible"
            or not pool.get("enabled") or not pool.get("base_url") or not pool.get("model")):
        return record
    try:
        origin, _ = parse_https_endpoint(pool["base_url"])
        prompt = ctx.prompt.decode("utf-8")
        with open_secret(ctx.roots, pool["id"], origin, ctx.deadline) as secret:
            rc, reason, answer = run_chat(pool["base_url"], secret, pool["model"], prompt,
                                          ctx.deadline - monotonic(), provider=pool.get("provider"))
    except CredentialError as exc:
        rc, reason, answer = (124, "TIMEOUT", None) if exc.code == "TIMEOUT" else (75, "UNAVAILABLE", None)
    except UnicodeError:
        rc, reason, answer = 1, "ERROR", None
    if reason == "QUOTA":
        _sibling("bridge_slots").cooldown(ctx.roots, ctx.lease.pool, _COOLDOWN_S, ctx.deadline)
    if answer is not None:
        # ASCII JSON also preserves any lone surrogates in upstream JSON strings.
        answer_path = ctx.attempt / "answer.json"
        _sibling("winfs").atomic_write_bytes(answer_path, json.dumps({"final_text": answer}).encode("ascii"))
        record["final_text_file"] = str(answer_path)
    record.update(exit_code=rc, cli_rc=rc, reason=reason, safe_retry=reason == "QUOTA")
    return record


def balance(r, id, rev, origin, d):
    if origin != _DEEPSEEK_ORIGIN:
        return _balance_result("invalid")
    pools = _sibling("bridge_pools")
    try:
        snapshot = pools.load_snapshot(r, d)
        if snapshot["revision"] != rev:
            return _balance_result("stale")
        pool = _checked_pool(snapshot, id, origin)
        if pool.get("provider") != "deepseek" or pool.get("engine") != "openai-compatible":
            return _balance_result("invalid")
        with open_secret(r, id, origin, d) as secret:
            if pools.load_snapshot(r, d)["revision"] != rev:
                return _balance_result("stale")
            result = check_balance(origin, secret, d - monotonic())
        return result if pools.load_snapshot(r, d)["revision"] == rev else _balance_result("stale")
    except CredentialError as exc:
        state = {"CREDENTIAL_MISSING": "missing", "CONFLICT": "stale",
                 "NOT_FOUND": "disabled", "ORIGIN_MISMATCH": "invalid"}.get(exc.code, "offline")
        return _balance_result(state)
    except OSError:
        return _balance_result("offline")


def main(argv):
    if len(argv) != 1 or argv[0].startswith("-"):
        print("Usage: api-bridge POOL_ID < prompt", file=sys.stderr)
        return 0 if argv in (["-h"], ["--help"]) else 2
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", argv[0]):
        print("[api-bridge] UNAVAILABLE", file=sys.stderr)
        return 75
    try:
        r = _sibling("paths").roots()
        snapshot = _sibling("bridge_pools").load_snapshot(r, monotonic() + 120.0)
        pool = snapshot["pools"].get(argv[0])
        if pool and pool.get("engine") == "openai-compatible" and pool.get("enabled") \
                and argv[0] not in snapshot["hidden"]:
            return _sibling("worker_bridge").main(["--engine", argv[0], "--role", "fast", "--chat"])
    except Exception:
        pass
    print("[api-bridge] UNAVAILABLE", file=sys.stderr)
    return 75


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
