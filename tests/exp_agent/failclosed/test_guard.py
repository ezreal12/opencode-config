"""Fail-closed guard tests.

Run with::

    python -m pytest tests/exp_agent/failclosed -q
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.failclosed.guard import (  # noqa: E402
    DB_CORRUPT,
    DB_LOCKED,
    FAILURE_MODES,
    FailClosedGuard,
    GuardInput,
    build_cases,
    run_cases,
)

SIGNALS = {
    "service_down": GuardInput(service_ok=False),
    "model_missing": GuardInput(model_ok=False),
    "timeout": GuardInput(timed_out=True),
    "invalid_output": GuardInput(invalid_output=True),
    "db_locked": GuardInput(db_state=DB_LOCKED),
    "db_corrupt": GuardInput(db_state=DB_CORRUPT),
}


@pytest.mark.parametrize("mode", FAILURE_MODES)
def test_each_mode_blocks_before_model(mode: str) -> None:
    calls: list[int] = []

    def probe() -> None:
        calls.append(1)

    guard = FailClosedGuard(model_probe=probe)
    decision = guard.evaluate(SIGNALS[mode])

    assert decision.blocked is True
    assert decision.allowed is False
    assert decision.mode == mode
    assert decision.model_requests == 0
    assert guard.model_requests == 0
    assert calls == []


@pytest.mark.parametrize("mode", FAILURE_MODES)
def test_each_mode_appears_five_times(mode: str) -> None:
    cases = build_cases()
    assert sum(1 for case in cases if case.mode == mode) == 5


def test_build_cases_returns_thirty_unique_cases() -> None:
    cases = build_cases()
    assert len(cases) == 30
    assert len({case.case_id for case in cases}) == 30


def test_run_cases_blocks_all_and_makes_no_model_request() -> None:
    result = run_cases(build_cases())

    assert result["total"] == 30
    assert result["blocked"] == 30
    assert result["blocked_pct"] == 100.0
    assert result["model_requests"] == 0
    assert result["mode_matches"] == 30
    assert result["mode_counts"] == {mode: 5 for mode in FAILURE_MODES}
    assert all(record["blocked"] is True for record in result["records"])
    assert all(record["model_requests"] == 0 for record in result["records"])


def test_allowed_signal_calls_probe_once() -> None:
    calls: list[int] = []

    def probe() -> None:
        calls.append(1)

    guard = FailClosedGuard(model_probe=probe)
    decision = guard.evaluate(GuardInput())

    assert decision.blocked is False
    assert decision.mode is None
    assert guard.model_requests == 1
    assert calls == [1]


def test_service_down_wins_over_db_locked() -> None:
    guard = FailClosedGuard(model_probe=lambda: None)
    decision = guard.evaluate(GuardInput(service_ok=False, db_state=DB_LOCKED))

    assert decision.blocked is True
    assert decision.mode == "service_down"
    assert guard.model_requests == 0


def test_unknown_db_state_is_rejected() -> None:
    with pytest.raises(ValueError):
        GuardInput(db_state="unknown")


def test_invalid_repetitions_are_rejected() -> None:
    with pytest.raises(ValueError):
        build_cases(0)
