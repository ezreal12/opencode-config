"""C09 final tests: 8 concurrent sessions, 0 errors, at least 100 rps.

Each test runs ``scripts/exp_agent/final/check_c09.py`` as a subprocess and
asserts on the emitted JSON. No test writes a verdict file.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
CHECKER = ROOT / "scripts" / "exp_agent" / "final" / "check_c09.py"
SERVER = ROOT / "exp_agent" / "service" / "server.py"
VERIFY = ROOT / ".opencode" / "state" / "verifier-team-exp-agent-v2" / "verify-09.md"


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
    assert SERVER.is_file()
    assert VERIFY.is_file()


def test_c09_final_passes() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    assert report["checker"] == "c09-service-queue-final"
    assert report["status"] == "passed"
    assert report["pass"] is True
    assert "problems" not in report


def test_c09_queue_contract() -> None:
    run = _run()
    assert run.returncode == 0, run.stderr or run.stdout
    report = json.loads(run.stdout)
    checks = report["checks"]
    observed = report["observed"]
    assert observed["sessions"] == 8
    assert observed["requests"] == 240
    assert observed["errors"] == 0
    assert observed["rps"] >= 100.0
    assert checks["sessions_8"] is True
    assert checks["requests_240"] is True
    assert checks["load_errors_0"] is True
    assert checks["rps_ge_100"] is True
    assert checks["queue_failed_0"] is True
