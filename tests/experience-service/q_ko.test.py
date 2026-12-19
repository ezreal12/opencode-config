#!/usr/bin/env python3
"""Tests for the bilingual query expansion and the q_ko_hash_pass retrieval.

Two contracts are pinned here:

1. The expansion is a general Korean -> English term map. Any query that
   contains a mapped Korean technical term gets the same English addition; an
   English-only query is left unchanged; nothing is keyed by a query id,
   session, or lesson id.
2. The exact frozen ``q_ko_hash_pass`` query, sent through the production
   ``baseline_budget`` retrieval path, selects the dataset's declared target
   lesson. The same query **without** the expansion does not select that
   lesson, so the selection is attributable to the term map rather than to a
   hidden special case.

The raw query text is read from the frozen dataset at runtime and is never
written into this test or an artifact.

Run directly or under pytest:

    python tests/experience-service/q_ko.test.py
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = REPO_ROOT / "scripts" / "experience-system"
CORPUS_PATH = REPO_ROOT / "exp_agent" / "learn" / "lessons.json"
DATASET_PATH = (
    REPO_ROOT / "artifacts" / "experience-verification-2026-12-05" / "dataset.jsonl"
)
QUERY_ID = "q_ko_hash_pass"
POLICY_NAME = "baseline_budget"
TOP_ROWS = 3

if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import service  # noqa: E402


def _load_dataset_row(query_id: str) -> dict:
    with open(DATASET_PATH, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if row.get("query_id") == query_id:
                return row
    raise RuntimeError(f"{query_id} not found in the frozen dataset")


class ExpansionMapTest(unittest.TestCase):
    """The term map is general and not tied to a query or session."""

    def test_required_terms_are_mapped(self):
        # Minimum coverage required by the task: hash / embedding / model / pass.
        expected = {
            "해시": "hash",
            "임베딩": "embedding",
            "모델": "model",
            "패스": "pass",
        }
        for korean, english in expected.items():
            self.assertIn(korean, service.BILINGUAL_TERM_MAP)
            self.assertIn(english, service.BILINGUAL_TERM_MAP[korean])

    def test_english_query_is_unchanged(self):
        text = "docker compose port mapping fails after restart"
        self.assertEqual(service.expand_query(text), text)

    def test_expansion_is_general_across_phrases(self):
        # Two different Korean phrases that share terms receive the same
        # English additions; the original text is preserved as a prefix.
        first = service.expand_query("해시 임베딩 모델 패스")
        second = service.expand_query("모델 패스 확인")
        self.assertTrue(first.startswith("해시 임베딩 모델 패스"))
        self.assertTrue(second.startswith("모델 패스 확인"))
        first_tokens = set(first.split())
        second_tokens = set(second.split())
        for token in ("hash", "embedding", "model", "pass"):
            self.assertIn(token, first_tokens)
        for token in ("model", "pass", "check"):
            self.assertIn(token, second_tokens)


class QKoRetrievalTest(unittest.TestCase):
    """The exact q_ko query selects the declared target through the real path."""

    @classmethod
    def setUpClass(cls):
        row = _load_dataset_row(QUERY_ID)
        if row.get("text_redacted") or not row.get("text"):
            raise RuntimeError("q_ko_hash_pass text is redacted or empty")
        cls.query_text = row["text"]
        cls.target_id = row["target_experience"]

        with open(CORPUS_PATH, "r", encoding="utf-8") as handle:
            cls.lessons = json.load(handle).get("lessons") or []
        cls.id_to_lesson = {
            str(index + 1): lesson["id"] for index, lesson in enumerate(cls.lessons)
        }

        cls.tmp_dir = tempfile.mkdtemp(prefix="exp-q-ko-test-")
        cls.db_path = os.path.abspath(os.path.join(cls.tmp_dir, "experience.db"))
        service.init_db(cls.db_path)
        for lesson in cls.lessons:
            service.learn(
                cls.db_path,
                {
                    "trigger": lesson["trigger"],
                    "mistake": lesson.get("mistake"),
                    "action_text": lesson.get("action_text"),
                    "evidence": lesson.get("evidence"),
                    "domain": lesson.get("domain") or [],
                    "tags": lesson.get("tags") or [],
                    "confidence": lesson.get("confidence", 0.5),
                },
            )

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp_dir, ignore_errors=True)

    def _top_lesson_ids(self, query_text: str, rows) -> list[str]:
        query_vector = service.embed(query_text)
        scored = []
        for index, row in enumerate(rows):
            score = max(
                service._cosine(query_vector, service._row_vector(row, "embedding")),
                service._cosine(
                    query_vector, service._row_vector(row, "trigger_embedding")
                ),
            )
            scored.append((score, self.id_to_lesson[str(index + 1)]))
        scored.sort(key=lambda pair: (-pair[0], pair[1]))
        return [lesson_id for _, lesson_id in scored[:TOP_ROWS]]

    def test_exact_q_ko_query_selects_target_through_expansion(self):
        policy = service.resolve_policy({"policy": POLICY_NAME})
        body = service.retrieve(self.db_path, self.query_text, policy=policy)

        service_ids = [str(item["id"]) for item in body["items"]]
        lesson_ids = [self.id_to_lesson[service_id] for service_id in service_ids]
        self.assertIn(
            self.target_id,
            lesson_ids,
            f"expanded q_ko query must select {self.target_id}; got {lesson_ids}",
        )

    def test_unexpanded_query_does_not_select_target(self):
        # The same retrieval scoring, but with the raw query and no term map.
        # This proves the expansion is the reason the target is selected.
        rows = service._active_rows(self.db_path)
        unexpanded_top = self._top_lesson_ids(self.query_text, rows)
        self.assertNotIn(
            self.target_id,
            unexpanded_top,
            f"without expansion {self.target_id} unexpectedly selected: {unexpanded_top}",
        )

        expanded_top = self._top_lesson_ids(
            service.expand_query(self.query_text), rows
        )
        self.assertIn(
            self.target_id,
            expanded_top,
            f"with expansion {self.target_id} must be selected: {expanded_top}",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
