#!/usr/bin/env python3
"""Minimal local experience service.

One global SQLite database, shared by every project and session.
Endpoints:
  GET  /health
  POST /learn
  GET  /retrieve?query=...

Experience text is data. Nothing stored here is executed.

Retrieval policy is opt-in. With no policy configured (`EXP_POLICY` unset and
no `policy` query parameter) `/retrieve` keeps the original behavior: every
active row at or above the threshold, highest score first, no cap.

When a policy is configured, this service ranks a gated vector/BM25 RRF pool,
optionally reranks it with a local cross-encoder, then applies the injection
budget (rows and characters). Policy flags: `EXP_POLICY` / `--policy`,
`EXP_TOP_K`, `EXP_MAX_ROWS`, `EXP_MAX_CHARS`, `EXP_RERANK`, `EXP_RERANK_POOL`.
The cross-encoder is optional; when it is absent the service degrades to the
gated RRF budget and marks the response `degraded: true`.

Known failure: the w05 holdout for `rerank_crossencoder` has a
critical_miss_rate of 0.0833 (1 of 12 grade-2 queries). Rerank is an opt-in
policy, not a proven default. See tests/experience-service/EVIDENCE.md.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from dataclasses import dataclass
from typing import Any, Mapping

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import mmr  # noqa: E402
import rerank as rerank_mod  # noqa: E402
import selection  # noqa: E402
from selection import Candidate  # noqa: E402

MODEL_NAME = "paraphrase-multilingual-MiniLM-L12-v2"
MODEL_TOKEN_NOTE = (
    "The local model truncates its own input to its tokenizer window "
    "(paraphrase-multilingual-MiniLM-L12-v2: 128 word pieces). "
    "This service never truncates stored or returned experience text; "
    "only the model's internal encoder window is limited."
)
DEFAULT_THRESHOLD = 0.30
DB_ENV = "EXP_DB_PATH"
THRESHOLD_ENV = "EXP_RETRIEVE_THRESHOLD"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18791

POLICY_ENV = "EXP_POLICY"
TOP_K_ENV = "EXP_TOP_K"
MAX_ROWS_ENV = "EXP_MAX_ROWS"
MAX_CHARS_ENV = "EXP_MAX_CHARS"
RERANK_ENV = "EXP_RERANK"
RERANK_POOL_ENV = "EXP_RERANK_POOL"
DEFAULT_POLICY_ROWS = 3
DEFAULT_POLICY_CHARS = 1200
DEFAULT_RERANK_POOL = 10
DEFAULT_DEDUP_SIM = 0.95
DEFAULT_MMR_LAMBDA = 0.70


# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------

def global_db_path() -> str:
    """Global DB path. Outside every repo, shared by all projects."""
    override = os.environ.get(DB_ENV)
    if override:
        return os.path.abspath(os.path.expanduser(override))
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.join(
            os.path.expanduser("~"), "AppData", "Local"
        )
        return os.path.join(base, "opencode", "experience", "experience.db")
    return os.path.join(
        os.path.expanduser("~"), ".local", "share", "opencode", "experience",
        "experience.db",
    )


def _connect(db_path: str) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    return conn


def init_db(db_path: str) -> None:
    conn = _connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS experiences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                trigger TEXT NOT NULL,
                mistake TEXT,
                action_text TEXT,
                evidence TEXT,
                domain TEXT,
                tags TEXT,
                confidence REAL,
                status TEXT NOT NULL DEFAULT 'active',
                created_at TEXT NOT NULL,
                embedding TEXT NOT NULL,
                trigger_embedding TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_experiences_status
                ON experiences(status);
            """
        )
        # Migration for a DB created before the trigger-window column.
        columns = {
            row[1] for row in conn.execute("PRAGMA table_info(experiences)")
        }
        if "trigger_embedding" not in columns:
            conn.execute(
                "ALTER TABLE experiences ADD COLUMN trigger_embedding TEXT"
            )
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Local embedding model
# ---------------------------------------------------------------------------

_model = None
_model_lock = threading.Lock()


def get_model():
    global _model
    with _model_lock:
        if _model is None:
            try:
                from sentence_transformers import SentenceTransformer
            except Exception as exc:  # pragma: no cover - env failure
                raise RuntimeError(
                    "sentence-transformers is required for the local model"
                ) from exc
            _model = SentenceTransformer(MODEL_NAME, local_files_only=True)
    return _model


