"""Embedding adapters for the experience retrieval funnel.

Wave-2 revision of design decision D2 (2026-12-02-model-selection-adr.md):

* **service**   ``intfloat/multilingual-e5-small`` -> 384 dims. Round-1 C4
  showed ``BAAI/bge-m3`` (1024) blew the 300 ms end-to-end budget, so the
  serving model is now e5-small.
* **secondary** ``BAAI/bge-m3`` -> 1024 dims. It stays loaded and recorded so
  the C3 quality evidence is preserved.
* **fixture**   a deterministic hash embedder -> ``schema.EMBEDDING_DIM``.

``MODEL_ORDER`` and ``EMBEDDER_ROLES`` keep the historical contract
(primary=bge-m3, fallback=e5, fixture=hash) that the wave-1 checkers assert.
The serving path uses :func:`resolve_service_embedder`, which prefers e5 for
serving while probing and keeping bge-m3 resident. A caller that needs real
quality must treat ``EmbedderSelection.used_hash`` as a failure, never a pass.
"""

from __future__ import annotations

import hashlib
import math
import re
from dataclasses import dataclass, field
from typing import Sequence

from exp_agent.db import schema

PRIMARY_MODEL = "BAAI/bge-m3"
FALLBACK_MODEL = "intfloat/multilingual-e5-small"
HASH_MODEL = "hash-fixture"

# Wave-2 serving contract: e5-small serves, bge-m3 stays loaded as secondary.
SERVICE_MODEL = FALLBACK_MODEL
SECONDARY_MODEL = PRIMARY_MODEL

# Model id -> true output width. Mirrors ``schema.MODEL_EMBEDDING_DIMS``.
MODEL_DIMS: dict[str, int] = {
    PRIMARY_MODEL: 1024,
    FALLBACK_MODEL: 384,
    HASH_MODEL: schema.EMBEDDING_DIM,
}

# Order is part of the wave-1 contract. The checker asserts it.
MODEL_ORDER: tuple[str, ...] = (PRIMARY_MODEL, FALLBACK_MODEL, HASH_MODEL)

# role -> model id, also asserted by the wave-1 checker.
EMBEDDER_ROLES: tuple[tuple[str, str], ...] = (
    ("primary", PRIMARY_MODEL),
    ("fallback", FALLBACK_MODEL),
    ("fixture", HASH_MODEL),
)

_TOKEN_RE = re.compile(r"[0-9a-z\uac00-\ud7a3]+", re.IGNORECASE)


def tokenize(text: str) -> list[str]:
    """Lowercase and split on word characters (Latin + Hangul)."""
    return _TOKEN_RE.findall((text or "").lower())


class EmbeddingUnavailable(RuntimeError):
    """Raised when a model adapter cannot be imported or loaded."""


class Embedder:
    """Minimal embedder contract shared by models and the hash fixture."""

    name: str = "base"
    dim: int | None = None

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        raise NotImplementedError


class HashEmbedder(Embedder):
    """Deterministic signed feature-hashing embedder (no model, no network).

    Shared tokens move two texts together under cosine similarity, which is
    enough for a reproducible retrieval fixture. It is not a substitute for a
    trained multilingual encoder and the module never presents it as one.
    """

    name = HASH_MODEL

    def __init__(self, dim: int = schema.EMBEDDING_DIM) -> None:
        if dim < 1:
            raise ValueError("dim must be >= 1")
        self.dim = int(dim)

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        return [self._one(text) for text in texts]

    def _one(self, text: str) -> list[float]:
        vector = [0.0] * self.dim
        tokens = tokenize(text)
        if not tokens:
            vector[0] = 1.0
            return vector
        for token in tokens:
            digest = hashlib.blake2b(token.encode("utf-8"), digest_size=8).digest()
            index = int.from_bytes(digest[:4], "little") % self.dim
            sign = 1.0 if digest[4] & 1 else -1.0
            vector[index] += sign
        norm = math.sqrt(sum(value * value for value in vector))
        if norm == 0.0:
            vector[0] = 1.0
            return vector
        return [value / norm for value in vector]


