#!/usr/bin/env python3
"""Offline retrieval-policy experiment harness for the experience system.

It evaluates the current selection policy and six competing policies on the
frozen w01 bundle:

  artifacts/experience-verification-2026-12-05/{dataset.jsonl,labels.jsonl,split.json}
  corpus: exp_agent/learn/lessons.json

Policies:
  * baseline current policy: max(content_cosine, trigger_cosine) >= 0.30, no cap
  * threshold sweep 0.20..0.70
  * top-k 1/2/3/5/8/10
  * vector + FTS5/BM25 + RRF hybrid
  * local cross-encoder rerank
  * MMR / near-duplicate suppression
  * token/character injection budget

It writes to ``artifacts/experience-retrieval-2026-12-05/``:
  results.csv threshold-sweep.csv topk.csv hybrid.csv rerank.csv dedup.csv
  budget.csv run.log provenance.json

Metrics: precision@1/3/5, recall@5, nDCG@5, critical-miss rate, average injected
rows, average tokens, duplicate rate, p95 latency, abstain accuracy.

No production file is edited. Query text that the frozen bundle marks private
is never embedded or written: those rows are skipped and logged by id.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import sys
import time
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Sequence

# Make the sibling modules importable when run as a script.
_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import mmr  # noqa: E402
import rerank as rerank_mod  # noqa: E402
import selection  # noqa: E402
from selection import (  # noqa: E402
    Candidate,
    SelectionResult,
    apply_budget,
    build_result,
    rank_candidates,
    select_from_ranked,
    select_threshold,
    select_topk,
    token_count,
)

ROOT = _HERE.parent.parent
DEFAULT_OUT = ROOT / "artifacts" / "experience-retrieval-2026-12-05"
DEFAULT_BUNDLE = ROOT / "artifacts" / "experience-verification-2026-12-05"
DEFAULT_CORPUS = ROOT / "exp_agent" / "learn" / "lessons.json"

MODEL_NAME = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
CE_MODEL_NAME = rerank_mod.DEFAULT_MODEL

THRESHOLDS = [round(0.20 + 0.02 * i, 2) for i in range(0, 26)]  # 0.20..0.70
TOP_KS = [1, 2, 3, 5, 8, 10]
DUP_SIM_THRESHOLD = 0.92


# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------

def precision_at_k(selected_ids: Sequence[str], relevant_ids: set[str], k: int) -> float:
    if k <= 0:
        raise ValueError("k must be > 0")
    top = selected_ids[:k]
    return sum(1 for item in top if item in relevant_ids) / k


def recall_at_k(selected_ids: Sequence[str], relevant_ids: set[str], k: int) -> float | None:
    if not relevant_ids:
        return None
    found = len(set(selected_ids[:k]) & relevant_ids)
    return found / len(relevant_ids)


def _dcg(gains: Sequence[float]) -> float:
    return sum(gain / math.log2(index + 2) for index, gain in enumerate(gains))


def ndcg_at_k(selected_ids: Sequence[str], grade_map: dict[str, int], k: int) -> float | None:
    if not grade_map or k <= 0:
        return None
    gains = [2 ** grade_map.get(exp_id, 0) - 1 for exp_id in selected_ids[:k]]
    ideal = sorted((2 ** grade - 1 for grade in grade_map.values()), reverse=True)[:k]
    idcg = _dcg(ideal)
    if idcg <= 0.0:
        return None
    return _dcg(gains) / idcg


def is_critical_miss(selected_ids: Sequence[str], relevant_ids: set[str]) -> bool:
    """A query is a critical miss when it has a grade-2 target and none is injected."""
    if not relevant_ids:
        return False
    return not (set(selected_ids) & relevant_ids)


def percentile(values: Sequence[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round(fraction * (len(ordered) - 1))))
    return ordered[index]


def _mean(values: Sequence[float]) -> float:
    return sum(values) / len(values) if values else 0.0


# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


@dataclass
class Doc:
    experience_id: str
    trigger: str
    mistake: str
    action_text: str
    domain: list[str]
    tags: list[str]
    confidence: float

    @property
    def render_text(self) -> str:
        parts = [self.trigger]
        if self.mistake:
            parts.append(self.mistake)
        if self.action_text:
            parts.append(self.action_text)
        return "\n".join(part for part in parts if part)

    @property
    def embed_text(self) -> str:
        # Mirrors service._embedding_text exactly.
        parts = [self.trigger, self.mistake or "", self.action_text or ""]
        parts.extend(self.domain)
        parts.extend(self.tags)
        return "\n".join(part for part in parts if part)


@dataclass
class Query:
    query_id: str
    text: str
    lang: str
    source: str
    text_sha256: str


@dataclass
class Ctx:
    query: Query
    encode_ms: float
    ranked_vec: list[Candidate]
    bm25_ranked: list[Candidate]
    rrf_ranked: list[Candidate]
    gate: set[str]
    vec_scores: dict[str, float]
    by_id: dict[str, Candidate]


def load_corpus(path: Path) -> list[Doc]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    docs = []
    for lesson in payload["lessons"]:
        docs.append(
            Doc(
                experience_id=lesson["id"],
                trigger=lesson.get("trigger") or "",
                mistake=lesson.get("mistake") or "",
                action_text=lesson.get("action_text") or "",
                domain=list(lesson.get("domain") or []),
                tags=list(lesson.get("tags") or []),
                confidence=float(lesson.get("confidence") or 0.0),
            )
        )
    docs.sort(key=lambda doc: doc.experience_id)
    return docs


def load_dataset(path: Path) -> list[dict]:
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            rows.append(json.loads(line))
    return rows


def load_labels(path: Path) -> dict[str, dict[str, int]]:
    grouped: dict[str, dict[str, int]] = defaultdict(dict)
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        row = json.loads(line)
        grouped[row["query_id"]][row["experience_id"]] = int(row["grade"])
    return dict(grouped)


def load_split(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def select_queries(
    rows: Iterable[dict],
    *,
    split: str = "all",
    split_data: dict | None = None,
    limit: int | None = None,
) -> tuple[list[Query], list[str]]:
    """Return evaluable queries plus the ids skipped as redacted."""
    allowed: set[str] | None = None
    if split and split != "all":
        if not split_data or split not in split_data:
            raise ValueError(f"unknown split {split!r}")
        allowed = set(split_data[split])

    queries: list[Query] = []
    skipped: list[str] = []
    for row in rows:
        query_id = row["query_id"]
        if allowed is not None and query_id not in allowed:
            continue
        text = row.get("text")
        if row.get("text_redacted") or not text:
            skipped.append(query_id)
            continue
        queries.append(
            Query(
                query_id=query_id,
                text=text,
                lang=row.get("lang") or "unknown",
                source=row.get("source") or "unknown",
                text_sha256=row.get("text_sha256") or "",
            )
        )
    if limit is not None:
        queries = queries[:limit]
    return queries, skipped


# ---------------------------------------------------------------------------
# Embedders
# ---------------------------------------------------------------------------

class HashEmbedder:
    """Deterministic offline embedder for smoke runs only (never for results)."""

    name = "hash-fixture-384"

    def __init__(self, dim: int = 384) -> None:
        self.dim = dim

    def encode(self, texts: Sequence[str]) -> list[list[float]]:
        vectors = []
        for text in texts:
            vector = [0.0] * self.dim
            for token in selection.tokenize(text):
                digest = hashlib.sha256(token.encode("utf-8")).digest()
                index = int.from_bytes(digest[:4], "big") % self.dim
                sign = 1.0 if digest[4] & 1 else -1.0
                vector[index] += sign
            norm = math.sqrt(sum(value * value for value in vector)) or 1.0
            vectors.append([value / norm for value in vector])
        return vectors


class ModelEmbedder:
    """The real service embedding model, loaded offline from the local cache."""

    name = MODEL_NAME

    def __init__(self) -> None:
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        from sentence_transformers import SentenceTransformer

        self._model = SentenceTransformer(MODEL_NAME, local_files_only=True)

    def encode(self, texts: Sequence[str]) -> list[list[float]]:
        vectors = self._model.encode(
            list(texts), normalize_embeddings=True, show_progress_bar=False
        )
        return [[float(value) for value in vector] for vector in vectors]


# ---------------------------------------------------------------------------
# BM25 (FTS5) + RRF
# ---------------------------------------------------------------------------

class FtsBm25:
    def __init__(self, docs: Sequence[Doc]) -> None:
        import sqlite3

        self._sqlite3 = sqlite3
        self._conn = sqlite3.connect(":memory:")
        self._conn.execute(
            "CREATE VIRTUAL TABLE docs USING fts5("
            "trigger, mistake, action_text, domain, tags, tokenize='unicode61')"
        )
        for doc in docs:
            self._conn.execute(
                "INSERT INTO docs(trigger, mistake, action_text, domain, tags) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    doc.trigger,
                    doc.mistake,
                    " ".join(doc.action_text.split()),
                    " ".join(doc.domain),
                    " ".join(doc.tags),
                ),
            )
        self._conn.commit()
        self._ids = [doc.experience_id for doc in docs]

    def rank(self, query: str) -> list[tuple[str, float]]:
        tokens = []
        seen = set()
        for token in selection.tokenize(query):
            if len(token) >= 2 and token not in seen:
                seen.add(token)
                tokens.append(token)
        if not tokens:
            return []
        match = " OR ".join(tokens)
        try:
            rows = self._conn.execute(
                "SELECT rowid, bm25(docs) FROM docs WHERE docs MATCH ? "
                "ORDER BY bm25(docs)",
                (match,),
            ).fetchall()
        except self._sqlite3.OperationalError:
            return []
        # rowid is 1-based insertion order == docs order.
        return [(self._ids[rowid - 1], -float(score)) for rowid, score in rows]


def rrf_fuse(
    ranked_lists: dict[str, list[Candidate]],
    doc_map: dict[str, Doc],
    *,
    k: int = 60,
) -> list[Candidate]:
    scores: dict[str, float] = defaultdict(float)
    for ranked in ranked_lists.values():
        for rank, candidate in enumerate(ranked, start=1):
            scores[candidate.experience_id] += 1.0 / (k + rank)
    fused = [
        Candidate(
            experience_id=exp_id,
            score=score,
            vector=doc_map[exp_id]._vector,
            render_text=doc_map[exp_id].render_text,
        )
        for exp_id, score in scores.items()
    ]
    return rank_candidates(fused)


# ---------------------------------------------------------------------------
# Experiment
# ---------------------------------------------------------------------------

class Experiment:
    def __init__(
        self,
        *,
        docs: list[Doc],
        queries: list[Query],
        labels: dict[str, dict[str, int]],
        embedder,
        reranker=None,
        threshold: float = selection.DEFAULT_THRESHOLD,
    ) -> None:
        self.docs = docs
        self.queries = queries
        self.labels = labels
        self.embedder = embedder
        self.reranker = reranker
        self.threshold = threshold
        self.doc_map = {doc.experience_id: doc for doc in docs}
        self.fts = FtsBm25(docs)

        doc_texts = [doc.embed_text for doc in docs]
        trigger_texts = [doc.trigger for doc in docs]
        doc_vectors = embedder.encode(doc_texts)
        trigger_vectors = embedder.encode(trigger_texts)
        for doc, vector, trigger_vector in zip(docs, doc_vectors, trigger_vectors):
            doc._vector = vector  # type: ignore[attr-defined]
            doc._trigger_vector = trigger_vector  # type: ignore[attr-defined]

    def _context(self, query: Query) -> Ctx:
        started = time.perf_counter()
        query_vector = self.embedder.encode([query.text])[0]
        encode_ms = (time.perf_counter() - started) * 1000.0

        candidates: list[Candidate] = []
        vec_scores: dict[str, float] = {}
        for doc in self.docs:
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
        ranked_vec = rank_candidates(candidates)

        bm25_ranked = [
            Candidate(
                experience_id=exp_id,
                score=score,
                vector=self.doc_map[exp_id]._vector,  # type: ignore[attr-defined]
                render_text=self.doc_map[exp_id].render_text,
            )
            for exp_id, score in self.fts.rank(query.text)
        ]
        bm25_ranked.sort(key=lambda c: (-c.score, c.experience_id))

        rrf_ranked = rrf_fuse(
            {"vector": ranked_vec, "bm25": bm25_ranked}, self.doc_map
        )
        gate = {
            exp_id for exp_id, score in vec_scores.items() if score >= self.threshold
        }
        by_id = {candidate.experience_id: candidate for candidate in ranked_vec}
        return Ctx(
            query=query,
            encode_ms=encode_ms,
            ranked_vec=ranked_vec,
            bm25_ranked=bm25_ranked,
            rrf_ranked=rrf_ranked,
            gate=gate,
            vec_scores=vec_scores,
            by_id=by_id,
        )

    # -- policy functions -------------------------------------------------

    def p_baseline_current(self, ctx: Ctx) -> SelectionResult:
        return select_threshold(ctx.ranked_vec, threshold=self.threshold)

    def p_budget(self, rows: int, chars: int | None):
        def run(ctx: Ctx) -> SelectionResult:
            return select_threshold(
                ctx.ranked_vec,
                threshold=self.threshold,
                max_rows=rows,
                max_chars=chars,
            )

        return run

    def p_threshold(self, threshold: float, max_rows: int | None, max_chars: int | None):
        def run(ctx: Ctx) -> SelectionResult:
            return select_threshold(
                ctx.ranked_vec, threshold=threshold, max_rows=max_rows, max_chars=max_chars
            )

        return run

    def p_topk(self, k: int):
        def run(ctx: Ctx) -> SelectionResult:
            return select_topk(ctx.ranked_vec, k=k, threshold=self.threshold)

        return run

    def p_hybrid(self, ranker: str, rows: int = 3, chars: int = 1200):
        def run(ctx: Ctx) -> SelectionResult:
            if ranker == "vector":
                return select_from_ranked(
                    ctx.ranked_vec, gate=ctx.gate, max_rows=rows, max_chars=chars,
                    threshold=self.threshold, score_kind="vector",
                )
            if ranker == "bm25":
                return select_from_ranked(
                    ctx.bm25_ranked, gate=ctx.gate, max_rows=rows, max_chars=chars,
                    threshold=self.threshold, score_kind="bm25",
                )
            if ranker == "rrf":
                return select_from_ranked(
                    ctx.rrf_ranked, gate=ctx.gate, max_rows=rows, max_chars=chars,
                    threshold=self.threshold, score_kind="rrf",
                )
            raise ValueError(ranker)

        return run

    def p_rerank(self, pool: int = 10, rows: int = 3, chars: int = 1200):
        def run(ctx: Ctx) -> SelectionResult:
            if self.reranker is None:
                return build_result([], threshold=self.threshold, score_kind="cross-encoder")
            gated = [c for c in ctx.rrf_ranked if c.experience_id in ctx.gate][:pool]
            if not gated:
                return build_result([], threshold=self.threshold, score_kind="cross-encoder")
            ordered, _ = self.reranker.rerank(ctx.query.text, gated)
            selected, _ = apply_budget(ordered, max_rows=rows, max_chars=chars)
            return build_result(
                selected, threshold=self.threshold, score_kind="cross-encoder"
            )

        return run

    def p_dedup(self, sim_threshold: float = 0.95, rows: int = 3, chars: int = 1200):
        def run(ctx: Ctx) -> SelectionResult:
            gated = [c for c in ctx.rrf_ranked if c.experience_id in ctx.gate]
            deduped = mmr.dedup_select(gated, sim_threshold=sim_threshold)
            selected, _ = apply_budget(deduped, max_rows=rows, max_chars=chars)
            return build_result(
                selected, threshold=self.threshold, score_kind="dedup"
            )

        return run

    def p_mmr(self, lambda_: float = 0.70, rows: int = 3, chars: int = 1200):
        def run(ctx: Ctx) -> SelectionResult:
            gated = [c for c in ctx.rrf_ranked if c.experience_id in ctx.gate]
            query_vector = self.embedder.encode([ctx.query.text])[0]
            selected = mmr.mmr_select(
                gated, query_vector, k=rows, lambda_=lambda_
            )
            selected, _ = apply_budget(selected, max_rows=rows, max_chars=chars)
            return build_result(selected, threshold=self.threshold, score_kind="mmr")

        return run

    # -- evaluation -------------------------------------------------------

    def run_policy(self, policy: Callable[[Ctx], SelectionResult]) -> dict:
        quality_rows: list[dict] = []
        control_rows: list[dict] = []
        all_rows: list[dict] = []

        for query in self.queries:
            ctx = self._context(query)
            started = time.perf_counter()
            result = policy(ctx)
            select_ms = (time.perf_counter() - started) * 1000.0
            latency = ctx.encode_ms + select_ms

            grade_map = self.labels.get(query.query_id, {})
            relevant = {exp_id for exp_id, grade in grade_map.items() if grade == 2}
            selected_ids = result.selected_ids
            duplicate_rows = mmr.duplicate_count(
                result.selected, sim_threshold=DUP_SIM_THRESHOLD
            )
            per_query = {
                "query_id": query.query_id,
                "lang": query.lang,
                "source": query.source,
                "selected_ids": selected_ids,
                "injected_rows": result.injected_rows,
                "injected_tokens": result.injected_tokens,
                "duplicate_rows": duplicate_rows,
                "latency_ms": latency,
                "result": result,
            }
            all_rows.append(per_query)
            if relevant:
                quality_rows.append(per_query)
            if query.source == "control_negative":
                control_rows.append(per_query)

        def metric_values(rows: list[dict]) -> dict:
            if not rows:
                return {}
            p1, p3, p5, rec5, ndcg5, miss = [], [], [], [], [], []
            for row in rows:
                grade_map = self.labels.get(row["query_id"], {})
                relevant = {e for e, g in grade_map.items() if g == 2}
                ids = row["selected_ids"]
                p1.append(precision_at_k(ids, relevant, 1))
                p3.append(precision_at_k(ids, relevant, 3))
                p5.append(precision_at_k(ids, relevant, 5))
                rec = recall_at_k(ids, relevant, 5)
                if rec is not None:
                    rec5.append(rec)
                ndcg = ndcg_at_k(ids, grade_map, 5)
                if ndcg is not None:
                    ndcg5.append(ndcg)
                miss.append(1.0 if is_critical_miss(ids, relevant) else 0.0)
            return {
                "precision@1": _mean(p1),
                "precision@3": _mean(p3),
                "precision@5": _mean(p5),
                "recall@5": _mean(rec5),
                "ndcg@5": _mean(ndcg5),
                "critical_miss_rate": _mean(miss),
            }

        quality = metric_values(quality_rows)
        total_selected = sum(row["injected_rows"] for row in all_rows)
        total_duplicate = sum(row["duplicate_rows"] for row in all_rows)
        summary = {
            "queries_evaluated": len(all_rows),
            "quality_queries": len(quality_rows),
            "control_queries": len(control_rows),
            **quality,
            "avg_injected_rows": _mean([row["injected_rows"] for row in all_rows]),
            "avg_tokens": _mean([row["injected_tokens"] for row in all_rows]),
            "duplicate_rate": (total_duplicate / total_selected) if total_selected else 0.0,
            "abstain_accuracy": (
                _mean([1.0 if not row["selected_ids"] else 0.0 for row in control_rows])
                if control_rows
                else 0.0
            ),
            "p95_latency_ms": percentile([row["latency_ms"] for row in all_rows], 0.95),
            "per_lang_precision@5": {
                lang: _mean(
                    [
                        precision_at_k(
                            row["selected_ids"],
                            {e for e, g in self.labels.get(row["query_id"], {}).items() if g == 2},
                            5,
                        )
                        for row in quality_rows
                        if row["lang"] == lang
                    ]
                )
                for lang in sorted({row["lang"] for row in quality_rows})
            },
        }
        return summary


# ---------------------------------------------------------------------------
# CSV writing
# ---------------------------------------------------------------------------

RESULTS_COLUMNS = [
    "policy",
    "split",
    "ranker",
    "threshold",
    "max_experiences",
    "max_chars",
    "queries_evaluated",
    "quality_queries",
    "control_queries",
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
    "p95_latency_ms",
    "notes",
]


def _fmt(value) -> str:
    if isinstance(value, float):
        return f"{value:.6f}"
    return str(value)


def write_csv(path: Path, columns: Sequence[str], rows: Sequence[dict]) -> None:
    with open(path, "w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        for row in rows:
            writer.writerow({column: _fmt(row.get(column, "")) for column in columns})


def policy_row(
    summary: dict,
    *,
    policy: str,
    split: str,
    ranker: str = "vector",
    threshold: float | None = None,
    max_experiences: int | None = None,
    max_chars: int | None = None,
    notes: str = "",
) -> dict:
    return {
        "policy": policy,
        "split": split,
        "ranker": ranker,
        "threshold": "" if threshold is None else threshold,
        "max_experiences": "" if max_experiences is None else max_experiences,
        "max_chars": "" if max_chars is None else max_chars,
        "notes": notes,
        **{key: value for key, value in summary.items() if key != "per_lang_precision@5"},
    }


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def build_reranker(enable: bool):
    if not enable:
        return None
    if not rerank_mod.model_available(CE_MODEL_NAME):
        return None
    return rerank_mod.CrossEncoderReranker(CE_MODEL_NAME)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", default=str(DEFAULT_BUNDLE / "dataset.jsonl"))
    parser.add_argument("--labels", default=str(DEFAULT_BUNDLE / "labels.jsonl"))
    parser.add_argument("--split-file", default=str(DEFAULT_BUNDLE / "split.json"))
    parser.add_argument("--corpus", default=str(DEFAULT_CORPUS))
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT))
    parser.add_argument("--split", default="all", choices=["all", "train", "validation", "test"])
    parser.add_argument("--embedder", default="model", choices=["model", "hash"])
    parser.add_argument("--no-rerank", action="store_true")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    dataset_path = Path(args.dataset)
    labels_path = Path(args.labels)
    split_path = Path(args.split_file)
    corpus_path = Path(args.corpus)

    docs = load_corpus(corpus_path)
    rows = load_dataset(dataset_path)
    labels = load_labels(labels_path)
    split_data = load_split(split_path)
    queries, skipped_redacted = select_queries(
        rows, split=args.split, split_data=split_data, limit=args.limit
    )

    started = time.time()
    log_lines: list[str] = []
    log_lines.append("experience retrieval experiment")
    log_lines.append(f"argv: {sys.argv if argv is None else argv}")
    log_lines.append(f"corpus: {corpus_path} docs={len(docs)} sha256={sha256_file(corpus_path)}")
    log_lines.append(f"dataset: {dataset_path} rows={len(rows)} sha256={sha256_file(dataset_path)}")
    log_lines.append(f"labels: {labels_path} sha256={sha256_file(labels_path)}")
    log_lines.append(f"split: {args.split} evaluable_queries={len(queries)}")
    log_lines.append(f"skipped_redacted_queries={skipped_redacted}")
    log_lines.append(f"embedder={args.embedder} model={MODEL_NAME if args.embedder == 'model' else HashEmbedder.name}")

    if args.embedder == "model":
        embedder = ModelEmbedder()
    else:
        embedder = HashEmbedder()
    reranker = build_reranker(not args.no_rerank)
    log_lines.append(f"cross_encoder={CE_MODEL_NAME if reranker else 'disabled'}")

    experiment = Experiment(
        docs=docs, queries=queries, labels=labels,
        embedder=embedder, reranker=reranker,
    )

    results_rows: list[dict] = []
    threshold_rows: list[dict] = []
    topk_rows: list[dict] = []
    hybrid_rows: list[dict] = []
    rerank_rows: list[dict] = []
    dedup_rows: list[dict] = []
    budget_rows: list[dict] = []

    def record(rows_list, summary, **meta):
        rows_list.append(policy_row(summary, **meta))

    # 1. Named results: baseline + six variants.
    baseline = experiment.run_policy(experiment.p_baseline_current)
    record(results_rows, baseline, policy="baseline_current", split=args.split,
           ranker="vector", threshold=experiment.threshold,
           notes="current policy: max(content,trigger)>=0.30, no cap")

    baseline_budget = experiment.run_policy(experiment.p_budget(3, 1200))
    record(results_rows, baseline_budget, policy="baseline_budget", split=args.split,
           ranker="vector", threshold=experiment.threshold, max_experiences=3,
           max_chars=1200, notes="baseline ranking + 3 experiences / 1200 chars")

    threshold_050 = experiment.run_policy(experiment.p_threshold(0.50, None, None))
    record(results_rows, threshold_050, policy="threshold_0.50_all", split=args.split,
           ranker="vector", threshold=0.50, notes="higher threshold, no cap")

    topk_3 = experiment.run_policy(experiment.p_topk(3))
    record(results_rows, topk_3, policy="topk_3", split=args.split,
           ranker="vector", threshold=experiment.threshold, max_experiences=3,
           notes="threshold 0.30 + top-3")

    hybrid_rrf = experiment.run_policy(experiment.p_hybrid("rrf"))
    record(results_rows, hybrid_rrf, policy="hybrid_rrf", split=args.split,
           ranker="rrf", threshold=experiment.threshold, max_experiences=3,
           max_chars=1200, notes="vector+bm25 RRF (k=60), vector gate 0.30")

    has_rerank = reranker is not None
    if has_rerank:
        rerank_summary = experiment.run_policy(experiment.p_rerank())
        record(results_rows, rerank_summary, policy="rerank_crossencoder", split=args.split,
               ranker="cross-encoder", threshold=experiment.threshold, max_experiences=3,
               max_chars=1200, notes=f"{CE_MODEL_NAME} on RRF pool=10")
    else:
        rerank_summary = {"queries_evaluated": len(queries)}

    dedup_summary = experiment.run_policy(experiment.p_dedup())
    record(results_rows, dedup_summary, policy="dedup_0.95", split=args.split,
           ranker="dedup", threshold=experiment.threshold, max_experiences=3,
           max_chars=1200, notes="greedy near-duplicate suppression, cosine>=0.95")

    mmr_summary = experiment.run_policy(experiment.p_mmr())
    record(results_rows, mmr_summary, policy="mmr_0.70", split=args.split,
           ranker="mmr", threshold=experiment.threshold, max_experiences=3,
           max_chars=1200, notes="MMR lambda=0.70, k=3")

    # 2. Threshold sweep (uncapped and budgeted).
    for threshold in THRESHOLDS:
        for cap, rows_cap, chars_cap in (("all", None, None), ("3x1200", 3, 1200)):
            summary = experiment.run_policy(
                experiment.p_threshold(threshold, rows_cap, chars_cap)
            )
            record(
                threshold_rows, summary,
                policy=f"threshold_{threshold:.2f}_{cap}", split=args.split,
                ranker="vector", threshold=threshold,
                max_experiences=rows_cap, max_chars=chars_cap,
            )

    # 3. Top-k grid.
    for k in TOP_KS:
        summary = experiment.run_policy(experiment.p_topk(k))
        record(
            topk_rows, summary, policy=f"topk_{k}", split=args.split,
            ranker="vector", threshold=experiment.threshold, max_experiences=k,
        )

    # 4. Hybrid rankers (all under the 3x1200 budget + vector gate).
    for ranker in ("vector", "bm25", "rrf"):
        summary = experiment.run_policy(experiment.p_hybrid(ranker))
        record(
            hybrid_rows, summary, policy=f"hybrid_{ranker}", split=args.split,
            ranker=ranker, threshold=experiment.threshold, max_experiences=3,
            max_chars=1200, notes="vector gate 0.30, RRF k=60 for rrf",
        )

    # 5. Rerank comparison (with per-language precision@5).
    rrf_base = experiment.run_policy(experiment.p_hybrid("rrf"))
    record(
        rerank_rows, rrf_base, policy="rrf_no_rerank", split=args.split,
        ranker="rrf", threshold=experiment.threshold, max_experiences=3,
        max_chars=1200, notes="hybrid RRF baseline",
    )
    if has_rerank:
        record(
            rerank_rows, rerank_summary, policy="rrf_crossencoder", split=args.split,
            ranker="cross-encoder", threshold=experiment.threshold, max_experiences=3,
            max_chars=1200, notes=f"{CE_MODEL_NAME} on top-10 RRF pool",
        )
        # Add per-language precision@5 columns by flattening the dict.
        for row_summary, name in ((rrf_base, "rrf_no_rerank"), (rerank_summary, "rrf_crossencoder")):
            target = next(r for r in rerank_rows if r["policy"] == name)
            for lang, value in row_summary.get("per_lang_precision@5", {}).items():
                target[f"precision@5_{lang}"] = value

    # 6. Dedup / MMR comparison.
    raw = experiment.run_policy(experiment.p_hybrid("rrf"))
    record(dedup_rows, raw, policy="raw_rrf", split=args.split, ranker="rrf",
           threshold=experiment.threshold, max_experiences=3, max_chars=1200,
           notes="no duplicate handling")
    record(dedup_rows, dedup_summary, policy="dedup_0.95", split=args.split,
           ranker="dedup", threshold=experiment.threshold, max_experiences=3,
           max_chars=1200, notes="cosine>=0.95 suppression")
    record(dedup_rows, mmr_summary, policy="mmr_0.70", split=args.split, ranker="mmr",
           threshold=experiment.threshold, max_experiences=3, max_chars=1200,
           notes="MMR lambda=0.70")

    # 7. Budget grid.
    for rows_cap, chars_cap in (
        (1, 1200), (2, 1200), (3, 1200), (5, 1200), (10, 1200),
        (3, 400), (3, 800), (3, 2400), (3, None),
    ):
        summary = experiment.run_policy(experiment.p_budget(rows_cap, chars_cap))
        record(
            budget_rows, summary, policy=f"budget_{rows_cap}x{chars_cap}", split=args.split,
            ranker="vector", threshold=experiment.threshold,
            max_experiences=rows_cap, max_chars=chars_cap,
        )

    # Write artifacts.
    write_csv(out_dir / "results.csv", RESULTS_COLUMNS, results_rows)
    write_csv(out_dir / "threshold-sweep.csv", RESULTS_COLUMNS, threshold_rows)
    write_csv(out_dir / "topk.csv", RESULTS_COLUMNS, topk_rows)
    write_csv(out_dir / "hybrid.csv", RESULTS_COLUMNS, hybrid_rows)
    write_csv(
        out_dir / "rerank.csv",
        RESULTS_COLUMNS + ["precision@5_en", "precision@5_ko"],
        rerank_rows,
    )
    write_csv(out_dir / "dedup.csv", RESULTS_COLUMNS, dedup_rows)
    write_csv(out_dir / "budget.csv", RESULTS_COLUMNS, budget_rows)

    elapsed = time.time() - started
    log_lines.append(f"elapsed_s={elapsed:.1f}")
    log_lines.append("")
    log_lines.append("policy summaries (split=%s):" % args.split)
    for row in results_rows:
        log_lines.append(
            "{policy}: p@1={precision@1} p@5={precision@5} r@5={recall@5} "
            "ndcg@5={ndcg@5} critical_miss={critical_miss_rate} "
            "rows={avg_injected_rows} tokens={avg_tokens} dup={duplicate_rate} "
            "abstain={abstain_accuracy} p95_ms={p95_latency_ms}".format(**row)
        )
    log_lines.append("")
    log_lines.append("rerank per-language precision@5:")
    for row in rerank_rows:
        log_lines.append(
            "  {policy}: en={en} ko={ko}".format(
                policy=row["policy"],
                en=row.get("precision@5_en", ""),
                ko=row.get("precision@5_ko", ""),
            )
        )

    (out_dir / "run.log").write_text("\n".join(log_lines) + "\n", encoding="utf-8")

    provenance = {
        "task": "w04",
        "run_id": "run_inst_bf5a6c9b032e417eab11_1",
        "created_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "python": sys.version.split()[0],
        "embedder": embedder.name,
        "cross_encoder": CE_MODEL_NAME if reranker else None,
        "split": args.split,
        "query_count": len(queries),
        "skipped_redacted": skipped_redacted,
        "inputs_sha256": {
            "corpus": sha256_file(corpus_path),
            "dataset": sha256_file(dataset_path),
            "labels": sha256_file(labels_path),
            "split": sha256_file(split_path),
        },
        "metrics": [
            "precision@1", "precision@3", "precision@5", "recall@5", "ndcg@5",
            "critical_miss_rate", "avg_injected_rows", "avg_tokens",
            "duplicate_rate", "abstain_accuracy", "p95_latency_ms",
        ],
    }
    (out_dir / "provenance.json").write_text(
        json.dumps(provenance, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    if not args.quiet:
        print(f"wrote {out_dir}")
        for row in results_rows:
            print(
                f"{row['policy']:24s} p@5={row['precision@5']} r@5={row['recall@5']} "
                f"ndcg@5={row['ndcg@5']} miss={row['critical_miss_rate']} "
                f"rows={row['avg_injected_rows']} p95={row['p95_latency_ms']}"
            )
        print(f"elapsed_s={elapsed:.1f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