def embed(text: str) -> list[float]:
    vector = get_model().encode([text], normalize_embeddings=True)[0]
    return [float(x) for x in vector]


def _cosine(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    return float(sum(x * y for x, y in zip(a, b)))


def _as_list(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(v) for v in value]
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return []
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(v) for v in parsed]
        except Exception:
            pass
        return [text]
    return [str(value)]


def _dumps_list(value) -> str:
    return json.dumps(_as_list(value), ensure_ascii=False)


def _decode_list(value) -> list[str]:
    if not value:
        return []
    try:
        parsed = json.loads(value)
        if isinstance(parsed, list):
            return [str(v) for v in parsed]
    except Exception:
        pass
    return [str(value)]


def _embedding_text(trigger: str, mistake, action_text, domain, tags) -> str:
    parts = [trigger]
    if mistake:
        parts.append(str(mistake))
    if action_text:
        # No explicit cap. The full text is embedded; the model itself
        # truncates to its own token window (see MODEL_TOKEN_NOTE).
        parts.append(str(action_text))
    parts.extend(_as_list(domain))
    parts.extend(_as_list(tags))
    return "\n".join(p for p in parts if p)


# ---------------------------------------------------------------------------
# Bilingual query expansion
# ---------------------------------------------------------------------------

# The stored experience corpus is English. A Korean query otherwise lands far
# from every English row in embedding space. This is a general term map from
# common Korean technical terms to their English retrieval equivalents: it is
# applied to the query text, never keyed by a query id, session, or row id.
BILINGUAL_TERM_MAP: dict[str, tuple[str, ...]] = {
    "해시": ("hash",),
    "임베딩": ("embedding",),
    "임베더": ("embedder",),
    "모델": ("model",),
    "패스": ("pass", "path"),
    "경로": ("path",),
    "실제": ("actual", "real"),
    "계산": ("compute", "calculate"),
    "확인": ("check", "verify"),
    "검증": ("verification", "verify"),
    "벡터": ("vector",),
    "서빙": ("serving",),
    "착각": ("mistake",),
    "질의": ("query",),
    "검색": ("retrieval", "search"),
    "어휘": ("lexical",),
    "지연": ("latency",),
    "차원": ("dimension",),
    "선별": ("selection",),
    "주입": ("injection",),
    "자동": ("automatic", "auto"),
    "잘라": ("truncate",),
    "자르면": ("truncate",),
}


def expand_query(text: str) -> str:
    """Append English equivalents for known Korean technical terms.

    General bilingual expansion used on the retrieval path. It scans the query
    for mapped Korean terms and appends each English term once, in a stable
    map order, so a Korean query can match the English experience corpus.
    It is a term map, not a query-id or lesson special case: any query that
    contains these terms gets the same expansion.
    """
    if not text:
        return text
    additions: list[str] = []
    seen: set[str] = set()
    for korean, english_terms in BILINGUAL_TERM_MAP.items():
        if korean not in text:
            continue
        for english in english_terms:
            if english not in seen:
                seen.add(english)
                additions.append(english)
    if not additions:
        return text
    return text + "\n" + " ".join(additions)


def _row_to_item(row: sqlite3.Row, score: float | None = None) -> dict:
    item = {
        "id": row["id"],
        "trigger": row["trigger"],
        "mistake": row["mistake"],
        "action_text": row["action_text"],
        "evidence": row["evidence"],
        "domain": _decode_list(row["domain"]),
        "tags": _decode_list(row["tags"]),
        "confidence": row["confidence"],
        "status": row["status"],
        "created_at": row["created_at"],
    }
    if score is not None:
        item["score"] = score
    return item


def _now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Retrieval policy (opt-in)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class RetrievalPolicy:
    """One retrieval configuration. `name` is the label returned to clients."""

    name: str
    ranker: str
    threshold: float = DEFAULT_THRESHOLD
    top_k: int | None = None
    max_rows: int | None = None
    max_chars: int | None = None
    rerank: str = "auto"
    rerank_pool: int = DEFAULT_RERANK_POOL
    dedup_sim: float = DEFAULT_DEDUP_SIM
    mmr_lambda: float = DEFAULT_MMR_LAMBDA
    source: str = "default"

    def effective_rows(self) -> int | None:
        caps = [value for value in (self.top_k, self.max_rows) if value is not None]
        return min(caps) if caps else None


