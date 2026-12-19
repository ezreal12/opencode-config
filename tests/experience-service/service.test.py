#!/usr/bin/env python3
"""Service tests: learn and retrieve with the local model.

Run:
    python tests/experience-service/service.test.py -v

The test uses a temporary database outside the repo. The real global DB is
never touched.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = REPO_ROOT / "scripts" / "experience-system"
sys.path.insert(0, str(SERVICE_DIR))

import service  # noqa: E402


def _request(url: str, method: str = "GET", payload: dict | None = None, timeout: int = 180):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return response.status, json.loads(response.read().decode("utf-8"))


class ServiceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp_dir = tempfile.mkdtemp(prefix="exp-service-test-")
        cls.db_path = os.path.abspath(os.path.join(cls.tmp_dir, "experience.db"))
        cls.server = service.create_server("127.0.0.1", 0, cls.db_path)
        cls.port = cls.server.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=10)
        import shutil

        shutil.rmtree(cls.tmp_dir, ignore_errors=True)

    def learn(self, **fields):
        status, body = _request(self.base + "/learn", "POST", fields)
        self.assertEqual(status, 200, body)
        self.assertTrue(body.get("ok"), body)
        self.assertEqual(body.get("status"), "active")
        return body["id"]

    def test_global_db_path_is_outside_repo(self):
        previous = os.environ.pop("EXP_DB_PATH", None)
        try:
            path = service.global_db_path()
        finally:
            if previous is not None:
                os.environ["EXP_DB_PATH"] = previous
        self.assertEqual(os.path.basename(path), "experience.db")
        self.assertIn("opencode", os.path.normcase(path))
        self.assertIn("experience", os.path.normcase(path))
        repo = os.path.normcase(str(REPO_ROOT))
        target = os.path.normcase(os.path.abspath(path))
        self.assertFalse(target.startswith(repo + os.sep), target)

    def test_health(self):
        status, body = _request(self.base + "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body.get("ok"))
        self.assertEqual(body.get("status"), "ok")
        self.assertEqual(body.get("db"), self.db_path)
        self.assertEqual(body.get("model"), service.MODEL_NAME)

    def test_learn_stores_one_active_row(self):
        long_evidence = "evidence-" + ("x" * 2500)
        row_id = self.learn(
            trigger="pytest fixture teardown leaks a sqlite handle",
            mistake="connection is not closed in teardown",
            action_text="close the connection in a finally block",
            evidence=long_evidence,
            domain=["test", "sqlite"],
            tags=["teardown", "resource"],
            confidence=0.8,
            status="candidate",
        )
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute(
                "SELECT * FROM experiences WHERE id = ?", (row_id,)
            ).fetchone()
        finally:
            conn.close()
        self.assertIsNotNone(row)
        self.assertEqual(row["status"], "active")
        self.assertEqual(row["trigger"], "pytest fixture teardown leaks a sqlite handle")
        self.assertEqual(row["confidence"], 0.8)
        self.assertEqual(json.loads(row["domain"]), ["test", "sqlite"])
        self.assertEqual(json.loads(row["tags"]), ["teardown", "resource"])
        self.assertEqual(row["evidence"], long_evidence)

    def test_learn_requires_trigger(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            _request(self.base + "/learn", "POST", {"mistake": "no trigger"})
        self.assertEqual(ctx.exception.code, 400)

    def test_retrieve_selects_relevant_rows_without_cap(self):
        ids = []
        for index in range(9):
            ids.append(
                self.learn(
                    trigger="docker compose port mapping fails after restart",
                    mistake="host port already claimed",
                    action_text=f"free the port before compose up ({index})",
                    evidence="service.test.py",
                    domain=["ops"],
                    tags=["docker"],
                    confidence=0.6,
                )
            )
        # Representative long row: long, coherent, and on-topic. The row must
        # be stored and returned complete even though the model has its own
        # tokenizer window.
        sentence = (
            "docker compose port mapping conflict: free the host port, "
            "restart the service, and confirm the mapping. "
        )
        long_text = sentence * 24
        self.assertGreater(len(long_text), 2000)
        long_id = self.learn(
            trigger="docker compose port mapping fails after restart",
            mistake="host port already claimed",
            action_text=long_text,
            evidence="service.test.py",
            domain=["ops"],
            tags=["docker"],
            confidence=0.6,
        )
        unrelated_id = self.learn(
            trigger="sourdough bread baking oven temperature and crumb",
            mistake="oven too hot",
            action_text="bake at 230 C with steam for 20 minutes",
            evidence="service.test.py",
            domain=["cooking"],
            tags=["bread"],
            confidence=0.6,
        )

        url = self.base + "/retrieve?query=" + urllib.parse.quote(
            "docker compose port mapping fails after restart"
        )
        status, body = _request(url)
        self.assertEqual(status, 200, body)
        self.assertTrue(body.get("ok"))
        self.assertEqual(body.get("model"), service.MODEL_NAME)

        returned = {item["id"]: item for item in body["items"]}
        for row_id in ids:
            self.assertIn(row_id, returned, f"missing relevant row {row_id}")
        self.assertIn(long_id, returned)
        self.assertNotIn(unrelated_id, returned)
        self.assertGreaterEqual(len(returned), 10)  # no top-8 or top-k cap
        self.assertEqual(returned[long_id]["action_text"], long_text)  # no char cap
        for item in returned.values():
            self.assertEqual(item["status"], "active")
            self.assertIn("score", item)


if __name__ == "__main__":
    unittest.main(verbosity=2)
