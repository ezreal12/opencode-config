"""Local cross-encoder reranking for the retrieval experiment.

Uses the locally cached ``cross-encoder/ms-marco-MiniLM-L-6-v2``. The model is
loaded lazily and only from local files, so the experiment never reaches the
network.

Limitation, documented for the report: MS MARCO cross-encoders are trained on
English passage relevance. Korean query quality is expected to be weaker than
English; the rerank table is reported per-language so that gap is visible
instead of hidden.
"""

from __future__ import annotations

import os
from typing import Callable, Sequence

from selection import Candidate

DEFAULT_MODEL = "cross-encoder/ms-marco-MiniLM-L-6-v2"


def _force_offline() -> None:
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    os.environ.setdefault("HF_DATASETS_OFFLINE", "1")


def model_available(model_name: str = DEFAULT_MODEL) -> bool:
    """True when the model is present in the local Hugging Face cache."""
    try:
        from huggingface_hub import snapshot_download
    except Exception:  # pragma: no cover - hub missing
        return False
    _force_offline()
    try:
        snapshot_download(model_name, local_files_only=True)
        return True
    except Exception:
        return False


class CrossEncoderReranker:
    """Thin wrapper that keeps the library import out of module import time."""

    def __init__(self, model_name: str = DEFAULT_MODEL) -> None:
        _force_offline()
        from sentence_transformers import CrossEncoder

        self.model_name = model_name
        self._model = CrossEncoder(model_name, local_files_only=True)

    def score_pairs(self, pairs: Sequence[tuple[str, str]]) -> list[float]:
        if not pairs:
            return []
        # sentence-transformers returns a numpy array; convert to plain floats.
        raw = self._model.predict(list(pairs))
        return [float(value) for value in raw]

    def rerank(
        self,
        query: str,
        candidates: Sequence[Candidate],
        *,
        text_fn: Callable[[Candidate], str] | None = None,
    ) -> tuple[list[Candidate], list[float]]:
        if text_fn is None:
            text_fn = lambda c: c.render_text  # noqa: E731
        pairs = [(query, text_fn(candidate)) for candidate in candidates]
        scores = self.score_pairs(pairs)
        decorated = list(zip(candidates, scores))
        decorated.sort(key=lambda item: (-item[1], item[0].experience_id))
        ordered = [candidate for candidate, _ in decorated]
        ordered_scores = [score for _, score in decorated]
        return ordered, ordered_scores


def rerank_available(model_name: str = DEFAULT_MODEL) -> bool:
    return model_available(model_name)
