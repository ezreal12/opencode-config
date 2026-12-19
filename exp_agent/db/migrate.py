"""Idempotent schema migration for the experience store.

The migration is intentionally tiny for wave 1: one version that creates the
relational table, the FTS5 index, the sqlite-vec table, and the indexes. The
version is stored in ``PRAGMA user_version`` so a future migration can branch
on it.
"""

from __future__ import annotations

import argparse
import sqlite3
import sys

from .schema import create_schema, load_sqlite_vec

SCHEMA_VERSION = 1


def current_version(conn: sqlite3.Connection) -> int:
    row = conn.execute("PRAGMA user_version").fetchone()
    return int(row[0]) if row else 0


def apply_schema(conn: sqlite3.Connection, with_vec: bool = True) -> int:
    """Apply the schema and stamp ``SCHEMA_VERSION``. Idempotent."""
    create_schema(conn, with_vec=with_vec)
    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    conn.commit()
    return current_version(conn)


def migrate(db_path: str = ":memory:", with_vec: bool = True) -> int:
    """Open ``db_path``, apply the schema, and return the schema version."""
    conn = sqlite3.connect(db_path)
    try:
        conn.row_factory = sqlite3.Row
        if db_path != ":memory:":
            conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return apply_schema(conn, with_vec=with_vec)
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Apply the experience DB schema")
    parser.add_argument("db_path", help="path to the SQLite database file")
    parser.add_argument(
        "--no-vec",
        action="store_true",
        help="skip the sqlite-vec virtual table (base tables only)",
    )
    args = parser.parse_args(argv)

    version = migrate(args.db_path, with_vec=not args.no_vec)
    print(f"schema_version={version}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