_POLICY_PRESETS: dict[str, dict[str, Any]] = {
    "baseline_current": {"ranker": "vector", "max_rows": None, "max_chars": None},
    "baseline_budget": {
        "ranker": "vector",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
    },
    "topk": {"ranker": "vector"},
    "topk_3": {"ranker": "vector", "max_rows": 3},
    "hybrid_rrf": {
        "ranker": "rrf",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
    },
    "rerank_crossencoder": {
        "ranker": "rerank",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
    },
    "rerank": {
        "ranker": "rerank",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
    },
    "dedup_0.95": {
        "ranker": "dedup",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
        "dedup_sim": 0.95,
    },
    "dedup": {
        "ranker": "dedup",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
    },
    "mmr_0.70": {
        "ranker": "mmr",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
        "mmr_lambda": 0.70,
    },
    "mmr": {
        "ranker": "mmr",
        "max_rows": DEFAULT_POLICY_ROWS,
        "max_chars": DEFAULT_POLICY_CHARS,
    },
}


def _read_setting(overrides, environ, key, env_key):
    if overrides and overrides.get(key) is not None:
        return overrides.get(key)
    return environ.get(env_key)


def _setting_int(value, label):
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, bool):
        raise ValueError(f"{label} must be an integer")
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} must be an integer") from exc
    if parsed < 0:
        raise ValueError(f"{label} must be >= 0")
    return parsed


def _setting_float(value, label, default=None):
    if value is None or (isinstance(value, str) and not value.strip()):
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label} must be a number") from exc
    if math.isnan(parsed) or math.isinf(parsed):
        raise ValueError(f"{label} must be finite")
    return parsed


def _setting_rerank(value):
    if value is None or (isinstance(value, str) and not value.strip()):
        return "auto"
    text = str(value).strip().lower()
    if text == "auto":
        return "auto"
    if text in ("on", "true", "1", "yes"):
        return "on"
    if text in ("off", "false", "0", "no"):
        return "off"
    raise ValueError("rerank must be one of: auto, on, off")


def resolve_policy(
    overrides: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
) -> RetrievalPolicy | None:
    """Resolve the configured policy, or None for the legacy behavior.

    `overrides` wins over environment variables. Returning None is the
    explicit "no policy configured" state: `/retrieve` then keeps the original
    response shape and the original uncapped selection.
    """
    environ = os.environ if env is None else env
    opts = dict(overrides or {})

    name = _read_setting(opts, environ, "policy", POLICY_ENV)
    if name is None or not str(name).strip():
        return None
    name = str(name).strip()
    preset = _POLICY_PRESETS.get(name.lower())
    if preset is None:
        raise ValueError(
            "unknown policy: %s (known: %s)"
            % (name, ", ".join(sorted(_POLICY_PRESETS)))
        )

    threshold = _setting_float(
        _read_setting(opts, environ, "threshold", THRESHOLD_ENV),
        "threshold",
        DEFAULT_THRESHOLD,
    )
    if threshold < 0.0 or threshold > 1.0:
        raise ValueError("threshold must be between 0 and 1")

    top_k = _setting_int(_read_setting(opts, environ, "top_k", TOP_K_ENV), "top_k")
    max_rows = _setting_int(
        _read_setting(opts, environ, "max_rows", MAX_ROWS_ENV), "max_rows"
    )
    max_chars = _setting_int(
        _read_setting(opts, environ, "max_chars", MAX_CHARS_ENV), "max_chars"
    )
    rerank_mode = _setting_rerank(
        _read_setting(opts, environ, "rerank", RERANK_ENV)
    )
    rerank_pool = _setting_int(
        _read_setting(opts, environ, "rerank_pool", RERANK_POOL_ENV), "rerank_pool"
    )
    if rerank_pool is None:
        rerank_pool = DEFAULT_RERANK_POOL
    if rerank_pool < 1:
        raise ValueError("rerank_pool must be >= 1")

    rows = preset.get("max_rows")
    if max_rows is not None:
        rows = None if max_rows == 0 else max_rows
    chars = preset.get("max_chars")
    if max_chars is not None:
        chars = None if max_chars == 0 else max_chars

    ranker = str(preset.get("ranker") or "vector")
    if rerank_mode == "on" and ranker in ("vector", "rrf"):
        ranker = "rerank"
    elif rerank_mode == "off" and ranker == "rerank":
        ranker = "rrf"

    return RetrievalPolicy(
        name=name,
        ranker=ranker,
        threshold=threshold,
        top_k=None if top_k in (None, 0) else top_k,
        max_rows=rows,
        max_chars=chars,
        rerank=rerank_mode,
        rerank_pool=rerank_pool,
        dedup_sim=float(preset.get("dedup_sim", DEFAULT_DEDUP_SIM)),
        mmr_lambda=float(preset.get("mmr_lambda", DEFAULT_MMR_LAMBDA)),
        source="config",
    )


