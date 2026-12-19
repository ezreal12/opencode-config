"""SQLite schema for the experience store.

The design document (2026-12-02-experience-driven-agent-system.md, section
5.3) fixes the experience record fields. ``embedding`` is not a column of the
relational table: it lives in the sqlite-vec virtual table ``experiences_vec``.
That keeps the ``experiences`` table at the 18 declared fields.

Layout
------
experiences      relational record, 18 fields, one row per experience
experiences_fts  FTS5 keyword index over the text fields (external content)
experiences_vec  sqlite-vec ``vec0`` table keyed by experience id
indexes          status / project / lang / last_used / created_at / pinned

The embedding width follows the active model (design decision D2, wave-2):
``intfloat/multilingual-e5-small`` -> 384 is the serving default,
``BAAI/bge-m3`` -> 1024 is the recorded secondary model, and the
deterministic hash fixture -> 384. ``EMBEDDING_DIM`` is the hash-fixture
default; :func:`set_embedding_dim` switches the process-wide width that
``experiences_vec`` and the retrieval layer validate against. A database is
bound to one width, so changing models needs a fresh vector table and a
re-index, which the research note recommends anyway.
"""

from __future__ import annotations

import sqlite3
from typing import Iterable

EXPERIENCE_TABLE = "experiences"
FTS_TABLE = "experiences_fts"
VEC_TABLE = "experiences_vec"

EMBEDDING_DIM = 384

# Model id -> true output width. This is the single source of truth for every
# real-model path; the deterministic hash fixture keeps EMBEDDING_DIM (384).
MODEL_EMBEDDING_DIMS: dict[str, int] = {
    "BAAI/bge-m3": 1024,
    "intfloat/multilingual-e5-small": 384,
    "hash-fixture": EMBEDDING_DIM,
}


def embedding_dim_for(model_name: str | None, *, default: int | None = None) -> int:
    """Return the true vector width for ``model_name``.

    Unknown models fall back to ``default`` (or the current ``EMBEDDING_DIM``).
    Callers must never assume a single fixed width.
    """
    fallback = EMBEDDING_DIM if default is None else int(default)
    if not model_name:
        return fallback
    return int(MODEL_EMBEDDING_DIMS.get(str(model_name), fallback))


def set_embedding_dim(dim: int) -> int:
    """Set the process-wide vector width used by ``experiences_vec``.

    ``search`` reads ``schema.EMBEDDING_DIM`` at call time, so this updates the
    width that ``store_embedding`` / ``vector_search`` validate against.
    """
    global EMBEDDING_DIM
    resolved = int(dim)
    if resolved < 1:
        raise ValueError("embedding dim must be >= 1")
    EMBEDDING_DIM = resolved
    return resolved


def vec_table_dim(conn: sqlite3.Connection) -> int | None:
    """Return the width recorded in an existing ``experiences_vec`` table."""
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        (VEC_TABLE,),
    ).fetchone()
    sql = row[0] if row is not None else None
    if not sql:
        return None
    marker = "FLOAT["
    start = sql.upper().find(marker)
    if start < 0:
        return None
    start += len(marker)
    end = sql.find("]", start)
    if end < 0:
        return None
    try:
        return int(sql[start:end].strip())
    except ValueError:
        return None

# Order follows design doc section 5.3, minus ``embedding`` (stored in VEC_TABLE).
EXPERIENCE_FIELDS: tuple[str, ...] = (
    "id",
    "domain",
    "tags",
    "trigger",
    "mistake",
    "action_id",
    "action_text",
    "evidence",
    "source",
    "confidence",
    "wins",
    "losses",
    "status",
    "project_key",
    "lang",
    "created_at",
    "last_used",
    "pinned",
)

# Fixed vocabulary from the design document.
SOURCE_VALUES = ("auto", "agent", "user")
STATUS_VALUES = ("candidate", "active", "quarantined", "retired", "incomplete")

INDEX_NAMES: tuple[str, ...] = (
    "idx_experiences_status",
    "idx_experiences_project_key",
    "idx_experiences_lang",
    "idx_experiences_last_used",
    "idx_experiences_created_at",
    "idx_experiences_pinned",
    "idx_experiences_merge",
)


class MissingDependency(RuntimeError):
    """Raised when a required runtime dependency is not importable."""


def _source_check() -> str:
    values = ", ".join(f"'{value}'" for value in SOURCE_VALUES)
    return f"CHECK (source IN ({values}))"


def _status_check() -> str:
    values = ", ".join(f"'{value}'" for value in STATUS_VALUES)
    return f"CHECK (status IN ({values}))"


