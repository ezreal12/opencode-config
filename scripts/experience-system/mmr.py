"""Diversity helpers: MMR selection and near-duplicate handling.

Both operate on :class:`selection.Candidate` objects. They are deterministic:
ties break on experience id ascending. No model calls.
"""

from __future__ import annotations

from typing import Sequence

from selection import Candidate, cosine

DEFAULT_SIM_THRESHOLD = 0.95
DEFAULT_MMR_LAMBDA = 0.70


def dedup_select(
    candidates: Sequence[Candidate],
    *,
    sim_threshold: float = DEFAULT_SIM_THRESHOLD,
) -> list[Candidate]:
    """Keep the first of any near-duplicate group, preserving rank order.

    A candidate is dropped when its cosine with an already-kept candidate is at
    or above ``sim_threshold``.
    """
    kept: list[Candidate] = []
    for candidate in candidates:
        if all(
            cosine(candidate.vector, other.vector) < sim_threshold
            for other in kept
        ):
            kept.append(candidate)
    return kept


def duplicate_count(
    selected: Sequence[Candidate],
    *,
    sim_threshold: float = DEFAULT_SIM_THRESHOLD,
) -> int:
    """Number of selected rows that repeat an earlier row (near-duplicate)."""
    duplicates = 0
    for index, candidate in enumerate(selected):
        if any(
            cosine(candidate.vector, earlier.vector) >= sim_threshold
            for earlier in selected[:index]
        ):
            duplicates += 1
    return duplicates


def duplicate_rate(
    selected: Sequence[Candidate],
    *,
    sim_threshold: float = DEFAULT_SIM_THRESHOLD,
) -> float:
    """Fraction of selected rows that are a near-duplicate of an earlier row.

    0.0 means every injected row is semantically distinct; 1.0 means every row
    after the first repeats an earlier one.
    """
    if not selected:
        return 0.0
    return duplicate_count(selected, sim_threshold=sim_threshold) / len(selected)


def mmr_select(
    candidates: Sequence[Candidate],
    query_vector: Sequence[float],
    *,
    k: int,
    lambda_: float = DEFAULT_MMR_LAMBDA,
) -> list[Candidate]:
    """Maximal Marginal Relevance selection.

    ``lambda_ = 1.0`` reduces to pure relevance; ``0.0`` to pure diversity.
    Relevance is the cosine between the query vector and the candidate vector,
    so every candidate must carry its vector.
    """
    if k < 0:
        raise ValueError("k must be >= 0")
    if lambda_ < 0.0 or lambda_ > 1.0:
        raise ValueError("lambda_ must be in [0, 1]")

    pool = list(candidates)
    selected: list[Candidate] = []
    while pool and len(selected) < k:
        best: Candidate | None = None
        best_value = float("-inf")
        for candidate in pool:
            relevance = cosine(query_vector, candidate.vector)
            if selected:
                max_sim = max(
                    cosine(candidate.vector, chosen.vector) for chosen in selected
                )
            else:
                max_sim = 0.0
            value = lambda_ * relevance - (1.0 - lambda_) * max_sim
            if value > best_value or (
                value == best_value
                and best is not None
                and candidate.experience_id < best.experience_id
            ):
                best_value = value
                best = candidate
        if best is None:  # pragma: no cover - defensive
            break
        selected.append(best)
        pool = [c for c in pool if c.experience_id != best.experience_id]
    return selected
