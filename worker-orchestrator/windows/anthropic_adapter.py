"""Anthropic Messages API (/v1/messages) adapter for Windows api_bridge."""
from __future__ import annotations

from http.client import HTTPException
import importlib.util
import json
from pathlib import Path
import re
from urllib.parse import urlsplit, urlunsplit

if __package__:
    from .credentials import CredentialError, parse_https_endpoint
else:
    try:
        from credentials import CredentialError, parse_https_endpoint
    except ImportError:
        _spec = importlib.util.spec_from_file_location("credentials", Path(__file__).with_name("credentials.py"))
        _mod = importlib.util.module_from_spec(_spec)
        _spec.loader.exec_module(_mod)
        CredentialError, parse_https_endpoint = _mod.CredentialError, _mod.parse_https_endpoint

ANTHROPIC_VERSION = "2023-06-01"
DEFAULT_MAX_TOKENS = 4096

_VERSION_SEGMENT_RE = re.compile(r"/v[0-9][A-Za-z0-9._-]*$")
_API_KEY_RE = re.compile(r"[\x21-\x7e]{1,4096}")
_QUOTA_MARKERS = ("rate_limit", "rate limit", "overloaded", "credit", "quota")


def is_anthropic_pool(pool_or_endpoint, provider: str | None = None) -> bool:
    """Return True when a pool dict or endpoint targets the Anthropic Messages API."""
    if isinstance(pool_or_endpoint, dict):
        prov = pool_or_endpoint.get("provider") if provider is None else provider
        url = pool_or_endpoint.get("base_url")
    else:
        prov, url = provider, pool_or_endpoint
    if isinstance(prov, str) and prov.strip().lower() == "anthropic":
        return True
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        parsed = urlsplit(url.strip())
    except ValueError:
        return False
    return (parsed.hostname or "").lower() == "api.anthropic.com" or parsed.path.rstrip("/").endswith("/messages")


def messages_endpoint(base_url: str) -> str:
    """Normalize a base URL or path string to an Anthropic Messages endpoint."""
    if not isinstance(base_url, str):
        raise ValueError("Invalid Anthropic base URL.")
    parsed = urlsplit(base_url.strip())
    path = parsed.path.rstrip("/")
    if path.endswith("/messages"):
        new_path = path
    elif _VERSION_SEGMENT_RE.search(path):
        new_path = f"{path}/messages"
    else:
        new_path = f"{path}/v1/messages"
    return urlunsplit((parsed.scheme, parsed.netloc, new_path, "", ""))


def messages_path(base_url: str) -> str:
    """Return only the normalized request path for HTTPSConnection.request."""
    return urlsplit(messages_endpoint(base_url)).path


def _validate_api_key(api_key: str | bytes) -> str:
    if isinstance(api_key, bytes):
        try:
            key = api_key.decode("ascii")
        except UnicodeError:
            raise ValueError("Invalid Anthropic API key.") from None
    else:
        key = api_key
    if not isinstance(key, str) or not _API_KEY_RE.fullmatch(key):
        raise ValueError("Invalid Anthropic API key.")
    return key


def build_request(
    model: str, prompt: str, api_key: str | bytes, max_tokens: int = DEFAULT_MAX_TOKENS
) -> tuple[dict[str, str], str]:
    """Validate inputs and return Anthropic (headers, json_body)."""
    if not isinstance(model, str) or not model.strip():
        raise ValueError("Invalid Anthropic model.")
    if not isinstance(prompt, str):
        raise ValueError("Invalid Anthropic prompt.")
    if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens < 1:
        raise ValueError("Invalid Anthropic max_tokens.")
    key = _validate_api_key(api_key)
    headers = {"x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json"}
    body = json.dumps({"model": model.strip(), "max_tokens": max_tokens, "messages": [{"role": "user", "content": prompt}]})
    return headers, body

def _normalize_secret(api_key: str | bytes | None) -> str:
    if isinstance(api_key, bytes):
        return api_key.decode("utf-8", errors="ignore")
    return api_key if isinstance(api_key, str) else ""

def _redact(text: str, secret: str) -> str:
    return text.replace(secret, "[REDACTED]") if secret else text

def _safe_json(payload_bytes: bytes | bytearray | str | None):
    if not isinstance(payload_bytes, (bytes, bytearray, str)):
        return None
    try:
        raw = bytes(payload_bytes).decode("utf-8") if isinstance(payload_bytes, (bytes, bytearray)) else payload_bytes
        return json.loads(raw)
    except (UnicodeError, ValueError, TypeError, RecursionError):
        return None

def _is_quota_error(data) -> bool:
    error = data.get("error") if isinstance(data, dict) else None
    if not isinstance(error, dict):
        return False
    return any(
        isinstance(error.get(k), str) and any(m in error[k].lower() for m in _QUOTA_MARKERS)
        for k in ("type", "code", "message")
    )


def parse_response(
    status: int, payload_bytes: bytes | bytearray | str | None, api_key: str | bytes = ""
) -> tuple[int, str, str | None]:
    """Map an Anthropic HTTP response to (exit_code, reason, redacted_text)."""
    secret = _normalize_secret(api_key)
    if isinstance(status, bool) or not isinstance(status, int):
        return 1, "ERROR", None
    if status in (401, 403):
        return 1, "AUTH", None
    if status == 529:
        return 75, "QUOTA", None
    if status == 429:
        return (75, "QUOTA", None) if _is_quota_error(_safe_json(payload_bytes)) else (1, "ERROR", None)
    if status != 200:
        return 1, "ERROR", None
    data = _safe_json(payload_bytes)
    content = data.get("content") if isinstance(data, dict) else None
    if not isinstance(content, list):
        return 1, "ERROR", None
    parts = [
        block["text"] for block in content
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
    ]
    return (0, "OK", _redact("".join(parts), secret)) if parts else (1, "ERROR", None)


def run_anthropic_chat(
    endpoint: str, api_key: str | bytes, model: str, prompt: str, timeout_s: float, https_request, max_body: int
) -> tuple[int, str, str | None]:
    """Send a single Anthropic Messages request over an injected HTTPS transport."""
    if not isinstance(model, str) or not model.strip() or not isinstance(prompt, str):
        return 1, "ERROR", None
    try:
        origin, _ = parse_https_endpoint(endpoint)
        key = _validate_api_key(api_key)
    except (CredentialError, ValueError):
        return 75, "UNAVAILABLE", None
    try:
        headers, body = build_request(model, prompt, key)
        path = messages_path(endpoint)
        status, _, payload = https_request(origin, "POST", path, key, timeout_s, max_body, body=body, headers=headers)
        if not isinstance(payload, (bytes, bytearray)) or len(payload) > max_body:
            return 1, "ERROR", None
        return parse_response(status, payload, key)
    except TimeoutError:
        return 124, "TIMEOUT", None
    except (OSError, HTTPException, ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, RecursionError):
        return 1, "ERROR", None