BASE_STATEMENTS: tuple[str, ...] = (
    f"""
    CREATE TABLE IF NOT EXISTS {EXPERIENCE_TABLE} (
        id          INTEGER PRIMARY KEY,
        domain      TEXT    NOT NULL DEFAULT '[]',
        tags        TEXT    NOT NULL DEFAULT '[]',
        "trigger"   TEXT    NOT NULL,
        mistake     TEXT    NOT NULL DEFAULT '',
        action_id   TEXT,
        action_text TEXT    NOT NULL DEFAULT '',
        evidence    TEXT    NOT NULL DEFAULT '',
        source      TEXT    NOT NULL DEFAULT 'agent' {_source_check()},
        confidence  REAL    NOT NULL DEFAULT 0.0,
        wins        INTEGER NOT NULL DEFAULT 0,
        losses      INTEGER NOT NULL DEFAULT 0,
        status      TEXT    NOT NULL DEFAULT 'candidate' {_status_check()},
        project_key TEXT,
        lang        TEXT    NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL,
        last_used   INTEGER,
        pinned      INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))
    )
    """,
    f"""
    CREATE VIRTUAL TABLE IF NOT EXISTS {FTS_TABLE} USING fts5(
        "trigger",
        mistake,
        action_text,
        tags,
        domain,
        content = '{EXPERIENCE_TABLE}',
        content_rowid = 'id',
        tokenize = 'unicode61 remove_diacritics 2'
    )
    """,
    f"""
    CREATE TRIGGER IF NOT EXISTS {EXPERIENCE_TABLE}_ai
    AFTER INSERT ON {EXPERIENCE_TABLE} BEGIN
        INSERT INTO {FTS_TABLE}(
            rowid, "trigger", mistake, action_text, tags, domain
        ) VALUES (
            new.id, new."trigger", new.mistake, new.action_text,
            new.tags, new.domain
        );
    END
    """,
    f"""
    CREATE TRIGGER IF NOT EXISTS {EXPERIENCE_TABLE}_ad
    AFTER DELETE ON {EXPERIENCE_TABLE} BEGIN
        INSERT INTO {FTS_TABLE}(
            {FTS_TABLE}, rowid, "trigger", mistake, action_text, tags, domain
        ) VALUES (
            'delete', old.id, old."trigger", old.mistake, old.action_text,
            old.tags, old.domain
        );
    END
    """,
    f"""
    CREATE TRIGGER IF NOT EXISTS {EXPERIENCE_TABLE}_au
    AFTER UPDATE ON {EXPERIENCE_TABLE} BEGIN
        INSERT INTO {FTS_TABLE}(
            {FTS_TABLE}, rowid, "trigger", mistake, action_text, tags, domain
        ) VALUES (
            'delete', old.id, old."trigger", old.mistake, old.action_text,
            old.tags, old.domain
        );
        INSERT INTO {FTS_TABLE}(
            rowid, "trigger", mistake, action_text, tags, domain
        ) VALUES (
            new.id, new."trigger", new.mistake, new.action_text,
            new.tags, new.domain
        );
    END
    """,
    "CREATE INDEX IF NOT EXISTS idx_experiences_status ON experiences(status)",
    "CREATE INDEX IF NOT EXISTS idx_experiences_project_key ON experiences(project_key)",
    "CREATE INDEX IF NOT EXISTS idx_experiences_lang ON experiences(lang)",
    "CREATE INDEX IF NOT EXISTS idx_experiences_last_used ON experiences(last_used)",
    "CREATE INDEX IF NOT EXISTS idx_experiences_created_at ON experiences(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_experiences_pinned ON experiences(pinned)",
    (
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_experiences_merge "
        'ON experiences(project_key, action_id, "trigger")'
    ),
)

def vec_statements(dim: int | None = None) -> tuple[str, ...]:
    """Build the ``vec0`` DDL for ``dim`` (default: current EMBEDDING_DIM)."""
    width = EMBEDDING_DIM if dim is None else int(dim)
    return (
        f"""
    CREATE VIRTUAL TABLE IF NOT EXISTS {VEC_TABLE} USING vec0(
        experience_id INTEGER PRIMARY KEY,
        embedding FLOAT[{width}] distance_metric = cosine
    )
    """,
    )


# Backwards-compatible default DDL (current width at import time).
VEC_STATEMENTS: tuple[str, ...] = vec_statements(EMBEDDING_DIM)


def load_sqlite_vec(conn: sqlite3.Connection) -> str | None:
    """Load the sqlite-vec extension into ``conn``.

    Raises ``MissingDependency`` with the attempted module name when the
    ``sqlite_vec`` package is not importable. We never emulate ``vec0``.
    """
    try:
        import sqlite_vec  # type: ignore
    except ImportError as exc:  # pragma: no cover - depends on host
        raise MissingDependency(
            "sqlite_vec is not importable; install the pinned 'sqlite-vec' "
            "package for the service interpreter"
        ) from exc

    conn.enable_load_extension(True)
    try:
        sqlite_vec.load(conn)
    finally:
        conn.enable_load_extension(False)
    version = getattr(sqlite_vec, "__version__", None)
    return version


def create_schema(
    conn: sqlite3.Connection, with_vec: bool = True, dim: int | None = None
) -> None:
    """Create the experience schema on an open connection.

    ``with_vec=False`` builds only the relational and FTS5 objects. ``dim``
    overrides the vector width for this database (default: ``EMBEDDING_DIM``).
    The production path and the checkers use ``with_vec=True``.
    """
    for statement in BASE_STATEMENTS:
        conn.execute(statement)

    if with_vec:
        load_sqlite_vec(conn)
        for statement in vec_statements(dim):
            conn.execute(statement)

    conn.commit()


def connect(db_path: str = ":memory:", with_vec: bool = True) -> sqlite3.Connection:
    """Open ``db_path`` and ensure the schema exists."""
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    if db_path != ":memory:":
        conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    create_schema(conn, with_vec=with_vec)
    return conn


def missing_fields(actual: Iterable[str]) -> list[str]:
    """Return design fields absent from ``actual`` (helper for checks/tests)."""
    normalized = {str(name).lower() for name in actual}
    return [field for field in EXPERIENCE_FIELDS if field not in normalized]
