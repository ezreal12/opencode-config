#!/usr/bin/env python
"""
Phase 4 prep: Filter sessions to last 14 days, group by project,
chunk into N parallel-friendly inputs for LLM insight fan-out.

Each chunk = a project (or small group) with up to N recent sessions,
including only the user prompts (so the LLM has direct evidence of
what the user was trying to do, and what they said along the way).

Output: chunks/insight-chunk-{0..K-1}.jsonl
Each line: {
  "project_group": "projects" | "sandbox" | "oneoff",
  "project_label": "...",
  "n_sessions": int,
  "date_range": ["YYYY-MM-DD", "YYYY-MM-DD"],
  "sessions": [
    {
      "session_id": "...",
      "date": "...",
      "directory": "...",
      "title": "...",
      "user_prompts": [...]    # first 3 user prompts of this session
    },
    ...
  ]
}
"""

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone, timedelta
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description="Phase 4 prep: filter 14d sessions, chunk by project")
    parser.add_argument("--prompts", required=True, help="JSONL from Phase 1 (user prompts)")
    parser.add_argument("--out-dir", required=True, help="Output directory for chunks")
    parser.add_argument("--days", type=int, default=14, help="Window in days (default 14)")
    parser.add_argument("--max-sessions-per-project", type=int, default=20, help="Cap sessions per project (most recent first)")
    parser.add_argument("--max-prompts-per-session", type=int, default=3, help="Cap user prompts per session (first N)")
    args = parser.parse_args()

    in_path = Path(args.prompts)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    recs = []
    with open(in_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                recs.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    print(f"[insights] {len(recs)} sessions loaded", file=sys.stderr)

    cutoff = datetime.now(timezone.utc) - timedelta(days=args.days)
    recent = []
    for r in recs:
        d = r.get("date", "")
        if not d:
            continue
        try:
            dt = datetime.fromisoformat(d.replace("Z", "+00:00"))
            if dt >= cutoff:
                recent.append(r)
        except ValueError:
            pass
    print(f"[insights] {len(recent)} sessions in last {args.days} days", file=sys.stderr)

    by_proj = defaultdict(list)
    for r in recent:
        key = (r.get("project_group", "?"), r.get("project_label", "?"))
        by_proj[key].append(r)
    for k in by_proj:
        by_proj[k].sort(key=lambda r: r.get("date") or "", reverse=True)
    print(f"[insights] {len(by_proj)} projects with recent activity", file=sys.stderr)

    chunk_paths = []
    for idx, ((group, label), project_recs) in enumerate(sorted(by_proj.items(), key=lambda x: -len(x[1]))):
        capped = project_recs[: args.max_sessions_per_project]
        sessions_for_chunk = []
        for r in capped:
            sessions_for_chunk.append({
                "session_id": r.get("session_id", ""),
                "date": r.get("date", ""),
                "directory": r.get("directory", ""),
                "title": r.get("title", ""),
                "user_prompts": (r.get("user_prompts") or [])[: args.max_prompts_per_session],
            })
        dates = [r.get("date", "") for r in capped if r.get("date")]
        dates.sort()
        date_range = [dates[0][:10], dates[-1][:10]] if dates else ["", ""]
        chunk = {
            "project_group": group,
            "project_label": label,
            "n_sessions": len(sessions_for_chunk),
            "date_range": date_range,
            "sessions": sessions_for_chunk,
        }
        out_path = out_dir / f"insight-chunk-{idx}.jsonl"
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(json.dumps(chunk, ensure_ascii=False) + "\n")
        chunk_paths.append(out_path)
    print(f"[insights] wrote {len(chunk_paths)} chunks to {out_dir}", file=sys.stderr)
    for p in chunk_paths[:5]:
        print(f"  {p.name}: {p.stat().st_size:,} bytes", file=sys.stderr)
    if len(chunk_paths) > 5:
        print(f"  ... ({len(chunk_paths) - 5} more)", file=sys.stderr)


if __name__ == "__main__":
    main()
