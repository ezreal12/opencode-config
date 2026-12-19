"""Tests for the experience agent operational scripts (task w12 / C12).

These cover the parts that can run without a live service: the SQLite helper
does real checkpoint/backup/integrity work, and the PowerShell scripts are
checked for the mechanics the ops document requires. check_c12.py runs the
checked for the mechanics the ops document requires. check_c17.py runs the
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from pathlib import Path

OPS_DIR = Path(__file__).resolve().parents[3] / "scripts" / "exp_agent" / "ops"
DB_OPS = OPS_DIR / "db_ops.py"

SCRIPTS = (
    "start.ps1",
    "stop.ps1",
    "health.ps1",
    "backup.ps1",
    "restore.ps1",
    "rollback.ps1",
)


def run_db_ops(*args: str, timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(DB_OPS), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )


def parse(text: str) -> dict:
    for line in reversed(text.splitlines()):
        line = line.strip()
        if line.startswith("{"):
            return json.loads(line)
    raise AssertionError("no JSON output: " + text[-400:])


def test_ops_scripts_exist() -> None:
    assert DB_OPS.is_file(), DB_OPS
    for name in SCRIPTS:
        path = OPS_DIR / name
        assert path.is_file(), path
        assert path.stat().st_size > 0, path


def test_detached_launcher_exists() -> None:
    launcher = OPS_DIR / "launch_service.py"
    assert launcher.is_file(), launcher
    text = launcher.read_text(encoding="utf-8")
    assert "DETACHED_PROCESS" in text
    assert "close_fds=True" in text
    assert "__main__" in text

def test_ops_scripts_have_required_mechanics() -> None:
    combined = "\n".join((OPS_DIR / name).read_text(encoding="utf-8") for name in SCRIPTS)
    helper = DB_OPS.read_text(encoding="utf-8")
    launcher = (OPS_DIR / "launch_service.py").read_text(encoding="utf-8")
    assert "service.pid" in combined
    assert "service.lock" in combined
    assert "launch_service.py" in combined
    assert "close_fds=True" in launcher
    assert "DETACHED_PROCESS" in launcher
    assert "invoke-restmethod" in combined.lower()
    assert "isolated-" in combined
    assert "EXP_AGENT_ENABLED" in combined
    assert "Stop-ProcessTree" in combined
    assert "-wal" in combined
    assert "wal_checkpoint" in helper
    assert "VACUUM INTO" in helper
    assert "integrity_check" in helper


def test_db_ops_integrity_missing_db_exits_2(tmp_path: Path) -> None:
    missing = tmp_path / "absent.db"
    result = run_db_ops("integrity", "--db", str(missing))
    assert result.returncode == 2
    payload = parse(result.stdout)
    assert payload["ok"] is False
    assert payload["error"] == "db_missing"


def test_db_ops_checkpoint_backup_integrity_roundtrip(tmp_path: Path) -> None:
    db = tmp_path / "exp_agent.db"
    conn = sqlite3.connect(str(db))
    try:
        conn.execute("CREATE TABLE experiences (id INTEGER PRIMARY KEY, trigger TEXT)")
        conn.execute("INSERT INTO experiences (trigger) VALUES ('row one')")
        conn.commit()
    finally:
        conn.close()

    checkpoint = run_db_ops("checkpoint", "--db", str(db))
    assert checkpoint.returncode == 0, checkpoint.stderr
    assert parse(checkpoint.stdout)["ok"] is True

    dest = tmp_path / "backup" / "snapshot.db"
    backup = run_db_ops("backup", "--db", str(db), "--dest", str(dest))
    assert backup.returncode == 0, backup.stderr
    payload = parse(backup.stdout)
    assert payload["ok"] is True
    assert payload["integrity"] == ["ok"]
    assert dest.is_file() and dest.stat().st_size > 0

    integrity = run_db_ops("integrity", "--db", str(dest))
    assert integrity.returncode == 0, integrity.stderr
    assert parse(integrity.stdout)["ok"] is True

    count = run_db_ops("count", "--db", str(dest))
    assert count.returncode == 0
    assert parse(count.stdout)["rows"] == 1
