"""Synthetic bridge parity fixtures. Contains no credentials or real user data."""

from __future__ import annotations

import hashlib
import json


FAKE_POOLS = {
    "codex-demo": {"id": "codex-demo", "engine": "codex", "label": "Demo Codex"},
    "cline-demo": {"id": "cline-demo", "engine": "cline", "label": "Demo Cline"},
}
FAKE_PRIORITY = {"version": 1, "order": ["codex-demo", "cline-demo"], "hidden": []}
RULE_BYTES = {
    "lf": b"# Synthetic rule\n",
    "crlf": b"# Synthetic rule\r\n",
    "bom": b"\xef\xbb\xbf# Synthetic rule\r\n",
}
FAKE_METADATA = {
    "codex": {"provider": "codex", "account": "fixture-account"},
    "cline": {"provider": "cline", "profile": "fixture-profile"},
}


def rule_revision(state: str, current: bytes | None, parked: bytes | None) -> str:
    digest = hashlib.sha256(state.encode())
    for data in (current, parked):
        digest.update(b"-" if data is None else len(data).to_bytes(8, "big") + data)
    return digest.hexdigest()


def as_json() -> str:
    return json.dumps({"pools": FAKE_POOLS, "priority": FAKE_PRIORITY,
                       "rule": {key: value.decode("utf-8-sig") for key, value in RULE_BYTES.items()},
                       "metadata": FAKE_METADATA}, sort_keys=True)
