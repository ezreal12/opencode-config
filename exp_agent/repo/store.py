"""Experience store operations on top of the wave-1 SQLite schema.

The row shape lives in :mod:`exp_agent.db.schema` (design doc section 5.3).
This module owns the behaviour the design fixes for the store:

* ``insert`` -- add one experience, or merge a duplicate by
  ``domain + trigger + action_id`` and increment its usage counter (``wins``).
* ``pin`` -- protect a row from the row-cap eviction.
* row cap -- ``MAX_ROWS`` (100,000). When the table is over the cap the
  oldest rows are removed first; pinned rows are never removed. When pinned
  rows would exceed ``PIN_CAP_RATIO`` (5%) of the cap, a new save is refused.
* ``soft_delete`` -- mark rows ``retired`` and record the retirement time.
* ``purge`` -- dry-run aware. Retired rows older than ``RETENTION_DAYS``
  (30 days) are removed; a dry run reports the candidates and deletes none.
* ``backup`` / ``restore`` -- SQLite online backup to a path or connection.

There is no embedding code here. ``experiences_vec`` rows are deleted when a
row they reference is removed, but the store never computes vectors.
"""

from __future__ import annotations

import json
import sqlite3
import time
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

from exp_agent.db import schema

MAX_ROWS = 100_000
PIN_CAP_RATIO = 0.05
RETENTION_DAYS = 30

RETIRED_TABLE = "exp_retired"


class StoreError(RuntimeError):
    """Base error for store operations."""


class PinLimitError(StoreError):
    """Raised when saving a pinned row would exceed the pin cap."""


@dataclass
class InsertResult:
    id: int
    merged: bool
    wins: int
    pinned: int
    status: str
    created: bool
    removed: tuple[int, ...] = field(default_factory=tuple)


@dataclass
class PurgeResult:
    candidates: int
    deleted: int
    dry_run: bool
    ids: tuple[int, ...] = field(default_factory=tuple)


def _normalize_list(value: Any) -> str:
    """Store list-like fields as deterministic JSON text."""
    if value is None:
        return "[]"
    if isinstance(value, str):
        return value
    return json.dumps(sorted({str(item) for item in value}), ensure_ascii=False)


