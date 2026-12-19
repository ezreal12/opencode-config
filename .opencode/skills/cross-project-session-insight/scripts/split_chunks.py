#!/usr/bin/env python
"""
Phase 2 prep: Split user-prompts.jsonl into N chunks for parallel subagent fan-out.

Usage:
    python split_chunks.py --in user-prompts.jsonl --out-dir chunks/ --chunks 8
"""

import argparse
import json
import os
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description="Split JSONL into N chunks for parallel LLM summarization")
    parser.add_argument("--in", dest="inp", required=True, help="Input JSONL file")
    parser.add_argument("--out-dir", required=True, help="Output directory for chunk-N.jsonl files")
    parser.add_argument("--chunks", type=int, default=8, help="Number of chunks (5-8 recommended; default 8)")
    args = parser.parse_args()

    inp = Path(args.inp)
    if not inp.exists():
        print(f"ERROR: input file not found: {inp}", file=sys.stderr)
        sys.exit(1)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Load all records
    records = []
    with open(inp, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                continue

    n = len(records)
    n_chunks = max(1, min(args.chunks, n))
    print(f"[split] {n} records -> {n_chunks} chunks", file=sys.stderr)

    # Distribute records round-robin so each chunk has roughly equal count
    # and recent (date DESC) records are spread across chunks.
    chunks = [[] for _ in range(n_chunks)]
    for i, rec in enumerate(records):
        chunks[i % n_chunks].append(rec)

    for i, chunk in enumerate(chunks):
        out_file = out_dir / f"chunk-{i}.jsonl"
        with open(out_file, "w", encoding="utf-8") as f:
            for rec in chunk:
                f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        print(f"[split] chunk-{i}: {len(chunk)} records -> {out_file}", file=sys.stderr)

    print(f"OUTPUT_PATH:{out_dir}")


if __name__ == "__main__":
    main()
