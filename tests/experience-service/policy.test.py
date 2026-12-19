#!/usr/bin/env python3
"""Policy-aware service tests.

Run:
    python tests/experience-service/policy.test.py -v

The embedding model is replaced with a deterministic hash embedder so these
tests are fast and do not depend on the local sentence-transformers cache.
The cross-encoder is replaced with a fake so the rerank path is exercised
without loading a model. The real legacy behavior is covered separately by
``service.test.py`` (which uses the real model).

The database is a temporary file outside the repo. The global DB is never
touched.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = REPO_ROOT / "scripts" / "experience-system"
sys.path.insert(0, str(SERVICE_DIR))

import service  # noqa: E402

_TOKEN_RE = re.compile(r"[0-9a-z\uac00-\ud7a3]+", re.IGNORECASE)
_DIM = 64


def fake_embed(text: str) -> list[float]:
    """Deterministic bag-of-tokens hash embedder (test double only)."""
    vector = [0.0] * _DIM
    for token in _TOKEN_RE.findall((text or "").lower()):
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        index = int.from_bytes(digest[:4], "big") % _DIM
        sign = 1.0 if digest[4] & 1 else -1.0
        vector[index] += sign
    norm = math.sqrt(sum(value * value for value in vector)) or 1.0
    return [value / norm for value in vector]


class FakeReranker:
    """Deterministic reranker: more shared query tokens rank higher."""

    model_name = "fake-cross-encoder"

    def __init__(self) -> None:
        self.calls = 0

    def rerank(self, query, candidates, text_fn=None):
        self.calls += 1
        fn = text_fn or (lambda candidate: candidate.render_text)
        query_tokens = set(_TOKEN_RE.findall((query or "").lower()))

        def score(candidate):
            text = set(_TOKEN_RE.findall(fn(candidate).lower()))
            return float(len(query_tokens & text))

        decorated = sorted(
            ((score(candidate), candidate) for candidate in candidates),
            key=lambda item: (-item[0], item[1].experience_id),
        )
        return [candidate for _, candidate in decorated], [value for value, _ in decorated]


def _request(url: str, method: str = "GET", payload: dict | None = None, timeout: int = 30):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.status, json.loads(response.read().decode("utf-8"))


class PolicyTest(unittest.TestCase):
    def setUp(self):
        self._saved_embed = service.embed
        service.embed = fake_embed
        service._reset_reranker()
        self._saved_env = {
            key: os.environ.get(key)
            for key in (
                service.POLICY_ENV,
                service.TOP_K_ENV,
                service.MAX_ROWS_ENV,
                service.MAX_CHARS_ENV,
                service.RERANK_ENV,
                service.RERANK_POOL_ENV,
                service.THRESHOLD_ENV,
            )
        }
        for key in self._saved_env:
            os.environ.pop(key, None)

        self.tmp_dir = tempfile.mkdtemp(prefix="exp-policy-test-")
        self.db_path = os.path.abspath(os.path.join(self.tmp_dir, "experience.db"))
        service.init_db(self.db_path)

        self.similar_ids = []
        for index in range(6):
            self.similar_ids.append(
                service.learn(
                    self.db_path,
                    {
                        "trigger": "docker compose port mapping fails after restart",
                        "mistake": "host port already claimed",
                        "action_text": f"free the host port before compose up ({index})",
                        "evidence": "policy.test.py",
                        "domain": ["ops"],
                        "tags": ["docker"],
                        "confidence": 0.6,
                    },
                )["id"]
            )
        self.unrelated_id = service.learn(
            self.db_path,
            {
                "trigger": "sourdough bread baking oven temperature and crumb",
                "mistake": "oven too hot",
                "action_text": "bake at 230 C with steam for 20 minutes",
                "evidence": "policy.test.py",
                "domain": ["cooking"],
                "tags": ["bread"],
                "confidence": 0.6,
            },
        )["id"]

    def tearDown(self):
        service.embed = self._saved_embed
        service._reset_reranker()
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        import shutil

        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def query(self):
        return "docker compose port mapping fails after restart"

    # -- resolve_policy -----------------------------------------------------

    def test_unknown_policy_is_rejected(self):
        with self.assertRaises(ValueError):
            service.resolve_policy({"policy": "does-not-exist"})

    def test_no_policy_returns_none(self):
        self.assertIsNone(service.resolve_policy({}))

    def test_policy_flags_are_data_not_code(self):
        policy = service.resolve_policy(
            {"policy": "topk", "top_k": 2, "max_chars": 400}
        )
        self.assertEqual(policy.ranker, "vector")
        self.assertEqual(policy.effective_rows(), 2)
        self.assertEqual(policy.max_chars, 400)

        hybrid = service.resolve_policy({"policy": "hybrid_rrf", "max_rows": 1})
        self.assertEqual(hybrid.ranker, "rrf")
        self.assertEqual(hybrid.effective_rows(), 1)

        rerank = service.resolve_policy(
            {"policy": "rerank_crossencoder", "rerank": "off"}
        )
        self.assertEqual(rerank.ranker, "rrf")
        self.assertEqual(rerank.rerank, "off")

    # -- legacy behavior ----------------------------------------------------

    def test_no_policy_preserves_legacy_response_and_no_cap(self):
        body = service.retrieve(self.db_path, self.query())
        self.assertEqual(
            set(body.keys()), {"ok", "query", "model", "threshold", "count", "items"}
        )
        self.assertNotIn("policy", body)
        self.assertEqual(body["model"], service.MODEL_NAME)
        # All six similar rows are returned: the legacy path has no cap.
        returned_ids = {item["id"] for item in body["items"]}
        for row_id in self.similar_ids:
            self.assertIn(row_id, returned_ids)
        self.assertNotIn(self.unrelated_id, returned_ids)
        self.assertGreaterEqual(body["count"], 6)

    # -- policy behavior ----------------------------------------------------

    def test_rerank_policy_returns_ranked_selected_items_with_metadata(self):
        reranker = FakeReranker()
        service._reranker = reranker
        policy = service.resolve_policy({"policy": "rerank_crossencoder"})
        body = service.retrieve(self.db_path, self.query(), policy=policy)

        self.assertTrue(body["ok"])
        self.assertEqual(body["policy"], "rerank_crossencoder")
        self.assertEqual(body["ranker"], "rerank")
        self.assertEqual(body["reranker"], "fake-cross-encoder")
        self.assertFalse(body["degraded"])
        self.assertEqual(body["threshold"], service.DEFAULT_THRESHOLD)
        self.assertEqual(body["max_rows"], 3)
        self.assertEqual(body["max_chars"], 1200)
        self.assertEqual(body["score_kind"], "cross-encoder")
        self.assertEqual(reranker.calls, 1)

        self.assertGreaterEqual(body["count"], 1)
        self.assertLessEqual(body["count"], 3)
        returned_ids = [item["id"] for item in body["items"]]
        self.assertNotIn(self.unrelated_id, returned_ids)
        self.assertEqual([item["rank"] for item in body["items"]], list(range(1, body["count"] + 1)))
        for item in body["items"]:
            self.assertEqual(item["status"], "active")
            self.assertIn("score", item)
            self.assertIn("vector_score", item)
            self.assertIn("rerank_score", item)

    def test_reranker_absent_degrades_to_gated_rrf_budget(self):
        service._reranker_disabled = True
        policy = service.resolve_policy({"policy": "rerank_crossencoder"})
        body = service.retrieve(self.db_path, self.query(), policy=policy)

        self.assertEqual(body["policy"], "rerank_crossencoder")
        self.assertEqual(body["ranker"], "rerank")
        self.assertIsNone(body["reranker"])
        self.assertTrue(body["degraded"])
        self.assertGreaterEqual(body["count"], 1, "fallback must still inject rows")
        self.assertLessEqual(body["count"], 3)
        self.assertNotIn(self.unrelated_id, [item["id"] for item in body["items"]])

    def test_budget_and_top_k_change_without_code(self):
        policy = service.resolve_policy(
            {"policy": "topk", "top_k": 2}
        )
        body = service.retrieve(self.db_path, self.query(), policy=policy)
        self.assertEqual(body["policy"], "topk")
        self.assertEqual(body["top_k"], 2)
        self.assertLessEqual(body["count"], 2)

        one = service.resolve_policy({"policy": "hybrid_rrf", "max_rows": 1})
        body_one = service.retrieve(self.db_path, self.query(), policy=one)
        self.assertEqual(body_one["max_rows"], 1)
        self.assertLessEqual(body_one["count"], 1)

    def test_env_policy_is_opt_in_and_clears_back_to_legacy(self):
        os.environ[service.POLICY_ENV] = "topk"
        os.environ[service.TOP_K_ENV] = "1"
        body = service.retrieve(self.db_path, self.query())
        self.assertEqual(body["policy"], "topk")
        self.assertLessEqual(body["count"], 1)

        os.environ.pop(service.POLICY_ENV)
        os.environ.pop(service.TOP_K_ENV)
        legacy = service.retrieve(self.db_path, self.query())
        self.assertNotIn("policy", legacy)
        self.assertGreaterEqual(legacy["count"], 6)

    def test_max_chars_budget_is_enforced(self):
        # Two rows fit; the third would exceed 60 characters and stops injection.
        policy = service.resolve_policy(
            {"policy": "hybrid_rrf", "max_rows": 9, "max_chars": 60}
        )
        body = service.retrieve(self.db_path, self.query(), policy=policy)
        self.assertEqual(body["max_chars"], 60)
        self.assertLessEqual(body["count"], 2)
        injected = sum(
            len(item["trigger"]) + len(item.get("mistake") or "") + len(item.get("action_text") or "")
            for item in body["items"]
        )
        self.assertLessEqual(injected, 60)

    # -- HTTP contract ------------------------------------------------------

    def _start_server(self, policy_config=None):
        server = service.create_server("127.0.0.1", 0, self.db_path, policy_config)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(timeout=10)

        self.addCleanup(stop)
        return f"http://127.0.0.1:{port}"

    def test_http_policy_param_returns_metadata(self):
        base = self._start_server()
        query = urllib.parse.quote(self.query())
        status, body = _request(
            base + "/retrieve?query=" + query + "&policy=hybrid_rrf&max_rows=1"
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["policy"], "hybrid_rrf")
        self.assertEqual(body["ranker"], "rrf")
        self.assertEqual(body["max_rows"], 1)
        self.assertLessEqual(body["count"], 1)
        self.assertIn("threshold", body)

    def test_http_default_plugin_url_uses_latency_safe_budget(self):
        """The plugin default URL (baseline_budget + top_k=0) meets the budget."""
        base = self._start_server()
        query = urllib.parse.quote(self.query())
        status, body = _request(
            base + "/retrieve?query=" + query + "&policy=baseline_budget&top_k=0"
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["policy"], "baseline_budget")
        self.assertEqual(body["ranker"], "vector")
        self.assertIsNone(body["reranker"])
        self.assertEqual(body["max_rows"], 3)
        self.assertEqual(body["max_chars"], 1200)
        self.assertLessEqual(body["count"], 3)
        self.assertNotIn(self.unrelated_id, [item["id"] for item in body["items"]])
        injected = sum(
            len(item["trigger"])
            + len(item.get("mistake") or "")
            + len(item.get("action_text") or "")
            for item in body["items"]
        )
        self.assertLessEqual(injected, 1200)
    def test_http_plugin_flag_on_url_contract(self):
        """The JS client's flag-on URL is accepted and still returns meta."""
        base = self._start_server()
        query = urllib.parse.quote(self.query())
        status, body = _request(
            base
            + "/retrieve?query="
            + query
            + "&policy=rerank_crossencoder&top_k=0&max_rows=2&max_chars=500"
            + "&rerank=off&rerank_pool=5&threshold=0.4"
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["policy"], "rerank_crossencoder")
        self.assertEqual(body["max_rows"], 2)
        self.assertEqual(body["max_chars"], 500)
        self.assertEqual(body["threshold"], 0.4)
        self.assertLessEqual(body["count"], 2)
        self.assertIn("ranker", body)
        self.assertIn("reranker", body)
        self.assertIn("degraded", body)

    def test_http_top_k_without_policy_stays_legacy(self):
        base = self._start_server()
        query = urllib.parse.quote(self.query())
        status, body = _request(base + "/retrieve?query=" + query + "&top_k=2")
        self.assertEqual(status, 200)
        self.assertNotIn("policy", body)
        self.assertGreaterEqual(body["count"], 6, "top_k alone must not activate a policy")

    def test_http_health_reports_configured_policy(self):
        base = self._start_server({"policy": "hybrid_rrf"})
        status, body = _request(base + "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["policy"], "hybrid_rrf")
        self.assertEqual(body["ranker"], "rrf")

    def test_http_unknown_policy_is_400(self):
        base = self._start_server()
        query = urllib.parse.quote(self.query())
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            _request(base + "/retrieve?query=" + query + "&policy=does-not-exist")
        self.assertEqual(ctx.exception.code, 400)


if __name__ == "__main__":
    unittest.main(verbosity=2)
