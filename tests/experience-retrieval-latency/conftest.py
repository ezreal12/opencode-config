"""Shared fixtures for the w21 retrieval-latency tests.

Adds ``scripts/experience-system`` to ``sys.path`` so ``analyze`` imports the
same way ``evaluate.py`` does. No model is loaded here; the end-to-end tests use
the deterministic ``HashEmbedder`` and disable reranking.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts" / "experience-system"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
