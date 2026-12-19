"""Offline selection policies for the experience retrieval experiment.

Pure Python and deterministic: no model calls happen here. Callers pass in
already-computed vectors and scores. This module is the single definition of
"what gets injected" so the experiment and the tests share one contract.

Selection pipeline (matches the frozen w01 protocol, section 7):

1. keep active rows only (the corpus build step guarantees this),
2. score = max(content_cosine, trigger_cosine),
3. filter by threshold,
4. rank by score descending, tie-break by experience id ascending,
5. apply the injection budget (default max 3 experiences, max 1200 chars),
6. if nothing passes the threshold, abstain and mark the turn low-confidence
   (missing-turn policy: hybrid = bounded retry, then a clearly labeled
   low-confidence fallback).

The module never reads or writes private text. It only sees the ids, numeric
scores, vectors and already-rendered (public corpus) text.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import math
import re
from typing import Callable, Iterable, Sequence

# Experiment default budget from the task and w01 baseline.
DEFAULT_THRESHOLD = 0.30
DEFAULT_MAX_EXPERIENCES = 3
DEFAULT_MAX_CHARS = 1200

# A deterministic word/piece tokenizer. Used for the average-token metric so the
# number is reproducible without a model tokenizer. Latin + Hangul only, the
# same class of tokens the service's lexical path uses.
_TOKEN_RE = re.compile(r"[0-9a-z\uac00-\ud7a3]+", re.IGNORECASE)


def tokenize(text: str) -> list[str]:
    return _TOKEN_RE.findall((text or "").lower())


def token_count(text: str) -> int:
    return len(tokenize(text))


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    """Cosine similarity. Returns 0.0 for empty or mismatched vectors."""
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    if na <= 0.0 or nb <= 0.0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


@dataclass
class Candidate:
    """One retrieved experience candidate.

    ``vector`` is the content vector used for duplicate detection and MMR.
    ``render_text`` is the public corpus text that would be injected; it is used
    for the character budget and the token metric and is never private.
    """

    experience_id: str
    score: float
    vector: list[float] = field(default_factory=list)
    render_text: str = ""
    detail: dict = field(default_factory=dict)

    @property
    def chars(self) -> int:
        return len(self.render_text)

    @property
    def tokens(self) -> int:
        return token_count(self.render_text)


@dataclass
class SelectionResult:
    selected: list[Candidate]
    abstained: bool
    low_confidence: bool
    reason: str
    injected_chars: int
    injected_tokens: int

    @property
    def injected_rows(self) -> int:
        return len(self.selected)

    @property
    def selected_ids(self) -> list[str]:
        return [c.experience_id for c in self.selected]


def rank_candidates(candidates: Iterable[Candidate]) -> list[Candidate]:
    """Deterministic ordering: score desc, experience id asc."""
    return sorted(candidates, key=lambda c: (-c.score, c.experience_id))


def threshold_filter(
    ranked: Sequence[Candidate], threshold: float = DEFAULT_THRESHOLD
) -> list[Candidate]:
    return [c for c in ranked if c.score >= threshold]


def apply_budget(
    ranked: Sequence[Candidate],
    max_rows: int | None = None,
    max_chars: int | None = None,
    char_fn: Callable[[Candidate], int] | None = None,
) -> tuple[list[Candidate], int]:
    """Greedy budget in rank order.

    - Stop at ``max_rows`` experiences.
    - Stop before a row that would push injected characters over ``max_chars``
      (rank order is preserved; a too-long row ends the injection instead of
      letting a lower-ranked row jump ahead).
    Returns ``(selected, injected_chars)``.
    """
    if char_fn is None:
        char_fn = lambda c: c.chars  # noqa: E731
    selected: list[Candidate] = []
    total_chars = 0
    for candidate in ranked:
        if max_rows is not None and len(selected) >= max_rows:
            break
        size = char_fn(candidate)
        if max_chars is not None and total_chars + size > max_chars:
            break
        selected.append(candidate)
        total_chars += size
    return selected, total_chars


def build_result(
    selected: Sequence[Candidate],
    *,
    threshold: float,
    score_kind: str,
    low_confidence_on_abstain: bool = True,
) -> SelectionResult:
    """Wrap a selected list into a result, labeling abstention explicitly."""
    injected_chars = sum(c.chars for c in selected)
    injected_tokens = sum(c.tokens for c in selected)
    abstained = len(selected) == 0
    if abstained:
        reason = (
            f"no row met {score_kind} threshold {threshold:.2f}; abstain "
            "(low-confidence fallback)"
        )
    else:
        reason = f"injected {len(selected)} row(s) above {score_kind} {threshold:.2f}"
    return SelectionResult(
        selected=list(selected),
        abstained=abstained,
        low_confidence=bool(abstained and low_confidence_on_abstain),
        reason=reason,
        injected_chars=injected_chars,
        injected_tokens=injected_tokens,
    )


def select_threshold(
    ranked: Sequence[Candidate],
    *,
    threshold: float = DEFAULT_THRESHOLD,
    max_rows: int | None = None,
    max_chars: int | None = None,
) -> SelectionResult:
    """Threshold selection with an optional budget cap.

    This is the baseline current policy when ``max_rows`` and ``max_chars`` are
    both ``None`` (uncapped, all rows above threshold).
    """
    kept = threshold_filter(ranked, threshold)
    if max_rows is not None or max_chars is not None:
        kept, _ = apply_budget(kept, max_rows=max_rows, max_chars=max_chars)
    return build_result(kept, threshold=threshold, score_kind="max(content,trigger)")


def select_topk(
    ranked: Sequence[Candidate],
    *,
    k: int,
    threshold: float = DEFAULT_THRESHOLD,
) -> SelectionResult:
    if k < 0:
        raise ValueError("k must be >= 0")
    kept = threshold_filter(ranked, threshold)[:k]
    return build_result(kept, threshold=threshold, score_kind="max(content,trigger)")


def select_budget(
    ranked: Sequence[Candidate],
    *,
    threshold: float = DEFAULT_THRESHOLD,
    max_rows: int = DEFAULT_MAX_EXPERIENCES,
    max_chars: int = DEFAULT_MAX_CHARS,
) -> SelectionResult:
    return select_threshold(
        ranked, threshold=threshold, max_rows=max_rows, max_chars=max_chars
    )


def select_from_ranked(
    ranked: Sequence[Candidate],
    *,
    gate: set[str] | None = None,
    max_rows: int = DEFAULT_MAX_EXPERIENCES,
    max_chars: int = DEFAULT_MAX_CHARS,
    threshold: float = DEFAULT_THRESHOLD,
    score_kind: str = "fused",
) -> SelectionResult:
    """Budget a pre-fused ranked list, optionally restricted to a gate.

    Used by the hybrid and rerank variants. The ``gate`` is the set of ids whose
    baseline vector score passed the threshold, so abstention on control
    queries still works after fusion.
    """
    if gate is not None:
        ranked = [c for c in ranked if c.experience_id in gate]
    selected, _ = apply_budget(ranked, max_rows=max_rows, max_chars=max_chars)
    return build_result(selected, threshold=threshold, score_kind=score_kind)
