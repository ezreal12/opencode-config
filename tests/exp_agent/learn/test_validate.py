"""Tests for exp_learn validation and the POST /learn handler model."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.learn import validate  # noqa: E402
from exp_agent.repo import store as repo  # noqa: E402

VALID = {
    "trigger": "tool call times out",
    "mistake": "retried the same call without a timeout",
    "action_id": "retry_with_timeout",
    "action_text": "pass an explicit timeout and retry once",
    "evidence": "check timeout=0",
    "domain": ["ops"],
    "tags": ["timeout"],
    "confidence": 0.7,
}


@pytest.fixture()
def store() -> repo.ExperienceStore:
    s = repo.ExperienceStore.open(":memory:", with_vec=False)
    yield s
    s.conn.close()


def test_valid_payload_is_candidate_and_saved(store: repo.ExperienceStore) -> None:
    result = validate.persist(store, VALID, now=1_000)
    assert result.validation.accepted is True
    assert result.validation.status == "candidate"
    assert result.inserted is not None and result.inserted.created is True
    row = store.get(result.inserted.id)
    assert row["action_id"] == VALID["action_id"]
    assert row["status"] == "candidate"
    assert store.count() == 1


def test_invalid_action_id_is_rejected(store: repo.ExperienceStore) -> None:
    result = validate.persist(store, {**VALID, "action_id": "bad id!"}, now=1_000)
    assert result.validation.accepted is False
    assert result.validation.reason == "invalid_action_id"
    assert result.inserted is None
    assert store.count() == 0


def test_non_string_action_id_is_rejected(store: repo.ExperienceStore) -> None:
    result = validate.persist(store, {**VALID, "action_id": 123}, now=1_000)
    assert result.validation.accepted is False
    assert result.validation.reason == "invalid_action_id"
    assert store.count() == 0


def test_missing_action_id_is_incomplete(store: repo.ExperienceStore) -> None:
    payload = dict(VALID)
    payload.pop("action_id")
    result = validate.persist(store, payload, now=1_000)
    assert result.validation.accepted is True
    assert result.validation.status == "incomplete"
    assert result.inserted is not None
    row = store.get(result.inserted.id)
    assert row["action_id"] is None
    assert row["status"] == "incomplete"
    assert store.count() == 1


def test_missing_trigger_is_rejected(store: repo.ExperienceStore) -> None:
    payload = dict(VALID)
    payload.pop("trigger")
    result = validate.persist(store, payload, now=1_000)
    assert result.validation.accepted is False
    assert result.validation.reason == "missing_trigger"
    assert store.count() == 0


def test_confidence_out_of_range_is_rejected(store: repo.ExperienceStore) -> None:
    result = validate.persist(store, {**VALID, "confidence": 2.0}, now=1_000)
    assert result.validation.accepted is False
    assert result.validation.reason == "invalid_confidence"
    assert store.count() == 0


def test_handle_learn_post_statuses(store: repo.ExperienceStore) -> None:
    saved = validate.handle_learn_post(store, VALID, now=1)
    assert saved["status"] == 201
    assert saved["body"]["ok"] is True
    assert saved["body"]["status"] == "candidate"

    rejected = validate.handle_learn_post(
        store, {**VALID, "action_id": "bad id!"}, now=2
    )
    assert rejected["status"] == 400
    assert rejected["body"]["ok"] is False
    assert rejected["body"]["reason"] == "invalid_action_id"

    payload = dict(VALID)
    payload.pop("action_id")
    incomplete = validate.handle_learn_post(store, payload, now=3)
    assert incomplete["status"] == 202
    assert incomplete["body"]["ok"] is True
    assert incomplete["body"]["status"] == "incomplete"
