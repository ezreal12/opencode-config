"""C10 final tests: fail-closed wrapper (30/30 blocked, 0 model requests).

Each test runs ``scripts/exp_agent/final/check_c10.py`` as a subprocess and
asserts on the emitted JSON. No test writes a verdict file.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
CHECKER = ROOT / "scripts" / "exp_agent" / "final" / "check_c10.py"
WRAPPED = ROOT / "scripts" / "exp_agent" / "check_c06.py"
VERIFY = ROOT / ".opencode" / "state" / "verifier-team-exp-agent-v2" / "verify-10.md"


def _run() -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(CHECKER)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=240,
        check=False,
    )


def test_dependencies_exist() -> None:
    assert CHECKER.is_file()
    assert WRAPPED.is_file()
    assert VERIFY.is_file()


def test_c10_final_passes() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    assert report["checker"] == "c10-failclosed-final"
    assert report["status"] == "passed"
    assert report["pass"] is True
    assert "problems" not in report


def test_c10_frozen_values() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    checks = report["checks"]
    observed = report["observed"]
    assert observed["cases"] == 30
    assert observed["blocked"] == 30
    assert observed["model_requests"] == 0
    assert observed["blocked_pct"] == 100.0
    assert checks["cases_30"] is True
    assert checks["blocked_30"] is True
    assert checks["model_requests_0"] is True
    assert checks["blocked_pct_100"] is True
