#!/usr/bin/env python3
"""Readiness / warmup test: the first /retrieve fits the 10 s fetch timeout.

Starts the real service as a fresh process with default startup warmup and
asserts:

  * /health reports ``ready: true`` after startup (models warmed before bind),
  * the first GET /retrieve after /health takes <= 10 s.

A second case starts with ``--no-warm-model`` and shows the explicit
``/warmup`` endpoint makes the first /retrieve fast as well.

Run:
    python tests/experience-service/test_cold_start.py -v
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import cold_start_probe as probe  # noqa: E402


class ColdStartWarmupTest(unittest.TestCase):
    def test_startup_warmup_makes_first_retrieve_fit_fetch_timeout(self):
        result = probe.run_scenario(no_warm=False, policy="rerank_crossencoder", seed_rows=2)
        self.assertTrue(result["started"], result)
        self.assertIsNone(result["error"], result)
        self.assertTrue(result["health_ready"], result)
        self.assertIsNotNone(result["first_request_ms"], result)
        self.assertLessEqual(
            result["first_request_ms"],
            probe.FETCH_TIMEOUT_MS,
            f"first /retrieve took {result['first_request_ms']} ms "
            f"(fetch timeout {probe.FETCH_TIMEOUT_MS} ms): {result}",
        )
        self.assertTrue(result["under_fetch_timeout"], result)

    def test_explicit_warmup_reaches_ready_and_first_retrieve_fits(self):
        result = probe.run_scenario(no_warm=True, policy="rerank_crossencoder", seed_rows=2)
        self.assertTrue(result["started"], result)
        self.assertIsNone(result["error"], result)
        self.assertTrue(
            result["health_ready"],
            f"/warmup did not mark the service ready: {result}",
        )
        self.assertIsNotNone(result["warmup_endpoint_ms"], result)
        self.assertLessEqual(
            result["first_request_ms"],
            probe.FETCH_TIMEOUT_MS,
            f"first /retrieve after /warmup took {result['first_request_ms']} ms: {result}",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
