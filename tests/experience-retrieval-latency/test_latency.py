"""w21 retrieval-latency tests.

Covers the latency additions to ``analyze.py``:

* p50/p95/max/first-query latency are part of every policy summary and are
  excluded from the reproducibility comparison;
* the optional hard p95 gate removes candidates above the limit from
  ``eligible_policies`` and from the fresh-holdout safety gate;
* cold-start time and guard-denied paths are recorded honestly in the artifact;
* an end-to-end run with the hash embedder records latency for validation and
  the fresh holdout and never leaks raw query text.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

import analyze

MARKER = "LATENCYMARKERXYZ"


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


def _summary(p95: float, p50: float | None = None) -> dict:
    return {
        "ndcg@5": 0.8,
        "precision@1": 0.9,
        "recall@5": 1.0,
        "critical_miss_rate": 0.0,
        "avg_injected_rows": 2.0,
        "avg_tokens": 80.0,
        "abstain_accuracy": 1.0,
        "duplicate_rate": 0.0,
        "p50_latency_ms": p95 / 2 if p50 is None else p50,
        "p95_latency_ms": p95,
        "max_latency_ms": p95 * 2,
        "first_query_latency_ms": p95 * 2,
    }


def _record(name: str, *, p95: float, budget: bool = True, miss: float = 0.0) -> dict:
    return {
        "config": analyze.PolicyConfig(
            name=name,
            ranker="vector",
            max_experiences=3 if budget else None,
            max_chars=1200 if budget else None,
        ),
        "summary": {**_summary(p95), "critical_miss_rate": miss},
    }


def test_meets_latency_limit_none_means_no_gate():
    assert analyze.meets_latency_limit(_summary(9999.0), None) is True
    assert analyze.meets_latency_limit(_summary(300.0), 300.0) is True
    assert analyze.meets_latency_limit(_summary(300.1), 300.0) is False


def test_latency_safe_policies_preserves_order():
    summaries = {
        "a": _summary(10.0),
        "b": _summary(500.0),
        "c": _summary(250.0),
    }
    assert analyze.latency_safe_policies(["a", "b", "c"], summaries, 300.0) == ["a", "c"]
    assert analyze.latency_safe_policies(["a", "b", "c"], summaries, None) == ["a", "b", "c"]


def test_eligible_excludes_candidates_over_latency_limit():
    records = {
        "fast": _record("fast", p95=50.0),
        "slow": _record("slow", p95=900.0),
        "over_budget": _record("over_budget", p95=10.0, budget=False),
        "miss": _record("miss", p95=10.0, miss=0.1),
    }
    base = analyze.eligible_policies(records)
    assert "fast" in base and "slow" in base  # no gate -> latency ignored
    gated = analyze.eligible_policies(records, latency_limit_ms=300.0)
    assert gated == ["fast"]


def test_latency_metrics_are_excluded_from_reproducibility():
    first = _summary(10.0)
    second = dict(first)
    second["p50_latency_ms"] = 9999.0
    second["p95_latency_ms"] = 9999.0
    second["max_latency_ms"] = 9999.0
    second["first_query_latency_ms"] = 9999.0
    result = analyze.compare_runs(first, second, tolerance=0.01)
    assert result["within_tolerance"] is True
    for key in (
        "p50_latency_ms",
        "p95_latency_ms",
        "max_latency_ms",
        "first_query_latency_ms",
    ):
        assert key not in result["metric_abs_diff"]
        assert key in result["excluded_metrics"]


# ---------------------------------------------------------------------------
# End-to-end on a synthetic public bundle
# ---------------------------------------------------------------------------


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _lesson(lid: str, trigger: str) -> dict:
    return {
        "id": lid,
        "signal": "s",
        "trigger": trigger,
        "mistake": "mistake " + lid,
        "action_id": "a" + lid,
        "action_text": "action " + lid,
        "evidence": "e",
        "domain": ["d"],
        "tags": ["t"],
        "confidence": 0.9,
    }


def _row(qid: str, text: str, source: str = "derived_lesson", redacted: bool = False) -> dict:
    return {
        "query_id": qid,
        "source": source,
        "lang": "en",
        "provenance": "synthetic",
        "text_redacted": redacted,
        "text": text,
        "text_sha256": _sha256_text(text),
    }


def _write_bundle(base: Path) -> dict:
    corpus = {
        "schema": "exp-agent-lessons-v1",
        "round": "test",
        "count": 3,
        "signals": [],
        "lessons": [
            _lesson("L01", "alpha beta gamma"),
            _lesson("L02", "theta iota kappa"),
            _lesson("L03", "omicron pi rho"),
        ],
    }
    rows = [
        _row("v1", "alpha beta gamma " + MARKER),
        _row("v2", "theta iota kappa"),
        _row("vc", "completely unrelated zzz", source="control_negative"),
        _row("t1", "alpha beta gamma " + MARKER),
        _row("r1", "alpha beta gamma " + MARKER),  # target L01 -> excluded (exposed)
        _row("r2", "theta iota kappa"),
        _row("r3", "omicron pi rho"),
        _row("rc", "completely unrelated zzz", source="control_negative"),
        _row("r_redacted", "hidden private text", source="control_negative", redacted=True),
    ]
    labels = {
        "v1": {"L01": 2},
        "v2": {"L02": 2},
        "t1": {"L01": 2},
        "r1": {"L01": 2},
        "r2": {"L02": 2},
        "r3": {"L03": 2},
    }
    split = {
        "method": "synthetic",
        "train": ["r1", "r2", "r3", "rc", "r_redacted"],
        "validation": ["v1", "v2", "vc"],
        "test": ["t1"],
        "counts": {"train": 5, "validation": 3, "test": 1},
        "overlap": 0,
        "all_query_ids_covered": True,
    }

    corpus_path = base / "lessons.json"
    dataset_path = base / "dataset.jsonl"
    labels_path = base / "labels.jsonl"
    split_path = base / "split.json"
    corpus_path.write_text(json.dumps(corpus, ensure_ascii=False), encoding="utf-8")
    dataset_path.write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n",
        encoding="utf-8",
    )
    labels_path.write_text(
        "\n".join(
            json.dumps(
                {"query_id": qid, "experience_id": eid, "grade": grade, "rationale": "synthetic"}
            )
            for qid, pairs in labels.items()
            for eid, grade in pairs.items()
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
        "out": base / "out",
        "fresh": base / "fresh",
    }


def _run(paths: dict, *extra: str) -> int:
    return analyze.main(
        [
            "--corpus", str(paths["corpus"]),
            "--dataset", str(paths["dataset"]),
            "--labels", str(paths["labels"]),
            "--split-file", str(paths["split"]),
            "--out-dir", str(paths["out"]),
            "--fresh-out-dir", str(paths["fresh"]),
            "--fresh-holdout",
            "--embedder", "hash",
            "--no-rerank",
            "--quiet",
            *extra,
        ]
    )


def test_e2e_records_validation_and_fresh_latency(tmp_path):
    paths = _write_bundle(tmp_path)
    assert _run(paths, "--latency-limit-ms", "100000") == 0

    holdout = json.loads((paths["out"] / "holdout.json").read_text(encoding="utf-8"))
    latency = holdout["latency"]
    assert latency["enforced"] is True
    assert latency["limit_ms"] == 100000.0
    assert latency["guard_denied_paths"] == []
    assert latency["guard_denied_note"]
    assert latency["cold_start"]["total_ms"] >= 0.0
    assert latency["cold_start"]["timed_out"] is False
    assert latency["validation"]
    assert latency["fresh"]
    for split in ("validation", "fresh"):
        for name, row in latency[split].items():
            assert row["p50_latency_ms"] is not None
            assert row["p95_latency_ms"] is not None
            assert row["p50_latency_ms"] <= row["p95_latency_ms"]
            assert row["avg_injected_rows"] is not None
            assert row["avg_tokens"] is not None
            assert isinstance(row["budget_compliant"], bool)
    # Winner must respect the injection budget.
    winner = holdout["selection"]["winner"]
    assert winner is not None
    cfg = holdout["selection"]["candidate_metrics"][winner]["config"]
    assert cfg["max_experiences"] <= 3
    assert cfg["max_chars"] <= 1200
    # Fresh chosen policy is latency-safe on the fresh split.
    fresh = holdout["fresh_holdout"]
    assert fresh["chosen_policy"] is not None
    assert fresh["chosen_policy"] in fresh["latency_safe_policies"]

    decision = (paths["out"] / "selection-decision.md").read_text(encoding="utf-8")
    assert "## 14. Retrieval latency (w21)" in decision
    assert "cold start" in decision
    assert "guard-denied retrieval paths" in decision

    # No raw query text leaks into any artifact.
    for path in list(paths["out"].glob("*")) + list(paths["fresh"].glob("*")):
        if path.is_file():
            assert MARKER not in path.read_text(encoding="utf-8"), path.name


def test_e2e_no_policy_when_latency_limit_unreachable(tmp_path):
    paths = _write_bundle(tmp_path)
    assert _run(paths, "--latency-limit-ms", "0.0", "--cold-start-timeout-ms", "0.0") == 0

    holdout = json.loads((paths["out"] / "holdout.json").read_text(encoding="utf-8"))
    assert holdout["selection"]["winner"] is None
    assert holdout["selection"]["eligible"] == []
    assert holdout["fresh_holdout"]["chosen_policy"] is None
    assert holdout["latency"]["enforced"] is True
    # A zero cold-start budget must be reported as a timeout, honestly.
    assert holdout["latency"]["cold_start"]["timed_out"] is True

    decision = (paths["out"] / "selection-decision.md").read_text(encoding="utf-8")
    assert "채택 정책 없음" in decision
    assert "p95 한계" in decision


def test_e2e_without_latency_flag_keeps_old_behaviour(tmp_path):
    paths = _write_bundle(tmp_path)
    assert _run(paths) == 0

    holdout = json.loads((paths["out"] / "holdout.json").read_text(encoding="utf-8"))
    assert holdout["selection"]["winner"] is not None
    assert holdout["latency"]["enforced"] is False
    assert holdout["latency"]["limit_ms"] is None
    # p50/p95 still recorded even when no gate is enforced.
    assert holdout["latency"]["validation"]
    # Reproducibility still tolerates latency noise.
    repro = json.loads((paths["out"] / "reproducibility.json").read_text(encoding="utf-8"))
    assert repro["within_tolerance"] is True
    for key in ("p50_latency_ms", "p95_latency_ms"):
        assert key not in repro["metric_abs_diff"]
