#!/usr/bin/env python3
"""w05 holdout selection analysis for the experience-retrieval experiment.

This script consumes the frozen w01 bundle and the w04 candidate policy set and
turns them into a selection decision:

  * selection split: ``validation`` (never ``test``)
  * holdout split:   ``test`` (evaluated once, after the winner is frozen)
  * Pareto frontier over (nDCG@5 up, average injected tokens down)
  * threshold +/-0.05 and top-k +/-1 sensitivity for the winner
  * a twice-recomputed reproducibility check (quality metrics within 0.01)

It writes five artifacts into ``artifacts/experience-retrieval-holdout-2026-12-05``:

  pareto.md  selection-decision.md  holdout.json  sensitivity.md  reproducibility.json

Rules enforced here:

1. A candidate is eligible only when it respects the injection budget
   (``max_experiences <= 3`` and ``max_chars <= 1200``) AND its validation
   ``critical_miss_rate`` is exactly ``0.0``.
2. The winner is chosen from validation metrics only. The test split is read
   after the winner is frozen and is never used to change the choice.
3. If no budget-compliant policy reaches zero critical miss on validation, the
   script reports that no policy wins instead of forcing a choice.
4. Raw query text is never written. Artifacts keep ids, hashes, scores, counts
   and timestamps only.

Production files (``service.py``, plugins) are not touched.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Callable, Iterable, Sequence

# Make the sibling modules importable when run as a script.
_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import evaluate  # noqa: E402
import mmr  # noqa: E402
import rerank as rerank_mod  # noqa: E402
import selection  # noqa: E402
from selection import Candidate, SelectionResult, build_result, select_from_ranked  # noqa: E402

ROOT = _HERE.parent.parent
DEFAULT_BUNDLE = ROOT / "artifacts" / "experience-verification-2026-12-05"
DEFAULT_CORPUS = ROOT / "exp_agent" / "learn" / "lessons.json"
W04_DIR = ROOT / "artifacts" / "experience-retrieval-2026-12-05"
DEFAULT_OUT = ROOT / "artifacts" / "experience-retrieval-holdout-2026-12-05"
DEFAULT_FRESH_OUT = ROOT / "artifacts" / "experience-retrieval-fresh-2026-12-05"

# The fresh holdout is built from the frozen ``train`` split (never read by the
# w05 selection). Queries whose grade-2 target also appears as a grade-2
# target of the ``test`` split that exposed the miss are excluded.
FRESH_SPLIT = "train"
EXPOSED_SPLIT = "test"
RUN_ID = "run_inst_bf5a6c9b032e417eab11_1"
TASK = "w05"

SELECTION_SPLIT = "validation"
HOLDOUT_SPLIT = "test"

BASELINE_BUDGET = "baseline_budget"
BASELINE_CURRENT = "baseline_current"

DEFAULT_TOLERANCE = 0.01
DEFAULT_THRESHOLD = selection.DEFAULT_THRESHOLD
DEFAULT_MAX_ROWS = selection.DEFAULT_MAX_EXPERIENCES
DEFAULT_MAX_CHARS = selection.DEFAULT_MAX_CHARS

# Metrics that are deterministic across recomputations. Latency is wall clock
# noise and is excluded from the reproducibility tolerance check.
REPRO_COMPARED = [
    "precision@1",
    "precision@3",
    "precision@5",
    "recall@5",
    "ndcg@5",
    "critical_miss_rate",
    "avg_injected_rows",
    "avg_tokens",
    "duplicate_rate",
    "abstain_accuracy",
]
REPRO_EXCLUDED = [
    "p50_latency_ms",
    "p95_latency_ms",
    "max_latency_ms",
    "first_query_latency_ms",
]


# ---------------------------------------------------------------------------
# Policy configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PolicyConfig:
    """One selection policy. Mirrors the w04 policy functions exactly."""

    name: str
    ranker: str  # vector | bm25 | rrf | dedup | mmr | rerank
    threshold: float = DEFAULT_THRESHOLD
    max_experiences: int | None = DEFAULT_MAX_ROWS
    max_chars: int | None = DEFAULT_MAX_CHARS
    mmr_lambda: float = 0.70
    dedup_sim: float = 0.95
    rerank_pool: int = 10
    note: str = ""

    @property
    def budget_compliant(self) -> bool:
        if self.max_experiences is None or self.max_chars is None:
            return False
        return self.max_experiences <= 3 and self.max_chars <= 1200

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "ranker": self.ranker,
            "threshold": round(self.threshold, 6),
            "max_experiences": self.max_experiences,
            "max_chars": self.max_chars,
            "mmr_lambda": self.mmr_lambda,
            "dedup_sim": self.dedup_sim,
            "rerank_pool": self.rerank_pool,
            "budget_compliant": self.budget_compliant,
            "note": self.note,
        }


def candidate_configs(rerank_available: bool) -> list[PolicyConfig]:
    """The w04 candidate policies, restricted to the experiment budget wins."""
    configs = [
        PolicyConfig(
            name=BASELINE_CURRENT,
            ranker="vector",
            threshold=DEFAULT_THRESHOLD,
            max_experiences=None,
            max_chars=None,
            note="production policy: max(content,trigger)>=0.30, no cap",
        ),
        PolicyConfig(
            name=BASELINE_BUDGET,
            ranker="vector",
            threshold=DEFAULT_THRESHOLD,
            note="baseline ranking + 3 experiences / 1200 chars",
        ),
        PolicyConfig(
            name="threshold_0.25",
            ranker="vector",
            threshold=0.25,
            note="lower gate, budgeted",
        ),
        PolicyConfig(
            name="threshold_0.35",
            ranker="vector",
            threshold=0.35,
            note="higher gate, budgeted",
        ),
        PolicyConfig(
            name="threshold_0.40",
            ranker="vector",
            threshold=0.40,
            note="higher gate, budgeted",
        ),
        PolicyConfig(
            name="threshold_0.50",
            ranker="vector",
            threshold=0.50,
            note="higher gate, budgeted",
        ),
        PolicyConfig(
            name="topk_1",
            ranker="vector",
            max_experiences=1,
            note="threshold 0.30 + top-1",
        ),
        PolicyConfig(
            name="topk_2",
            ranker="vector",
            max_experiences=2,
            note="threshold 0.30 + top-2",
        ),
        PolicyConfig(
            name="hybrid_rrf",
            ranker="rrf",
            note="vector+bm25 RRF (k=60), vector gate 0.30",
        ),
        PolicyConfig(
            name="hybrid_bm25",
            ranker="bm25",
            note="bm25 ranking, vector gate 0.30",
        ),
        PolicyConfig(
            name="dedup_0.95",
            ranker="dedup",
            note="greedy near-duplicate suppression, cosine>=0.95",
        ),
        PolicyConfig(
            name="mmr_0.70",
            ranker="mmr",
            mmr_lambda=0.70,
            note="MMR lambda=0.70, k=3",
        ),
    ]
    if rerank_available:
        configs.append(
            PolicyConfig(
                name="rerank_crossencoder",
                ranker="rerank",
                rerank_pool=10,
                note="cross-encoder/ms-marco-MiniLM-L-6-v2 on RRF pool=10",
            )
        )
    return configs


# ---------------------------------------------------------------------------
# Cached per-query context
# ---------------------------------------------------------------------------


@dataclass
class QueryContext:
    query: evaluate.Query
    query_vector: list[float]
    encode_ms: float
    ranked_vec: list[Candidate]
    bm25_ranked: list[Candidate]
    rrf_ranked: list[Candidate]
    vec_scores: dict[str, float]


def build_context(experiment: evaluate.Experiment, query: evaluate.Query) -> QueryContext:
    """Compute one query context once. Policies then run on cached scores."""
    started = time.perf_counter()
    query_vector = experiment.embedder.encode([query.text])[0]
    encode_ms = (time.perf_counter() - started) * 1000.0

    candidates: list[Candidate] = []
    vec_scores: dict[str, float] = {}
    for doc in experiment.docs:
        content = selection.cosine(query_vector, doc._vector)  # type: ignore[attr-defined]
        trigger = selection.cosine(query_vector, doc._trigger_vector)  # type: ignore[attr-defined]
        score = max(content, trigger)
        vec_scores[doc.experience_id] = score
        candidates.append(
            Candidate(
                experience_id=doc.experience_id,
                score=score,
                vector=doc._vector,  # type: ignore[attr-defined]
                render_text=doc.render_text,
            )
        )
    ranked_vec = selection.rank_candidates(candidates)

    bm25_ranked = [
        Candidate(
            experience_id=exp_id,
            score=score,
            vector=experiment.doc_map[exp_id]._vector,  # type: ignore[attr-defined]
            render_text=experiment.doc_map[exp_id].render_text,
        )
        for exp_id, score in experiment.fts.rank(query.text)
    ]
    bm25_ranked.sort(key=lambda c: (-c.score, c.experience_id))
    rrf_ranked = evaluate.rrf_fuse({"vector": ranked_vec, "bm25": bm25_ranked}, experiment.doc_map)

    return QueryContext(
        query=query,
        query_vector=query_vector,
        encode_ms=encode_ms,
        ranked_vec=ranked_vec,
        bm25_ranked=bm25_ranked,
        rrf_ranked=rrf_ranked,
        vec_scores=vec_scores,
    )


def build_contexts(
    experiment: evaluate.Experiment, queries: Sequence[evaluate.Query]
) -> list[QueryContext]:
    return [build_context(experiment, query) for query in queries]


# ---------------------------------------------------------------------------
# Policy application
# ---------------------------------------------------------------------------


def _gate(ctx: QueryContext, threshold: float) -> set[str]:
    return {exp_id for exp_id, score in ctx.vec_scores.items() if score >= threshold}


def _gated_fused(ctx: QueryContext, threshold: float) -> list[Candidate]:
    gate = _gate(ctx, threshold)
    return [c for c in ctx.rrf_ranked if c.experience_id in gate]


def apply_policy(
    ctx: QueryContext,
    experiment: evaluate.Experiment,
    cfg: PolicyConfig,
    reranker,
) -> SelectionResult:
    """Apply one policy to a cached context. Deterministic, no query re-encode."""
    if cfg.ranker == "vector":
        return selection.select_threshold(
            ctx.ranked_vec,
            threshold=cfg.threshold,
            max_rows=cfg.max_experiences,
            max_chars=cfg.max_chars,
        )
    if cfg.ranker == "bm25":
        return select_from_ranked(
            ctx.bm25_ranked,
            gate=_gate(ctx, cfg.threshold),
            max_rows=cfg.max_experiences,
            max_chars=cfg.max_chars,
            threshold=cfg.threshold,
            score_kind="bm25",
        )
    if cfg.ranker == "rrf":
        return select_from_ranked(
            ctx.rrf_ranked,
            gate=_gate(ctx, cfg.threshold),
            max_rows=cfg.max_experiences,
            max_chars=cfg.max_chars,
            threshold=cfg.threshold,
            score_kind="rrf",
        )
    if cfg.ranker == "dedup":
        gated = _gated_fused(ctx, cfg.threshold)
        deduped = mmr.dedup_select(gated, sim_threshold=cfg.dedup_sim)
        selected, _ = selection.apply_budget(
            deduped, max_rows=cfg.max_experiences, max_chars=cfg.max_chars
        )
        return build_result(selected, threshold=cfg.threshold, score_kind="dedup")
    if cfg.ranker == "mmr":
        gated = _gated_fused(ctx, cfg.threshold)
        k = cfg.max_experiences if cfg.max_experiences is not None else len(gated)
        selected = mmr.mmr_select(
            gated, ctx.query_vector, k=k, lambda_=cfg.mmr_lambda
        )
        selected, _ = selection.apply_budget(
            selected, max_rows=cfg.max_experiences, max_chars=cfg.max_chars
        )
        return build_result(selected, threshold=cfg.threshold, score_kind="mmr")
    if cfg.ranker == "rerank":
        if reranker is None:
            return build_result([], threshold=cfg.threshold, score_kind="cross-encoder(disabled)")
        gated = _gated_fused(ctx, cfg.threshold)[: cfg.rerank_pool]
        if not gated:
            return build_result([], threshold=cfg.threshold, score_kind="cross-encoder")
        ordered, _ = reranker.rerank(ctx.query.text, gated)
        selected, _ = selection.apply_budget(
            ordered, max_rows=cfg.max_experiences, max_chars=cfg.max_chars
        )
        return build_result(selected, threshold=cfg.threshold, score_kind="cross-encoder")
    raise ValueError(f"unknown ranker {cfg.ranker!r}")


# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------


def summarize(
    contexts: Sequence[QueryContext],
    experiment: evaluate.Experiment,
    cfg: PolicyConfig,
    reranker,
    labels: dict[str, dict[str, int]],
) -> tuple[dict, list[dict]]:
    """Recompute the w04 metric set over pre-built contexts."""
    all_rows: list[dict] = []
    quality_rows: list[dict] = []
    control_rows: list[dict] = []

    for ctx in contexts:
        started = time.perf_counter()
        result = apply_policy(ctx, experiment, cfg, reranker)
        select_ms = (time.perf_counter() - started) * 1000.0
        latency_ms = ctx.encode_ms + select_ms

        query = ctx.query
        grade_map = labels.get(query.query_id, {})
        relevant = {exp_id for exp_id, grade in grade_map.items() if grade == 2}
        selected_ids = result.selected_ids
        duplicate_rows = mmr.duplicate_count(
            result.selected, sim_threshold=evaluate.DUP_SIM_THRESHOLD
        )
        row = {
            "query_id": query.query_id,
            "lang": query.lang,
            "source": query.source,
            "text_sha256": query.text_sha256,
            "selected_ids": selected_ids,
            "injected_rows": result.injected_rows,
            "injected_tokens": result.injected_tokens,
            "duplicate_rows": duplicate_rows,
            "latency_ms": latency_ms,
            "critical_miss": evaluate.is_critical_miss(selected_ids, relevant),
            "abstained": result.abstained,
        }
        all_rows.append(row)
        if relevant:
            quality_rows.append(row)
        if query.source == "control_negative":
            control_rows.append(row)

    def _metric_rows(rows: list[dict]) -> dict:
        if not rows:
            return {}
        p1, p3, p5, rec5, ndcg5, miss = [], [], [], [], [], []
        for row in rows:
            grade_map = labels.get(row["query_id"], {})
            relevant = {e for e, g in grade_map.items() if g == 2}
            ids = row["selected_ids"]
            p1.append(evaluate.precision_at_k(ids, relevant, 1))
            p3.append(evaluate.precision_at_k(ids, relevant, 3))
            p5.append(evaluate.precision_at_k(ids, relevant, 5))
            rec = evaluate.recall_at_k(ids, relevant, 5)
            if rec is not None:
                rec5.append(rec)
            ndcg = evaluate.ndcg_at_k(ids, grade_map, 5)
            if ndcg is not None:
                ndcg5.append(ndcg)
            miss.append(1.0 if row["critical_miss"] else 0.0)
        return {
            "precision@1": evaluate._mean(p1),
            "precision@3": evaluate._mean(p3),
            "precision@5": evaluate._mean(p5),
            "recall@5": evaluate._mean(rec5),
            "ndcg@5": evaluate._mean(ndcg5),
            "critical_miss_rate": evaluate._mean(miss),
        }

    quality = _metric_rows(quality_rows)
    total_selected = sum(row["injected_rows"] for row in all_rows)
    total_duplicate = sum(row["duplicate_rows"] for row in all_rows)
    summary = {
        "queries_evaluated": len(all_rows),
        "quality_queries": len(quality_rows),
        "control_queries": len(control_rows),
        **quality,
        "critical_misses": sum(1 for row in quality_rows if row["critical_miss"]),
        "avg_injected_rows": evaluate._mean([row["injected_rows"] for row in all_rows]),
        "avg_tokens": evaluate._mean([row["injected_tokens"] for row in all_rows]),
        "duplicate_rate": (total_duplicate / total_selected) if total_selected else 0.0,
        "abstain_accuracy": (
            evaluate._mean([1.0 if row["abstained"] else 0.0 for row in control_rows])
            if control_rows
            else 0.0
        ),
        "p50_latency_ms": evaluate.percentile(
            [row["latency_ms"] for row in all_rows], 0.50
        ),
        "p95_latency_ms": evaluate.percentile([row["latency_ms"] for row in all_rows], 0.95),
        "max_latency_ms": max(
            (row["latency_ms"] for row in all_rows), default=0.0
        ),
        "first_query_latency_ms": (
            all_rows[0]["latency_ms"] if all_rows else 0.0
        ),
        "per_lang_precision@5": {
            lang: evaluate._mean(
                [
                    evaluate.precision_at_k(
                        row["selected_ids"],
                        {
                            e
                            for e, g in labels.get(row["query_id"], {}).items()
                            if g == 2
                        },
                        5,
                    )
                    for row in quality_rows
                    if row["lang"] == lang
                ]
            )
            for lang in sorted({row["lang"] for row in quality_rows})
        },
    }
    return summary, all_rows


def evaluate_policy_set(
    contexts: Sequence[QueryContext],
    experiment: evaluate.Experiment,
    configs: Sequence[PolicyConfig],
    reranker,
    labels: dict[str, dict[str, int]],
) -> dict[str, dict]:
    records: dict[str, dict] = {}
    for cfg in configs:
        summary, rows = summarize(contexts, experiment, cfg, reranker, labels)
        records[cfg.name] = {"config": cfg, "summary": summary, "rows": rows}
    return records


# ---------------------------------------------------------------------------
# Selection, Pareto, sensitivity, reproducibility helpers
# ---------------------------------------------------------------------------


def _dominates(a: dict, b: dict, quality_key: str = "ndcg@5", cost_key: str = "avg_tokens") -> bool:
    aq, bq = float(a[quality_key]), float(b[quality_key])
    ac, bc = float(a[cost_key]), float(b[cost_key])
    return aq >= bq and ac <= bc and (aq > bq or ac < bc)


def pareto_frontier(
    summaries: dict[str, dict],
    quality_key: str = "ndcg@5",
    cost_key: str = "avg_tokens",
) -> list[str]:
    names = sorted(summaries)
    frontier: list[str] = []
    for name in names:
        if any(
            other != name and _dominates(summaries[other], summaries[name], quality_key, cost_key)
            for other in names
        ):
            continue
        frontier.append(name)
    return frontier


def meets_latency_limit(summary: dict, limit_ms: float | None) -> bool:
    """True when the policy p95 latency is at or below the hard limit.

    ``None`` means no gate, which keeps the w05/w12 behaviour intact."""
    if limit_ms is None:
        return True
    return float(summary.get("p95_latency_ms", 0.0)) <= float(limit_ms)


def latency_safe_policies(
    names: Sequence[str], summaries: dict[str, dict], limit_ms: float | None
) -> list[str]:
    """Keep ``names`` in order but drop policies whose p95 exceeds the limit."""
    if limit_ms is None:
        return list(names)
    return [
        name
        for name in names
        if meets_latency_limit(summaries.get(name, {}), limit_ms)
    ]


def eligible_policies(
    records: dict[str, dict], latency_limit_ms: float | None = None
) -> list[str]:
    """Budget-compliant, zero validation miss, and optionally p95 within the limit."""
    eligible = [
        name
        for name, record in records.items()
        if record["config"].budget_compliant
        and abs(float(record["summary"].get("critical_miss_rate", 1.0))) == 0.0
        and meets_latency_limit(record["summary"], latency_limit_ms)
    ]

    def key(name: str):
        s = records[name]["summary"]
        return (
            -float(s.get("ndcg@5", 0.0)),
            -float(s.get("precision@1", 0.0)),
            float(s.get("avg_injected_rows", 0.0)),
            float(s.get("avg_tokens", 0.0)),
            name,
        )

    eligible.sort(key=key)
    return eligible


def beats_baseline(winner: dict, baseline: dict) -> tuple[bool, str]:
    """Documented 'beats baseline' rule.

    A winner beats ``baseline_budget`` when any of these holds:
      * the baseline has a positive critical-miss rate and the winner has zero
        (the hard safety gate is the primary goal),
      * winner nDCG@5 is at least +0.01 higher,
      * winner nDCG@5 is within 0.01 of the baseline and injects strictly fewer
        rows.
    """
    base_miss = float(baseline.get("critical_miss_rate", 0.0))
    win_miss = float(winner.get("critical_miss_rate", 0.0))
    if base_miss > 0.0 and win_miss == 0.0:
        return True, (
            f"baseline critical_miss_rate={base_miss:.4f} vs winner 0.0 "
            "(hard safety gate)"
        )
    delta = float(winner.get("ndcg@5", 0.0)) - float(baseline.get("ndcg@5", 0.0))
    if delta >= DEFAULT_TOLERANCE:
        return True, f"nDCG@5 delta {delta:+.4f} >= {DEFAULT_TOLERANCE}"
    if abs(delta) < DEFAULT_TOLERANCE and float(winner.get("avg_injected_rows", 0.0)) < float(
        baseline.get("avg_injected_rows", 0.0)
    ):
        return True, (
            f"nDCG@5 delta {delta:+.4f} within {DEFAULT_TOLERANCE} and fewer "
            "injected rows"
        )
    return False, (
        f"nDCG@5 delta {delta:+.4f}, avg_injected_rows "
        f"{float(winner.get('avg_injected_rows', 0.0)):.3f} vs "
        f"{float(baseline.get('avg_injected_rows', 0.0)):.3f}"
    )


def sensitivity_variants(cfg: PolicyConfig) -> dict[str, list[PolicyConfig]]:
    """threshold +/-0.05 and top-k +/-1 around the winner."""
    thresholds = sorted(
        {
            round(max(0.0, min(1.0, cfg.threshold + delta)), 6)
            for delta in (-0.05, 0.0, 0.05)
        }
    )
    threshold_configs = [
        replace(cfg, name=f"{cfg.name}__threshold_{thr:.2f}", threshold=thr)
        for thr in thresholds
    ]

    topk_configs: list[PolicyConfig] = []
    if cfg.max_experiences is not None:
        ks = sorted({max(1, cfg.max_experiences - 1), cfg.max_experiences, cfg.max_experiences + 1})
        topk_configs = [
            replace(cfg, name=f"{cfg.name}__topk_{k}", max_experiences=k) for k in ks
        ]
    return {"threshold": threshold_configs, "topk": topk_configs}


def compare_runs(
    first: dict,
    second: dict,
    tolerance: float = DEFAULT_TOLERANCE,
) -> dict:
    diffs: dict[str, float] = {}
    for key in REPRO_COMPARED:
        if key in first and key in second:
            diffs[key] = abs(float(first[key]) - float(second[key]))
    overall = max(diffs.values()) if diffs else 0.0
    return {
        "compared_metrics": list(REPRO_COMPARED),
        "excluded_metrics": list(REPRO_EXCLUDED),
        "metric_abs_diff": diffs,
        "max_abs_diff": overall,
        "tolerance": tolerance,
        "within_tolerance": overall <= tolerance,
    }


# ---------------------------------------------------------------------------
# Fresh independent holdout (w12: label-defect investigation)
# ---------------------------------------------------------------------------


def exposed_target_lessons(
    split_data: dict,
    labels: dict[str, dict[str, int]],
    *,
    exposed_split: str = EXPOSED_SPLIT,
) -> set[str]:
    """Grade-2 target lessons used by the split that exposed the miss.

    This is the exclusion set for the fresh holdout. It is computed from the
    frozen labels and split membership, not from any retrieval score.
    """
    targets: set[str] = set()
    for qid in split_data.get(exposed_split, []):
        for eid, grade in labels.get(qid, {}).items():
            if grade == 2:
                targets.add(eid)
    return targets


def fresh_holdout_ids(
    rows: Sequence[dict],
    split_data: dict,
    labels: dict[str, dict[str, int]],
    *,
    fresh_split: str = FRESH_SPLIT,
    exposed_split: str = EXPOSED_SPLIT,
) -> tuple[list[str], dict]:
    """Pre-registered fresh holdout construction.

    Rule, frozen before any fresh metric is read:
      * start from every query in ``fresh_split``,
      * drop redacted queries (no evaluable text),
      * drop a query when its grade-2 target lesson also appears as a grade-2
        target in ``exposed_split`` (the split that exposed the old miss),
      * keep control queries (no grade-2 target) so abstention is measured.

    The rule uses labels and split membership only. It never looks at
    retrieval scores or metrics, so it cannot be tuned to pass.
    """
    exposed = exposed_target_lessons(split_data, labels, exposed_split=exposed_split)
    allowed = set(split_data.get(fresh_split, []))
    kept: list[str] = []
    skipped_redacted: list[str] = []
    excluded_shared_target: list[str] = []
    for row in rows:
        qid = row["query_id"]
        if qid not in allowed:
            continue
        if row.get("text_redacted") or not row.get("text"):
            skipped_redacted.append(qid)
            continue
        targets = {eid for eid, grade in labels.get(qid, {}).items() if grade == 2}
        if targets and (targets & exposed):
            excluded_shared_target.append(qid)
            continue
        kept.append(qid)
    meta = {
        "rule": (
            f"fresh_split={fresh_split!r}; drop redacted; drop queries whose "
            f"grade-2 target is a grade-2 target of exposed_split={exposed_split!r}; "
            "keep controls"
        ),
        "fresh_split": fresh_split,
        "exposed_split": exposed_split,
        "exposed_target_lessons": sorted(exposed),
        "excluded_shared_target": sorted(excluded_shared_target),
        "skipped_redacted": sorted(skipped_redacted),
    }
    return kept, meta


def label_audit_rows(
    per_query: Sequence[dict],
    labels: dict[str, dict[str, int]],
    corpus_by_id: dict[str, dict],
) -> list[dict]:
    """Factual audit rows for every critical miss in the exposed split.

    It records the target ids, the selected ids, the target lesson text, and
    whether any selected id is a target. It does not decide whether the label
    is defective; that adjudication is written in ``experiment.md``.
    """
    audit: list[dict] = []
    for row in per_query:
        if not row.get("critical_miss"):
            continue
        qid = row["query_id"]
        target_ids = sorted(
            eid for eid, grade in labels.get(qid, {}).items() if grade == 2
        )
        selected = list(row.get("selected_ids", []))
        audit.append(
            {
                "query_id": qid,
                "lang": row.get("lang"),
                "text_sha256": row.get("text_sha256"),
                "target_ids": target_ids,
                "selected_ids": selected,
                "any_target_selected": bool(set(selected) & set(target_ids)),
                "target_lessons": [
                    {
                        "id": eid,
                        "trigger": corpus_by_id.get(eid, {}).get("trigger"),
                        "mistake": corpus_by_id.get(eid, {}).get("mistake"),
                        "action_text": corpus_by_id.get(eid, {}).get("action_text"),
                    }
                    for eid in target_ids
                ],
            }
        )
    return audit


def corpus_facts(docs: Sequence) -> dict[str, dict]:
    return {
        doc.experience_id: {
            "trigger": doc.trigger,
            "mistake": doc.mistake,
            "action_text": doc.action_text,
        }
        for doc in docs
    }


def evaluate_on_queries(
    docs: Sequence,
    queries: Sequence[evaluate.Query],
    labels: dict[str, dict[str, int]],
    embedder,
    reranker,
    configs: Sequence[PolicyConfig],
) -> tuple[dict[str, dict], evaluate.Experiment, list[QueryContext]]:
    experiment = _build_experiment(docs, queries, labels, embedder, reranker)
    contexts = build_contexts(experiment, queries)
    records = evaluate_policy_set(contexts, experiment, configs, reranker, labels)
    return records, experiment, contexts


def choose_on_fresh_holdout(
    eligible: Sequence[str],
    validation_winner: str | None,
    fresh_summaries: dict[str, dict],
) -> tuple[str | None, list[str]]:
    """Pre-registered two-stage rule.

    Stage 1 is the w05 validation ranking (``eligible``, already ordered).
    Stage 2 uses the fresh holdout only as an accept/reject safety gate: keep
    eligible policies with ``critical_miss_rate == 0`` on the fresh holdout and
    return the first one in the Stage-1 order. The fresh metrics never reorder
    the candidates; they can only remove them. If none survives, return
    ``(None, [])`` and the caller must state that the failure is retained.
    """
    zero_miss = [
        name
        for name in eligible
        if abs(float(fresh_summaries.get(name, {}).get("critical_miss_rate", 1.0))) == 0.0
    ]
    if validation_winner is not None and validation_winner in zero_miss:
        return validation_winner, zero_miss
    if zero_miss:
        return zero_miss[0], zero_miss
    return None, []

# ---------------------------------------------------------------------------
# Artifact writers
# ---------------------------------------------------------------------------


def _fmt(value, digits: int = 4) -> str:
    if isinstance(value, float):
        return f"{value:.{digits}f}"
    if value is None:
        return "-"
    return str(value)


def _sha256(path: Path) -> str:
    return evaluate.sha256_file(path)


def write_pareto_md(
    path: Path,
    records: dict[str, dict],
    frontier: list[str],
    baseline_names: Sequence[str],
    split: str,
) -> None:
    lines = [
        "# Pareto frontier — experience retrieval (w05)",
        "",
        f"- split: `{split}` (selection split; test is never used here)",
        "- quality axis: `nDCG@5` (higher is better)",
        "- cost axis: `avg_tokens` (lower is better)",
        "- dominance: A dominates B when A.nDCG@5 >= B.nDCG@5 and "
        "A.avg_tokens <= B.avg_tokens, with at least one strict inequality.",
        "- note: the Pareto axes do not encode the hard zero-critical-miss gate; "
        "eligibility with that gate is reported in `selection-decision.md`.",
        "",
        "## All candidate policies",
        "",
        "| policy | ranker | thr | max rows | nDCG@5 | P@1 | recall@5 | crit miss | avg rows | avg tokens | abstain | budget ok | frontier | baseline |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|:---:|:---:|",
    ]
    for name in sorted(records):
        s = records[name]["summary"]
        cfg = records[name]["config"]
        lines.append(
            "| {name} | {ranker} | {thr} | {rows} | {ndcg} | {p1} | {rec} | {miss} | "
            "{arows} | {atoks} | {abstain} | {budget} | {front} | {base} |".format(
                name=name,
                ranker=cfg.ranker,
                thr=_fmt(cfg.threshold, 2),
                rows=_fmt(cfg.max_experiences),
                ndcg=_fmt(s.get("ndcg@5")),
                p1=_fmt(s.get("precision@1")),
                rec=_fmt(s.get("recall@5")),
                miss=_fmt(s.get("critical_miss_rate")),
                arows=_fmt(s.get("avg_injected_rows")),
                atoks=_fmt(s.get("avg_tokens")),
                abstain=_fmt(s.get("abstain_accuracy")),
                budget="yes" if cfg.budget_compliant else "no",
                front="yes" if name in frontier else "no",
                base="yes" if name in baseline_names else "no",
            )
        )
    lines += [
        "",
        "## Frontier members",
        "",
        ", ".join(f"`{name}`" for name in frontier) if frontier else "(none)",
        "",
        "The frontier is computed on validation only. Policies outside the "
        "frontier are dominated on both quality and cost.",
        "",
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_sensitivity_md(
    path: Path,
    winner_name: str | None,
    sensitivity: dict,
    cfg: PolicyConfig | None,
    split: str,
    fresh: dict | None = None,
) -> None:
    lines = [
        "# Sensitivity — experience retrieval (w05)",
        "",
        f"- split: `{split}` (selection split)",
        f"- winner: `{winner_name}`" if winner_name else "- winner: (none)",
    ]
    if not winner_name or not sensitivity:
        lines += [
            "",
            "민감도 분석은 선택된 정책이 없어 실행하지 않았다. "
            "validation에서 zero critical miss를 만족하는 예산 준수 정책이 없었다.",
            "",
        ]
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return

    assert cfg is not None
    lines += [
        f"- base threshold: {_fmt(cfg.threshold, 2)}",
        f"- base max_experiences: {_fmt(cfg.max_experiences)}",
        f"- base max_chars: {_fmt(cfg.max_chars)}",
        "",
    ]

    def table(title: str, configs: list[PolicyConfig], rows: list[dict]) -> None:
        lines.append(f"## {title}")
        lines.append("")
        lines.append(
            "| policy | thr | max rows | nDCG@5 | P@1 | recall@5 | crit miss | avg rows | avg tokens | abstain | zero-miss |"
        )
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|")
        for cfg_variant, summary in zip(configs, rows):
            s = summary
            zero = abs(float(s.get("critical_miss_rate", 1.0))) == 0.0
            lines.append(
                "| {name} | {thr} | {rows} | {ndcg} | {p1} | {rec} | {miss} | "
                "{arows} | {atoks} | {abstain} | {zero} |".format(
                    name=cfg_variant.name,
                    thr=_fmt(cfg_variant.threshold, 2),
                    rows=_fmt(cfg_variant.max_experiences),
                    ndcg=_fmt(s.get("ndcg@5")),
                    p1=_fmt(s.get("precision@1")),
                    rec=_fmt(s.get("recall@5")),
                    miss=_fmt(s.get("critical_miss_rate")),
                    arows=_fmt(s.get("avg_injected_rows")),
                    atoks=_fmt(s.get("avg_tokens")),
                    abstain=_fmt(s.get("abstain_accuracy")),
                    zero="yes" if zero else "no",
                )
            )
        lines.append("")

    table("Threshold +/-0.05", sensitivity["threshold"]["configs"], sensitivity["threshold"]["summaries"])
    if sensitivity.get("topk", {}).get("configs"):
        table("Top-k +/-1", sensitivity["topk"]["configs"], sensitivity["topk"]["summaries"])

    stability = sensitivity.get("stability", {})
    lines += [
        "## Stability",
        "",
        f"- threshold variants keep zero critical miss: "
        f"{'yes' if stability.get('threshold_zero_miss', False) else 'no'}",
        f"- top-k variants keep zero critical miss: "
        f"{'yes' if stability.get('topk_zero_miss', False) else 'no'}",
        f"- nDCG@5 range across all variants: "
        f"{_fmt(stability.get('ndcg_min'))} .. {_fmt(stability.get('ndcg_max'))}",
        "- 예산 경계: top-k +1 변형은 nDCG@5를 더 높일 수 있으나 기본 주입 예산(<=3행)을 벗어난다. "
        "비지배이더라도 avg_tokens가 더 크면 기본 예산을 유지한다(`selection-decision.md` §6).",
        "",
    ]
    if fresh:
        lines += [
            "## Fresh independent holdout (w12)",
            "",
            f"- fresh split: `{fresh.get('pre_registration', {}).get('fresh_split')}`",
            f"- exposed split excluded by target lesson: `{fresh.get('pre_registration', {}).get('exposed_split')}`",
            f"- validation winner: `{fresh.get('validation_winner')}`",
            f"- chosen policy: `{fresh.get('chosen_policy')}`",
            f"- zero-miss policies on fresh: "
            + (", ".join(f"`{n}`" for n in fresh.get('zero_miss_policies', [])) or "(none)"),
            "",
            "| policy | nDCG@5 | P@1 | recall@5 | crit miss | avg rows | avg tokens | abstain | zero-miss |",
            "|---|---:|---:|---:|---:|---:|---:|---:|:---:|",
        ]
        fresh_metrics = fresh.get("per_policy_metrics", {})
        for name in sorted(fresh_metrics):
            s = fresh_metrics[name]
            zero = abs(float(s.get("critical_miss_rate", 1.0))) == 0.0
            lines.append(
                "| {name} | {ndcg} | {p1} | {rec} | {miss} | {arows} | {atoks} | {abstain} | {zero} |".format(
                    name=name,
                    ndcg=_fmt(s.get("ndcg@5")),
                    p1=_fmt(s.get("precision@1")),
                    rec=_fmt(s.get("recall@5")),
                    miss=_fmt(s.get("critical_miss_rate")),
                    arows=_fmt(s.get("avg_injected_rows")),
                    atoks=_fmt(s.get("avg_tokens")),
                    abstain=_fmt(s.get("abstain_accuracy")),
                    zero="yes" if zero else "no",
                )
            )
        lines.append("")

    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_selection_decision_md(
    path: Path,
    *,
    winner_name: str | None,
    eligible: list[str],
    records: dict[str, dict],
    baselines: dict[str, dict],
    frontier: list[str],
    sensitivity: dict,
    repro: dict,
    holdout: dict,
    inputs_sha256: dict,
    generated_at: str,
    commands: list[str],
    task_label: str = TASK,
    run_id: str = RUN_ID,
    label_audit: list[dict] | None = None,
    fresh: dict | None = None,
    latency: dict | None = None,
) -> None:
    baseline_budget = baselines[BASELINE_BUDGET]
    baseline_current = baselines[BASELINE_CURRENT]

    if winner_name is None:
        gate_bits = ["주입 예산(<=3 행, <=1200 chars)"]
        if latency and latency.get("enforced"):
            gate_bits.append(f"p95 한계({latency.get('limit_ms'):g}ms)")
        decision_line = (
            "**채택 정책 없음.** validation에서 "
            + "와 ".join(gate_bits)
            + "를 지키면서 critical miss가 0인 후보가 없었다. "
            "강제로 하나를 고르지 않는다."
        )
    else:
        win = records[winner_name]["summary"]
        beats, reason = beats_baseline(win, baseline_budget)
        if beats:
            decision_line = (
                f"**채택: `{winner_name}`.** baseline_budget 대비 능가 사유: {reason}."
            )
        else:
            decision_line = (
                f"**채택: `{winner_name}`.** 단, **baseline_budget을 능가하지 못한다** "
                f"({reason}). baseline_budget이 이미 이 후보 집합에서 최선의 예산 준수 "
                "정책이므로, 추가 개선 없이는 baseline을 유지한다."
            )
    if winner_name is not None and latency and latency.get("enforced"):
        decision_line += (
            f" p95 한계 {latency.get('limit_ms'):g}ms 이내 후보 중 validation 순위 1위다."
        )

    lines = [
        f"# 선택 결정 — experience retrieval holdout ({task_label})",
        "",
        f"- task: `{task_label}`",
        f"- run_id: `{run_id}`",
        f"- 생성 시각(UTC): {generated_at}",
        f"- 선택 분할: `{SELECTION_SPLIT}` (tuning에만 사용)",
        f"- 홀드아웃 분할: `{HOLDOUT_SPLIT}` (선택 동결 후 1회만 평가)",
        "- 재현 허용오차: 0.01",
        "",
        "## 1. 결정",
        "",
        decision_line,
        "",
        "## 2. 선택 규칙 (test 미사용)",
        "",
        "1. 후보는 w04 정책 집합에서 가져온다.",
        "2. `eligible` = 주입 예산 준수(`max_experiences<=3`, `max_chars<=1200`)"
        + (
            f" 그리고 validation `p95_latency_ms <= {latency.get('limit_ms'):g}`"
            if latency and latency.get("enforced")
            else ""
        )
        + " 그리고 validation `critical_miss_rate == 0.0`.",
        "3. eligible 정렬: `nDCG@5` 내림차순, `precision@1` 내림차순, "
        "`avg_injected_rows` 오름차순, `avg_tokens` 오름차순, 이름 오름차순.",
        "4. baseline은 `baseline_budget`(3행/1200자)이다. 능가 판정: baseline의 "
        "critical miss가 0보다 크고 winner가 0이면 능가, 또는 nDCG@5 차이가 +0.01 "
        "이상, 또는 nDCG@5 차이가 0.01 미만이면서 주입 행 수가 더 적음.",
        "5. test 분할은 winner가 동결된 뒤에만 읽는다. 선택 함수는 test 입력을 받지 않는다.",
        "",
        "## 3. Baseline 비교 (validation)",
        "",
        "| policy | nDCG@5 | P@1 | recall@5 | crit miss | avg rows | avg tokens | budget ok |",
        "|---|---:|---:|---:|---:|---:|---:|:---:|",
    ]
    for name, s in baselines.items():
        cfg = records[name]["config"]
        lines.append(
            f"| {name} | {_fmt(s.get('ndcg@5'))} | {_fmt(s.get('precision@1'))} | "
            f"{_fmt(s.get('recall@5'))} | {_fmt(s.get('critical_miss_rate'))} | "
            f"{_fmt(s.get('avg_injected_rows'))} | {_fmt(s.get('avg_tokens'))} | "
            f"{'yes' if cfg.budget_compliant else 'no'} |"
        )
    if winner_name is not None and winner_name not in baselines:
        s = records[winner_name]["summary"]
        cfg = records[winner_name]["config"]
        lines.append(
            f"| **{winner_name}** (winner) | {_fmt(s.get('ndcg@5'))} | "
            f"{_fmt(s.get('precision@1'))} | {_fmt(s.get('recall@5'))} | "
            f"{_fmt(s.get('critical_miss_rate'))} | {_fmt(s.get('avg_injected_rows'))} | "
            f"{_fmt(s.get('avg_tokens'))} | {'yes' if cfg.budget_compliant else 'no'} |"
        )
    lines += [
        "",
        "## 4. Eligible 정책 (validation, zero critical miss + 예산 준수)",
        "",
        ", ".join(f"`{n}`" for n in eligible) if eligible else "(없음)",
        "",
        "## 5. Pareto frontier",
        "",
        ", ".join(f"`{n}`" for n in frontier) if frontier else "(없음)",
        "",
        "품질(nDCG@5)과 비용(avg_tokens)의 Pareto frontier 상세는 `pareto.md` 참고.",
        "",
        "## 6. 민감도",
        "",
    ]
    if winner_name and sensitivity:
        stability = sensitivity.get("stability", {})
        lines += [
            f"- threshold +/-0.05: zero-miss 유지 "
            f"{'yes' if stability.get('threshold_zero_miss', False) else 'no'}, "
            f"nDCG@5 범위 {_fmt(stability.get('ndcg_min'))} .. {_fmt(stability.get('ndcg_max'))}",
            f"- top-k +/-1: zero-miss 유지 "
            f"{'yes' if stability.get('topk_zero_miss', False) else 'no'}",
            "",
            "상세 표는 `sensitivity.md` 참고.",
            "",
            "예산 경계 참고: top-k +1 변형은 nDCG@5를 더 높일 수 있으나 기본 주입 예산(<=3행)을 벗어난다. "
            "비용(avg_tokens)이 더 크므로 기본 예산을 유지했다.",
        ]
    else:
        lines.append("선택된 정책이 없어 민감도 분석 대상이 없다 (`sensitivity.md` 참고).")
    lines += ["", "## 7. 재현성 (winner 2회 재계산)", ""]
    if winner_name and repro.get("runs"):
        lines += [
            f"- winner: `{repro.get('policy')}`",
            f"- 재계산 횟수: {len(repro.get('runs', []))}",
            f"- 비교 지표: {', '.join(repro.get('compared_metrics', []))}",
            f"- 제외 지표: {', '.join(repro.get('excluded_metrics', []))} (wall-clock)",
            f"- 최대 절대 차이: {_fmt(repro.get('max_abs_diff'))} "
            f"(허용 {_fmt(repro.get('tolerance'))})",
            f"- 허용오차 이내: {'yes' if repro.get('within_tolerance') else 'no'}",
            f"- per-query selected_ids 동일: "
            f"{'yes' if repro.get('per_query_identical') else 'no'}",
        ]
    else:
        lines.append("선택된 정책이 없어 재현성 재계산 대상이 없다 (`reproducibility.json` 참고).")
    lines += ["", "## 8. Test holdout (1회)", ""]
    test_block = holdout.get("test_holdout", {})
    if test_block.get("winner") and test_block.get("metrics"):
        m = test_block["metrics"]
        lines += [
            f"- winner: `{test_block.get('winner')}`",
            f"- 평가 query 수: {m.get('queries_evaluated')} "
            f"(quality {m.get('quality_queries')})",
            f"- nDCG@5: {_fmt(m.get('ndcg@5'))}, P@1: {_fmt(m.get('precision@1'))}, "
            f"critical_miss_rate: {_fmt(m.get('critical_miss_rate'))}",
            f"- avg rows: {_fmt(m.get('avg_injected_rows'))}, "
            f"avg tokens: {_fmt(m.get('avg_tokens'))}, "
            f"abstain: {_fmt(m.get('abstain_accuracy'))}",
            "- test는 winner 동결 후 1회만 평가했으며, 이 결과로 정책을 바꾸지 않았다.",
        ]
    else:
        lines.append("- winner가 없어 test holdout에 평가할 정책이 없다.")
    lines += ["", "## 9. Label audit (exposed critical miss)", ""]
    if label_audit:
        for entry in label_audit:
            targets = ", ".join(entry.get("target_ids", [])) or "(none)"
            selected = ", ".join(entry.get("selected_ids", [])) or "(none)"
            lines += [
                f"- query: `{entry.get('query_id')}` (lang `{entry.get('lang')}`, sha256 `{entry.get('text_sha256')}`)",
                f"  - target(grade 2): {targets}; selected: {selected}; target selected: {'yes' if entry.get('any_target_selected') else 'no'}",
            ]
            for lesson in entry.get("target_lessons", []):
                lines.append(
                    f"  - `{lesson.get('id')}` trigger: {lesson.get('trigger')!r}; "
                    f"mistake: {lesson.get('mistake')!r}; action: {lesson.get('action_text')!r}"
                )
        lines += [
            "- Adjudication rule: a miss is a label defect only when the query text does not",
            "  match the target lesson's trigger/mistake/action. The verdict for this run is",
            "  recorded in `artifacts/experience-retrieval-fresh-2026-12-05/experiment.md`.",
        ]
    else:
        lines.append("- exposed split had no critical miss to audit.")
    lines += ["", "## 10. Fresh independent holdout (w12)", ""]
    if fresh:
        m = fresh.get("per_policy_metrics", {}).get(fresh.get("validation_winner"), {})
        lines += [
            f"- construction: {fresh.get('pre_registration', {}).get('rule')}",
            f"- exposed target lessons excluded: {', '.join(fresh.get('pre_registration', {}).get('exposed_target_lessons', []))}",
            f"- fresh queries: {fresh.get('queries')} (quality {fresh.get('quality_queries')}, control {fresh.get('control_queries')})",
            f"- validation winner: `{fresh.get('validation_winner')}`",
            f"- fresh critical_miss_rate (validation winner): {_fmt(m.get('critical_miss_rate'))} ({m.get('critical_misses')} miss)",
            f"- zero-miss policies on fresh: {', '.join(fresh.get('zero_miss_policies', [])) or '(none)'}",
            f"- chosen policy (validation ranking + fresh safety gate): `{fresh.get('chosen_policy')}`",
            "- If no policy is chosen above, the failure is retained and no success is claimed.",
        ]
    else:
        lines.append("- fresh holdout was not evaluated in this run (rerun with `--fresh-holdout`).")
    lines += [
        "",
        "## 11. 실행 명령",
        "",
        "```powershell",
        *commands,
        "```",
        "",
        "## 12. 입력 무결성 (sha256)",
        "",
    ]
    for key, value in inputs_sha256.items():
        lines.append(f"- {key}: `{value}`")
    lines += [
        "",
        "## 13. 한계",
        "",
        "- validation 25개 query는 작다. 한 query 차이가 nDCG@5를 크게 움직일 수 있다.",
        "- control negative는 6개뿐이라 abstain_accuracy는 거칠다.",
        "- test 13개 query는 최종 확인용이며 tuning에 쓰지 않았다.",
        "- latency는 wall-clock이라 재현성 비교에서 제외했다.",
        "- raw query text는 artifact에 저장하지 않았다(id/hash만).",
        "",
    ]
    if latency:
        lines += ["", "## 14. Retrieval latency (w21)", ""]
        limit = latency.get("limit_ms")
        lines.append(
            f"- hard p95 limit: {limit:g} ms"
            if limit is not None
            else "- hard p95 limit: (not enforced)"
        )
        lines.append(
            "- enforced on validation eligibility: "
            + ("yes" if latency.get("enforced") else "no")
        )
        cold = latency.get("cold_start", {})
        lines.append(
            "- cold start: embedder_init="
            f"{_fmt(cold.get('embedder_init_ms'), 1)}ms, reranker_init="
            f"{_fmt(cold.get('reranker_init_ms'), 1)}ms, first_validation_query="
            f"{_fmt(cold.get('first_validation_query_ms'), 1)}ms, total="
            f"{_fmt(cold.get('total_ms'), 1)}ms, timeout<="
            f"{_fmt(latency.get('cold_start_timeout_ms'), 1)}ms: "
            f"{'YES' if cold.get('timed_out') else 'no'}"
        )
        lines.append(
            "- guard-denied retrieval paths: "
            + (", ".join(latency.get("guard_denied_paths", [])) or "none")
            + f" ({latency.get('guard_denied_note')})"
        )
        for split_name in ("validation", "fresh"):
            per = latency.get(split_name) or {}
            if not per:
                continue
            lines += [
                "",
                f"### {split_name} latency (p50 / p95 / rows / tokens / crit miss / budget)",
                "",
                "| policy | p50 ms | p95 ms | rows | tokens | crit miss | budget ok |",
                "|---|---:|---:|---:|---:|---:|:---:|",
            ]
            for name in sorted(per):
                row = per[name]
                lines.append(
                    "| {n} | {p50} | {p95} | {rows} | {tokens} | {miss} | {budget} |".format(
                        n=name,
                        p50=_fmt(row.get("p50_latency_ms"), 1),
                        p95=_fmt(row.get("p95_latency_ms"), 1),
                        rows=_fmt(row.get("avg_injected_rows")),
                        tokens=_fmt(row.get("avg_tokens")),
                        miss=_fmt(row.get("critical_miss_rate")),
                        budget="yes" if row.get("budget_compliant") else "no",
                    )
                )
        rerank = latency.get("rerank", {})
        lines.append("")
        lines.append(
            "- rerank_crossencoder p95: validation="
            f"{_fmt(rerank.get('validation_p95_ms'), 1)}ms, fresh="
            f"{_fmt(rerank.get('fresh_p95_ms'), 1)}ms; passes validation="
            f"{rerank.get('passes_validation')}, passes fresh={rerank.get('passes_fresh')}"
        )
        tradeoff = latency.get("quality_tradeoff")
        if tradeoff:
            lines.append(
                "- quality trade-off: `"
                + str(tradeoff.get("excluded_policy"))
                + "` was not latency-safe ("
                + str(tradeoff.get("reason"))
                + f"); chosen `{tradeoff.get('chosen_policy')}` with nDCG@5 "
                + f"{_fmt(tradeoff.get('chosen_ndcg@5'))} vs rerank "
                + f"{_fmt(tradeoff.get('rerank_ndcg@5'))}."
            )
        else:
            lines.append(
                "- quality trade-off: none forced by latency (selected policy "
                "satisfies the p95 limit)."
            )
        lines += [
            "",
            "### Resolution",
            "",
            "- p95: the selected policy must satisfy the hard limit on both splits; "
            "see the p50/p95 tables above.",
            "- limits provenance: the 300ms p95 limit and the <=3 rows / <=1200 chars "
            "caps are task-specified (w21), not tuned on any split; the fresh holdout "
            "was pre-registered in w12 and reused unchanged.",
            "- cold start: the value above is one-time model/embedder initialization "
            "plus the first query. It is reported separately from the per-request p95; "
            "when timed_out is YES it means cold start exceeded the reporting budget, "
            "not that a warm retrieval request exceeded the p95 limit.",
            "- q_ko audit: the exposed `q_ko_hash_pass` critical miss remains open "
            "(DEF-1). The fresh holdout excludes L01 by pre-registration, so this "
            "decision does not claim the q_ko miss is fixed and does not tune on the "
            "exposed test split.",
            "- audit metadata: generated_at, run_id, frozen input sha256 (§12) and the "
            "label audit (§9) are recorded; no raw query text is stored.",
        ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_fresh_sensitivity_md(path: Path, fresh: dict, winner_name: str | None) -> None:
    lines = [
        "# Fresh holdout sensitivity — experience retrieval (w12)",
        "",
        f"- fresh split: `{fresh.get('pre_registration', {}).get('fresh_split')}`",
        f"- exposed split: `{fresh.get('pre_registration', {}).get('exposed_split')}`",
        f"- exposed target lessons excluded: {', '.join(fresh.get('pre_registration', {}).get('exposed_target_lessons', []))}",
        f"- fresh queries: {fresh.get('queries')} (quality {fresh.get('quality_queries')}, control {fresh.get('control_queries')})",
        f"- validation winner: `{fresh.get('validation_winner')}`",
        f"- chosen policy: `{fresh.get('chosen_policy')}`",
        f"- zero-miss policies: {', '.join(fresh.get('zero_miss_policies', [])) or '(none)'}",
        "",
        "## Per-policy critical miss on the fresh holdout",
        "",
        "| policy | nDCG@5 | P@1 | recall@5 | crit miss | misses | avg rows | avg tokens | abstain | budget ok | zero-miss |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|:---:|:---:|",
    ]
    metrics = fresh.get("per_policy_metrics", {})
    budget = fresh.get("per_policy_budget_compliant", {})
    for name in sorted(metrics):
        s = metrics[name]
        zero = abs(float(s.get("critical_miss_rate", 1.0))) == 0.0
        lines.append(
            "| {name} | {ndcg} | {p1} | {rec} | {miss} | {misses} | {arows} | {atoks} | {abstain} | {budget} | {zero} |".format(
                name=name,
                ndcg=_fmt(s.get("ndcg@5")),
                p1=_fmt(s.get("precision@1")),
                rec=_fmt(s.get("recall@5")),
                miss=_fmt(s.get("critical_miss_rate")),
                misses=s.get("critical_misses"),
                arows=_fmt(s.get("avg_injected_rows")),
                atoks=_fmt(s.get("avg_tokens")),
                abstain=_fmt(s.get("abstain_accuracy")),
                budget="yes" if budget.get(name) else "no",
                zero="yes" if zero else "no",
            )
        )
    lines += ["", "## Winner per-language precision@5 on the fresh holdout", ""]
    wm = metrics.get(winner_name, {}) if winner_name else {}
    for lang, value in sorted((wm.get("per_lang_precision@5") or {}).items()):
        lines.append(f"- {lang}: {_fmt(value)}")
    lines += [
        "",
        "## Acceptance rule",
        "",
        "- The fresh holdout is a one-shot accept/reject gate.",
        "- It can reject a policy (nonzero critical miss) but never reorders candidates.",
        "- Policy order comes from the w05 validation ranking.",
        "",
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_pre_registration_md(path: Path, fresh: dict, generated_at: str) -> None:
    pre = fresh.get("pre_registration", {})
    lines = [
        "# Fresh holdout pre-registration (w12)",
        "",
        f"- created (UTC): {generated_at}",
        "- status: frozen before the fresh holdout was evaluated",
        "",
        "## Construction rule",
        "",
        f"- {pre.get('rule')}",
        f"- fresh split: `{pre.get('fresh_split')}`",
        f"- exposed split: `{pre.get('exposed_split')}`",
        f"- exposed grade-2 target lessons (excluded): {', '.join(pre.get('exposed_target_lessons', []))}",
        f"- excluded because target is shared with the exposed split: {', '.join(pre.get('excluded_shared_target', [])) or '(none)'}",
        f"- skipped redacted: {', '.join(pre.get('skipped_redacted', [])) or '(none)'}",
        f"- fresh query ids: {', '.join(fresh.get('fresh_query_ids', []))}",
        "",
        "## Decision rule",
        "",
        "1. Stage 1: order policies on the w05 validation split (budget-compliant +",
        "   validation zero critical miss; nDCG@5 desc, P@1 desc, rows asc, tokens asc, name asc).",
        "2. Stage 2: keep Stage-1 eligible policies whose fresh-holdout critical miss is zero.",
        "   Return the first survivor in Stage-1 order.",
        "3. If no policy survives, return no policy and retain the failure.",
        "",
        "The fresh-holdout metrics are never used to reorder candidates, tune thresholds,",
        "or drop a query. The exposed w05 test split is not used.",
        "",
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def read_w04_reference() -> dict | None:
    path = W04_DIR / "results.csv"
    if not path.exists():
        return None
    reference: dict[str, dict] = {}
    with open(path, "r", encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle):
            name = row.get("policy")
            if not name:
                continue
            reference[name] = {
                "split": row.get("split"),
                "ndcg@5": row.get("ndcg@5"),
                "precision@1": row.get("precision@1"),
                "critical_miss_rate": row.get("critical_miss_rate"),
                "avg_injected_rows": row.get("avg_injected_rows"),
            }
    return reference


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def _build_experiment(
    docs,
    queries,
    labels,
    embedder,
    reranker,
) -> evaluate.Experiment:
    return evaluate.Experiment(
        docs=docs, queries=queries, labels=labels, embedder=embedder, reranker=reranker
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", default=str(DEFAULT_BUNDLE / "dataset.jsonl"))
    parser.add_argument("--labels", default=str(DEFAULT_BUNDLE / "labels.jsonl"))
    parser.add_argument("--split-file", default=str(DEFAULT_BUNDLE / "split.json"))
    parser.add_argument("--corpus", default=str(DEFAULT_CORPUS))
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT))
    parser.add_argument("--fresh-out-dir", default=str(DEFAULT_FRESH_OUT))
    parser.add_argument("--fresh-holdout", action="store_true")
    parser.add_argument("--fresh-split", default=FRESH_SPLIT)
    parser.add_argument("--exposed-split", default=EXPOSED_SPLIT)
    parser.add_argument("--task-label", default=TASK)
    parser.add_argument("--run-id", default=RUN_ID)
    parser.add_argument("--embedder", default="model", choices=["model", "hash"])
    parser.add_argument("--no-rerank", action="store_true")
    parser.add_argument("--tolerance", type=float, default=DEFAULT_TOLERANCE)
    parser.add_argument(
        "--latency-limit-ms",
        type=float,
        default=None,
        help="hard p95 latency limit; candidates above it are not eligible (opt-in).",
    )
    parser.add_argument(
        "--cold-start-timeout-ms",
        type=float,
        default=5000.0,
        help="cold-start reporting budget in ms (does not change the p95 gate).",
    )
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    started_wall = time.time()
    generated_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    dataset_path = Path(args.dataset)
    labels_path = Path(args.labels)
    split_path = Path(args.split_file)
    corpus_path = Path(args.corpus)

    docs = evaluate.load_corpus(corpus_path)
    rows = evaluate.load_dataset(dataset_path)
    labels = evaluate.load_labels(labels_path)
    split_data = evaluate.load_split(split_path)

    selection_queries, selection_skipped = evaluate.select_queries(
        rows, split=SELECTION_SPLIT, split_data=split_data
    )
    if not selection_queries:
        raise SystemExit(
            f"no evaluable queries in selection split {SELECTION_SPLIT!r}"
        )
    # The test split is loaded only after the selection structure is in place.
    holdout_queries, holdout_skipped = evaluate.select_queries(
        rows, split=HOLDOUT_SPLIT, split_data=split_data
    )

    embedder_started = time.perf_counter()
    if args.embedder == "model":
        embedder = evaluate.ModelEmbedder()
    else:
        embedder = evaluate.HashEmbedder()
    embedder_init_ms = (time.perf_counter() - embedder_started) * 1000.0

    reranker_started = time.perf_counter()
    reranker = None if args.no_rerank else evaluate.build_reranker(True)
    reranker_init_ms = (
        (time.perf_counter() - reranker_started) * 1000.0
        if reranker is not None
        else 0.0
    )
    configs = candidate_configs(reranker is not None)

    experiment = _build_experiment(docs, selection_queries, labels, embedder, reranker)
    selection_contexts = build_contexts(experiment, selection_queries)
    records = evaluate_policy_set(selection_contexts, experiment, configs, reranker, labels)

    summaries = {name: record["summary"] for name, record in records.items()}
    frontier = pareto_frontier(summaries)
    eligible = eligible_policies(records, latency_limit_ms=args.latency_limit_ms)
    winner_name = eligible[0] if eligible else None
    winner_cfg = records[winner_name]["config"] if winner_name else None

    baselines = {
        BASELINE_BUDGET: records[BASELINE_BUDGET]["summary"],
        BASELINE_CURRENT: records[BASELINE_CURRENT]["summary"],
    }

    # ---- Sensitivity (validation only, winner fixed) ----
    sensitivity: dict = {}
    if winner_name is not None and winner_cfg is not None:
        variants = sensitivity_variants(winner_cfg)
        threshold_summaries = [
            summarize(selection_contexts, experiment, v, reranker, labels)[0]
            for v in variants["threshold"]
        ]
        topk_summaries = [
            summarize(selection_contexts, experiment, v, reranker, labels)[0]
            for v in variants["topk"]
        ]
        all_threshold_zero = all(
            abs(float(s.get("critical_miss_rate", 1.0))) == 0.0
            for s in threshold_summaries
        )
        all_topk_zero = all(
            abs(float(s.get("critical_miss_rate", 1.0))) == 0.0 for s in topk_summaries
        )
        ndcgs = [
            float(s.get("ndcg@5", 0.0))
            for s in threshold_summaries + topk_summaries
        ]
        sensitivity = {
            "threshold": {
                "configs": variants["threshold"],
                "summaries": threshold_summaries,
            },
            "topk": {
                "configs": variants["topk"],
                "summaries": topk_summaries,
            },
            "stability": {
                "threshold_zero_miss": all_threshold_zero,
                "topk_zero_miss": all_topk_zero,
                "ndcg_min": min(ndcgs) if ndcgs else None,
                "ndcg_max": max(ndcgs) if ndcgs else None,
            },
        }

    # ---- Reproducibility: recompute winner twice from scratch ----
    repro: dict = {
        "task": args.task_label,
        "run_id": args.run_id,
        "generated_at_utc": generated_at,
        "policy": winner_name,
        "split": SELECTION_SPLIT,
        "tolerance": args.tolerance,
        "compared_metrics": list(REPRO_COMPARED),
        "excluded_metrics": list(REPRO_EXCLUDED),
        "runs": [],
        "per_query_identical": None,
        "within_tolerance": None,
    }
    if winner_name is not None and winner_cfg is not None:
        run_summaries: list[dict] = []
        run_rows: list[list[dict]] = []
        for _ in range(2):
            experiment_again = _build_experiment(
                docs, selection_queries, labels, embedder, reranker
            )
            contexts_again = build_contexts(experiment_again, selection_queries)
            summary_again, rows_again = summarize(
                contexts_again, experiment_again, winner_cfg, reranker, labels
            )
            run_summaries.append(summary_again)
            run_rows.append(rows_again)
        comparison = compare_runs(run_summaries[0], run_summaries[1], args.tolerance)
        ids_first = [row["selected_ids"] for row in run_rows[0]]
        ids_second = [row["selected_ids"] for row in run_rows[1]]
        repro["runs"] = [
            {"run": index + 1, "metrics": summary}
            for index, summary in enumerate(run_summaries)
        ]
        repro.update(comparison)
        repro["per_query_identical"] = ids_first == ids_second
        repro["within_tolerance"] = bool(
            comparison["within_tolerance"] and repro["per_query_identical"]
        )
        repro["reference_run_matches_primary"] = compare_runs(
            summaries[winner_name], run_summaries[0], args.tolerance
        )["within_tolerance"]

    # ---- Test holdout: evaluate the frozen winner exactly once ----
    holdout: dict = {
        "task": args.task_label,
        "run_id": args.run_id,
        "generated_at_utc": generated_at,
        "tolerance": args.tolerance,
        "frozen_inputs": {
            "corpus": {"path": str(corpus_path), "sha256": _sha256(corpus_path)},
            "dataset": {"path": str(dataset_path), "sha256": _sha256(dataset_path)},
            "labels": {"path": str(labels_path), "sha256": _sha256(labels_path)},
            "split": {"path": str(split_path), "sha256": _sha256(split_path)},
        },
        "tuning_isolation": {
            "selection_split": SELECTION_SPLIT,
            "holdout_split": HOLDOUT_SPLIT,
            "test_used_for_tuning": False,
            "test_evaluated_after_selection": True,
            "note": "test metrics never feed select_winner(); they are written after the winner is frozen.",
        },
        "selection": {
            "rule": (
                "budget-compliant (<=3 rows, <=1200 chars)"
                + (
                    f" and validation p95_latency_ms <= {args.latency_limit_ms:g}"
                    if args.latency_limit_ms is not None
                    else ""
                )
                + " and validation critical_miss_rate == 0; then nDCG@5 desc, "
                "precision@1 desc, avg_injected_rows asc, avg_tokens asc, name asc"
            ),
            "winner": winner_name,
            "eligible": eligible,
            "baseline_budget": baselines[BASELINE_BUDGET],
            "baseline_current": baselines[BASELINE_CURRENT],
            "candidate_metrics": {
                name: {
                    "config": records[name]["config"].to_dict(),
                    "metrics": records[name]["summary"],
                }
                for name in sorted(records)
            },
            "pareto_frontier": frontier,
        },
        "sensitivity": (
            {
                "threshold": {
                    "configs": [c.to_dict() for c in sensitivity["threshold"]["configs"]],
                    "metrics": sensitivity["threshold"]["summaries"],
                },
                "topk": {
                    "configs": [c.to_dict() for c in sensitivity["topk"]["configs"]],
                    "metrics": sensitivity["topk"]["summaries"],
                },
                "stability": sensitivity["stability"],
            }
            if sensitivity
            else None
        ),
        "test_holdout": {
            "winner": None,
            "evaluated_once": True,
            "metrics": None,
            "baseline_budget_metrics": None,
            "queries": 0,
            "per_query": [],
        },
        "w04_reference": read_w04_reference(),
    }

    if holdout_queries:
        holdout_experiment = _build_experiment(
            docs, holdout_queries, labels, embedder, reranker
        )
        holdout_contexts = build_contexts(holdout_experiment, holdout_queries)
        if winner_name is not None and winner_cfg is not None:
            test_summary, test_rows = summarize(
                holdout_contexts, holdout_experiment, winner_cfg, reranker, labels
            )
            holdout["test_holdout"]["winner"] = winner_name
            holdout["test_holdout"]["metrics"] = test_summary
            holdout["test_holdout"]["per_query"] = [
                {key: value for key, value in row.items() if key != "text"}
                for row in test_rows
            ]
        base_summary, _ = summarize(
            holdout_contexts,
            holdout_experiment,
            records[BASELINE_BUDGET]["config"],
            reranker,
            labels,
        )
        holdout["test_holdout"]["baseline_budget_metrics"] = base_summary
        holdout["test_holdout"]["queries"] = len(holdout_queries)
        holdout["test_holdout"]["skipped_redacted"] = holdout_skipped

    # ---- Label audit of the exposed critical miss (facts only) ----
    corpus_by_id = corpus_facts(docs)
    label_audit = label_audit_rows(
        holdout["test_holdout"].get("per_query", []), labels, corpus_by_id
    )
    holdout["label_audit"] = label_audit

    # ---- Fresh independent holdout (w12) ----
    fresh: dict | None = None
    if args.fresh_holdout:
        fresh_ids, fresh_meta = fresh_holdout_ids(
            rows,
            split_data,
            labels,
            fresh_split=args.fresh_split,
            exposed_split=args.exposed_split,
        )
        fresh_id_set = set(fresh_ids)
        fresh_rows = [row for row in rows if row["query_id"] in fresh_id_set]
        fresh_queries, fresh_skipped = evaluate.select_queries(fresh_rows, split="all")
        if not fresh_queries:
            raise SystemExit("fresh holdout produced no evaluable queries")
        fresh_records, fresh_experiment, fresh_contexts = evaluate_on_queries(
            docs, fresh_queries, labels, embedder, reranker, configs
        )
        fresh_summaries = {
            name: rec["summary"] for name, rec in fresh_records.items()
        }
        pure_zero_miss = [
            name
            for name in eligible
            if abs(
                float(fresh_summaries.get(name, {}).get("critical_miss_rate", 1.0))
            )
            == 0.0
        ]
        if args.latency_limit_ms is None:
            chosen_name, zero_miss = choose_on_fresh_holdout(
                eligible, winner_name, fresh_summaries
            )
            fresh_latency_safe = list(zero_miss)
        else:
            zero_miss = pure_zero_miss
            fresh_latency_safe = latency_safe_policies(
                zero_miss, fresh_summaries, args.latency_limit_ms
            )
            chosen_name = None
            if winner_name in fresh_latency_safe:
                chosen_name = winner_name
            elif fresh_latency_safe:
                chosen_name = fresh_latency_safe[0]
        fresh_quality = sum(
            1
            for ctx in fresh_contexts
            if any(
                grade == 2
                for grade in labels.get(ctx.query.query_id, {}).values()
            )
        )
        fresh_control = sum(
            1 for ctx in fresh_contexts if ctx.query.source == "control_negative"
        )
        fresh = {
            "task": args.task_label,
            "run_id": args.run_id,
            "generated_at_utc": generated_at,
            "selection_split": SELECTION_SPLIT,
            "pre_registration": fresh_meta,
            "evaluated_once": True,
            "used_for_tuning": False,
            "selection_rule": (
                "stage 1: w05 validation ranking; stage 2: fresh holdout is an "
                "accept/reject safety gate only (never reorders candidates)"
            ),
            "validation_winner": winner_name,
            "chosen_policy": chosen_name,
            "zero_miss_policies": zero_miss,
            "latency_safe_policies": fresh_latency_safe,
            "latency_limit_ms": args.latency_limit_ms,
            "queries": len(fresh_queries),
            "quality_queries": fresh_quality,
            "control_queries": fresh_control,
            "fresh_query_ids": fresh_ids,
            "per_policy_metrics": fresh_summaries,
            "per_policy_budget_compliant": {
                name: fresh_records[name]["config"].budget_compliant
                for name in fresh_records
            },
            "per_policy_critical_misses": {
                name: fresh_summaries[name].get("critical_misses")
                for name in fresh_summaries
            },
            "per_policy_per_query": {
                name: [
                    {key: value for key, value in row.items() if key != "text"}
                    for row in rec["rows"]
                ]
                for name, rec in fresh_records.items()
            },
            "skipped_redacted": fresh_skipped,
        }
    holdout["fresh_holdout"] = fresh

    # ---- Retrieval latency profile (w21) ----
    def _latency_brief(record: dict) -> dict:
        summary = record["summary"]
        return {
            "p50_latency_ms": summary.get("p50_latency_ms"),
            "p95_latency_ms": summary.get("p95_latency_ms"),
            "max_latency_ms": summary.get("max_latency_ms"),
            "first_query_latency_ms": summary.get("first_query_latency_ms"),
            "avg_injected_rows": summary.get("avg_injected_rows"),
            "avg_tokens": summary.get("avg_tokens"),
            "critical_miss_rate": summary.get("critical_miss_rate"),
            "budget_compliant": record["config"].budget_compliant,
        }

    validation_latency = {
        name: _latency_brief(record) for name, record in sorted(records.items())
    }
    fresh_latency = (
        {
            name: _latency_brief(record)
            for name, record in sorted(fresh_records.items())
        }
        if fresh is not None
        else {}
    )
    first_validation_query_ms = (
        records[BASELINE_BUDGET]["rows"][0]["latency_ms"]
        if records[BASELINE_BUDGET]["rows"]
        else 0.0
    )
    first_fresh_query_ms = (
        fresh_records[BASELINE_BUDGET]["rows"][0]["latency_ms"]
        if fresh is not None
        and fresh_records.get(BASELINE_BUDGET, {}).get("rows")
        else 0.0
    )
    cold_start_total_ms = (
        embedder_init_ms + reranker_init_ms + first_validation_query_ms
    )
    latency_meta = {
        "limit_ms": args.latency_limit_ms,
        "enforced": args.latency_limit_ms is not None,
        "cold_start_timeout_ms": args.cold_start_timeout_ms,
        "cold_start": {
            "embedder_init_ms": embedder_init_ms,
            "reranker_init_ms": reranker_init_ms,
            "first_validation_query_ms": first_validation_query_ms,
            "first_fresh_query_ms": first_fresh_query_ms,
            "total_ms": cold_start_total_ms,
            "timed_out": cold_start_total_ms > args.cold_start_timeout_ms,
            "scope": (
                "one-time embedder/reranker init plus the first query; reported "
                "separately from the per-request p95 gate"
            ),
        },
        "validation": validation_latency,
        "fresh": fresh_latency,
        "rerank": {
            "validation_p95_ms": validation_latency.get(
                "rerank_crossencoder", {}
            ).get("p95_latency_ms"),
            "fresh_p95_ms": fresh_latency.get("rerank_crossencoder", {}).get(
                "p95_latency_ms"
            ),
            "passes_validation": (
                meets_latency_limit(
                    summaries.get("rerank_crossencoder", {}), args.latency_limit_ms
                )
                if "rerank_crossencoder" in summaries
                else None
            ),
            "passes_fresh": (
                meets_latency_limit(
                    fresh_summaries.get("rerank_crossencoder", {}),
                    args.latency_limit_ms,
                )
                if fresh is not None and "rerank_crossencoder" in fresh_summaries
                else None
            ),
        },
        "guard_denied_paths": [],
        "guard_denied_note": (
            "offline analyze.py path; the experience service guard is not on "
            "this path, so no retrieval request was guard-denied in this run."
        ),
        "quality_tradeoff": None,
    }
    if args.latency_limit_ms is not None and "rerank_crossencoder" in summaries:
        rerank_p95 = float(summaries["rerank_crossencoder"].get("p95_latency_ms", 0.0))
        if rerank_p95 > args.latency_limit_ms:
            latency_meta["quality_tradeoff"] = {
                "excluded_policy": "rerank_crossencoder",
                "reason": (
                    f"validation p95 {rerank_p95:.1f}ms > limit "
                    f"{args.latency_limit_ms:.1f}ms"
                ),
                "chosen_policy": winner_name,
                "rerank_ndcg@5": summaries["rerank_crossencoder"].get("ndcg@5"),
                "chosen_ndcg@5": (
                    summaries[winner_name].get("ndcg@5") if winner_name else None
                ),
            }
    holdout["latency"] = latency_meta

    # ---- Write artifacts ----
    write_pareto_md(
        out_dir / "pareto.md",
        records,
        frontier,
        [BASELINE_BUDGET, BASELINE_CURRENT],
        SELECTION_SPLIT,
    )
    write_sensitivity_md(
        out_dir / "sensitivity.md",
        winner_name,
        sensitivity,
        winner_cfg,
        SELECTION_SPLIT,
        fresh=fresh,
    )

    commands = [
        "python scripts/experience-system/analyze.py "
        f"--out-dir {args.out_dir} "
        f"--embedder {args.embedder}"
        + (" --no-rerank" if args.no_rerank else "")
        + (
            f" --fresh-holdout --fresh-out-dir {args.fresh_out_dir}"
            f" --fresh-split {args.fresh_split} --exposed-split {args.exposed_split}"
            if args.fresh_holdout
            else ""
        )
        + (
            f" --latency-limit-ms {args.latency_limit_ms:g}"
            f" --cold-start-timeout-ms {args.cold_start_timeout_ms:g}"
            if args.latency_limit_ms is not None
            else ""
        ),
    ]
    write_selection_decision_md(
        out_dir / "selection-decision.md",
        winner_name=winner_name,
        eligible=eligible,
        records=records,
        baselines=baselines,
        frontier=frontier,
        sensitivity=sensitivity,
        repro=repro,
        holdout=holdout,
        inputs_sha256={
            "corpus": _sha256(corpus_path),
            "dataset": _sha256(dataset_path),
            "labels": _sha256(labels_path),
            "split": _sha256(split_path),
        },
        generated_at=generated_at,
        commands=commands,
        task_label=args.task_label,
        run_id=args.run_id,
        label_audit=label_audit,
        fresh=fresh,
        latency=latency_meta,
    )
    (out_dir / "holdout.json").write_text(
        json.dumps(holdout, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    (out_dir / "reproducibility.json").write_text(
        json.dumps(repro, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )

    if fresh is not None:
        fresh_out = Path(args.fresh_out_dir)
        fresh_out.mkdir(parents=True, exist_ok=True)
        fresh_bundle = {
            "task": args.task_label,
            "run_id": args.run_id,
            "generated_at_utc": generated_at,
            "selection_split": SELECTION_SPLIT,
            "selection": {
                "rule": holdout["selection"]["rule"],
                "winner": winner_name,
                "eligible": eligible,
                "candidate_metrics": holdout["selection"]["candidate_metrics"],
                "pareto_frontier": frontier,
            },
            "exposed_test_holdout": holdout["test_holdout"],
            "label_audit": label_audit,
            "fresh_holdout": fresh,
            "frozen_inputs": holdout["frozen_inputs"],
        }
        (fresh_out / "holdout.json").write_text(
            json.dumps(fresh_bundle, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        write_fresh_sensitivity_md(fresh_out / "sensitivity.md", fresh, winner_name)
        write_pre_registration_md(fresh_out / "pre-registration.md", fresh, generated_at)

    elapsed = time.time() - started_wall
    if not args.quiet:
        print(f"wrote {out_dir}")
        print(f"selection split={SELECTION_SPLIT} queries={len(selection_queries)} "
              f"skipped={selection_skipped}")
        print(f"holdout split={HOLDOUT_SPLIT} queries={len(holdout_queries)} "
              f"skipped={holdout_skipped}")
        print(f"eligible={eligible}")
        print(f"winner={winner_name}")
        if winner_name:
            print(
                f"winner nDCG@5={summaries[winner_name].get('ndcg@5'):.6f} "
                f"critical_miss={summaries[winner_name].get('critical_miss_rate'):.6f} "
                f"rows={summaries[winner_name].get('avg_injected_rows'):.4f}"
            )
        print(f"pareto_frontier={frontier}")
        print(f"repro within_tolerance={repro.get('within_tolerance')} "
              f"max_abs_diff={repro.get('max_abs_diff')}")
        if fresh:
            print(
                f"fresh split={args.fresh_split} queries={fresh['queries']} "
                f"quality={fresh['quality_queries']} control={fresh['control_queries']}"
            )
            print(
                f"fresh validation_winner={fresh['validation_winner']} "
                f"chosen={fresh['chosen_policy']} zero_miss={fresh['zero_miss_policies']}"
            )
            for name in sorted(fresh["per_policy_metrics"]):
                s = fresh["per_policy_metrics"][name]
                print(
                    f"fresh {name}: crit_miss_rate={s.get('critical_miss_rate'):.6f} "
                    f"ndcg@5={s.get('ndcg@5'):.6f}"
                )
        print(f"elapsed_s={elapsed:.1f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