def _candidate_id(row_id) -> str:
    return f"{int(row_id):020d}"


def _active_rows(db_path: str) -> list[sqlite3.Row]:
    conn = _connect(db_path)
    try:
        return conn.execute(
            "SELECT * FROM experiences WHERE status = 'active' ORDER BY id ASC"
        ).fetchall()
    finally:
        conn.close()


def _row_vector(row: sqlite3.Row, column: str) -> list[float]:
    raw = row[column] if column in row.keys() else None
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except Exception:
        return []
    if not isinstance(parsed, list):
        return []
    try:
        return [float(value) for value in parsed]
    except (TypeError, ValueError):
        return []


def _render_candidate_text(row: sqlite3.Row) -> str:
    parts = [row["trigger"] or ""]
    if row["mistake"]:
        parts.append(str(row["mistake"]))
    if row["action_text"]:
        parts.append(str(row["action_text"]))
    return "\n".join(part for part in parts if part)


class _FtsBm25:
    """In-memory FTS5 BM25 index over active rows (same as the w04 harness)."""

    def __init__(self, rows: list[sqlite3.Row]) -> None:
        self._conn = sqlite3.connect(":memory:")
        self._conn.execute(
            "CREATE VIRTUAL TABLE docs USING fts5("
            "trigger, mistake, action_text, domain, tags, tokenize='unicode61')"
        )
        self._ids: list[str] = []
        for row in rows:
            candidate_id = _candidate_id(row["id"])
            self._ids.append(candidate_id)
            self._conn.execute(
                "INSERT INTO docs(trigger, mistake, action_text, domain, tags) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    row["trigger"] or "",
                    row["mistake"] or "",
                    " ".join(str(row["action_text"] or "").split()),
                    " ".join(_decode_list(row["domain"])),
                    " ".join(_decode_list(row["tags"])),
                ),
            )
        self._conn.commit()

    def rank(self, query: str) -> list[tuple[str, float]]:
        tokens: list[str] = []
        seen: set[str] = set()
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
        except sqlite3.OperationalError:
            return []
        return [(self._ids[rowid - 1], -float(score)) for rowid, score in rows]


def _rrf_fuse(ranked_lists, by_id, k: int = 60) -> list[Candidate]:
    scores: dict[str, float] = {}
    for ranked in ranked_lists.values():
        for rank, candidate in enumerate(ranked, start=1):
            scores[candidate.experience_id] = scores.get(
                candidate.experience_id, 0.0
            ) + (1.0 / (k + rank))
    fused = [
        Candidate(
            experience_id=candidate_id,
            score=score,
            vector=by_id[candidate_id].vector,
            render_text=by_id[candidate_id].render_text,
            detail=by_id[candidate_id].detail,
        )
        for candidate_id, score in scores.items()
    ]
    return selection.rank_candidates(fused)


_reranker = None
_reranker_disabled = False
_reranker_probed = False
_reranker_lock = threading.Lock()


def _reset_reranker() -> None:
    global _reranker, _reranker_disabled, _reranker_probed
    with _reranker_lock:
        _reranker = None
        _reranker_disabled = False
        _reranker_probed = False


def get_reranker(model_name: str | None = None):
    global _reranker, _reranker_probed
    if _reranker is not None:
        return _reranker
    if _reranker_disabled:
        return None
    with _reranker_lock:
        if _reranker is not None:
            return _reranker
        if _reranker_disabled or _reranker_probed:
            return None
        _reranker_probed = True
        try:
            name = model_name or rerank_mod.DEFAULT_MODEL
            if not rerank_mod.model_available(name):
                return None
            _reranker = rerank_mod.CrossEncoderReranker(name)
        except Exception:
            _reranker = None
        return _reranker


