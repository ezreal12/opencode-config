"""Fusion (RRF), MMR diversity and near-duplicate suppression."""

from __future__ import annotations

import pytest

import evaluate
import mmr
from selection import Candidate


def cand(exp_id: str, vector=None, score: float = 0.0) -> Candidate:
    return Candidate(experience_id=exp_id, score=score, vector=list(vector or [1.0, 0.0]), render_text=exp_id)


def test_rrf_fusion_combines_two_lists_and_breaks_ties_by_id():
    doc_a = evaluate.Doc("A", "a", "", "", [], [], 0.0)
    doc_b = evaluate.Doc("B", "b", "", "", [], [], 0.0)
    doc_c = evaluate.Doc("C", "c", "", "", [], [], 0.0)
    for doc in (doc_a, doc_b, doc_c):
        doc._vector = [1.0, 0.0]
    doc_map = {"A": doc_a, "B": doc_b, "C": doc_c}

    list_one = [cand("A"), cand("B")]
    list_two = [cand("B"), cand("A")]
    fused = evaluate.rrf_fuse({"one": list_one, "two": list_two}, doc_map, k=60)

    # A and B have identical RRF scores, so id ascending wins.
    assert [c.experience_id for c in fused] == ["A", "B"]
    assert fused[0].score == pytest.approx(fused[1].score)


def test_rrf_fusion_keeps_candidates_from_a_single_list():
    doc_map = {}
    docs = []
    for name in ("A", "B", "C"):
        doc = evaluate.Doc(name, name, "", "", [], [], 0.0)
        doc._vector = [1.0, 0.0]
        doc_map[name] = doc
        docs.append(doc)
    fused = evaluate.rrf_fuse(
        {"one": [cand("A"), cand("B")], "two": [cand("C")]}, doc_map, k=60
    )
    assert {c.experience_id for c in fused} == {"A", "B", "C"}
    # A and C tie at 1/61; id order puts A first, C second, then B at 1/62.
    assert [c.experience_id for c in fused] == ["A", "C", "B"]


def test_mmr_lambda_one_is_pure_relevance():
    query = [1.0, 0.0]
    candidates = [
        cand("A", [1.0, 0.0]),
        cand("B", [0.6, 0.8]),
        cand("C", [0.0, 1.0]),
    ]
    selected = mmr.mmr_select(candidates, query, k=2, lambda_=1.0)
    assert [c.experience_id for c in selected] == ["A", "B"]


def test_mmr_respects_k_and_lambda_bounds():
    query = [1.0, 0.0]
    candidates = [cand("A", [1.0, 0.0]), cand("B", [0.0, 1.0])]
    assert len(mmr.mmr_select(candidates, query, k=1, lambda_=0.5)) == 1
    with pytest.raises(ValueError):
        mmr.mmr_select(candidates, query, k=1, lambda_=1.5)


def test_dedup_drops_near_duplicates_but_keeps_distinct_rows():
    candidates = [
        cand("A", [1.0, 0.0]),
        cand("B", [0.999, 0.001]),
        cand("C", [0.0, 1.0]),
    ]
    kept = mmr.dedup_select(candidates, sim_threshold=0.95)
    assert [c.experience_id for c in kept] == ["A", "C"]


def test_duplicate_count_and_rate():
    selected = [cand("A", [1.0, 0.0]), cand("B", [1.0, 0.0]), cand("C", [0.0, 1.0])]
    assert mmr.duplicate_count(selected, sim_threshold=0.95) == 1
    assert mmr.duplicate_rate(selected, sim_threshold=0.95) == pytest.approx(1 / 3)
    assert mmr.duplicate_rate([], sim_threshold=0.95) == 0.0
