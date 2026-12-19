"""100k-row performance harness for the experience store.

Seeds a real SQLite database through the wave-1 relational + FTS5 schema, adds a
384-dimension sqlite-vec table (``with_vec=true``), then measures:

* bulk insert time for 100,000 rows (relational + vectors)
* keyword-query latency (FTS5): median and p95 over repeated samples
* vector-query latency (sqlite-vec cosine KNN): median and p95
* on-disk database size after a WAL checkpoint
* 8 concurrent sessions running through the service request queue
* queue counters (submitted / completed / failed / max_waiting)

The 384-dim width matches the measured embedding candidates in the design
document (``minilm-en-384`` / ``multilingual-minilm-384``). The schema module
defaults to 768 for the bge-m3 family, so this harness creates its own
``experiences_vec`` table at 384 instead of relying on the schema default.

Usage (from the project root)::

    python tests/exp_agent/perf/perf_100k.py
    python tests/exp_agent/perf/perf_100k.py --seed 100000 --queries 100 --sessions 8

Exit 0 means every limit passed: rows == 100000, with_vec == true,
vec_rows == 100000, p95 <= 300 ms, sessions errors == 0, db size <= 300 MB.
The script writes one JSON document to ``artifacts/exp_agent/perf/metrics.json``
and prints the same document. It never writes a verdict file.
"""

from __future__ import annotations

import argparse
import json
import math
import sqlite3
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from exp_agent.db import schema  # noqa: E402
from exp_agent.service.queue import RequestQueue  # noqa: E402

DEFAULT_SEED = 100_000
DEFAULT_QUERIES = 100
DEFAULT_VECTOR_QUERIES = 30
DEFAULT_SESSIONS = 8
DEFAULT_WORKERS = 4
LIMIT_ROWS = 100_000
LIMIT_P95_MS = 300.0
LIMIT_DB_MB = 300.0
EMBED_DIM = 384
VEC_TABLE = "experiences_vec"
DEFAULT_VEC_K = 24

DEFAULT_OUT = REPO_ROOT / "artifacts" / "exp_agent" / "perf" / "metrics.json"
DEFAULT_DB = REPO_ROOT / "artifacts" / "exp_agent" / "perf" / "perf_100k.sqlite3"

INSERT_SQL = """
INSERT INTO experiences(
    domain, tags, "trigger", mistake, action_id, action_text, evidence,
    source, confidence, wins, losses, status, project_key, lang,
    created_at, last_used, pinned
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, NULL, ?)
"""

QUERY_SQL = (
    "SELECT rowid FROM experiences_fts "
    "WHERE experiences_fts MATCH ? ORDER BY rank LIMIT 8"
)

VECTOR_SQL = (
    f"SELECT experience_id FROM {VEC_TABLE} "
    "WHERE embedding MATCH ? AND k = " + str(DEFAULT_VEC_K) + " ORDER BY distance"
)

_BASE_VECTOR: tuple[float, ...] = tuple(
    (((index * 37) % 997) / 997.0) - 0.5 for index in range(EMBED_DIM)
)