def _reranker_status() -> str:
    if _reranker is not None:
        return "ready"
    if _reranker_disabled:
        return "disabled"
    return "auto"


# ---------------------------------------------------------------------------
# Startup warmup / readiness
# ---------------------------------------------------------------------------

# The first /retrieve used to pay the model load: the embedding model plus the
# optional cross-encoder. Loading both before the socket binds keeps the first
# request inside the plugin's 10 s fetch bound. `--no-warm-model` skips this;
# `/warmup` loads the models on demand instead.
_warm_state: dict[str, Any] = {
    "model_ready": False,
    "reranker_ready": False,
    "model_ms": None,
    "reranker_ms": None,
    "load_ms": None,
    "warmed_at": None,
    "policy": None,
}
_warm_lock = threading.Lock()


def _warm_snapshot() -> dict:
    # Intentionally lock-free: a dict copy is atomic enough under the GIL and
    # /health must not block while /warmup is loading a model.
    return dict(_warm_state)


def warm_models(policy=None, force_rerank: bool = False) -> dict:
    """Load the embedding model and, when needed, the cross-encoder once.

    Idempotent and safe to call from startup, `/warmup`, and more than once.
    The reranker loads when the active policy reranks, or when
    `force_rerank` is set (the installer asks for it so any later policy
    request starts warm). Returns the warm timing state.
    """
    with _warm_lock:
        if not _warm_state["model_ready"]:
            started = time.perf_counter()
            get_model()
            _warm_state["model_ms"] = round(
                (time.perf_counter() - started) * 1000.0, 3
            )
            _warm_state["model_ready"] = True
        needs_rerank = bool(
            force_rerank
            or (
                policy is not None
                and policy.ranker == "rerank"
                and policy.rerank != "off"
            )
        )
        if needs_rerank and not _warm_state["reranker_ready"]:
            started = time.perf_counter()
            get_reranker()  # None when the model is absent; still 'done'
            _warm_state["reranker_ms"] = round(
                (time.perf_counter() - started) * 1000.0, 3
            )
            _warm_state["reranker_ready"] = True
        _warm_state["policy"] = policy.name if policy is not None else None
        _warm_state["warmed_at"] = _now()
        _warm_state["load_ms"] = round(
            sum(
                value
                for value in (
                    _warm_state["model_ms"],
                    _warm_state["reranker_ms"],
                )
                if value is not None
            ),
            3,
        )
        return dict(_warm_state)


def _retrieve_legacy(db_path: str, text: str, threshold: float | None) -> dict:
    if threshold is None:
        raw = os.environ.get(THRESHOLD_ENV)
        threshold = float(raw) if raw else DEFAULT_THRESHOLD

    query_vector = embed(expand_query(text))
    selected = []
    for row in _active_rows(db_path):
        vector = _row_vector(row, "embedding")
        score = _cosine(query_vector, vector)
        trigger_vector = _row_vector(row, "trigger_embedding")
        if trigger_vector:
            score = max(score, _cosine(query_vector, trigger_vector))
        if score >= threshold:
            selected.append((score, row))

    selected.sort(key=lambda pair: (-pair[0], pair[1]["id"]))
    items = [_row_to_item(row, round(score, 6)) for score, row in selected]
    return {
        "ok": True,
        "query": text,
        "model": MODEL_NAME,
        "threshold": threshold,
        "count": len(items),
        "items": items,
    }


