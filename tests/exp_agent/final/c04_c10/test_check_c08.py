"""C08 final tests: service wrapper over three full runs.

Each test runs ``scripts/exp_agent/final/check_c08.py`` as a subprocess and
asserts on the emitted JSON. No test writes a verdict file.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
CHECKER = ROOT / "scripts" / "exp_agent" / "final" / "check_c08.py"
WRAPPED = ROOT / "scripts" / "exp_agent" / "check_c05.py"
VERIFY = ROOT / ".opencode" / "state" / "verifier-team-exp-agent-v2" / "verify-08.md"


def _run() -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CHECKER)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=900,
        check=False,
    )


def test_dependencies_exist() -> None:
    assert CHECKER.is_file()
    assert WRAPPED.is_file()
    assert VERIFY.is_file()


def test_c08_final_passes() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    assert report["checker"] == "c08-service-final"
    assert report["status"] == "passed"
    assert report["pass"] is True
    assert "problems" not in report


def test_c08_three_runs_and_thresholds() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    checks = report["checks"]
    assert checks["runs_3"] is True
    assert checks["threshold_requests_100"] is True
    assert checks["threshold_sessions_8"] is True
    assert checks["all_run_ok"] is True
    assert checks["run1_boot_ms<=5000"] is True
    assert checks["run2_100_requests_0_errors"] is True
    assert checks["run3_p95_ms<=300"] is True
