#!/usr/bin/env python3
"""Contract tests for the w18 experience performance report.

These tests do not re-run the real model. They validate the recorded run:
percentile math, the row/char budget, the p95 verdict consistency, the hang
probe, and the cold-start record.

Run:
    python -m pytest tests/experience-performance -q
"""

from __future__ import annotations

import csv
import json
import math
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
ART_DIR = REPO_ROOT / "artifacts" / "experience-performance-2026-12-05"
MEASUREMENTS = ART_DIR / "measurements.json"
REQUESTS = ART_DIR / "requests.csv"

sys.path.insert(0, str(Path(__file__).resolve().parent))

from perf_probe import P95_LIMIT_MS, percentile, FINAL_POLICY  # noqa: E402


def load_measurements() -> dict:
    if not MEASUREMENTS.exists():
        pytest.skip(f"{MEASUREMENTS} not generated yet")
    return json.loads(MEASUREMENTS.read_text(encoding="utf-8"))


def load_requests() -> list[dict]:
    if not REQUESTS.exists():
        pytest.skip(f"{REQUESTS} not generated yet")
    with open(REQUESTS, "r", encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


def test_percentile_matches_nearest_rank():
    values = list(range(1, 101))
    assert percentile(values, 0.50) == 50
    assert percentile(values, 0.95) == 95
    assert percentile([7], 0.95) == 7
    assert percentile([], 0.95) == 0.0
    assert percentile([3, 1, 2], 0.50) == 2


def test_measurements_declare_the_pre_registered_limits():
    data = load_measurements()
    limits = data["limits"]
    assert limits["p95_ms_max"] == 300.0
    assert limits["max_rows"] == 3
    assert limits["max_chars"] == 1200
    assert limits["token_limit"] is None
    assert len(limits["sources"]) >= 2
    assert data["split"] == "validation"
    assert data["queries"] == 25


def test_every_policy_has_samples_and_a_complete_aggregate():
    data = load_measurements()
    for name in ("rerank_crossencoder", "baseline_budget", "baseline_current"):
        policy = data["policies"][name]
        assert policy["samples"] == 125
        assert policy["queries"] == 25
        assert policy["failures"] == []
        for key in ("p50_ms", "p95_ms", "avg_rows", "avg_tokens", "avg_chars"):
            assert policy[key] is not None


def test_reported_p95_matches_the_request_samples():
    data = load_measurements()
    requests = load_requests()
    for name in ("rerank_crossencoder", "baseline_budget", "baseline_current"):
        samples = [
            float(row["elapsed_ms"])
            for row in requests
            if row["policy"] == name
        ]
        assert len(samples) == 125
        recomputed = round(percentile(samples, 0.95), 3)
        assert math.isclose(recomputed, data["policies"][name]["p95_ms"], abs_tol=0.001)


def test_selected_policy_respects_the_row_and_char_budget():
    data = load_measurements()
    selected = data["policies"][FINAL_POLICY]
    assert selected["budget_ok"] is True
    assert selected["all_active"] is True
    assert selected["max_rows"] <= 3
    assert selected["max_chars"] <= 1200
    for row in load_requests():
        if row["policy"] != FINAL_POLICY:
            continue
        assert int(row["count"]) <= 3
        assert int(row["chars"]) <= 1200
        assert row["all_active"] == "True"


def test_verdict_is_consistent_with_the_measured_p95():
    data = load_measurements()
    selected_p95 = data["policies"][FINAL_POLICY]["p95_ms"]
    verdict = data["verdict"]
    assert verdict["p95_ok"] == (selected_p95 <= P95_LIMIT_MS)
    assert verdict["budget_ok"] is True
    assert verdict["request_failures"] == 0
    expected = "PASS" if selected_p95 <= P95_LIMIT_MS else "FAIL"
    assert verdict["steady_state"] == expected


def test_hang_probe_rejected_within_both_bounds():
    data = load_measurements()
    hang = data["hang_timeout"]
    assert hang["ok"] is True
    cases = {case["case"]: case for case in hang["cases"]}
    assert set(cases) == {"configured_500ms", "production_default_10000ms"}
    for case in cases.values():
        assert case["rejected"] is True
        assert case["code"] == "EXP_FETCH_TIMEOUT"
        assert case["withinBound"] is True
        assert case["elapsedMs"] <= case["timeoutMs"] + 2000


def test_cold_start_is_recorded():
    data = load_measurements()
    cold = data["cold_start"]
    if cold.get("skipped"):
        pytest.skip("cold start is measured by tests/experience-service/cold_start_probe.py")
    assert cold["started"] is True
    assert cold["elapsed_ms"] is not None
    assert cold["fetch_timeout_ms"] == 10000
    assert isinstance(cold["exceeded_fetch_timeout"], bool)
    data = load_measurements()
    cold = data["cold_start"]
    assert cold["started"] is True
    assert cold["elapsed_ms"] is not None
    assert cold["fetch_timeout_ms"] == 10000
    assert isinstance(cold["exceeded_fetch_timeout"], bool)
