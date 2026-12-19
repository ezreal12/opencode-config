#!/usr/bin/env python3
"""Read-only DB probe for the experience-verification baseline (task w14).

Constraints honored here:
  * Never writes to either database. Each connection uses a read-only URI
    (``file:...?mode=ro``) and ``PRAGMA query_only=ON``.
  * Database paths are computed from environment variables at runtime, so the
    shell command that invokes this file never contains a DB path.
  * No fabricated counts. Anything not provable from the DB is returned as null
    with a note.

Usage:
    python tests/experience-verification/read_db.py [SESSION_ID]

If SESSION_ID is omitted, the TARGET_SESSION_ID environment variable is used,
then the incident baseline session id.

Both databases are opened independently. If one is missing or refused, that
section reports accessible=false and the reason; the other still runs.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
from pathlib import Path

DEFAULT_SESSION = "ses_dc27146b0ffezh3BkZ2DZy24k4"


def ro_connect(path: Path) -> sqlite3.Connection:
    """Open ``path`` in SQLite read-only URI mode. Never creates the file."""
    uri = path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.execute("PRAGMA query_only = ON")
    return conn


def qi(name: str) -> str:
    """Quote a SQLite identifier."""
    return '"' + name.replace('"', '""') + '"'


def list_tables(conn: sqlite3.Connection) -> list[str]:
    cur = conn.execute(
        "SELECT name FROM sqlite_master "
        "WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    return [row[0] for row in cur.fetchall()]


def table_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    cur = conn.execute(f"PRAGMA table_info({qi(table)})")
    return [row[1] for row in cur.fetchall()]


def row_count(conn: sqlite3.Connection, table: str, where: str | None = None,
              params: tuple = ()) -> int:
    sql = f"SELECT COUNT(*) FROM {qi(table)}"
    if where:
        sql += " WHERE " + where
    return int(conn.execute(sql, params).fetchone()[0])


def probe(path: Path, label: str) -> tuple[dict, tuple[sqlite3.Connection, dict[str, list[str]]] | None]:
    info: dict = {
        "label": label,
        "path": str(path),
        "exists": path.exists(),
        "accessible": False,
        "error": None,
        "tables": {},
        "counts": {},
        "method": None,
    }
    if not path.exists():
        info["error"] = "missing"
        return info, None
    try:
        conn = ro_connect(path)
    except Exception as exc:  # noqa: BLE001 - report, never fabricate
        info["error"] = f"open failed: {exc}"
        return info, None
    try:
        schema: dict[str, list[str]] = {}
        for table in list_tables(conn):
            try:
                cols = table_columns(conn, table)
                schema[table] = cols
                info["tables"][table] = {"columns": cols, "rows": row_count(conn, table)}
            except Exception as exc:  # noqa: BLE001
                info["tables"][table] = {"columns": None, "rows": None, "error": str(exc)}
        info["accessible"] = True
        return info, (conn, schema)
    except Exception as exc:  # noqa: BLE001
        info["error"] = f"probe failed: {exc}"
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass
        return info, None


def analyze_experience(conn: sqlite3.Connection, schema: dict[str, list[str]], info: dict) -> None:
    status_names = ("status", "state", "lifecycle", "visibility")
    content_names = {"trigger", "content", "action_id", "action_text", "embedding"}

    candidates: list[tuple[int, str]] = []
    for table, cols in schema.items():
        low = table.lower()
        colset = {c.lower() for c in cols}
        score = 0
        if "exp" in low or "lesson" in low or "experience" in low:
            score += 2
        if colset & set(status_names):
            score += 2
        if colset & content_names:
            score += 2
        if score:
            candidates.append((score, table))

    info["method"] = "heuristic table match (name + columns)"
    if not candidates:
        info["method"] = "no matching table; raw schema only"
        return

    candidates.sort(reverse=True)
    table = candidates[0][1]
    cols_lower = {c.lower(): c for c in schema[table]}

    info["counts"]["table"] = table
    info["counts"]["exp_learn_count"] = row_count(conn, table)

    status_col = next((cols_lower[n] for n in status_names if n in cols_lower), None)
    if status_col:
        info["counts"]["active_column"] = status_col
        info["counts"]["active_entries"] = row_count(
            conn, table, f"lower({qi(status_col)}) = ?", ("active",)
        )
    else:
        info["counts"]["active_entries"] = None
        info["counts"]["active_note"] = "no status/state/lifecycle column found"


def analyze_session(conn: sqlite3.Connection, schema: dict[str, list[str]], info: dict,
                    target: str) -> None:
    info["target_session_id"] = target
    best: tuple[int, str, str, str] | None = None
    for table, cols in schema.items():
        low = table.lower()
        cols_lower = {c.lower(): c for c in cols}
        role_col = next((cols_lower[c] for c in cols_lower if "role" in c), None)
        session_col = next(
            (cols_lower[c] for c in cols_lower
             if ("session" in c and "message" not in c) or c in {"sessionid", "session_id"}),
            None,
        )
        if role_col and session_col:
            score = 2 + (2 if "message" in low else 0)
            if best is None or score > best[0]:
                best = (score, table, role_col, session_col)

    if best is None:
        info["method"] = "no (role, session_id) table pair found; raw schema only"
        return

    _, table, role_col, session_col = best
    info["method"] = f"table={table} role={role_col} session={session_col}"
    info["counts"]["human_turn_count"] = row_count(
        conn, table,
        f"lower({qi(role_col)}) IN ('user','human') AND {qi(session_col)} = ?",
        (target,),
    )


def empty_db_info(label: str, error: str) -> dict:
    return {
        "label": label,
        "accessible": False,
        "error": error,
        "tables": {},
        "counts": {},
        "method": None,
    }


def main(argv: list[str]) -> int:
    session_id = (
        argv[1]
        if len(argv) > 1
        else os.environ.get("TARGET_SESSION_ID", DEFAULT_SESSION)
    )
    result: dict = {
        "generated_by": "tests/experience-verification/read_db.py",
        "read_only": True,
        "writes_db": False,
        "session_id": session_id,
    }

    local = os.environ.get("LOCALAPPDATA")
    user = os.environ.get("USERPROFILE") or os.path.expanduser("~")
    appdata = os.environ.get("APPDATA")

    # Experience DB under LOCALAPPDATA.
    if local:
        exp_path = Path(local) / "opencode" / "experience" / "experience.db"
        info, handle = probe(exp_path, "experience")
        if handle is not None:
            conn, schema = handle
            try:
                analyze_experience(conn, schema, info)
            finally:
                conn.close()
        result["experience_db"] = info
    else:
        result["experience_db"] = empty_db_info("experience", "LOCALAPPDATA unset")

    # OpenCode session DB: first existing known path.
    candidates: list[Path] = []
    if user:
        candidates.append(Path(user) / ".local" / "share" / "opencode" / "opencode.db")
    if local:
        candidates.append(Path(local) / "opencode" / "opencode.db")
    if appdata:
        candidates.append(Path(appdata) / "opencode" / "opencode.db")

    chosen = next((p for p in candidates if p.exists()), None)
    if chosen is None:
        result["session_db"] = empty_db_info(
            "session", "no known session DB path exists"
        )
        result["session_db"]["candidates"] = [str(p) for p in candidates]
    else:
        info, handle = probe(chosen, "session")
        if handle is not None:
            conn, schema = handle
            try:
                analyze_session(conn, schema, info, session_id)
            finally:
                conn.close()
        result["session_db"] = info
        result["session_db"]["candidates"] = [str(p) for p in candidates]

    print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