class SentenceTransformerEmbedder(Embedder):
    """Lazy adapter over a ``sentence_transformers`` model id."""

    def __init__(self, model_id: str, name: str | None = None) -> None:
        self.model_id = model_id
        self.name = name or model_id
        self.dim = None
        self._model = None

    def _load(self):
        if self._model is not None:
            return self._model
        try:
            from sentence_transformers import SentenceTransformer
        except ImportError as exc:  # pragma: no cover - depends on host
            raise EmbeddingUnavailable(
                f"sentence_transformers is not importable for {self.model_id}"
            ) from exc
        try:
            self._model = SentenceTransformer(self.model_id)
            width = None
            try:
                getter = getattr(
                    self._model, "get_embedding_dimension", None
                ) or getattr(
                    self._model, "get_sentence_embedding_dimension", None
                )
                if getter is not None:
                    width = getter()
            except Exception:  # noqa: BLE001 - older models may not expose it
                width = None
            if width:
                self.dim = int(width)
        except Exception as exc:  # pragma: no cover - depends on host / network
            raise EmbeddingUnavailable(
                f"failed to load {self.model_id}: {type(exc).__name__}: {exc}"
            ) from exc
        return self._model

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        model = self._load()
        raw = model.encode(list(texts))
        out: list[list[float]] = []
        for row in raw:
            values = [float(value) for value in row]
            norm = math.sqrt(sum(value * value for value in values))
            if norm == 0.0:
                norm = 1.0
            out.append([value / norm for value in values])
        if self.dim is None and out:
            self.dim = len(out[0])
        return out


def candidates(*, allow_models: bool = True) -> list[Embedder]:
    """Ordered adapters for the wave-1 contract: bge-m3, e5, hash."""
    ordered: list[Embedder] = []
    if allow_models:
        ordered.append(SentenceTransformerEmbedder(PRIMARY_MODEL, "bge-m3"))
        ordered.append(
            SentenceTransformerEmbedder(FALLBACK_MODEL, "multilingual-e5-small")
        )
    ordered.append(HashEmbedder())
    return ordered


def service_candidates(*, allow_models: bool = True) -> list[Embedder]:
    """Ordered adapters for serving: e5-small first, bge-m3 second, hash last."""
    ordered: list[Embedder] = []
    if allow_models:
        ordered.append(
            SentenceTransformerEmbedder(SERVICE_MODEL, "multilingual-e5-small")
        )
        ordered.append(SentenceTransformerEmbedder(SECONDARY_MODEL, "bge-m3"))
    ordered.append(HashEmbedder())
    return ordered


@dataclass
class EmbedderSelection:
    embedder: Embedder
    source: str
    attempts: list[dict] = field(default_factory=list)
    model_id: str = ""
    dim: int | None = None
    used_hash: bool = False
    hash_fallbacks: int = 0
    secondary: "EmbedderSelection | None" = None
    models: list[dict] = field(default_factory=list)

    @property
    def hash_usage_count(self) -> int:
        """1 when the selected embedder is the hash fixture, else 0."""
        return 1 if self.used_hash else 0

    @property
    def is_real_model(self) -> bool:
        return not self.used_hash

    @property
    def service_model_id(self) -> str:
        return self.model_id

    @property
    def secondary_model_id(self) -> str | None:
        return self.secondary.model_id if self.secondary is not None else None

    @property
    def secondary_loaded(self) -> bool:
        return bool(
            self.secondary is not None and not self.secondary.used_hash
        )

    @property
    def bge_m3_loaded(self) -> bool:
        """True when bge-m3 is resident (as service or as secondary)."""
        if self.model_id == SECONDARY_MODEL and not self.used_hash:
            return True
        return bool(
            self.secondary is not None
            and self.secondary.model_id == SECONDARY_MODEL
            and not self.secondary.used_hash
        )

    @property
    def loaded_models(self) -> dict[str, bool]:
        return {str(record.get("model")): bool(record.get("loaded")) for record in self.models}


def _record_attempt(attempts: list[dict], candidate: Embedder, exc: Exception) -> None:
    attempts.append(
        {
            "model": getattr(candidate, "model_id", candidate.name),
            "stage": "load",
            "error": f"{type(exc).__name__}: {str(exc)[:200]}",
        }
    )


