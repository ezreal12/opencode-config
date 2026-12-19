"""Request queue and metrics tests."""

from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.service.queue import Metrics, RequestQueue  # noqa: E402


def test_queue_runs_every_task_on_four_workers() -> None:
    pool = RequestQueue(4)
    try:
        futures = [
            pool.submit(lambda value=index: (time.sleep(0.005), value)[1])
            for index in range(20)
        ]
        results = [future.result(timeout=5.0) for future in futures]
        snapshot = pool.snapshot()
    finally:
        pool.close(timeout=5.0)

    assert results == list(range(20))
    assert snapshot["workers"] == 4
    assert snapshot["submitted"] == 20
    assert snapshot["completed"] == 20
    assert snapshot["failed"] == 0
    assert snapshot["max_waiting"] >= 1


def test_queue_reports_a_failed_task() -> None:
    pool = RequestQueue(2)
    try:
        def boom() -> None:
            raise ValueError("worker failure")

        future = pool.submit(boom)
        with pytest.raises(ValueError):
            future.result(timeout=5.0)
        time.sleep(0.05)
        snapshot = pool.snapshot()
    finally:
        pool.close(timeout=5.0)

    assert snapshot["completed"] == 1
    assert snapshot["failed"] == 1


def test_metrics_nearest_rank_percentiles() -> None:
    metrics = Metrics()
    for value in range(1, 101):
        metrics.record(float(value))

    snapshot = metrics.snapshot()
    assert snapshot["requests"] == 100
    assert snapshot["errors"] == 0
    assert snapshot["p50_ms"] == 50.0
    assert snapshot["p95_ms"] == 95.0

    metrics.record(10.0, ok=False, health=True)
    updated = metrics.snapshot()
    assert updated["errors"] == 1
    assert updated["health_ms"] == 10.0