def _retrieve_policy(db_path: str, text: str, policy: RetrievalPolicy) -> dict:
    expanded_text = expand_query(text)
    query_vector = embed(expanded_text)
    rows = _active_rows(db_path)

    by_id: dict[str, Candidate] = {}
    vec_scores: dict[str, float] = {}
    candidates: list[Candidate] = []
    for row in rows:
        candidate_id = _candidate_id(row["id"])
        content_vector = _row_vector(row, "embedding")
        trigger_vector = _row_vector(row, "trigger_embedding")
        score = max(
            _cosine(query_vector, content_vector),
            _cosine(query_vector, trigger_vector),
        )
        vec_scores[candidate_id] = score
        candidate = Candidate(
            experience_id=candidate_id,
            score=score,
            vector=content_vector,
            render_text=_render_candidate_text(row),
            detail={"row": row},
        )
        candidates.append(candidate)
        by_id[candidate_id] = candidate

    ranked_vec = selection.rank_candidates(candidates)
    gate = {c.experience_id for c in candidates if c.score >= policy.threshold}
    rows_cap = policy.effective_rows()

    ordered: list[Candidate] = []
    degraded = False
    reranker_used = None
    score_kind = "max(content,trigger)"
    bm25_enabled = False

    if policy.ranker == "vector":
        kept = [c for c in ranked_vec if c.experience_id in gate]
        ordered, _ = selection.apply_budget(
            kept, max_rows=rows_cap, max_chars=policy.max_chars
        )
    else:
        bm25_ranked: list[Candidate] = []
        if rows:
            try:
                fts = _FtsBm25(rows)
                bm25_ranked = [
                    Candidate(
                        experience_id=candidate_id,
                        score=score,
                        vector=by_id[candidate_id].vector,
                        render_text=by_id[candidate_id].render_text,
                        detail=by_id[candidate_id].detail,
                    )
                    for candidate_id, score in fts.rank(expanded_text)
                    if candidate_id in by_id
                ]
                bm25_ranked.sort(key=lambda c: (-c.score, c.experience_id))
                bm25_enabled = True
            except sqlite3.OperationalError:
                # FTS5 unavailable: keep the vector-only RRF pool and mark it.
                bm25_ranked = []
                degraded = True
        rrf_ranked = _rrf_fuse({"vector": ranked_vec, "bm25": bm25_ranked}, by_id)
        gated = [c for c in rrf_ranked if c.experience_id in gate]
        score_kind = "rrf"

        if policy.ranker == "rrf":
            ordered, _ = selection.apply_budget(
                gated, max_rows=rows_cap, max_chars=policy.max_chars
            )
        elif policy.ranker == "dedup":
            deduped = mmr.dedup_select(gated, sim_threshold=policy.dedup_sim)
            ordered, _ = selection.apply_budget(
                deduped, max_rows=rows_cap, max_chars=policy.max_chars
            )
            score_kind = "dedup"
        elif policy.ranker == "mmr":
            k = rows_cap if rows_cap is not None else len(gated)
            chosen = mmr.mmr_select(
                gated, query_vector, k=k, lambda_=policy.mmr_lambda
            )
            ordered, _ = selection.apply_budget(
                chosen, max_rows=rows_cap, max_chars=policy.max_chars
            )
            score_kind = "mmr"
        elif policy.ranker == "rerank":
            pool = gated[: policy.rerank_pool]
            reranker = None if policy.rerank == "off" else get_reranker()
            if reranker is None:
                # Safe fallback: keep the gated RRF budget and mark it.
                ordered, _ = selection.apply_budget(
                    gated, max_rows=rows_cap, max_chars=policy.max_chars
                )
                degraded = True
            elif not pool:
                ordered = []
            else:
                ordered, rerank_scores = reranker.rerank(
                    expanded_text, pool, text_fn=lambda candidate: candidate.render_text
                )
                for candidate, rerank_score in zip(ordered, rerank_scores):
                    candidate.detail["rerank_score"] = rerank_score
                ordered, _ = selection.apply_budget(
                    ordered, max_rows=rows_cap, max_chars=policy.max_chars
                )
                reranker_used = (
                    getattr(reranker, "model_name", None) or rerank_mod.DEFAULT_MODEL
                )
                score_kind = "cross-encoder"
        else:  # pragma: no cover - resolve_policy rejects unknown rankers
            raise ValueError(f"unknown ranker: {policy.ranker}")

    items = []
    for rank, candidate in enumerate(ordered, start=1):
        row = by_id[candidate.experience_id].detail.get("row")
        if row is None:
            continue
        rerank_score = candidate.detail.get("rerank_score")
        score = float(rerank_score if rerank_score is not None else candidate.score)
        item = _row_to_item(row, round(score, 6))
        item["rank"] = rank
        item["vector_score"] = round(
            float(vec_scores.get(candidate.experience_id, 0.0)), 6
        )
        if rerank_score is not None:
            item["rerank_score"] = round(float(rerank_score), 6)
        items.append(item)

    return {
        "ok": True,
        "query": text,
        "model": MODEL_NAME,
        "threshold": policy.threshold,
        "policy": policy.name,
        "ranker": policy.ranker,
        "reranker": reranker_used,
        "degraded": degraded,
        "bm25": bm25_enabled,
        "top_k": policy.top_k,
        "max_rows": rows_cap,
        "max_chars": policy.max_chars,
        "score_kind": score_kind,
        "count": len(items),
        "items": items,
    }


