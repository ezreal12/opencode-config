"""Make the security scanner and the rollback tool importable from tests."""

from __future__ import annotations

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
ROLLBACK_DIR = REPO_ROOT / "scripts" / "experience-rollback"

for entry in (HERE, ROLLBACK_DIR):
    text = str(entry)
    if text not in sys.path:
        sys.path.insert(0, text)
