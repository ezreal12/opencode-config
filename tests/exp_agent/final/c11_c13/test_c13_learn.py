"""C13 final tests: exp_learn valid / invalid / incomplete and DB row delta."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.learn import validate  # noqa: E402
from exp_agent.repo import store as repo  # noqa: E402

VALID = {
    "trigger": "c13 test tool call times out",
    "mistake": "retried the same call without a timeout",
    "action_id": "c13_test_retry_with_timeout",
    "action_text": "pass an explicit timeout and retry once",
    "evidence": "pytest fixture",
    "domain": ["ops"],
    "tags": ["timeout"],
    "confidence": 0.7,
}


@pytest.fixture()
def store() -> repo.ExperienceStore:
    s = repo.ExperienceStore.open(":memory:", with_vec=False)
    yield s
    s.conn.close()


def test_valid_adds_one_candidate_row(store: repo.ExperienceStore) -> None:
    before = store.count()
    result = validate.handle_learn_post(store, VALID, now=1_000)
    after = store.count()
    assert result["status"] == 201
    assert result["body"]["ok"] is True
    assert result["body"]["status"] == "candidate"
    assert after - before == 1
    row = store.get(result["body"]["id"])
    assert row is not None
    assert row["status"] == "candidate"
    assert row["action_id"] == VALID["action_id"]


def test_invalid_action_id_adds_no_row(store: repo.ExperienceStore) -> None:
    before = store.count()
    result = validate.handle_learn_post(
        store, {**VALID, "trigger": "c13 test invalid", "action_id": "bad id!"}, now=1_001
    )
    assert result["status"] == 400
    assert result["body"]["ok"] is False
    assert result["body"]["reason"] == "invalid_action_id"
    assert store.count() == before


def test_missing_action_id_is_incomplete_and_adds_one_row(
    store: repo.ExperienceStore,
) -> None:
    payload = dict(VALID)
    payload["trigger"] = "c13 test incomplete"
    payload.pop("action_id")
    before = store.count()
    result = validate.handle_learn_post(store, payload, now=1_002)
    assert result["status"] == 202
    assert result["body"]["ok"] is True
    assert result["body"]["status"] in validate.INCOMPLETE_STATUSES
    assert store.count() - before == 1
    row = store.get(result["body"]["id"])
    assert row is not None
    assert row["action_id"] is None
    assert row["status"] in validate.INCOMPLETE_STATUSES
