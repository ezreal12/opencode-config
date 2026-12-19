"""w05 holdout selection analysis: unit and end-to-end tests.

The end-to-end test runs the real ``analyze.main`` on a tiny synthetic bundle
using the deterministic ``HashEmbedder`` with reranking disabled. It checks the
five artifacts, the test-not-used-for-tuning property, the sensitivity grid, the
reproducibility tolerance, and that no raw query text leaks into artifacts.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

import analyze
from analyze import (
    PolicyConfig,
    beats_baseline,
    compare_runs,
    eligible_policies,
    pareto_frontier,
    sensitivity_variants,
)

ARTIFACTS = [
    "pareto.md",
    "selection-decision.md",
    "holdout.json",
    "sensitivity.md",
    "reproducibility.json",
]


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


def _summary(ndcg: float, tokens: float, rows: float = 3.0, miss: float = 0.0, p1: float = 0.9) -> dict:
    return {
        "ndcg@5": ndcg,
        "precision@1": p1,
        "recall@5": 1.0,
        "critical_miss_rate": miss,
        "avg_injected_rows": rows,
        "avg_tokens": tokens,
        "abstain_accuracy": 1.0,
        "duplicate_rate": 0.0,
        "precision@3": p1,
        "precision@5": p1,
        "p95_latency_ms": 10.0,
    }


def test_pareto_dominance_and_frontier():
    summaries = {
        "A": _summary(0.80, 100),
        "B": _summary(0.85, 120),
        "C": _summary(0.75, 80),
        "D": _summary(0.80, 120),  # dominated by A
    }
    frontier = pareto_frontier(summaries)
    assert set(frontier) == {"A", "B", "C"}
    assert "D" not in frontier


def test_eligible_requires_budget_and_zero_miss():
    records = {
        "budget_zero": {
            "config": PolicyConfig(name="budget_zero", ranker="vector"),
            "summary": _summary(0.8, 100, miss=0.0),
        },
        "budget_miss": {
            "config": PolicyConfig(name="budget_miss", ranker="vector"),
            "summary": _summary(0.9, 100, miss=0.04),
        },
        "uncapped_zero": {
            "config": PolicyConfig(
                name="uncapped_zero",
                ranker="vector",
                max_experiences=None,
                max_chars=None,
            ),
            "summary": _summary(0.95, 400, rows=11.0, miss=0.0),
        },
    }
    eligible = eligible_policies(records)
    assert eligible == ["budget_zero"]


def test_eligible_tie_break_prefers_lower_cost():
    records = {
        "hi_ndcg_expensive": {
            "config": PolicyConfig(name="hi_ndcg_expensive", ranker="vector"),
            "summary": _summary(0.84, 200, rows=3.0),
        },
        "same_ndcg_cheap": {
            "config": PolicyConfig(name="same_ndcg_cheap", ranker="vector"),
            "summary": _summary(0.84, 90, rows=2.0),
        },
    }
    eligible = eligible_policies(records)
    assert eligible[0] == "same_ndcg_cheap"


def test_beats_baseline_rules():
    base = _summary(0.80, 100, rows=3.0, miss=0.04)
    # safety gate
    ok, _ = beats_baseline(_summary(0.80, 100, miss=0.0), base)
    assert ok
    # nDCG margin
    ok, _ = beats_baseline(_summary(0.82, 100, miss=0.0), _summary(0.80, 100, miss=0.0))
    assert ok
    # within tolerance but cheaper
    ok, _ = beats_baseline(_summary(0.805, 100, rows=2.0), _summary(0.80, 100, rows=3.0))
    assert ok
    # no improvement
    ok, reason = beats_baseline(_summary(0.79, 100), _summary(0.80, 100))
    assert not ok
    assert "nDCG@5 delta" in reason


def test_compare_runs_tolerance_and_latency_exclusion():
    a = _summary(0.80, 100)
    b = dict(a)
    b["ndcg@5"] = 0.805  # diff 0.005
    b["p95_latency_ms"] = 9999.0  # must be ignored
    result = compare_runs(a, b, tolerance=0.01)
    assert result["within_tolerance"] is True
    assert "p95_latency_ms" not in result["metric_abs_diff"]

    c = dict(a)
    c["ndcg@5"] = 0.83  # diff 0.03
    result2 = compare_runs(a, c, tolerance=0.01)
    assert result2["within_tolerance"] is False


def test_sensitivity_grid_is_plus_minus_one_step():
    cfg = PolicyConfig(
        name="winner",
        ranker="vector",
        threshold=0.30,
        max_experiences=3,
    )
    variants = sensitivity_variants(cfg)
    thresholds = [v.threshold for v in variants["threshold"]]
    assert thresholds == [0.25, 0.30, 0.35]
    ks = [v.max_experiences for v in variants["topk"]]
    assert ks == [2, 3, 4]


def test_sensitivity_threshold_clamped_to_zero():
    cfg = PolicyConfig(name="w", ranker="vector", threshold=0.02, max_experiences=2)
    variants = sensitivity_variants(cfg)
    thresholds = [v.threshold for v in variants["threshold"]]
    assert thresholds[0] == 0.0
    assert thresholds == sorted(thresholds)


# ---------------------------------------------------------------------------
# End-to-end on a synthetic public bundle
# ---------------------------------------------------------------------------

MARKER = "PRIVATEMARKERXYZ"


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _write_bundle(base: Path) -> dict:
    """Write a tiny synthetic bundle. Text is public fixture text (no secrets)."""
    lessons = [
        {
            "id": "L01",
            "signal": "s1",
            "trigger": "alpha beta gamma",
            "mistake": "delta epsilon",
            "action_id": "a1",
            "action_text": "zeta eta",
            "evidence": "e1",
            "domain": ["d1"],
            "tags": ["t1"],
            "confidence": 0.9,
        },
        {
            "id": "L02",
            "signal": "s2",
            "trigger": "theta iota kappa",
            "mistake": "lambda mu",
            "action_id": "a2",
            "action_text": "nu xi",
            "evidence": "e2",
            "domain": ["d2"],
            "tags": ["t2"],
            "confidence": 0.8,
        },
        {
            "id": "L03",
            "signal": "s3",
            "trigger": "omicron pi rho",
            "mistake": "sigma tau",
            "action_id": "a3",
            "action_text": "upsilon phi",
            "evidence": "e3",
            "domain": ["d3"],
            "tags": ["t3"],
            "confidence": 0.7,
        },
    ]
    corpus = {
        "schema": "exp-agent-lessons-v1",
        "round": "test",
        "count": len(lessons),
        "signals": [],
        "lessons": lessons,
    }

    queries = [
        ("v1", "alpha beta gamma " + MARKER, "en", "derived_lesson"),
        ("v2", "theta iota kappa", "en", "derived_lesson"),
        ("v3", "omicron pi rho", "en", "derived_lesson"),
        ("vc", "completely unrelated zzz", "en", "control_negative"),
        ("t1", "alpha beta gamma " + MARKER, "en", "derived_lesson"),
        ("tc", "another unrelated qqq", "en", "control_negative"),
    ]
    dataset = [
        {
            "query_id": qid,
            "source": source,
            "lang": lang,
            "provenance": "synthetic",
            "text_redacted": False,
            "text": text,
            "text_sha256": _sha256_text(text),
        }
        for qid, text, lang, source in queries
    ]

    labels = [
        ("v1", "L01", 2),
        ("v2", "L02", 2),
        ("v3", "L03", 2),
        ("t1", "L01", 2),
    ]
    split = {
        "method": "synthetic",
        "train": [],
        "validation": ["v1", "v2", "v3", "vc"],
        "test": ["t1", "tc"],
        "counts": {"train": 0, "validation": 4, "test": 2},
        "overlap": 0,
        "all_query_ids_covered": True,
    }

    corpus_path = base / "lessons.json"
    dataset_path = base / "dataset.jsonl"
    labels_path = base / "labels.jsonl"
    split_path = base / "split.json"
    out_dir = base / "out"

    corpus_path.write_text(json.dumps(corpus, ensure_ascii=False), encoding="utf-8")
    dataset_path.write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in dataset) + "\n",
        encoding="utf-8",
    )
    labels_path.write_text(
        "\n".join(
            json.dumps(
                {"query_id": qid, "experience_id": eid, "grade": grade, "rationale": "synthetic"}
            )
            for qid, eid, grade in labels
        )
        + "\n",
        encoding="utf-8",
    )
    split_path.write_text(json.dumps(split, ensure_ascii=False), encoding="utf-8")
    return {
        "corpus": corpus_path,
        "dataset": dataset_path,
        "labels": labels_path,
        "split": split_path,
        "out": out_dir,
    }


def _run(paths: dict, out_dir: Path) -> int:
    return analyze.main(
        [
            "--corpus", str(paths["corpus"]),
            "--dataset", str(paths["dataset"]),
            "--labels", str(paths["labels"]),
            "--split-file", str(paths["split"]),
            "--out-dir", str(out_dir),
            "--embedder", "hash",
            "--no-rerank",
            "--quiet",
        ]
    )


def test_end_to_end_hash_bundle_writes_all_artifacts(tmp_path):
    paths = _write_bundle(tmp_path)
    code = _run(paths, paths["out"])
    assert code == 0

    for name in ARTIFACTS:
        path = paths["out"] / name
        assert path.exists(), f"missing artifact {name}"
        assert path.stat().st_size > 0

    holdout = json.loads((paths["out"] / "holdout.json").read_text(encoding="utf-8"))
    assert holdout["task"] == "w05"
    assert holdout["tuning_isolation"]["test_used_for_tuning"] is False
    assert holdout["selection"]["winner"] is not None
    assert holdout["test_holdout"]["evaluated_once"] is True
    assert holdout["test_holdout"]["queries"] == 2
    assert holdout["test_holdout"]["metrics"] is not None
    # sensitivity is present for a winner
    assert holdout["sensitivity"] is not None
    assert holdout["sensitivity"]["stability"]["threshold_zero_miss"] is True
    # per-query rows never include raw text
    for row in holdout["test_holdout"]["per_query"]:
        assert "text" not in row
        assert row["query_id"]
        assert isinstance(row["selected_ids"], list)

    repro = json.loads((paths["out"] / "reproducibility.json").read_text(encoding="utf-8"))
    assert repro["policy"] == holdout["selection"]["winner"]
    assert len(repro["runs"]) == 2
    assert repro["within_tolerance"] is True
    assert repro["per_query_identical"] is True
    assert repro["max_abs_diff"] <= repro["tolerance"]

    sensitivity_md = (paths["out"] / "sensitivity.md").read_text(encoding="utf-8")
    assert "Threshold" in sensitivity_md
    assert "Top-k" in sensitivity_md

    selection_md = (paths["out"] / "selection-decision.md").read_text(encoding="utf-8")
    assert "선택 결정" in selection_md
    assert "test" in selection_md.lower()

    # No raw query text leaks into any artifact.
    for name in ARTIFACTS:
        body = (paths["out"] / name).read_text(encoding="utf-8")
        assert MARKER not in body, f"raw query marker leaked into {name}"


def test_test_split_labels_do_not_change_winner(tmp_path):
    """Changing test labels must not change the validation-selected winner."""
    paths = _write_bundle(tmp_path)
    out1 = tmp_path / "out1"
    assert _run(paths, out1) == 0
    winner1 = json.loads((out1 / "holdout.json").read_text(encoding="utf-8"))["selection"]["winner"]
    assert winner1 is not None

    # Rewrite labels so the test query points at a different lesson. Validation
    # labels stay untouched.
    labels = [
        ("v1", "L01", 2),
        ("v2", "L02", 2),
        ("v3", "L03", 2),
        ("t1", "L03", 2),
    ]
    paths["labels"].write_text(
        "\n".join(
            json.dumps(
                {"query_id": qid, "experience_id": eid, "grade": grade, "rationale": "synthetic"}
            )
            for qid, eid, grade in labels
        )
        + "\n",
        encoding="utf-8",
    )
    out2 = tmp_path / "out2"
    assert _run(paths, out2) == 0
    winner2 = json.loads((out2 / "holdout.json").read_text(encoding="utf-8"))["selection"]["winner"]
    assert winner2 == winner1


def test_no_winner_reports_explicitly(tmp_path):
    """When no budget policy reaches zero miss, no policy is forced."""
    paths = _write_bundle(tmp_path)
    # Point every validation query at a lesson its text cannot retrieve.
    labels = [
        ("v1", "L02", 2),
        ("v2", "L03", 2),
        ("v3", "L01", 2),
        ("t1", "L01", 2),
    ]
    paths["labels"].write_text(
        "\n".join(
            json.dumps(
                {"query_id": qid, "experience_id": eid, "grade": grade, "rationale": "synthetic"}
            )
            for qid, eid, grade in labels
        )
        + "\n",
        encoding="utf-8",
    )
    out = tmp_path / "out_no_winner"
    assert _run(paths, out) == 0
    holdout = json.loads((out / "holdout.json").read_text(encoding="utf-8"))
    assert holdout["selection"]["winner"] is None
    assert holdout["selection"]["eligible"] == []
    decision = (out / "selection-decision.md").read_text(encoding="utf-8")
    assert "채택 정책 없음" in decision
    assert holdout["test_holdout"]["winner"] is None
