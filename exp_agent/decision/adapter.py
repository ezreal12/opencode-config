"""LLM-free decision adapter for experience selection.

Contract (ADR-2026-12-02 Q6, updated by supervisor requirement #195):

* ``score``   - calibrated relevance probability per candidate, in [0, 1]
* ``choice``  - every candidate whose score clears the threshold (no k cap by
  default; ``k`` is only kept for explicit, non-core callers)
* ``abstain`` - report "no judgement" when no candidate clears the threshold
* ``decide``  - the three above plus the full-context render used for injection

Core model
----------
The core path is :class:`SemanticRouterDecisionAdapter`. It loads a real
``sentence-transformers`` model through the installed
``semantic-router`` package (``HuggingFaceEncoder`` + ``IndexedRouter``) and
maps raw cosine scores to probabilities with a monotonic calibrator
(``semantic_router.calibration.Calibrator`` Platt fit when calibration data is
supplied, a fixed logistic prior otherwise). It never calls a language model:
:data:`LLM_CALLS` stays 0.

Selection policy (supervisor #195)
----------------------------------
The adapter must select **every** related candidate (>= 1), with no top-1 /
top-8 / k cap and no character truncation of a selected experience. If the
rendered context exceeds the declared budget the adapter raises
:class:`DecisionContextExceeded` (fail-closed) instead of dropping items. An
oversized single input raises :class:`DecisionInputTooLarge`; it is never
silently truncated.

The legacy :class:`LexicalDecisionAdapter` (word Jaccard + character n-gram
cosine) is kept for callers that explicitly ask for it. It is **not** the
default path and is not evidence for the core-model condition.
"""

from __future__ import annotations

import math
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, Sequence

# Number of language-model calls made on the selection path. Must stay 0.
LLM_CALLS: int = 0

# Calibrated probability threshold for the real model adapter.
DEFAULT_THRESHOLD: float = 0.5

# The legacy lexical adapter's threshold. Kept separate so its behaviour does
# not change when the core adapter's calibrated threshold moves.
LEXICAL_DEFAULT_THRESHOLD: float = 0.15

# The real decision model used on the core path. Multilingual (Korean + English)
# and small enough for the CPU latency budget.
DECISION_MODEL_ID: str = (
    "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
)
DEFAULT_MAX_INPUT_CHARS: int = 100_000
DEFAULT_MAX_CONTEXT_CHARS: int = 1_000_000

# Fixed logistic prior used when no calibration data is supplied. The midpoint
# is cosine 0.25, which is a conservative "more likely related than not" point
# for a normalised sentence encoder.
_DEFAULT_CALIBRATION_A: float = 6.0
_DEFAULT_CALIBRATION_B: float = -1.5

_WORD_RE = re.compile(r"[0-9a-z\uac00-\ud7a3]+", re.IGNORECASE)
_NON_WORD_RE = re.compile(r"[^0-9a-z\uac00-\ud7a3]+", re.IGNORECASE)

# Weight split between word overlap and character n-gram overlap (legacy path).
_WORD_WEIGHT: float = 0.75
_NGRAM_WEIGHT: float = 0.25


class DecisionError(RuntimeError):
    """Base error for decision operations."""


class DecisionModelUnavailable(DecisionError):
    """The real decision model could not be imported or loaded."""


class DecisionInputTooLarge(DecisionError):
    """A single input is larger than the declared cap (fail-closed)."""


class DecisionContextExceeded(DecisionError):
    """The rendered selection exceeds the context budget (fail-closed)."""


# --------------------------------------------------------------------------- #
# Legacy lexical helpers (explicit opt-in only)
# --------------------------------------------------------------------------- #
def _words(text: str) -> set[str]:
    return set(_WORD_RE.findall((text or "").lower()))


def _ngrams(text: str, lo: int = 2, hi: int = 4) -> set[str]:
    cleaned = _NON_WORD_RE.sub("", (text or "").lower())
    grams: set[str] = set()
    for size in range(lo, hi + 1):
        for start in range(len(cleaned) - size + 1):
            grams.add(cleaned[start : start + size])
    return grams


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    union = len(a | b)
    return len(a & b) / union if union else 0.0


