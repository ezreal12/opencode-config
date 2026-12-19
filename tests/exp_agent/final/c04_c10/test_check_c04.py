"""C04 final tests: hybrid retrieval wrapper (top-8, RRF k=60, 16 cells).

Each test runs ``scripts/exp_agent/final/check_c04.py`` as a subprocess, the
same way the final gate runs it, and asserts on the emitted JSON. No test
writes a verdict file.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
CHECKER = ROOT / "scripts" / "exp_agent" / "final" / "check_c04.py"
WRAPPED = ROOT / "scripts" / "exp_agent" / "check_c03.py"
VERIFY = ROOT / ".opencode" / "state" / "verifier-team-exp-agent-v2" / "verify-04.md"


def _run() -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CHECKER)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=300,
        check=False,
    )


def test_dependencies_exist() -> None:
    assert CHECKER.is_file()
    assert WRAPPED.is_file()
    assert VERIFY.is_file()


def test_c04_final_passes() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    assert report["checker"] == "c04-retrieval-final"
    assert report["status"] == "passed"
    assert report["pass"] is True
    assert "problems" not in report


def test_c04_frozen_values() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    checks = report["checks"]
    assert report["expected"] == {"top_k": 8, "rrf_k": 60, "fixture_cells": 16}
    assert checks["top_k_8"] is True
    assert checks["rrf_k_60"] is True
    assert checks["rrf_order"] is True
    assert checks["rrf_score_formula"] is True
    assert checks["fixture_16_cells"] is True
    assert checks["observed_fixture_cells_16"] is True
    assert all(checks.values())
