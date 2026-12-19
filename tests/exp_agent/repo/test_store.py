"""Store behaviour tests: insert, merge, pin, cap, retention, backup."""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.repo import store as repo  # noqa: E402


@pytest.fixture()
def store() -> repo.ExperienceStore:
    s = repo.ExperienceStore.open(":memory:", with_vec=False)
    yield s
    s.conn.close()


def test_insert_then_merge_by_domain_trigger_action(store: repo.ExperienceStore) -> None:
    first = store.insert(
        trigger="tool error",
        action_id="retry",
        domain=["ops"],
        action_text="retry once",
        created_at=100,
    )
    assert first.created is True
    assert store.count() == 1

    second = store.insert(
        trigger="tool error",
        action_id="retry",
        domain=["ops"],
        action_text="retry once",
        created_at=200,
    )
    assert second.merged is True
    assert second.id == first.id
    assert second.wins == 1
    assert store.count() == 1


def test_different_action_is_not_merged(store: repo.ExperienceStore) -> None:
    store.insert(trigger="t", action_id="a", domain=["d"], created_at=100)
    store.insert(trigger="t", action_id="b", domain=["d"], created_at=101)
    assert store.count() == 2


def test_cap_is_100000() -> None:
    assert repo.MAX_ROWS == 100_000


def test_cap_removes_oldest_first() -> None:
    s = repo.ExperienceStore.open(":memory:", with_vec=False, max_rows=3)
    try:
        ids = [
            s.insert(trigger=f"t{i}", action_id=f"a{i}", created_at=100 + i).id
            for i in range(4)
        ]
        assert s.count() == 3
        assert s.get(ids[0]) is None
        assert s.get(ids[1]) is not None
        assert s.get(ids[3]) is not None
    finally:
        s.conn.close()


def test_pin_survives_cap() -> None:
    s = repo.ExperienceStore.open(":memory:", with_vec=False, max_rows=3)
    try:
        pinned = s.insert(
            trigger="keep", action_id="pin", created_at=100, pinned=1
        ).id
        s.insert(trigger="old", action_id="o", created_at=200)
        s.insert(trigger="mid", action_id="m", created_at=300)
        s.insert(trigger="new", action_id="n", created_at=400)
        assert s.count() == 3
        kept = s.get(pinned)
        assert kept is not None
        assert kept["pinned"] == 1
    finally:
        s.conn.close()


def test_pin_limit_refuses_extra_pin() -> None:
    s = repo.ExperienceStore.open(":memory:", with_vec=False, max_rows=20)
    try:
        first = s.insert(trigger="a", action_id="a", created_at=100).id
        second = s.insert(trigger="b", action_id="b", created_at=101).id
        assert s.pin_limit == 1
        s.pin(first)
        with pytest.raises(repo.PinLimitError):
            s.pin(second)
    finally:
        s.conn.close()


def test_soft_delete_and_purge_after_30_days(store: repo.ExperienceStore) -> None:
    exp_id = store.insert(trigger="t", action_id="a", created_at=100).id
    assert store.soft_delete([exp_id], now=1_000) == 1
    assert store.get(exp_id)["status"] == "retired"

    # Fresh retirement is inside the window: nothing purged.
    dry = store.purge(dry_run=True, now=1_000 + 29 * 86_400)
    assert (dry.candidates, dry.deleted) == (0, 0)

    # Older than 30 days: dry run reports the candidate and deletes none.
    dry = store.purge(dry_run=True, now=1_000 + 31 * 86_400)
    assert (dry.candidates, dry.deleted) == (1, 0)
    assert store.get(exp_id) is not None

    real = store.purge(dry_run=False, now=1_000 + 31 * 86_400)
    assert (real.candidates, real.deleted) == (1, 1)
    assert store.get(exp_id) is None


def test_purge_dry_run_is_zero_with_nothing_retired(store: repo.ExperienceStore) -> None:
    store.insert(trigger="t", action_id="a", created_at=100)
    dry = store.purge(dry_run=True)
    assert (dry.candidates, dry.deleted) == (0, 0)


def test_backup_and_restore(store: repo.ExperienceStore) -> None:
    keep = store.insert(trigger="keep", action_id="k", created_at=100).id
    store.insert(trigger="also", action_id="a", created_at=101)
    backup = sqlite3.connect(":memory:")
    try:
        store.backup(backup)

        # Mutate the live database after the snapshot.
        store.insert(trigger="after", action_id="x", created_at=102)
        assert store.count() == 3

        store.restore(backup)
        assert store.count() == 2
        assert store.get(keep) is not None
    finally:
        backup.close()
