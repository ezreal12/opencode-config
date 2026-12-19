"""Shared fixtures for the experience-retrieval experiment tests.

Adds ``scripts/experience-system`` to ``sys.path`` so the tested modules are
imported exactly as ``evaluate.py`` imports them. No model is loaded at import
time (the sentence-transformers import is lazy inside the embedder classes).
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts" / "experience-system"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