def _cosine(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    shared = len(a & b)
    if shared == 0:
        return 0.0
    return shared / math.sqrt(len(a) * len(b))


def _candidate_text(candidate: Any) -> str:
    if isinstance(candidate, str):
        return candidate
    if isinstance(candidate, dict):
        value = candidate.get("text", "")
        return value if isinstance(value, str) else str(value)
    return "" if candidate is None else str(candidate)


def _candidate_id(candidate: Any, index: int) -> str:
    if isinstance(candidate, dict) and "id" in candidate:
        return str(candidate["id"])
    return str(index)


def _llm_disabled(*_args: Any, **_kwargs: Any) -> None:
    """Explicit tripwire. No adapter on the selection path reaches this."""
    global LLM_CALLS
    LLM_CALLS += 1
    raise RuntimeError("language-model calls are disabled on the selection path")


class _FixedLogistic:
    """Deterministic monotonic score -> probability map (no fitted data)."""

    def __init__(self, a: float = _DEFAULT_CALIBRATION_A, b: float = _DEFAULT_CALIBRATION_B) -> None:
        self.a = float(a)
        self.b = float(b)

    def __call__(self, scores: Any) -> Any:
        import numpy as np  # local import keeps module import light

        values = np.asarray(scores, dtype=float)
        return 1.0 / (1.0 + np.exp(-(self.a * values + self.b)))


@dataclass
class Decision:
    """Structured result from ``decide``."""

    selected_indices: list[int] = field(default_factory=list)
    selected_ids: list[str] = field(default_factory=list)
    scores: list[float] = field(default_factory=list)
    abstained: bool = True
    threshold: float = DEFAULT_THRESHOLD
    raw_scores: list[float] = field(default_factory=list)
    model: str = "unloaded"
    calibrated: bool = False
    selection_cap: int | None = None
    context_chars: int = 0
    prompt_tokens_est: int = 0
    fail_closed: bool = False


class DecisionAdapter:
    """Interface for a replaceable decision adapter."""

    name: str = "base"
    threshold: float = DEFAULT_THRESHOLD
    model_id: str = ""

    def score(self, query: str, candidates: Sequence[Any]) -> list[float]:
        raise NotImplementedError

    def choice(
        self, query: str, candidates: Sequence[Any], *, k: int | None = None, threshold: float | None = None
    ) -> list[int]:
        raise NotImplementedError

    def abstain(
        self, query: str, candidates: Sequence[Any], *, threshold: float | None = None
    ) -> bool:
        raise NotImplementedError

    def decide(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        k: int | None = None,
        threshold: float | None = None,
    ) -> Decision:
        raise NotImplementedError


class LexicalDecisionAdapter(DecisionAdapter):
    """Offline lexical scorer with no model and no network use.

    Kept for explicit legacy callers. It is not the core path.
    """

    name = "lexical-tfidf-v1"
    model_id = "lexical"

    def __init__(self, *, threshold: float = LEXICAL_DEFAULT_THRESHOLD) -> None:
        if not math.isfinite(threshold):
            raise ValueError("threshold must be finite")
        self.threshold = float(threshold)

    def score(self, query: str, candidates: Sequence[Any]) -> list[float]:
        query_words = _words(query)
        query_grams = _ngrams(query)
        scores: list[float] = []
        for candidate in candidates:
            text = _candidate_text(candidate)
            if not text.strip():
                scores.append(0.0)
                continue
            word_part = _jaccard(query_words, _words(text))
            gram_part = _cosine(query_grams, _ngrams(text))
            scores.append(round(_WORD_WEIGHT * word_part + _NGRAM_WEIGHT * gram_part, 12))
        return scores

    def choice(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        k: int | None = None,
        threshold: float | None = None,
    ) -> list[int]:
        if k is not None and k < 1:
            return []
        limit = self.threshold if threshold is None else float(threshold)
        scores = self.score(query, candidates)
        ranked = sorted(
            ((index, value) for index, value in enumerate(scores) if value >= limit),
            key=lambda item: (-item[1], item[0]),
        )
        if k is not None:
            ranked = ranked[:k]
        return [index for index, _ in ranked]

    def abstain(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        threshold: float | None = None,
    ) -> bool:
        return not self.choice(query, candidates, k=None, threshold=threshold)

    def decide(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        k: int | None = None,
        threshold: float | None = None,
    ) -> Decision:
        limit = self.threshold if threshold is None else float(threshold)
        scores = self.score(query, candidates)
        chosen = self.choice(query, candidates, k=k, threshold=limit)
        selected_ids = [_candidate_id(candidates[index], index) for index in chosen]
        context_chars = sum(len(_candidate_text(candidates[index])) for index in chosen)
        return Decision(
            selected_indices=chosen,
            selected_ids=selected_ids,
            scores=scores,
            abstained=not chosen,
            threshold=limit,
            raw_scores=scores,
            model=self.name,
            calibrated=False,
            selection_cap=k,
            context_chars=context_chars + len(query),
            prompt_tokens_est=(context_chars + len(query) + 3) // 4,
        )


class SemanticRouterDecisionAdapter(DecisionAdapter):
    """Real, LLM-free decision model built on ``semantic-router``.

    Scoring path: ``HuggingFaceEncoder`` embeds the query and every candidate;
    ``IndexedRouter`` (one route per candidate, ``limit=None``) returns a score
    for every route that clears the threshold. The raw cosine score is mapped
    to a probability by a monotonic calibrator. No language model is called.
    """

    name = "semantic-router-indexed-v1"

    def __init__(
        self,
        *,
        model_id: str | None = None,
        threshold: float = DEFAULT_THRESHOLD,
        device: str = "cpu",
        batch_size: int = 32,
        max_tokens: int = 64,
        max_input_chars: int | None = DEFAULT_MAX_INPUT_CHARS,
        max_context_chars: int | None = DEFAULT_MAX_CONTEXT_CHARS,
        calibrator: Any | None = None,
        calibrator_source: str = "fixed-logistic-prior",
        encoder: Any | None = None,
        scoring_mode: str = "encoder",
    ) -> None:
        if not math.isfinite(threshold):
            raise ValueError("threshold must be finite")
        self.threshold = float(threshold)
        self.model_id = str(model_id or os.environ.get("EXP_AGENT_DECISION_MODEL") or DECISION_MODEL_ID)
        self.device = device
        self.batch_size = int(batch_size)
        self.max_tokens = int(max_tokens)
        self.max_input_chars = None if max_input_chars is None else int(max_input_chars)
        self.max_context_chars = None if max_context_chars is None else int(max_context_chars)
        self._encoder = encoder
        self._calibrator = calibrator
        self.calibrator_source = calibrator_source
        self.scoring_mode = str(scoring_mode)
        self._fixed = _FixedLogistic()
        self.load_seconds: float | None = None
        self.load_error: str | None = None
        self._lock_import_error: str | None = None

    # -- loading -------------------------------------------------------
    @property
    def is_loaded(self) -> bool:
        return self._encoder is not None

    def ensure_loaded(self) -> None:
        """Load the real encoder once. Raises ``DecisionModelUnavailable``."""
        if self._encoder is not None:
            return
        # Force the local cache: never hit the network on the selection path.
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        started = time.perf_counter()
        try:
            from semantic_router.encoders import HuggingFaceEncoder

            self._encoder = HuggingFaceEncoder(
                name=self.model_id,
                device=self.device,
                tokenizer_kwargs={"local_files_only": True},
                model_kwargs={"local_files_only": True},
            )
            # Scoring-time token cap only: the selected experience is still
            # rendered in full; the encoder input is capped at max_tokens.
            try:
                self._encoder._tokenizer.model_max_length = self.max_tokens
            except Exception:  # noqa: BLE001 - best effort
                pass
            # Prove the encoder is a real model, not a hash / lexical fixture.
            cls_name = type(self._encoder).__name__
            if "Hash" in cls_name or "Lexical" in cls_name or "Tfidf" in cls_name:
                raise DecisionModelUnavailable(
                    f"refusing non-model encoder {cls_name}"
                )
            if str(self.model_id).lower() in {"hash-fixture", "lexical", ""}:
                raise DecisionModelUnavailable(
                    f"refusing non-model id {self.model_id!r}"
                )
        except DecisionModelUnavailable:
            raise
        except Exception as exc:  # noqa: BLE001 - surface the real reason
            self.load_error = f"{type(exc).__name__}: {exc}"
            raise DecisionModelUnavailable(
                f"failed to load decision model {self.model_id!r}: {self.load_error}"
            ) from exc
        self.load_seconds = round(time.perf_counter() - started, 3)
        self.load_error = None

    # -- calibration ---------------------------------------------------
    @property
    def calibrated(self) -> bool:
        return self._calibrator is not None

    def fit_calibration(
        self, raw_scores: Sequence[float], labels: Sequence[int], *, method: str = "platt"
    ) -> dict[str, Any]:
        """Fit a monotonic raw-score -> probability map on labelled pairs."""
        import numpy as np
        from semantic_router.calibration import Calibrator, ece

        scores = np.asarray(list(raw_scores), dtype=float)
        truth = np.asarray(list(labels), dtype=float)
        self._calibrator = Calibrator.fit(scores, truth, method)  # type: ignore[arg-type]
        self.calibrator_source = f"{method}-fit(n={len(scores)})"
        probs = np.asarray(self._calibrator(scores), dtype=float)
        return {
            "method": method,
            "n": int(len(scores)),
            "ece": float(ece(probs, truth)),
            "calibrator": self._calibrator.to_dict(),
        }

    def _probabilities(self, raw: Sequence[float]) -> list[float]:
        if not raw:
            return []
        if self._calibrator is None:
            mapped = self._fixed(list(raw))
        else:
            mapped = self._calibrator(list(raw))
        return [float(min(1.0, max(0.0, value))) for value in mapped]

    # -- input guards --------------------------------------------------
    def _check_input(self, query: str, texts: Sequence[str]) -> None:
        if self.max_input_chars is None:
            return
        if len(query) > self.max_input_chars:
            raise DecisionInputTooLarge(
                f"query is {len(query)} chars > max_input_chars {self.max_input_chars}; "
                "refusing to truncate (fail-closed)"
            )
        for position, text in enumerate(texts):
            if len(text) > self.max_input_chars:
                raise DecisionInputTooLarge(
                    f"candidate {position} is {len(text)} chars > max_input_chars "
                    f"{self.max_input_chars}; refusing to truncate (fail-closed)"
                )

    def _valid(self, candidates: Sequence[Any]) -> list[tuple[int, str, str]]:
        out: list[tuple[int, str, str]] = []
        for index, candidate in enumerate(candidates):
            text = _candidate_text(candidate)
            if text.strip():
                out.append((index, _candidate_id(candidate, index), text))
        return out

    # -- scoring -------------------------------------------------------
    def _indexed_raw(self, query: str, candidates: Sequence[Any]) -> list[float]:
        """Return the uncalibrated cosine score for every candidate."""
        self.ensure_loaded()
        texts = [_candidate_text(candidate) for candidate in candidates]
        self._check_input(query, texts)
        valid = self._valid(candidates)
        scores = [0.0] * len(candidates)
        if not valid:
            return scores
        try:
            from semantic_router import IndexedRouter, Route
        except Exception as exc:  # noqa: BLE001 - real import failure
            raise DecisionModelUnavailable(
                f"semantic-router is not importable: {type(exc).__name__}: {exc}"
            ) from exc
        routes = [
            Route(name=cid, utterances=[text])
            for _index, cid, text in valid
        ]
        router = IndexedRouter(
            encoder=self._encoder,
            routes=routes,
            top_k=len(routes),
            aggregation="max",
            confidence_threshold=None,
            calibrator=None,
        )
        # limit=None returns every route; threshold=-1 keeps even weak routes so
        # ``score`` can report the full vector. ``_choose`` never reorders by
        # calibration, and no k cap is applied.
        choices = router(query, limit=None, threshold=-1.0)
        if isinstance(choices, list):
            by_name = {choice.name: float(choice.confidence) for choice in choices if choice.name is not None}
        else:  # pragma: no cover - limit=None always returns a list
            by_name = {}
        for index, cid, _text in valid:
            scores[index] = by_name.get(cid, 0.0)
        return scores

    def _encoder_raw(self, query: str, candidates: Sequence[Any]) -> list[float]:
        """One encoder forward pass over query + all candidates (no index)."""
        self.ensure_loaded()
        texts = [_candidate_text(candidate) for candidate in candidates]
        self._check_input(query, texts)
        valid = self._valid(candidates)
        scores = [0.0] * len(candidates)
        if not valid:
            return scores
        import numpy as np

        payload = [query] + [text for _index, _cid, text in valid]
        vectors = self._encoder(payload, batch_size=self.batch_size)
        query_vector = np.asarray(vectors[0], dtype=float)
        query_norm = float(np.linalg.norm(query_vector)) or 1.0
        for (index, _cid, _text), vector in zip(valid, vectors[1:]):
            candidate_vector = np.asarray(vector, dtype=float)
            candidate_norm = float(np.linalg.norm(candidate_vector)) or 1.0
            scores[index] = float(
                np.dot(query_vector, candidate_vector) / (query_norm * candidate_norm)
            )
        return scores

    def raw_score(self, query: str, candidates: Sequence[Any]) -> list[float]:
        """Return the uncalibrated cosine score for every candidate.

        ``scoring_mode="encoder"`` (default) uses one encoder pass over the
        query plus every candidate; ``scoring_mode="index"`` uses the
        semantic-router ``IndexedRouter``. Both use the same real encoder and
        return the same cosine ranking.
        """
        if self.scoring_mode == "index":
            return self._indexed_raw(query, candidates)
        return self._encoder_raw(query, candidates)

    def indexed_raw_score(self, query: str, candidates: Sequence[Any]) -> list[float]:
        """Explicit ``IndexedRouter`` path (used for parity evidence)."""
        return self._indexed_raw(query, candidates)


    def score(self, query: str, candidates: Sequence[Any]) -> list[float]:
        raw = self.raw_score(query, candidates)
        return self._probabilities(raw)

    def score_batch(
        self, queries: Sequence[str], candidate_lists: Sequence[Sequence[Any]]
    ) -> list[list[float]]:
        if len(queries) != len(candidate_lists):
            raise ValueError("queries and candidate_lists must have the same length")
        return [self.score(query, candidates) for query, candidates in zip(queries, candidate_lists)]

    # -- selection -----------------------------------------------------
    def choice(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        k: int | None = None,
        threshold: float | None = None,
    ) -> list[int]:
        if k is not None and k < 1:
            return []
        limit = self.threshold if threshold is None else float(threshold)
        scores = self.score(query, candidates)
        ranked = sorted(
            ((index, value) for index, value in enumerate(scores) if value >= limit),
            key=lambda item: (-item[1], item[0]),
        )
        if k is not None:
            ranked = ranked[:k]
        return [index for index, _ in ranked]

    def abstain(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        threshold: float | None = None,
    ) -> bool:
        return not self.choice(query, candidates, k=None, threshold=threshold)

    def decide(
        self,
        query: str,
        candidates: Sequence[Any],
        *,
        k: int | None = None,
        threshold: float | None = None,
    ) -> Decision:
        limit = self.threshold if threshold is None else float(threshold)
        raw = self.raw_score(query, candidates)
        scores = self._probabilities(raw)
        chosen = sorted(
            (index for index, value in enumerate(scores) if value >= limit),
            key=lambda index: (-scores[index], index),
        )
        if k is not None:
            chosen = chosen[:k]
        selected_ids = [_candidate_id(candidates[index], index) for index in chosen]
        context_chars = len(query) + sum(
            len(_candidate_text(candidates[index])) for index in chosen
        )
        return Decision(
            selected_indices=chosen,
            selected_ids=selected_ids,
            scores=scores,
            abstained=not chosen,
            threshold=limit,
            raw_scores=raw,
            model=self.model_id,
            calibrated=self.calibrated,
            selection_cap=k,
            context_chars=context_chars,
            prompt_tokens_est=(context_chars + 3) // 4,
        )

    def decide_batch(
        self,
        queries: Sequence[str],
        candidate_lists: Sequence[Sequence[Any]],
        *,
        k: int | None = None,
        threshold: float | None = None,
    ) -> list[Decision]:
        if len(queries) != len(candidate_lists):
            raise ValueError("queries and candidate_lists must have the same length")
        return [
            self.decide(query, candidates, k=k, threshold=threshold)
            for query, candidates in zip(queries, candidate_lists)
        ]

    # -- full-context render (no truncation) ---------------------------
    def render_context(
        self,
        query: str,
        candidates: Sequence[Any],
        decision: Decision | None = None,
    ) -> dict[str, Any]:
        """Return every selected experience in full, or raise fail-closed.

        No character truncation and no item dropping: if the total exceeds
        ``max_context_chars`` the call raises :class:`DecisionContextExceeded`.
        """
        if decision is None:
            decision = self.decide(query, candidates)
        texts = [_candidate_text(candidates[index]) for index in decision.selected_indices]
        context_chars = len(query) + sum(len(text) for text in texts)
        tokens_est = (context_chars + 3) // 4
        if self.max_context_chars is not None and context_chars > self.max_context_chars:
            raise DecisionContextExceeded(
                f"selected context is {context_chars} chars > max_context_chars "
                f"{self.max_context_chars}; fail-closed, nothing was dropped or truncated"
            )
        return {
            "query": query,
            "selected_count": len(texts),
            "texts": texts,
            "context_chars": context_chars,
            "prompt_tokens_est": tokens_est,
            "truncated": False,
            "selection_cap": decision.selection_cap,
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "adapter": self.name,
            "model": self.model_id,
            "loaded": self.is_loaded,
            "load_seconds": self.load_seconds,
            "load_error": self.load_error,
            "threshold": self.threshold,
            "calibrated": self.calibrated,
            "calibrator_source": self.calibrator_source,
            "scoring_mode": self.scoring_mode,
            "scoring_max_tokens": self.max_tokens,
            "max_input_chars": self.max_input_chars,
            "max_context_chars": self.max_context_chars,
            "selection_cap": None,
            "llm_calls": int(LLM_CALLS),
        }


def build_default_adapter() -> SemanticRouterDecisionAdapter:
    """Construct the core adapter without loading the model yet."""
    return SemanticRouterDecisionAdapter()


_DEFAULT_ADAPTER = build_default_adapter()


def score(query: str, candidates: Sequence[Any]) -> list[float]:
    """Score each candidate with the default real-model adapter."""
    return _DEFAULT_ADAPTER.score(query, candidates)


def choice(
    query: str,
    candidates: Sequence[Any],
    *,
    k: int | None = None,
    threshold: float | None = None,
) -> list[int]:
    """Return every candidate index that clears the threshold (no k cap by default)."""
    return _DEFAULT_ADAPTER.choice(query, candidates, k=k, threshold=threshold)


def abstain(
    query: str,
    candidates: Sequence[Any],
    *,
    threshold: float | None = None,
) -> bool:
    """Return True when no candidate clears the threshold."""
    return _DEFAULT_ADAPTER.abstain(query, candidates, threshold=threshold)


def decide(
    query: str,
    candidates: Sequence[Any],
    *,
    k: int | None = None,
    threshold: float | None = None,
) -> Decision:
    """Full decision with every selected candidate (no cap unless k is given)."""
    return _DEFAULT_ADAPTER.decide(query, candidates, k=k, threshold=threshold)


def llm_calls() -> int:
    """Return the number of language-model calls made on the selection path."""
    return int(LLM_CALLS)


def reset_llm_calls() -> None:
    """Reset the call counter. Used by checks; never affects selection output."""
    global LLM_CALLS
    LLM_CALLS = 0


def default_adapter() -> SemanticRouterDecisionAdapter:
    return _DEFAULT_ADAPTER


__all__ = [
    "DECISION_MODEL_ID",
    "DEFAULT_MAX_CONTEXT_CHARS",
    "DEFAULT_MAX_INPUT_CHARS",
    "DEFAULT_THRESHOLD",
    "LEXICAL_DEFAULT_THRESHOLD",
    "LLM_CALLS",
    "Decision",
    "DecisionAdapter",
    "DecisionContextExceeded",
    "DecisionError",
    "DecisionInputTooLarge",
    "DecisionModelUnavailable",
    "LexicalDecisionAdapter",
    "SemanticRouterDecisionAdapter",
    "abstain",
    "build_default_adapter",
    "choice",
    "decide",
    "default_adapter",
    "llm_calls",
    "reset_llm_calls",
    "score",
]
