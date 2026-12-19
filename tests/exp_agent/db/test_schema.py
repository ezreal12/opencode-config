"""Schema tests for wave 1 (experiences, FTS5, sqlite-vec, indexes)."""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.db import schema  # noqa: E402


@pytest.fixture()
def conn() -> sqlite3.Connection:
    connection = sqlite3.connect(":memory:")
    connection.row_factory = sqlite3.Row
    schema.create_schema(connection, with_vec=False)
    yield connection
    connection.close()


def table_names(connection: sqlite3.Connection) -> set[str]:
    rows = connection.execute(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view')"
    ).fetchall()
    return {row[0] for row in rows}


def index_names(connection: sqlite3.Connection) -> set[str]:
    rows = connection.execute(
        "SELECT name FROM sqlite_master WHERE type = 'index'"
    ).fetchall()
    return {row[0] for row in rows}


def test_experiences_has_eighteen_design_fields(conn: sqlite3.Connection) -> None:
    columns = [row[1] for row in conn.execute("PRAGMA table_info(experiences)")]
    assert len(columns) == 18
    assert tuple(columns) == schema.EXPERIENCE_FIELDS


def test_experiences_fts_is_fts5(conn: sqlite3.Connection) -> None:
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
        (schema.FTS_TABLE,),
    ).fetchone()
    assert row is not None
    assert "using fts5" in row["sql"].lower()


def test_experiences_fts_tracks_rows(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        INSERT INTO experiences(
            "trigger", mistake, action_text, tags, domain, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        """,
        ("deploy fails", "missing env", "check env first", '["ops"]', '["devops"]', 1),
    )
    hits = conn.execute(
        "SELECT rowid FROM experiences_fts WHERE experiences_fts MATCH ?",
        ("deploy",),
    ).fetchall()
    assert [row[0] for row in hits] == [1]


def test_indexes_exist(conn: sqlite3.Connection) -> None:
    existing = index_names(conn)
    missing = [name for name in schema.INDEX_NAMES if name not in existing]
    assert missing == []


def test_experiences_vec_is_sqlite_vec() -> None:
    pytest.importorskip("sqlite_vec")
    connection = sqlite3.connect(":memory:")
    try:
        schema.create_schema(connection, with_vec=True)
        assert schema.VEC_TABLE in table_names(connection)
        row = connection.execute(
            "SELECT sql FROM sqlite_master WHERE name=?", (schema.VEC_TABLE,)
        ).fetchone()
        assert row is not None
        assert "using vec0" in row[0].lower()
    finally:
        connection.close()


def test_missing_sqlite_vec_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    connection = sqlite3.connect(":memory:")
    real_import = __import__

    def fake_import(name: str, *args, **kwargs):
        if name == "sqlite_vec":
            raise ImportError("simulated missing sqlite_vec")
        return real_import(name, *args, **kwargs)

    try:
        monkeypatch.setattr("builtins.__import__", fake_import)
        with pytest.raises(schema.MissingDependency, match="sqlite_vec"):
            schema.load_sqlite_vec(connection)
    finally:
        connection.close()
