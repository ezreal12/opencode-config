"""Human review queue for experience candidates (design Q7 / D1).

The selector benchmark passed 0 of 8 candidates, so v1 does not auto-inject
retrieved rows. A retrieved row stays ``candidate`` until a human acts on this
queue:

* ``list``    -- show queue rows, optionally filtered by status
* ``approve`` -- ``candidate`` -> ``active`` (the only promoted state)
* ``reject``  -- ``candidate`` -> ``quarantined``
* ``retire``  -- any reviewable state -> ``retired`` (records the retire time)
* ``audit``   -- every action, with the previous and new status

``injectable`` returns only ``active`` rows. A ``candidate`` is never injected,
which is the fail-closed contract the design fixes in section 6 Q7.

The queue works on the wave-1 schema (``experiences`` table). It writes its own
``review_audit`` table and records retirement in ``exp_retired`` so the store's
``purge`` sees the row.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
import time
from typing import Any, Iterable

from exp_agent.db import schema

AUDIT_TABLE = "review_audit"
RETIRED_TABLE = "exp_retired"

CANDIDATE = "candidate"
ACTIVE = "active"
REJECTED = "quarantined"
RETIRED = "retired"

_REVIEWABLE = (CANDIDATE, ACTIVE, REJECTED)


class ReviewError(RuntimeError):
    """Base error for review queue operations."""


class UnknownExperience(ReviewError):
    """Raised when an experience id does not exist."""


class InvalidTransition(ReviewError):
    """Raised when an action is not allowed from the current status."""


def _as_statuses(status: str | Iterable[str]) -> list[str]:
    if isinstance(status, str):
        return [status]
    return [str(item) for item in status]


class ReviewQueue:
    """Status transitions plus an append-only audit log over ``experiences``."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        now: int | None = None,
    ) -> None:
        self.conn = conn
        if self.conn.row_factory is None:
            self.conn.row_factory = sqlite3.Row
        self._now = now
        self._ensure_tables()

    @classmethod
    def open(
        cls,
        db_path: str = ":memory:",
        *,
        with_vec: bool = False,
        now: int | None = None,
    ) -> "ReviewQueue":
        """Open ``db_path`` (schema applied) and wrap it in a review queue."""
        return cls(schema.connect(db_path, with_vec=with_vec), now=now)

    # -- setup ----------------------------------------------------------
    def _ensure_tables(self) -> None:
        self.conn.execute(
            f"""
            CREATE TABLE IF NOT EXISTS {AUDIT_TABLE} (
                id              INTEGER PRIMARY KEY,
                experience_id   INTEGER NOT NULL,
                action          TEXT    NOT NULL,
                previous_status TEXT    NOT NULL,
                new_status      TEXT    NOT NULL,
                actor           TEXT    NOT NULL DEFAULT 'human',
                created_at      INTEGER NOT NULL
            )
            """
        )
        self.conn.execute(
            f"""
            CREATE TABLE IF NOT EXISTS {RETIRED_TABLE} (
                experience_id INTEGER PRIMARY KEY,
                retired_at    INTEGER NOT NULL
            )
            """
        )
        self.conn.commit()

    def _timestamp(self) -> int:
        return int(time.time()) if self._now is None else int(self._now)

    def _row(self, exp_id: int) -> sqlite3.Row:
        row = self.conn.execute(
            f"SELECT * FROM {schema.EXPERIENCE_TABLE} WHERE id = ?", (int(exp_id),)
        ).fetchone()
        if row is None:
            raise UnknownExperience(f"experience {exp_id} not found")
        return row

    # -- read -----------------------------------------------------------
    def list(self, status: str | Iterable[str] | None = None) -> list[dict[str, Any]]:
        """Return experience rows, optionally filtered by one or more statuses."""
        sql = f"SELECT * FROM {schema.EXPERIENCE_TABLE}"
        params: list[Any] = []
        if status is not None:
            statuses = _as_statuses(status)
            placeholders = ",".join("?" for _ in statuses)
            sql += f" WHERE status IN ({placeholders})"
            params.extend(statuses)
        sql += " ORDER BY created_at ASC, id ASC"
        return [dict(row) for row in self.conn.execute(sql, params).fetchall()]

    def candidates(self) -> list[dict[str, Any]]:
        """Rows waiting for a human decision."""
        return self.list(status=CANDIDATE)

    def injectable(self) -> list[dict[str, Any]]:
        """Rows that may enter the system prompt. Candidates never qualify."""
        return self.list(status=ACTIVE)

    def audit(self, experience_id: int | None = None) -> list[dict[str, Any]]:
        """Return audit entries in insertion order, optionally for one row."""
        sql = f"SELECT * FROM {AUDIT_TABLE}"
        params: list[Any] = []
        if experience_id is not None:
            sql += " WHERE experience_id = ?"
            params.append(int(experience_id))
        sql += " ORDER BY id ASC"
        return [dict(row) for row in self.conn.execute(sql, params).fetchall()]

    # -- write ----------------------------------------------------------
    def approve(self, exp_id: int, *, actor: str = "human") -> dict[str, Any]:
        """Promote a candidate to ``active``; this is the only injectable state."""
        return self._transition(exp_id, "approve", ACTIVE, (CANDIDATE,), actor)

    def reject(self, exp_id: int, *, actor: str = "human") -> dict[str, Any]:
        """Quarantine a candidate so it stays out of the prompt."""
        return self._transition(exp_id, "reject", REJECTED, (CANDIDATE,), actor)

    def retire(self, exp_id: int, *, actor: str = "human") -> dict[str, Any]:
        """Retire a reviewable row and record the retirement time."""
        return self._transition(exp_id, "retire", RETIRED, _REVIEWABLE, actor)

    def _transition(
        self,
        exp_id: int,
        action: str,
        new_status: str,
        allowed_from: tuple[str, ...],
        actor: str,
    ) -> dict[str, Any]:
        row = self._row(exp_id)
        previous = str(row["status"])
        if previous not in allowed_from:
            raise InvalidTransition(
                f"cannot {action} experience {exp_id} from status {previous!r}; "
                f"allowed from {allowed_from}"
            )

        self.conn.execute(
            f"UPDATE {schema.EXPERIENCE_TABLE} SET status = ? WHERE id = ?",
            (new_status, int(exp_id)),
        )
        if new_status == RETIRED:
            self.conn.execute(
                f"""
                INSERT INTO {RETIRED_TABLE}(experience_id, retired_at)
                VALUES (?, ?)
                ON CONFLICT(experience_id)
                DO UPDATE SET retired_at = excluded.retired_at
                """,
                (int(exp_id), self._timestamp()),
            )
        self.conn.execute(
            f"""
            INSERT INTO {AUDIT_TABLE}(
                experience_id, action, previous_status, new_status, actor, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (int(exp_id), action, previous, new_status, actor, self._timestamp()),
        )
        self.conn.commit()
        return dict(self._row(exp_id))


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Experience review queue")
    parser.add_argument("--db", default=":memory:", help="SQLite database path")
    parser.add_argument("--actor", default="human", help="actor recorded in the audit log")
    sub = parser.add_subparsers(dest="command", required=True)

    list_cmd = sub.add_parser("list", help="list review rows")
    list_cmd.add_argument("--status", default=None, help="filter by status")

    approve = sub.add_parser("approve", help="candidate -> active")
    approve.add_argument("id", type=int)
    reject = sub.add_parser("reject", help="candidate -> quarantined")
    reject.add_argument("id", type=int)
    retire = sub.add_parser("retire", help="reviewable -> retired")
    retire.add_argument("id", type=int)
    sub.add_parser("audit", help="show audit entries")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    queue = ReviewQueue.open(args.db)
    if args.command == "list":
        print(json.dumps(queue.list(args.status), ensure_ascii=False, indent=2))
    elif args.command == "approve":
        print(json.dumps(queue.approve(args.id, actor=args.actor), ensure_ascii=False, indent=2))
    elif args.command == "reject":
        print(json.dumps(queue.reject(args.id, actor=args.actor), ensure_ascii=False, indent=2))
    elif args.command == "retire":
        print(json.dumps(queue.retire(args.id, actor=args.actor), ensure_ascii=False, indent=2))
    elif args.command == "audit":
        print(json.dumps(queue.audit(), ensure_ascii=False, indent=2))
    else:  # pragma: no cover - argparse guards this
        return 2
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