def _probe(candidate: Embedder, probe_text: str, attempts: list[dict]) -> bool:
    try:
        candidate.embed([probe_text])
        return True
    except Exception as exc:  # noqa: BLE001 - record and continue
        _record_attempt(attempts, candidate, exc)
        return False


def _selection_for(
    candidate: Embedder, source: str, attempts: list[dict]
) -> EmbedderSelection:
    model_id = getattr(candidate, "model_id", candidate.name)
    dim = candidate.dim or MODEL_DIMS.get(model_id)
    if dim is None:
        dim = schema.embedding_dim_for(model_id)
    return EmbedderSelection(
        candidate,
        source,
        attempts,
        model_id=model_id,
        dim=int(dim) if dim else None,
        used_hash=isinstance(candidate, HashEmbedder),
    )


def _hash_selection(attempts: list[dict]) -> EmbedderSelection:
    fallback = HashEmbedder()
    return EmbedderSelection(
        fallback,
        HASH_MODEL,
        attempts,
        model_id=HASH_MODEL,
        dim=fallback.dim,
        used_hash=True,
        hash_fallbacks=max(1, len(attempts)),
    )


def _model_records(
    service: EmbedderSelection, secondary: EmbedderSelection | None
) -> list[dict]:
    records: list[dict] = [
        {
            "model": service.model_id,
            "dim": service.dim,
            "role": "service",
            "loaded": not service.used_hash,
            "real_model": not service.used_hash,
        }
    ]
    if secondary is not None and secondary.model_id != service.model_id:
        records.append(
            {
                "model": secondary.model_id,
                "dim": secondary.dim,
                "role": "secondary",
                "loaded": not secondary.used_hash,
                "real_model": not secondary.used_hash,
            }
        )
    elif secondary is not None:
        records.append(
            {
                "model": SECONDARY_MODEL,
                "dim": MODEL_DIMS.get(SECONDARY_MODEL),
                "role": "secondary",
                "loaded": True,
                "real_model": True,
            }
        )
    else:
        records.append(
            {
                "model": SECONDARY_MODEL,
                "dim": MODEL_DIMS.get(SECONDARY_MODEL),
                "role": "secondary",
                "loaded": False,
                "real_model": False,
            }
        )
    return records


def resolve_embedder(
    *, allow_models: bool = True, probe_text: str = "probe"
) -> EmbedderSelection:
    """Pick the first working adapter in wave-1 order (bge-m3, e5, hash).

    ``allow_models=False`` is the deterministic fixture path: it returns the
    hash embedder without touching the network. When models are allowed but no
    model loads, the result is still the hash embedder with ``used_hash=True``
    and the real errors in ``attempts``, so callers can refuse to treat it as
    a pass.
    """
    attempts: list[dict] = []
    for candidate in candidates(allow_models=allow_models):
        if isinstance(candidate, HashEmbedder):
            return _hash_selection(attempts)
        if _probe(candidate, probe_text, attempts):
            return _selection_for(candidate, candidate.name, attempts)
    return _hash_selection(attempts)


def resolve_service_embedder(
    *, allow_models: bool = True, probe_text: str = "probe"
) -> EmbedderSelection:
    """Resolve the serving embedder (e5-small) and keep bge-m3 resident.

    The returned selection is the service model. ``selection.secondary`` holds
    the loaded bge-m3 adapter (same instance when bge-m3 itself is serving) and
    ``selection.models`` records both models with their dims and load state.
    """
    attempts: list[dict] = []
    service: EmbedderSelection | None = None
    for candidate in service_candidates(allow_models=allow_models):
        if isinstance(candidate, HashEmbedder):
            service = _hash_selection(attempts)
            break
        if _probe(candidate, probe_text, attempts):
            service = _selection_for(candidate, candidate.name, attempts)
            break
    if service is None:
        service = _hash_selection(attempts)

    secondary: EmbedderSelection | None = None
    if allow_models:
        if service.model_id == SECONDARY_MODEL and not service.used_hash:
            secondary = service
        else:
            candidate = SentenceTransformerEmbedder(SECONDARY_MODEL, "bge-m3")
            if _probe(candidate, probe_text, attempts):
                secondary = _selection_for(candidate, "bge-m3", attempts)

    service.secondary = secondary
    service.models = _model_records(service, secondary)
    return service
