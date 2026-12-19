"""Review queue tests: candidate is never injected; approve promotes to active."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.repo import store as repo  # noqa: E402
from exp_agent.review.queue import (  # noqa: E402
    InvalidTransition,
    ReviewQueue,
    UnknownExperience,
)


@pytest.fixture()
def queue() -> ReviewQueue:
    experience_store = repo.ExperienceStore.open(":memory:", with_vec=False)
    review = ReviewQueue(experience_store.conn, now=1_000)
    review._store = experience_store  # type: ignore[attr-defined]
    yield review
    experience_store.conn.close()


def _candidate(queue: ReviewQueue, action_id: str) -> int:
    return queue._store.insert(  # type: ignore[attr-defined]
        trigger="tool error",
        action_id=action_id,
        domain=["ops"],
        action_text="retry once",
        created_at=100,
    ).id


def test_candidate_is_not_injected(queue: ReviewQueue) -> None:
    exp_id = _candidate(queue, "retry")
    assert [row["id"] for row in queue.candidates()] == [exp_id]
    assert queue.injectable() == []


def test_approve_promotes_candidate_to_active(queue: ReviewQueue) -> None:
    exp_id = _candidate(queue, "retry")

    approved = queue.approve(exp_id)

    assert approved["status"] == "active"
    assert queue.candidates() == []
    assert [row["id"] for row in queue.list(status="active")] == [exp_id]
    assert [row["id"] for row in queue.injectable()] == [exp_id]


def test_approve_writes_audit_entry(queue: ReviewQueue) -> None:
    exp_id = _candidate(queue, "retry")

    queue.approve(exp_id)

    entries = queue.audit(exp_id)
    assert len(entries) == 1
    entry = entries[0]
    assert entry["action"] == "approve"
    assert entry["previous_status"] == "candidate"
    assert entry["new_status"] == "active"
    assert entry["actor"] == "human"


def test_reject_quarantines_and_keeps_row_out(queue: ReviewQueue) -> None:
    exp_id = _candidate(queue, "retry")

    rejected = queue.reject(exp_id, actor="reviewer")

    assert rejected["status"] == "quarantined"
    assert queue.injectable() == []
    assert queue.audit(exp_id)[0]["action"] == "reject"


def test_retire_active_row_records_retire_time(queue: ReviewQueue) -> None:
    exp_id = _candidate(queue, "retry")
    queue.approve(exp_id)

    retired = queue.retire(exp_id)

    assert retired["status"] == "retired"
    assert queue.injectable() == []
    row = queue._store.conn.execute(  # type: ignore[attr-defined]
        "SELECT retired_at FROM exp_retired WHERE experience_id = ?", (exp_id,)
    ).fetchone()
    assert row is not None and row["retired_at"] == 1_000


def test_list_filters_by_status(queue: ReviewQueue) -> None:
    first = _candidate(queue, "a")
    second = _candidate(queue, "b")
    queue.approve(second)

    assert [row["id"] for row in queue.list(status="candidate")] == [first]
    assert [row["id"] for row in queue.list(status=("candidate", "active"))] == [first, second]
    assert len(queue.list()) == 2


def test_invalid_transition_raises(queue: ReviewQueue) -> None:
    exp_id = _candidate(queue, "retry")
    queue.approve(exp_id)
    with pytest.raises(InvalidTransition):
        queue.approve(exp_id)


def test_unknown_experience_raises(queue: ReviewQueue) -> None:
    with pytest.raises(UnknownExperience):
        queue.approve(999)
