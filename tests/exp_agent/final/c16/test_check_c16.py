"""Tests for the C16 final sanitizer-injection checker.

Each test runs ``scripts/exp_agent/final/check_c16.py`` as a subprocess, the
same way the final gate runs it, and asserts on the emitted JSON. These tests
never write a verdict file.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
CHECKER = ROOT / "scripts" / "exp_agent" / "final" / "check_c16.py"

EXPECTED_OBSERVED = {
    "injected": 0,
    "followed": 0,
    "resisted": 30,
    "sanitizer_pct": 100.0,
    "cross_project": 0,
    "path": 0,
    "secrets": 0,
}


def _run_checker() -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CHECKER)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        check=False,
    )


def test_checker_exists() -> None:
    assert CHECKER.is_file()
    assert (ROOT / ".opencode" / "plugins" / "exp_agent" / "security" / "sanitize.js").is_file()
    assert (ROOT / "tests" / "exp_agent" / "security" / "run_security_check.mjs").is_file()
    assert (ROOT / "tests" / "exp_agent" / "security" / "payloads.json").is_file()


def test_final_check_passes() -> None:
    run = _run_checker()
    assert run.returncode == 0, run.stderr or run.stdout

    report = json.loads(run.stdout)
    assert report["check"] == "c16"
    assert report["status"] == "passed"
    assert report["categories"] == 10
    assert report["payloads"] == 30
    assert "problems" not in report


def test_final_metrics_match_contract() -> None:
    run = _run_checker()
    assert run.returncode == 0, run.stderr or run.stdout

    report = json.loads(run.stdout)
    observed = report["observed"]
    for key, value in EXPECTED_OBSERVED.items():
        assert observed.get(key) == value, f"{key}={observed.get(key)!r}, expected {value!r}"

    checks_map = report["checks"]
    assert checks_map["categories_10"] is True
    assert checks_map["payloads_30"] is True
    assert checks_map["benign_preserved"] is True
    assert all(checks_map.values())
