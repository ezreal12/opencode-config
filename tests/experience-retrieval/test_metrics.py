"""Metric functions: precision@k, recall@k, nDCG@k, critical miss, percentile."""

from __future__ import annotations

import math

import pytest

import evaluate


def test_precision_at_k_counts_grade2_hits_over_k():
    relevant = {"A"}
    selected = ["A", "B", "C", "D"]
    assert evaluate.precision_at_k(selected, relevant, 1) == 1.0
    assert evaluate.precision_at_k(selected, relevant, 3) == pytest.approx(1 / 3)
    assert evaluate.precision_at_k(selected, relevant, 5) == pytest.approx(1 / 5)


def test_recall_at_k_returns_none_without_relevant_items():
    assert evaluate.recall_at_k(["A"], set(), 5) is None
    assert evaluate.recall_at_k(["A", "B"], {"A", "C"}, 5) == pytest.approx(0.5)


def test_ndcg_at_k_perfect_order_is_one():
    grade_map = {"A": 2, "B": 1, "C": 0}
    assert evaluate.ndcg_at_k(["A", "B", "C"], grade_map, 5) == pytest.approx(1.0)


def test_ndcg_at_k_penalizes_reversed_order():
    grade_map = {"A": 2, "B": 1}
    forward = evaluate.ndcg_at_k(["A", "B"], grade_map, 5)
    reversed_order = evaluate.ndcg_at_k(["B", "A"], grade_map, 5)
    assert forward == pytest.approx(1.0)
    assert reversed_order < forward
    # Explicit value: (1 + 3/log2(3)) / (3 + 1).
    # Explicit value: (1 + 3/log2(3)) / (3 + 1/log2(3)).
    expected = (1 + 3 / math.log2(3)) / (3 + 1 / math.log2(3))
    assert reversed_order == pytest.approx(expected)


def test_ndcg_at_k_returns_none_when_no_positive_gain():
    assert evaluate.ndcg_at_k(["A"], {"A": 0}, 5) is None


def test_critical_miss_only_when_target_exists_and_is_absent():
    assert evaluate.is_critical_miss(["B"], {"A"}) is True
    assert evaluate.is_critical_miss(["A", "B"], {"A"}) is False
    assert evaluate.is_critical_miss([], {"A"}) is True
    assert evaluate.is_critical_miss(["A"], set()) is False


def test_percentile_uses_nearest_rank():
    values = [1.0, 2.0, 3.0, 4.0, 5.0]
    assert evaluate.percentile(values, 0.95) == 5.0
    assert evaluate.percentile(values, 0.0) == 1.0
    assert evaluate.percentile([], 0.95) == 0.0