class ExperienceStore:
    """Behaviour layer over an open SQLite connection with the wave-1 schema."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        max_rows: int = MAX_ROWS,
        pin_cap_ratio: float = PIN_CAP_RATIO,
        retention_days: int = RETENTION_DAYS,
    ) -> None:
        if max_rows < 1:
            raise ValueError("max_rows must be >= 1")
        self.conn = conn
        self.max_rows = max_rows
        self.pin_cap_ratio = pin_cap_ratio
        # A degenerate small cap would otherwise allow zero pins; keep at
        # least one so pin behaviour remains testable.
        self.pin_limit = max(1, int(max_rows * pin_cap_ratio))
        self.retention_days = retention_days
        self._ensure_aux()

    # -- construction ---------------------------------------------------
    @classmethod
    def open(
        cls,
        db_path: str = ":memory:",
        *,
        with_vec: bool = True,
        **kwargs: Any,
    ) -> "ExperienceStore":
        """Open ``db_path`` (schema applied) and wrap it in a store."""
        return cls(schema.connect(db_path, with_vec=with_vec), **kwargs)

    def _ensure_aux(self) -> None:
        self.conn.execute(
            f"""
            CREATE TABLE IF NOT EXISTS {RETIRED_TABLE} (
                experience_id INTEGER PRIMARY KEY,
                retired_at     INTEGER NOT NULL
            )
            """
        )
        self.conn.commit()

    # -- helpers --------------------------------------------------------
    def count(self) -> int:
        return int(
            self.conn.execute(
                f"SELECT COUNT(*) FROM {schema.EXPERIENCE_TABLE}"
            ).fetchone()[0]
        )

    def get(self, exp_id: int) -> dict[str, Any] | None:
        row = self.conn.execute(
            f"SELECT * FROM {schema.EXPERIENCE_TABLE} WHERE id = ?", (exp_id,)
        ).fetchone()
        return dict(row) if row is not None else None

    def _pinned_count(self) -> int:
        return int(
            self.conn.execute(
                f"SELECT COUNT(*) FROM {schema.EXPERIENCE_TABLE} WHERE pinned = 1"
            ).fetchone()[0]
        )

    def _vec_table_exists(self) -> bool:
        row = self.conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (schema.VEC_TABLE,),
        ).fetchone()
        return row is not None

    def _drop_related(self, ids: Iterable[int]) -> None:
        ids = tuple(ids)
        if not ids:
            return
        placeholders = ",".join("?" for _ in ids)
        if self._vec_table_exists():
            self.conn.execute(
                f"DELETE FROM {schema.VEC_TABLE} "
                f"WHERE experience_id IN ({placeholders})",
                ids,
            )
        self.conn.execute(
            f"DELETE FROM {RETIRED_TABLE} "
            f"WHERE experience_id IN ({placeholders})",
            ids,
        )

    def _find_merge_row(
        self, domain: str, trigger: str, action_id: str
    ) -> sqlite3.Row | None:
        return self.conn.execute(
            f"""
            SELECT * FROM {schema.EXPERIENCE_TABLE}
            WHERE domain = ? AND "trigger" = ? AND action_id = ?
            ORDER BY id ASC LIMIT 1
            """,
            (domain, trigger, action_id),
        ).fetchone()

    def _merge_row(self, row: sqlite3.Row, now: int) -> InsertResult:
        wins = int(row["wins"]) + 1
        self.conn.execute(
            f"""
            UPDATE {schema.EXPERIENCE_TABLE}
            SET wins = ?, last_used = ?
            WHERE id = ?
            """,
            (wins, now, int(row["id"])),
        )
        self.conn.commit()
        return InsertResult(
            id=int(row["id"]),
            merged=True,
            wins=wins,
            pinned=int(row["pinned"]),
            status=str(row["status"]),
            created=False,
        )

    # -- insert / merge -------------------------------------------------
    def insert(
        self,
        *,
        trigger: str,
        action_id: str | None = None,
        domain: Sequence[str] | str | None = None,
        tags: Sequence[str] | str | None = None,
        mistake: str = "",
        action_text: str = "",
        evidence: str = "",
        source: str = "agent",
        confidence: float = 0.0,
        status: str = "candidate",
        project_key: str | None = None,
        lang: str = "",
        created_at: int | None = None,
        pinned: int = 0,
        merge: bool = True,
    ) -> InsertResult:
        """Insert an experience, merging a duplicate by domain+trigger+action_id."""
        if not trigger:
            raise StoreError("trigger must not be empty")

        domain_text = _normalize_list(domain)
        tags_text = _normalize_list(tags)
        now = int(time.time()) if created_at is None else int(created_at)
        pinned_flag = 1 if pinned else 0

        if merge and action_id is not None:
            existing = self._find_merge_row(domain_text, trigger, action_id)
            if existing is not None:
                return self._merge_row(existing, now)

        if pinned_flag:
            if self._pinned_count() >= self.pin_limit:
                raise PinLimitError(
                    f"pinned rows would exceed {self.pin_limit} "
                    f"({self.pin_cap_ratio:.0%} of {self.max_rows})"
                )

        try:
            cursor = self.conn.execute(
                f"""
                INSERT INTO {schema.EXPERIENCE_TABLE}(
                    domain, tags, "trigger", mistake, action_id, action_text,
                    evidence, source, confidence, wins, losses, status,
                    project_key, lang, created_at, last_used, pinned
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, NULL, ?)
                """,
                (
                    domain_text,
                    tags_text,
                    trigger,
                    mistake,
                    action_id,
                    action_text,
                    evidence,
                    source,
                    float(confidence),
                    status,
                    project_key,
                    lang,
                    now,
                    pinned_flag,
                ),
            )
        except sqlite3.IntegrityError:
            # The schema also has a UNIQUE(project_key, action_id, trigger)
            # index. A different domain for the same key lands here; merge
            # into the row the index points at instead of failing the save.
            if action_id is None:
                raise
            row = self.conn.execute(
                f"""
                SELECT * FROM {schema.EXPERIENCE_TABLE}
                WHERE project_key IS ? AND action_id = ? AND "trigger" = ?
                ORDER BY id ASC LIMIT 1
                """,
                (project_key, action_id, trigger),
            ).fetchone()
            if row is None:
                raise
            return self._merge_row(row, now)

        exp_id = int(cursor.lastrowid)
        removed = self._enforce_cap()
        self.conn.commit()
        return InsertResult(
            id=exp_id,
            merged=False,
            wins=0,
            pinned=pinned_flag,
            status=status,
            created=True,
            removed=removed,
        )

    def _enforce_cap(self) -> tuple[int, ...]:
        """Delete oldest non-pinned rows while the table is over ``max_rows``."""
        overflow = self.count() - self.max_rows
        if overflow <= 0:
            return ()
        rows = self.conn.execute(
            f"""
            SELECT id FROM {schema.EXPERIENCE_TABLE}
            WHERE pinned = 0
            ORDER BY created_at ASC, id ASC
            LIMIT ?
            """,
            (overflow,),
        ).fetchall()
        ids = tuple(int(row[0]) for row in rows)
        for exp_id in ids:
            self.conn.execute(
                f"DELETE FROM {schema.EXPERIENCE_TABLE} WHERE id = ?", (exp_id,)
            )
        self._drop_related(ids)
        return ids

    # -- pin ------------------------------------------------------------
    def pin(self, exp_id: int, pinned: bool = True) -> bool:
        """Set or clear the pin flag. Raises when the pin cap would be exceeded."""
        current = self.get(exp_id)
        if current is None:
            raise StoreError(f"experience {exp_id} not found")
        wanted = 1 if pinned else 0
        if wanted == 1 and int(current["pinned"]) == 0:
            if self._pinned_count() >= self.pin_limit:
                raise PinLimitError(
                    f"pinned rows would exceed {self.pin_limit} "
                    f"({self.pin_cap_ratio:.0%} of {self.max_rows})"
                )
        self.conn.execute(
            f"UPDATE {schema.EXPERIENCE_TABLE} SET pinned = ? WHERE id = ?",
            (wanted, exp_id),
        )
        self.conn.commit()
        return True

    def unpin(self, exp_id: int) -> bool:
        return self.pin(exp_id, pinned=False)

    # -- soft delete / purge -------------------------------------------
    def soft_delete(
        self, ids: Iterable[int], *, now: int | None = None
    ) -> int:
        """Mark rows ``retired`` and record the retirement timestamp."""
        stamp = int(time.time()) if now is None else int(now)
        changed = 0
        for exp_id in ids:
            cursor = self.conn.execute(
                f"""
                UPDATE {schema.EXPERIENCE_TABLE}
                SET status = 'retired'
                WHERE id = ? AND status <> 'retired'
                """,
                (exp_id,),
            )
            if cursor.rowcount:
                changed += 1
                self.conn.execute(
                    f"""
                    INSERT INTO {RETIRED_TABLE}(experience_id, retired_at)
                    VALUES (?, ?)
                    ON CONFLICT(experience_id)
                    DO UPDATE SET retired_at = excluded.retired_at
                    """,
                    (exp_id, stamp),
                )
        self.conn.commit()
        return changed

    def purge(
        self,
        *,
        dry_run: bool = True,
        now: int | None = None,
        retention_days: int | None = None,
    ) -> PurgeResult:
        """Remove retired rows older than the retention window."""
        stamp = int(time.time()) if now is None else int(now)
        days = self.retention_days if retention_days is None else retention_days
        cutoff = stamp - days * 86_400

        rows = self.conn.execute(
            f"""
            SELECT r.experience_id
            FROM {RETIRED_TABLE} AS r
            JOIN {schema.EXPERIENCE_TABLE} AS e ON e.id = r.experience_id
            WHERE e.status = 'retired' AND r.retired_at <= ?
            ORDER BY r.retired_at ASC, r.experience_id ASC
            """,
            (cutoff,),
        ).fetchall()
        ids = tuple(int(row[0]) for row in rows)

        if dry_run:
            return PurgeResult(
                candidates=len(ids), deleted=0, dry_run=True, ids=ids
            )

        for exp_id in ids:
            self.conn.execute(
                f"DELETE FROM {schema.EXPERIENCE_TABLE} WHERE id = ?", (exp_id,)
            )
        self._drop_related(ids)
        self.conn.commit()
        return PurgeResult(
            candidates=len(ids), deleted=len(ids), dry_run=False, ids=ids
        )

    # -- backup / restore ----------------------------------------------
    def backup(self, target: str | sqlite3.Connection) -> str | sqlite3.Connection:
        """Copy the live database into ``target`` using SQLite's online backup."""
        if isinstance(target, str):
            destination = sqlite3.connect(target)
            try:
                self.conn.backup(destination)
            finally:
                destination.close()
            return target
        self.conn.backup(target)
        return target

    def restore(self, source: str | sqlite3.Connection) -> None:
        """Replace the live database contents from ``source``."""
        if isinstance(source, str):
            origin = sqlite3.connect(source)
            try:
                origin.backup(self.conn)
            finally:
                origin.close()
        else:
            source.backup(self.conn)
        self._ensure_aux()