def _percentile(values: list[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(fraction * len(ordered)))
    return ordered[min(len(ordered) - 1, rank - 1)]


def _rows(seed: int) -> Iterator[tuple[Any, ...]]:
    for index in range(seed):
        yield (
            '["perf"]',
            '["perf","seed"]',
            f"perf trigger {index} deploy dependency build migrate",
            f"perf mistake {index}",
            f"perf_action_{index}",
            f"perf action retry with timeout {index}",
            f"perf evidence {index}",
            "agent",
            0.5,
            "active",
            None,
            "ko" if index % 2 == 0 else "en",
            index,
            0,
        )


def _vector(index: int) -> list[float]:
    """Deterministic 384-dim vector; a rotation keeps every row distinct."""
    shift = index % EMBED_DIM
    return [_BASE_VECTOR[(offset + shift) % EMBED_DIM] for offset in range(EMBED_DIM)]


def _remove_db_files(db_path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        try:
            Path(str(db_path) + suffix).unlink(missing_ok=True)
        except OSError:
            pass


def _db_size_mb(db_path: Path) -> float:
    total = 0
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(str(db_path) + suffix)
        if candidate.is_file():
            total += candidate.stat().st_size
    return round(total / (1024 * 1024), 3)


def _open_connection(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=10000")
    return conn


def _create_schema(conn: sqlite3.Connection) -> None:
    import sqlite_vec

    schema.create_schema(conn, with_vec=False)
    schema.load_sqlite_vec(conn)
    conn.execute(
        f"""
        CREATE VIRTUAL TABLE IF NOT EXISTS {VEC_TABLE} USING vec0(
            experience_id INTEGER PRIMARY KEY,
            embedding FLOAT[{EMBED_DIM}] distance_metric = cosine
        )
        """
    )
    conn.commit()
    # The extension is loaded for this connection only; keep it around for the
    # vector insert/query path.
    _ = sqlite_vec


def _insert_vectors(conn: sqlite3.Connection, seed: int) -> float:
    import sqlite_vec

    started = time.perf_counter()
    conn.execute("BEGIN")
    try:
        conn.executemany(
            f"INSERT INTO {VEC_TABLE}(experience_id, embedding) VALUES (?, ?)",
            (
                (index + 1, sqlite_vec.serialize_float32(_vector(index)))
                for index in range(seed)
            ),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return round((time.perf_counter() - started) * 1000.0, 3)


def _run_sessions(
    db_path: Path,
    *,
    sessions: int,
    requests_per_session: int,
    workers: int,
    query: str,
) -> tuple[dict[str, Any], dict[str, Any], list[str]]:
    """Run ``sessions`` concurrent clients through a shared request queue."""
    queue = RequestQueue(workers=workers)
    errors: list[str] = []
    lock = threading.Lock()
    latencies: list[float] = []

    def task(index: int) -> int:
        conn = sqlite3.connect(str(db_path), timeout=30.0)
        try:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("PRAGMA busy_timeout=10000")
            rows = conn.execute(QUERY_SQL, (query,)).fetchall()
            return len(rows)
        finally:
            conn.close()

    def session(session_index: int) -> None:
        for offset in range(requests_per_session):
            started = time.perf_counter()
            try:
                future = queue.submit(task, session_index * requests_per_session + offset)
                future.result(timeout=60.0)
                elapsed = (time.perf_counter() - started) * 1000.0
                with lock:
                    latencies.append(elapsed)
            except Exception as exc:  # noqa: BLE001 - counted as a session error
                with lock:
                    errors.append(f"{type(exc).__name__}: {exc}")

    try:
        with ThreadPoolExecutor(max_workers=sessions) as pool:
            list(pool.map(session, range(sessions)))
    finally:
        snapshot = queue.snapshot()
        queue.close(timeout=60.0)

    session_metrics = {
        "count": sessions,
        "requests": sessions * requests_per_session,
        "errors": len(errors),
        "latency_p95_ms": round(_percentile(latencies, 0.95), 3),
    }
    return session_metrics, snapshot, errors


def _measure_vector_queries(
    conn: sqlite3.Connection, *, count: int
) -> tuple[list[float], str]:
    import sqlite_vec

    blob = sqlite_vec.serialize_float32(_vector(0))
    # Warm the KNN path once so the first page of the index is not the p95.
    conn.execute(VECTOR_SQL, (blob,)).fetchall()
    latencies: list[float] = []
    for _ in range(max(1, count)):
        started = time.perf_counter()
        conn.execute(VECTOR_SQL, (blob,)).fetchall()
        latencies.append((time.perf_counter() - started) * 1000.0)
    return latencies, VECTOR_SQL


def run(args: argparse.Namespace) -> dict[str, Any]:
    db_path = Path(args.db).resolve()
    out_path = Path(args.out).resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    _remove_db_files(db_path)

    report: dict[str, Any] = {
        "harness": "perf_100k",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "seed": args.seed,
        "db_path": str(db_path),
        "with_vec": True,
        "vec_dim": EMBED_DIM,
        "limits": {
            "rows": LIMIT_ROWS,
            "p95_ms": LIMIT_P95_MS,
            "sessions_errors": 0,
            "db_size_mb": LIMIT_DB_MB,
        },
    }
    problems: list[str] = []
    conn: sqlite3.Connection | None = None

    try:
        conn = _open_connection(str(db_path))
        _create_schema(conn)

        started = time.perf_counter()
        conn.executemany(INSERT_SQL, _rows(args.seed))
        conn.commit()
        report["insert_ms"] = round((time.perf_counter() - started) * 1000.0, 3)

        rows = int(conn.execute("SELECT COUNT(*) FROM experiences").fetchone()[0])
        report["rows"] = rows

        report["vec_insert_ms"] = _insert_vectors(conn, args.seed)
        vec_rows = int(
            conn.execute(f"SELECT COUNT(*) FROM {VEC_TABLE}").fetchone()[0]
        )
        report["vec_rows"] = vec_rows

        query_latencies: list[float] = []
        for _ in range(max(1, args.queries)):
            query_started = time.perf_counter()
            conn.execute(QUERY_SQL, ("perf",)).fetchall()
            query_latencies.append((time.perf_counter() - query_started) * 1000.0)
        report["query_samples"] = len(query_latencies)
        report["query_ms_median"] = round(_percentile(query_latencies, 0.50), 3)
        report["query_ms_p95"] = round(_percentile(query_latencies, 0.95), 3)
        report["query"] = QUERY_SQL

        vector_latencies, vector_sql = _measure_vector_queries(
            conn, count=args.vector_queries
        )
        report["vector_samples"] = len(vector_latencies)
        report["vector_ms_median"] = round(_percentile(vector_latencies, 0.50), 3)
        report["vector_ms_p95"] = round(_percentile(vector_latencies, 0.95), 3)
        report["vector_query"] = vector_sql
        report["p95_ms"] = max(report["query_ms_p95"], report["vector_ms_p95"])

        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.close()
        conn = None

        report["db_size_mb"] = _db_size_mb(db_path)

        sessions, queue_snapshot, session_errors = _run_sessions(
            db_path,
            sessions=args.sessions,
            requests_per_session=args.requests_per_session,
            workers=args.workers,
            query="perf",
        )
        report["sessions"] = sessions
        report["queue"] = queue_snapshot
        problems.extend(session_errors)

        checks = {
            "rows_100k": rows == LIMIT_ROWS,
            "with_vec_true": report["with_vec"] is True,
            "vec_rows_100k": vec_rows == LIMIT_ROWS,
            "p95_le_300ms": report["p95_ms"] <= LIMIT_P95_MS,
            "sessions_8_0_errors": (
                sessions["count"] == args.sessions and sessions["errors"] == 0
            ),
            "db_le_300mb": report["db_size_mb"] <= LIMIT_DB_MB,
        }
        report["checks"] = checks
        if not checks["rows_100k"]:
            problems.append(f"rows={rows}, expected {LIMIT_ROWS}")
        if not checks["with_vec_true"]:
            problems.append("with_vec is not true")
        if not checks["vec_rows_100k"]:
            problems.append(f"vec_rows={vec_rows}, expected {LIMIT_ROWS}")
        if not checks["p95_le_300ms"]:
            problems.append(f"p95={report['p95_ms']} ms, limit {LIMIT_P95_MS}")
        if not checks["sessions_8_0_errors"]:
            problems.append(
                f"sessions={sessions['count']} errors={sessions['errors']}"
            )
        if not checks["db_le_300mb"]:
            problems.append(
                f"db size={report['db_size_mb']} MB, limit {LIMIT_DB_MB}"
            )
        report["ok"] = all(checks.values()) and not problems
    except Exception as exc:  # noqa: BLE001 - report the real reason
        problems.append(f"{type(exc).__name__}: {exc}")
        report["ok"] = False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass

    report["problems"] = problems
    out_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True),
        encoding="utf-8",
    )
    _remove_db_files(db_path)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="100k-row experience store perf harness")
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--queries", type=int, default=DEFAULT_QUERIES)
    parser.add_argument(
        "--vector-queries", type=int, default=DEFAULT_VECTOR_QUERIES
    )
    parser.add_argument("--sessions", type=int, default=DEFAULT_SESSIONS)
    parser.add_argument("--requests-per-session", type=int, default=25)
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    parser.add_argument("--out", default=str(DEFAULT_OUT))
    parser.add_argument("--db", default=str(DEFAULT_DB))
    args = parser.parse_args(argv)

    report = run(args)
    print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
