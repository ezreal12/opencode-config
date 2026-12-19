"""Experience service endpoint and lifecycle tests.

The service uses the deterministic hash embedder (``allow_models=False``), so
these tests need no model download and no network.
"""

from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.service.server import (  # noqa: E402
    ExperienceService,
    ServiceAlreadyRunning,
    acquire_singleton_lock,
    release_singleton_lock,
    wait_for_health,
)


def _temp_db() -> Path:
    handle, raw_path = tempfile.mkstemp(prefix="exp-agent-test-", suffix=".sqlite3")
    os.close(handle)
    return Path(raw_path)


def _cleanup(db: Path) -> None:
    for suffix in ("", "-wal", "-shm", ".lock", ".stale.lock"):
        Path(str(db) + suffix).unlink(missing_ok=True)


def _request(
    service: ExperienceService,
    method: str,
    path: str,
    body: Any = None,
    *,
    timeout: float = 5.0,
) -> tuple[int, dict[str, Any]]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        service.url + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return int(response.status), json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        return int(exc.code), json.loads(raw) if raw else {}


@pytest.fixture()
def service() -> ExperienceService:
    db = _temp_db()
    instance = ExperienceService(
        db,
        host="127.0.0.1",
        port=0,
        workers=4,
        lock_path=str(db) + ".lock",
        allow_models=False,
    )
    instance.start(wait=True, timeout_s=30.0)
    try:
        yield instance
    finally:
        instance.stop()
        _cleanup(db)


def _learn(service: ExperienceService, trigger: str = "tool error") -> int:
    status, payload = _request(
        service,
        "POST",
        "/learn",
        {
            "trigger": trigger,
            "action_id": "retry",
            "action_text": "retry once",
            "domain": ["ops"],
            "tags": ["errors"],
            "confidence": 0.8,
        },
    )
    assert status == 201, payload
    return int(payload["id"])


def test_health_reports_workers_database_and_vector(service: ExperienceService) -> None:
    status, payload = _request(service, "GET", "/health")
    assert status == 200
    assert payload["ok"] is True
    assert payload["db"] == "ok"
    assert payload["workers"] == 4
    assert payload["vector"] is True


def test_learn_review_and_retrieve_flow(service: ExperienceService) -> None:
    exp_id = _learn(service)

    status, learned = _request(service, "GET", "/learned?status=candidate")
    assert status == 200, learned
    assert learned["count"] == 1
    assert learned["items"][0]["id"] == exp_id

    # A candidate is never injected.
    status, before = _request(service, "GET", "/retrieve?query=retry+once")
    assert status == 200, before
    assert [item["id"] for item in before["items"]] == []

    status, approved = _request(
        service, "POST", "/review", {"id": exp_id, "action": "approve"}
    )
    assert status == 200
    assert approved["item"]["status"] == "active"

    status, after = _request(service, "GET", "/retrieve?query=retry+once")
    assert status == 200, after
    assert exp_id in [item["id"] for item in after["items"]]

    status, retired = _request(
        service, "POST", "/review", {"id": exp_id, "action": "retire"}
    )
    assert status == 200
    assert retired["item"]["status"] == "retired"

    status, gone = _request(service, "GET", "/retrieve?query=retry+once")
    assert status == 200
    assert [item["id"] for item in gone["items"]] == []


def test_metrics_counts_requests(service: ExperienceService) -> None:
    _learn(service)
    status, metrics = _request(service, "GET", "/metrics")
    assert status == 200
    assert metrics["workers"] == 4
    assert metrics["requests"] >= 2
    assert metrics["errors"] == 0
    assert metrics["queue"]["submitted"] >= 1


def test_invalid_payload_and_bad_transition(service: ExperienceService) -> None:
    status, payload = _request(service, "POST", "/learn", {})
    assert status == 400
    assert payload["ok"] is False

    status, payload = _request(
        service, "POST", "/review", {"id": 999_999, "action": "approve"}
    )
    assert status == 404

    exp_id = _learn(service)
    status, _ = _request(service, "POST", "/review", {"id": exp_id, "action": "approve"})
    assert status == 200
    status, payload = _request(
        service, "POST", "/review", {"id": exp_id, "action": "approve"}
    )
    assert status == 409
    assert payload["error"] == "invalid_transition"


def test_singleton_lock_blocks_a_second_process(service: ExperienceService) -> None:
    with pytest.raises(ServiceAlreadyRunning):
        acquire_singleton_lock(service.lock_path)

    # A stale lock (dead pid, old timestamp) is reclaimed.
    stale = Path(str(service.db_path) + ".stale.lock")
    stale.write_text(json.dumps({"pid": 2_147_483_647, "ts": time.time() - 3_600}), encoding="utf-8")
    try:
        info = acquire_singleton_lock(stale)
        assert info["reclaimed"] is True
        assert release_singleton_lock(stale, pid=info["pid"]) is True
    finally:
        stale.unlink(missing_ok=True)


def test_shutdown_and_restart_on_the_same_port(service: ExperienceService) -> None:
    port = service.port
    host = service.host
    db = Path(service.db_path)
    service.stop()
    assert wait_for_health(host, port, timeout_s=0.3) is False

    restarted = ExperienceService(
        db,
        host=host,
        port=port,
        workers=4,
        lock_path=str(db) + ".lock",
        allow_models=False,
    )
    restarted.start(wait=True, timeout_s=30.0)
    try:
        status, payload = _request(restarted, "GET", "/health")
        assert status == 200
        assert payload["ok"] is True
        assert restarted.port == port
    finally:
        restarted.stop()


def test_port_is_reported_in_use_while_running(service: ExperienceService) -> None:
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        with pytest.raises(OSError):
            probe.bind((service.host, service.port))
    finally:
        probe.close()