def learn(db_path: str, payload: dict) -> dict:
    trigger = str(payload.get("trigger") or "").strip()
    if not trigger:
        raise ValueError("trigger is required")

    confidence = payload.get("confidence", 0.5)
    if confidence is None:
        confidence = 0.5
    confidence = float(confidence)
    if math.isnan(confidence) or confidence < 0.0 or confidence > 1.0:
        raise ValueError("confidence must be between 0 and 1")

    mistake = payload.get("mistake")
    action_text = payload.get("action_text")
    evidence = payload.get("evidence")
    domain = _as_list(payload.get("domain"))
    tags = _as_list(payload.get("tags"))

    vector = embed(_embedding_text(trigger, mistake, action_text, domain, tags))
    # Selection compares the query with both the full content and the trigger.
    # The full content stays whole; the model's own token window is the only
    # limit (see MODEL_TOKEN_NOTE). The trigger vector keeps a long row
    # selectable even when mean pooling dilutes the content vector.
    trigger_vector = embed(trigger)

    conn = _connect(db_path)
    try:
        cur = conn.execute(
            """
            INSERT INTO experiences
                (trigger, mistake, action_text, evidence, domain, tags,
                 confidence, status, created_at, embedding, trigger_embedding)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
            """,
            (
                trigger,
                None if mistake is None else str(mistake),
                None if action_text is None else str(action_text),
                None if evidence is None else str(evidence),
                _dumps_list(domain),
                _dumps_list(tags),
                confidence,
                _now(),
                json.dumps(vector),
                json.dumps(trigger_vector),
            ),
        )
        conn.commit()
        return {"ok": True, "id": int(cur.lastrowid), "status": "active"}
    finally:
        conn.close()


def retrieve(
    db_path: str,
    query: str,
    threshold: float | None = None,
    policy: RetrievalPolicy | None = None,
) -> dict:
    """Retrieve selected rows under the configured policy.

    When no policy is passed and no policy is configured, this keeps the
    original behavior and response shape exactly.
    """
    text = (query or "").strip()
    if not text:
        raise ValueError("query is required")

    resolved = policy if policy is not None else resolve_policy()
    if resolved is None:
        return _retrieve_legacy(db_path, text, threshold)
    return _retrieve_policy(db_path, text, resolved)


# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------

class ExperienceHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, db_path: str):
        super().__init__(address, handler)
        self.db_path = db_path


