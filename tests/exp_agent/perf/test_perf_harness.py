"""Tests for the 100k/384-dim performance harness (task f08 / C17).

The harness itself is exercised by ``scripts/exp_agent/final/check_c17.py``.
These tests cover the frozen contract cheaply: the constants, the 384-dim
vector builder, and the metrics document when a run has produced one.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
HARNESS = ROOT / "tests" / "exp_agent" / "perf" / "perf_100k.py"
METRICS = ROOT / "artifacts" / "exp_agent" / "perf" / "metrics.json"


def _load_harness():
    spec = importlib.util.spec_from_file_location("perf_100k_harness", HARNESS)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_harness_constants() -> None:
    module = _load_harness()
    assert module.EMBED_DIM == 384
    assert module.LIMIT_ROWS == 100_000
    assert module.LIMIT_P95_MS == 300.0
    assert module.LIMIT_DB_MB == 300.0
    assert module.DEFAULT_SESSIONS == 8


def test_vector_builder_is_384_dim() -> None:
    module = _load_harness()
    vector = module._vector(17)
    assert len(vector) == 384
    assert all(isinstance(value, float) for value in vector)
    assert module._vector(0) != module._vector(1)


def test_metrics_document_contract() -> None:
    if not METRICS.is_file():
        pytest.skip(f"no metrics document yet: {METRICS}")
    metrics = json.loads(METRICS.read_text(encoding="utf-8"))
    assert metrics["with_vec"] is True
    assert metrics["vec_dim"] == 384
    assert metrics["rows"] == 100_000
    assert metrics["vec_rows"] == 100_000
    assert metrics["db_size_mb"] <= 300.0
    assert metrics["p95_ms"] <= 300.0
    assert metrics["sessions"]["count"] == 8
    assert metrics["sessions"]["errors"] == 0
