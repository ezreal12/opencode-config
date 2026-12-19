#!/usr/bin/env python3
"""Recompute the utility quota flags from the stored raw run logs.

The first pass used a loose detector that matched a bare ``429`` anywhere in
the JSON event stream. A large epoch-millisecond ``timestamp`` can contain that
substring, which produced false positives. This script re-derives the flag from
the saved ``*.out.jsonl`` / ``*.err.log`` files with the tightened marker list
in ``run_utility_ab`` and rewrites the aggregate counters in ``metrics.json``.
The raw logs are not modified.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ART = ROOT / "artifacts" / "exp_agent" / "utility"
METRICS = ART / "metrics.json"

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_utility_ab import QUOTA_MARKERS  # noqa: E402


def hit(text: str) -> bool:
    lowered = text.lower()
    return any(marker in lowered for marker in QUOTA_MARKERS)


def main() -> int:
    if not METRICS.is_file():
        print(json.dumps({"ok": False, "error": f"missing {METRICS}"}, indent=2))
        return 1
    data = json.loads(METRICS.read_text(encoding="utf-8"))
    run_dir = Path(data.get("run_dir") or "")
    changed = 0
    for record in data.get("records") or []:
        tag = record.get("tag")
        arm = record.get("arm")
        task = record.get("task")
        if not tag or not arm or not task:
            continue
        base = run_dir / arm / task / tag
        text = ""
        for suffix in (".out.jsonl", ".err.log"):
            path = Path(str(base) + suffix)
            try:
                text += path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                pass
        value = hit(text)
        if bool(record.get("quota_hit")) != value:
            changed += 1
        record["quota_hit"] = value

    for arm_name, arm in (data.get("arms") or {}).items():
        subset = [r for r in data.get("records") or [] if r.get("arm") == arm_name]
        arm["quota_failures"] = sum(1 for r in subset if r.get("quota_hit"))
    total_quota = sum(
        1 for r in data.get("records") or [] if r.get("quota_hit")
    )
    observed = data.setdefault("observed", {})
    observed["quota_failures"] = total_quota

    problems = [
        f"check failed: {name}"
        for name, value in (data.get("checks") or {}).items()
        if not value
    ]
    if total_quota:
        problems.append(f"quota failures recorded: {total_quota}")
    data["problems"] = problems

    METRICS.write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "ok": True,
                "changed_flags": changed,
                "quota_failures": total_quota,
                "arms": {
                    name: arm.get("quota_failures")
                    for name, arm in (data.get("arms") or {}).items()
                },
            },
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