class Handler(BaseHTTPRequestHandler):
    server_version = "ExperienceService/1.0"

    def log_message(self, fmt, *args):  # keep stdout clean
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("body must be a JSON object")
        return data

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        db_path = self.server.db_path
        try:
            active_policy = resolve_policy(getattr(self.server, "policy_config", None))
        except ValueError:
            active_policy = None
        try:
            if parsed.path == "/warmup":
                state = warm_models(active_policy)
                self._send(
                    200,
                    {
                        "ok": True,
                        "ready": bool(state["model_ready"]),
                        "warm": state,
                    },
                )
                return
            if parsed.path == "/health":
                conn = _connect(db_path)
                try:
                    entries = conn.execute(
                        "SELECT COUNT(*) FROM experiences WHERE status = 'active'"
                    ).fetchone()[0]
                    total = conn.execute(
                        "SELECT COUNT(*) FROM experiences"
                    ).fetchone()[0]
                finally:
                    conn.close()
                self._send(
                    200,
                    {
                        "ok": True,
                        "status": "ok",
                        "db": db_path,
                        "model": MODEL_NAME,
                        "ready": bool(_warm_state["model_ready"]),
                        "warm": _warm_snapshot(),
                        "active_entries": int(entries),
                        "total_entries": int(total),
                        "policy": active_policy.name if active_policy else None,
                        "ranker": active_policy.ranker if active_policy else "vector",
                        "reranker": (
                            _reranker_status()
                            if active_policy and active_policy.ranker == "rerank"
                            else None
                        ),
                    },
                )
                return
            if parsed.path == "/retrieve":
                params = parse_qs(parsed.query)
                query = (params.get("query") or params.get("q") or [""])[0]
                server_config = getattr(self.server, "policy_config", None) or {}

                def param(name):
                    values = params.get(name) or []
                    return values[0] if values else None

                request_config = {}
                policy_name = param("policy")
                if policy_name:
                    request_config["policy"] = policy_name
                active_name = (
                    policy_name
                    or server_config.get("policy")
                    or os.environ.get(POLICY_ENV)
                )
                if active_name:
                    for key in (
                        "top_k",
                        "max_rows",
                        "max_chars",
                        "rerank",
                        "rerank_pool",
                        "threshold",
                    ):
                        value = param(key)
                        if value is not None:
                            request_config[key] = value
                try:
                    resolved = resolve_policy({**server_config, **request_config})
                except ValueError as exc:
                    self._send(
                        400,
                        {"ok": False, "error": "bad_request", "detail": str(exc)},
                    )
                    return
                self._send(200, retrieve(db_path, query, policy=resolved))
                return
            self._send(404, {"ok": False, "error": "not_found"})
        except ValueError as exc:
            self._send(400, {"ok": False, "error": "bad_request", "detail": str(exc)})
        except Exception as exc:  # pragma: no cover - defensive
            self._send(500, {"ok": False, "error": "internal_error", "detail": str(exc)})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        db_path = self.server.db_path
        try:
            if parsed.path == "/learn":
                payload = self._read_json()
                self._send(200, learn(db_path, payload))
                return
            self._send(404, {"ok": False, "error": "not_found"})
        except (ValueError, json.JSONDecodeError) as exc:
            self._send(400, {"ok": False, "error": "bad_request", "detail": str(exc)})
        except Exception as exc:  # pragma: no cover - defensive
            self._send(500, {"ok": False, "error": "internal_error", "detail": str(exc)})


def create_server(
    host: str,
    port: int,
    db_path: str,
    policy_config: dict | None = None,
) -> ExperienceHTTPServer:
    init_db(db_path)
    server = ExperienceHTTPServer((host, port), Handler, db_path)
    server.policy_config = dict(policy_config or {})
    return server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Minimal local experience service")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--db", default=global_db_path())
    parser.add_argument(
        "--no-warm-model",
        action="store_true",
        help="skip loading the embedding model at startup",
    )
    parser.add_argument(
        "--warm-rerank",
        action="store_true",
        help="also warm the cross-encoder at startup even when no rerank policy is set",
    )
    parser.add_argument(
        "--policy",
        default=None,
        help="retrieval policy name; omit for the legacy behavior",
    )
    parser.add_argument(
        "--top-k",
        type=int,
        default=None,
        help="hard row cap inside the policy (0 = no override)",
    )
    parser.add_argument(
        "--max-rows",
        type=int,
        default=None,
        help="injection row budget (0 = no cap)",
    )
    parser.add_argument(
        "--max-chars",
        type=int,
        default=None,
        help="injection character budget (0 = no cap)",
    )
    parser.add_argument("--rerank", choices=["auto", "on", "off"], default=None)
    parser.add_argument(
        "--rerank-pool",
        type=int,
        default=None,
        help="cross-encoder candidate pool size",
    )
    parser.add_argument("--threshold", type=float, default=None)
    args = parser.parse_args(argv)

    policy_config = {
        key: value
        for key, value in (
            ("policy", args.policy),
            ("top_k", args.top_k),
            ("max_rows", args.max_rows),
            ("max_chars", args.max_chars),
            ("rerank", args.rerank),
            ("rerank_pool", args.rerank_pool),
            ("threshold", args.threshold),
        )
        if value is not None
    }
    resolved = resolve_policy(policy_config)  # validate before serving

    if not args.no_warm_model:
        state = warm_models(resolved, force_rerank=args.warm_rerank)
        sys.stderr.write(
            "experience warmup model_ms=%s reranker_ms=%s load_ms=%s\n"
            % (state["model_ms"], state["reranker_ms"], state["load_ms"])
        )
        sys.stderr.flush()  # /health means the models are ready

    server = create_server(args.host, args.port, args.db, policy_config)
    sys.stderr.write(
        "experience service listening on http://%s:%d db=%s policy=%s\n"
        % (
            args.host,
            server.server_address[1],
            args.db,
            resolved.name if resolved else "legacy",
        )
    )
    sys.stderr.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
