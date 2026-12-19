#!/usr/bin/env python3
"""General lexical / tag-boost tests for the experience service.

These tests are deliberately synthetic and general: they use no private query
text and they do not mention any specific corpus lesson. They pin the behavior
that a query sharing a trigger token or a tag/domain token with a stored row is
surfaced by the service's FTS BM25 ranker.

They exist because the `q_ko_hash_pass` probe (see q_ko_probe.py) showed that
the query and its target lesson share zero lexical/tag tokens, so a lexical or
tag boost cannot fix that miss. This file keeps the lexical path honest without
hardcoding any single lesson id or session.

Run directly or under pytest:

    python tests/experience-service/test_lexical_tag_boost.py
"""

from __future__ import annotations

import json
import sqlite3
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = REPO_ROOT / "scripts" / "experience-system"
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import service  # noqa: E402


def _rows(specs: list[dict]) -> list[sqlite3.Row]:
    """Build sqlite3.Row objects with the service's experiences columns."""
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute(
        "CREATE TABLE experiences ("
        "id INTEGER PRIMARY KEY, trigger TEXT, mistake TEXT, action_text TEXT, "
        "domain TEXT, tags TEXT, status TEXT)"
    )
    for index, spec in enumerate(specs, start=1):
        conn.execute(
            "INSERT INTO experiences "
            "(id, trigger, mistake, action_text, domain, tags, status) "
            "VALUES (?, ?, ?, ?, ?, ?, 'active')",
            (
                index,
                spec.get("trigger", ""),
                spec.get("mistake"),
                spec.get("action_text"),
                json.dumps(spec.get("domain", [])),
                json.dumps(spec.get("tags", [])),
            ),
        )
    rows = conn.execute("SELECT * FROM experiences ORDER BY id").fetchall()
    conn.close()
    return rows


def _candidate_id(row_index_one_based: int) -> str:
    return service._candidate_id(row_index_one_based)


class LexicalTagBoostTest(unittest.TestCase):
    def test_trigger_token_match_surfaces_row(self):
        rows = _rows(
            [
                {"trigger": "a hash embedder passed the check", "tags": ["hash"]},
                {"trigger": "unrelated release note about css", "tags": ["css"]},
            ]
        )
        ranked = service._FtsBm25(rows).rank("hash embedder")
        self.assertTrue(ranked, "a query sharing a trigger token must match")
        self.assertEqual(ranked[0][0], _candidate_id(1))

    def test_tag_token_match_surfaces_row(self):
        # The trigger has no overlap; only the tag carries the signal.
        rows = _rows(
            [
                {"trigger": "unrelated words only here", "tags": ["hash", "embedding"]},
                {"trigger": "another unrelated sentence", "tags": ["css"]},
            ]
        )
        ranked = service._FtsBm25(rows).rank("hash")
        self.assertTrue(ranked, "a query sharing a tag token must match")
        self.assertEqual(ranked[0][0], _candidate_id(1))

    def test_domain_token_match_surfaces_row(self):
        rows = _rows(
            [
                {"trigger": "plain words", "domain": ["performance"], "tags": []},
                {"trigger": "other words", "domain": ["release"], "tags": []},
            ]
        )
        ranked = service._FtsBm25(rows).rank("performance")
        self.assertTrue(ranked, "a query sharing a domain token must match")
        self.assertEqual(ranked[0][0], _candidate_id(1))

    def test_no_shared_token_yields_no_lexical_match(self):
        # A query in a different script from every row shares no token, so the
        # lexical path correctly returns nothing. This is the shape of the
        # known cross-lingual miss and must stay explicit, not hidden.
        rows = _rows([{"trigger": "a hash embedder passed the check", "tags": ["hash"]}])
        self.assertEqual(service._FtsBm25(rows).rank("해시 임베더 검증"), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
