"""Validate the experience-verification input bundle (task w01).

Checks the done_when conditions and lock integrity. Prints PASS/FAIL lines and
exits non-zero on any failure. Read-only: it writes nothing.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
ART = os.path.join(ROOT, "artifacts", "experience-verification-2026-12-05")
LESSONS_PATH = os.path.join(ROOT, "exp_agent", "learn", "lessons.json")

REQUIRED = [
    "baseline.json",
    "protocol.md",
    "protocol.lock.json",
    "dataset.jsonl",
    "labels.jsonl",
    "label-evidence.md",
    "split.json",
]

failures: list[str] = []


def check(cond: bool, msg: str) -> None:
    if cond:
        print(f"PASS {msg}")
    else:
        failures.append(msg)
        print(f"FAIL {msg}")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def read_jsonl(path: str) -> list[dict]:
    rows = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def main() -> int:
    # 0) files exist
    missing = [f for f in REQUIRED if not os.path.exists(os.path.join(ART, f))]
    check(not missing, f"required artifacts exist (missing={missing})")
    if missing:
        print(f"\nRESULT FAIL ({len(failures)} failures)")
        return 1

    dataset = read_jsonl(os.path.join(ART, "dataset.jsonl"))
    labels = read_jsonl(os.path.join(ART, "labels.jsonl"))
    split = json.load(open(os.path.join(ART, "split.json"), encoding="utf-8"))
    lock = json.load(open(os.path.join(ART, "protocol.lock.json"), encoding="utf-8"))
    baseline = json.load(open(os.path.join(ART, "baseline.json"), encoding="utf-8"))
    lessons = json.load(open(LESSONS_PATH, encoding="utf-8"))["lessons"]
    lesson_ids = {les["id"] for les in lessons}

    # 1) dataset size and identity
    check(len(dataset) >= 60, f"dataset has >= 60 queries (n={len(dataset)})")
    ids = [r["query_id"] for r in dataset]
    check(len(ids) == len(set(ids)), f"query_id values are unique (n={len(set(ids))})")
    check(all(r.get("query_id") and r.get("source") for r in dataset),
          "every query has query_id and source")
    check(all((r.get("text") is not None) or (r.get("text_redacted") is True) for r in dataset),
          "every query has text or is explicitly redacted")
    hex_ok = all(
        isinstance(r.get("text_sha256"), str) and len(r["text_sha256"]) == 64
        for r in dataset
        if r.get("text") is not None
    )
    check(hex_ok, "non-redacted queries carry a 64-hex text_sha256")
    redacted = [r for r in dataset if r.get("text_redacted")]
    check(all(r.get("text_sha256") for r in redacted) or not redacted,
          f"redacted queries carry a hash (n_redacted={len(redacted)})")

    # 2) labels
    check(bool(labels), f"labels.jsonl is non-empty (n={len(labels)})")
    check(all(l.get("grade") in (0, 1, 2) for l in labels),
          "all label grades are in {0,1,2}")
    check(all(l.get("experience_id") in lesson_ids for l in labels),
          "all label experience_id values exist in the corpus")
    check(all(l.get("query_id") in set(ids) for l in labels),
          "all label query_id values exist in the dataset")
    for g in (0, 1, 2):
        check(any(l["grade"] == g for l in labels), f"grade {g} is represented")

    # 3) split
    tr, va, te = set(split["train"]), set(split["validation"]), set(split["test"])
    overlap = (tr & va) | (tr & te) | (va & te)
    check(len(overlap) == 0, f"split overlap is zero (overlap={sorted(overlap)})")
    check(tr | va | te == set(ids), "splits cover exactly the dataset query ids")
    check(split.get("overlap") == 0, "split.json records overlap=0")

    # 4) lock integrity
    ok_lock = True
    for fname, expected in lock["files"].items():
        path = os.path.join(ART, fname)
        if not os.path.exists(path) or sha256_file(path) != expected:
            ok_lock = False
            failures.append(f"lock mismatch: {fname}")
            print(f"FAIL lock sha256 matches for {fname}")
    if ok_lock:
        check(True, "protocol.lock.json sha256 matches all frozen files")
    corpus = lock.get("corpus", {})
    check(corpus.get("sha256") == sha256_file(LESSONS_PATH),
          "lock pins the experience corpus sha256")

    # 5) baseline honesty
    check(baseline.get("session", {}).get("accessible") is False,
          "baseline marks the requested session inaccessible")
    check(baseline.get("global_db", {}).get("accessible") is False,
          "baseline marks the global DB inaccessible")
    check(isinstance(baseline.get("counts", {}).get("queries"), int),
          "baseline records query count")

    print()
    if failures:
        print(f"RESULT FAIL ({len(failures)} failures)")
        return 1
    print(
        "RESULT PASS "
        f"queries={len(dataset)} labels={len(labels)} "
        f"split={split['counts']} overlap=0"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
