"""Selection policies: threshold, top-k, budget, abstain and tie-breaking."""

from __future__ import annotations

import pytest

import selection
from selection import Candidate


def make(exp_id: str, score: float, chars: int = 10) -> Candidate:
    return Candidate(
        experience_id=exp_id,
        score=score,
        vector=[1.0, 0.0],
        render_text="x" * chars,
    )


def test_default_budget_matches_experiment_contract():
    assert selection.DEFAULT_MAX_EXPERIENCES == 3
    assert selection.DEFAULT_MAX_CHARS == 1200
    assert selection.DEFAULT_THRESHOLD == 0.30


def test_rank_is_score_desc_then_id_asc():
    candidates = [make("L10", 0.5), make("L02", 0.9), make("L01", 0.5)]
    ranked = selection.rank_candidates(candidates)
    assert [c.experience_id for c in ranked] == ["L02", "L01", "L10"]


def test_threshold_filter_is_inclusive_at_boundary():
    ranked = selection.rank_candidates([make("L01", 0.30), make("L02", 0.2999)])
    kept = selection.threshold_filter(ranked, 0.30)
    assert [c.experience_id for c in kept] == ["L01"]


def test_select_threshold_abstains_with_low_confidence():
    ranked = selection.rank_candidates([make("L01", 0.10)])
    result = selection.select_threshold(ranked, threshold=0.30)
    assert result.selected == []
    assert result.abstained is True
    assert result.low_confidence is True
    assert "low-confidence" in result.reason


def test_apply_budget_rows_cap():
    ranked = [make(f"L{i:02d}", 1.0 - i / 100) for i in range(1, 6)]
    selected, chars = selection.apply_budget(ranked, max_rows=3, max_chars=None)
    assert [c.experience_id for c in selected] == ["L01", "L02", "L03"]
    assert chars == 30


def test_apply_budget_char_cap_stops_in_rank_order():
    ranked = [make("L01", 0.9, chars=500), make("L02", 0.8, chars=500), make("L03", 0.7, chars=100)]
    selected, chars = selection.apply_budget(ranked, max_rows=10, max_chars=1200)
    # 500 + 500 + 100 = 1100 fits; a fourth would not. Only three exist here.
    assert [c.experience_id for c in selected] == ["L01", "L02", "L03"]
    assert chars == 1100

    tight, tight_chars = selection.apply_budget(ranked, max_rows=10, max_chars=600)
    assert [c.experience_id for c in tight] == ["L01"]
    assert tight_chars == 500


def test_select_topk_caps_after_threshold():
    ranked = selection.rank_candidates(
        [make("L01", 0.9), make("L02", 0.8), make("L03", 0.1)]
    )
    result = selection.select_topk(ranked, k=2, threshold=0.30)
    assert result.selected_ids == ["L01", "L02"]


def test_select_from_ranked_respects_gate_and_budget():
    ranked = selection.rank_candidates(
        [make("L01", 0.9), make("L02", 0.8), make("L03", 0.7)]
    )
    result = selection.select_from_ranked(
        ranked, gate={"L02", "L03"}, max_rows=3, max_chars=1200
    )
    assert result.selected_ids == ["L02", "L03"]

    empty_gate = selection.select_from_ranked(ranked, gate=set(), max_rows=3)
    assert empty_gate.abstained is True
    assert empty_gate.low_confidence is True


def test_select_from_ranked_char_budget_keeps_rank_order():
    ranked = [make("L01", 0.9, chars=700), make("L02", 0.8, chars=700)]
    result = selection.select_from_ranked(ranked, max_rows=3, max_chars=1200)
    assert result.selected_ids == ["L01"]
    assert result.injected_chars == 700


def test_token_count_matches_word_piece_regex():
    assert selection.token_count("hash embedder pass") == 3
    assert selection.token_count("") == 0
    assert selection.token_count("BGE-M3 1024 latency") == 4
