"""Harness contract and generated-artifact checks.

These tests do not load any model. They verify the experiment constants, the
frozen-input hashes, the CSV schema, coverage of baseline + six variants, and
that no raw query text leaks into the artifacts.
"""

from __future__ import annotations

import csv
import hashlib
import json
from pathlib import Path

import pytest

import evaluate

ROOT = Path(__file__).resolve().parents[2]
BUNDLE = ROOT / "artifacts" / "experience-verification-2026-12-05"
OUT = ROOT / "artifacts" / "experience-retrieval-2026-12-05"

REQUIRED_FILES = [
    "results.csv",
    "threshold-sweep.csv",
    "topk.csv",
    "hybrid.csv",
    "rerank.csv",
    "dedup.csv",
    "budget.csv",
    "run.log",
]
REQUIRED_METRICS = [
    "precision@1",
    "precision@3",
    "precision@5",
    "recall@5",
    "ndcg@5",
    "critical_miss_rate",
    "avg_injected_rows",
    "avg_tokens",
    "duplicate_rate",
    "p95_latency_ms",
]


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_threshold_sweep_covers_requested_range():
    assert evaluate.THRESHOLDS[0] == pytest.approx(0.20)
    assert evaluate.THRESHOLDS[-1] == pytest.approx(0.70)
    assert len(evaluate.THRESHOLDS) == 26
    steps = {round(b - a, 2) for a, b in zip(evaluate.THRESHOLDS, evaluate.THRESHOLDS[1:])}
    assert steps == {0.02}


def test_topk_values_include_required_points():
    for k in (1, 3, 5, 10):
        assert k in evaluate.TOP_KS


def test_results_columns_cover_all_metrics():
    for metric in REQUIRED_METRICS:
        assert metric in evaluate.RESULTS_COLUMNS


@pytest.mark.skipif(not BUNDLE.exists(), reason="w01 frozen bundle not present")
def test_generated_artifacts_match_frozen_inputs():
    lock = json.loads((BUNDLE / "protocol.lock.json").read_text(encoding="utf-8"))
    provenance = json.loads((OUT / "provenance.json").read_text(encoding="utf-8"))
    files = lock["files"]
    assert provenance["inputs_sha256"]["dataset"] == files["dataset.jsonl"]
    assert provenance["inputs_sha256"]["labels"] == files["labels.jsonl"]
    assert provenance["inputs_sha256"]["split"] == files["split.json"]
    assert provenance["inputs_sha256"]["corpus"] == lock["corpus"]["sha256"]
    # Confirm the lock itself still matches the files on disk.
    assert sha256(BUNDLE / "dataset.jsonl") == files["dataset.jsonl"]
    assert sha256(BUNDLE / "labels.jsonl") == files["labels.jsonl"]
    assert sha256(BUNDLE / "split.json") == files["split.json"]


@pytest.mark.skipif(not OUT.exists(), reason="experiment artifacts not generated")
def test_all_required_artifact_files_exist():
    for name in REQUIRED_FILES:
        path = OUT / name
        assert path.exists(), f"missing {name}"
        assert path.stat().st_size > 0, f"empty {name}"


@pytest.mark.skipif(not OUT.exists(), reason="experiment artifacts not generated")
def test_results_has_baseline_and_six_variants():
    with open(OUT / "results.csv", encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    policies = [row["policy"] for row in rows]
    assert "baseline_current" in policies
    variants = [name for name in policies if name != "baseline_current"]
    assert len(set(variants)) >= 6, f"only {len(set(variants))} variants: {variants}"
    for row in rows:
        for metric in REQUIRED_METRICS:
            assert metric in row and row[metric] != "", f"{row['policy']} missing {metric}"
            float(row[metric])  # parses as a number


@pytest.mark.skipif(not OUT.exists(), reason="experiment artifacts not generated")
def test_threshold_and_topk_tables_cover_the_grid():
    with open(OUT / "threshold-sweep.csv", encoding="utf-8", newline="") as handle:
        thresholds = [float(row["threshold"]) for row in csv.DictReader(handle)]
    assert min(thresholds) == pytest.approx(0.20)
    assert max(thresholds) == pytest.approx(0.70)
    assert len(set(thresholds)) == 26

    with open(OUT / "topk.csv", encoding="utf-8", newline="") as handle:
        ks = {int(row["max_experiences"]) for row in csv.DictReader(handle)}
    assert {1, 3, 5, 10} <= ks


@pytest.mark.skipif(not OUT.exists(), reason="experiment artifacts not generated")
def test_rerank_table_has_language_breakdown():
    with open(OUT / "rerank.csv", encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    assert rows, "rerank.csv is empty"
    assert {"precision@5_en", "precision@5_ko"} <= set(rows[0].keys())
    policies = {row["policy"] for row in rows}
    assert "rrf_no_rerank" in policies and "rrf_crossencoder" in policies


@pytest.mark.skipif(not OUT.exists(), reason="experiment artifacts not generated")
def test_redacted_queries_are_skipped_and_never_written():
    dataset = [
        json.loads(line)
        for line in (BUNDLE / "dataset.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    redacted = {row["query_id"] for row in dataset if row.get("text_redacted")}
    assert redacted, "expected redacted rows in the frozen bundle"

    provenance = json.loads((OUT / "provenance.json").read_text(encoding="utf-8"))
    assert set(provenance["skipped_redacted"]) == redacted

    run_log = (OUT / "run.log").read_text(encoding="utf-8")
    for query_id in redacted:
        assert query_id in run_log

    blob = "".join(
        path.read_text(encoding="utf-8", errors="ignore")
        for path in OUT.iterdir()
        if path.is_file()
    )
    # No raw private prompt is stored; the bundle marks these rows text_redacted.
    assert '"text":' not in blob
    for row in dataset:
        if row.get("text"):
            assert row["text"] not in blob
