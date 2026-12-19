"""Shared fixtures for the w05 holdout selection-analysis tests.

Adds ``scripts/experience-system`` to ``sys.path`` so ``analyze`` imports the
same way ``evaluate.py`` does. No model is loaded here; the end-to-end test uses
the deterministic ``HashEmbedder`` and disables reranking.
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / "scripts" / "experience-system"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
