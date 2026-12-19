"""Hybrid retrieval over the experience tables (design section 6, Q1).

Funnel fixed by the design:

1. keyword list  -- FTS5 ``trigram`` over experiences
2. keyword list  -- FTS5 ``unicode61`` with a prefix index
3. semantic list -- sqlite-vec cosine search over ``experiences_vec``
4. RRF merge with ``k = 60`` -> top 8

Every list is filtered before fusion: ``status = 'active'`` only, project scope
(``project_key IS NULL OR project_key = :project``), and domain membership.

The retrieval layer owns only its own aux FTS tables; the relational table and
``experiences_vec`` come from :mod:`exp_agent.db.schema`. Nothing here rewrites
the wave-1 schema.
"""

from __future__ import annotations

import json
import math
import re
import time
from dataclasses import dataclass, field
from typing import Iterable, Mapping, Sequence

from exp_agent.db import schema
from exp_agent.retrieval.embedding import Embedder, tokenize

TOP_K = 8
RRF_K = 60
DEFAULT_POOL = 40

TRIGRAM_TABLE = "experiences_fts_trigram"
PREFIX_TABLE = "experiences_fts_prefix"

ACTIVE_STATUSES: tuple[str, ...] = ("active",)

_TOKEN_RE = re.compile(r"[0-9a-z\uac00-\ud7a3]+", re.IGNORECASE)


class RetrievalError(RuntimeError):
    """Base error for retrieval operations."""


@dataclass(frozen=True)
class Hit:
    id: int
    score: float
    ranks: dict[str, int] = field(default_factory=dict)


@dataclass
class SearchResult:
    hits: list[Hit]
    lists: dict[str, list[int]]
    eligible: int
    k: int = RRF_K


def _quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


_INDEX_STATEMENTS: tuple[str, ...] = (
    f"""
    CREATE VIRTUAL TABLE IF NOT EXISTS {TRIGRAM_TABLE} USING fts5(
        "trigger",
        mistake,
        action_text,
        tags,
        domain,
        content = '{schema.EXPERIENCE_TABLE}',
        content_rowid = 'id',
        tokenize = 'trigram'
    )
    """,
    f"""
    CREATE VIRTUAL TABLE IF NOT EXISTS {PREFIX_TABLE} USING fts5(
        "trigger",
        mistake,
        action_text,
        tags,
        domain,
        content = '{schema.EXPERIENCE_TABLE}',
        content_rowid = 'id',
        tokenize = 'unicode61 remove_diacritics 2',
        prefix = '2 3'
    )
    """,
)


def _trigger_statements(table: str, suffix: str) -> tuple[str, str, str]:
    insert = f"""
    CREATE TRIGGER IF NOT EXISTS {table}_{suffix}_ai
    AFTER INSERT ON {schema.EXPERIENCE_TABLE} BEGIN
        INSERT INTO {table}(rowid, "trigger", mistake, action_text, tags, domain)
        VALUES (new.id, new."trigger", new.mistake, new.action_text,
                new.tags, new.domain);
    END
    """
    delete = f"""
    CREATE TRIGGER IF NOT EXISTS {table}_{suffix}_ad
    AFTER DELETE ON {schema.EXPERIENCE_TABLE} BEGIN
        INSERT INTO {table}({table}, rowid, "trigger", mistake, action_text,
                            tags, domain)
        VALUES ('delete', old.id, old."trigger", old.mistake, old.action_text,
                old.tags, old.domain);
    END
    """
    update = f"""
    CREATE TRIGGER IF NOT EXISTS {table}_{suffix}_au
    AFTER UPDATE ON {schema.EXPERIENCE_TABLE} BEGIN
        INSERT INTO {table}({table}, rowid, "trigger", mistake, action_text,
                            tags, domain)
        VALUES ('delete', old.id, old."trigger", old.mistake, old.action_text,
                old.tags, old.domain);
        INSERT INTO {table}(rowid, "trigger", mistake, action_text, tags, domain)
        VALUES (new.id, new."trigger", new.mistake, new.action_text,
                new.tags, new.domain);
    END
    """
    return insert, delete, update


def ensure_indexes(conn, *, rebuild: bool = False) -> None:
    """Create the retrieval aux FTS tables and triggers.

    ``rebuild=True`` refills them from the content table. Callers that inserted
    rows before this function first ran need ``rebuild=True`` once.
    """
    for statement in _INDEX_STATEMENTS:
        conn.execute(statement)
    for table, suffix in ((TRIGRAM_TABLE, "tri"), (PREFIX_TABLE, "pre")):
        for statement in _trigger_statements(table, suffix):
            conn.execute(statement)
    if rebuild:
        rebuild_indexes(conn)
    conn.commit()


def rebuild_indexes(conn) -> None:
    for table in (TRIGRAM_TABLE, PREFIX_TABLE):
        conn.execute(f"INSERT INTO {table}({table}) VALUES('rebuild')")
    conn.commit()


# -- filtering -----------------------------------------------------------


def _as_list(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return [str(item) for item in value]
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError):
        return [str(value)]
    if isinstance(parsed, list):
        return [str(item) for item in parsed]
    return [str(parsed)]


def _project_ok(row_project, project_key: str | None) -> bool:
    if project_key is None:
        return True
    return row_project is None or str(row_project) == project_key


def _fetch_meta(conn, ids: Sequence[int]) -> dict[int, tuple[list[str], str | None, str]]:
    if not ids:
        return {}
    placeholders = ",".join("?" for _ in ids)
    rows = conn.execute(
        f"""
        SELECT id, domain, project_key, status
        FROM {schema.EXPERIENCE_TABLE}
        WHERE id IN ({placeholders})
        """,
        tuple(ids),
    ).fetchall()
    meta: dict[int, tuple[list[str], str | None, str]] = {}
    for row in rows:
        exp_id = int(row[0])
        meta[exp_id] = (_as_list(row[1]), row[2], str(row[3]))
    return meta


def filter_ids(
    conn,
    ids: Iterable[int],
    *,
    statuses: Sequence[str] = ACTIVE_STATUSES,
    project_key: str | None = None,
    domain: str | None = None,
) -> list[int]:
    """Apply status/project/domain filters, preserving candidate order."""
    ordered = [int(item) for item in ids]
    meta = _fetch_meta(conn, ordered)
    allowed_status = set(statuses)
    wanted_domain = domain
    kept: list[int] = []
    for exp_id in ordered:
        entry = meta.get(exp_id)
        if entry is None:
            continue
        domains, row_project, status = entry
        if status not in allowed_status:
            continue
        if not _project_ok(row_project, project_key):
            continue
        if wanted_domain is not None and wanted_domain not in domains:
            continue
        kept.append(exp_id)
    return kept


def eligible_ids(
    conn,
    *,
    statuses: Sequence[str] = ACTIVE_STATUSES,
    project_key: str | None = None,
    domain: str | None = None,
) -> set[int]:
    """All ids that pass the injection filters (used by the checker)."""
    rows = conn.execute(
        f"SELECT id FROM {schema.EXPERIENCE_TABLE} ORDER BY id ASC"
    ).fetchall()
    ids = [int(row[0]) for row in rows]
    return set(
        filter_ids(
            conn,
            ids,
            statuses=statuses,
            project_key=project_key,
            domain=domain,
        )
    )


# -- keyword lists -------------------------------------------------------


def _trigram_match(query: str) -> str:
    tokens = [token for token in tokenize(query) if len(token) >= 3]
    return " ".join(tokens)


def _prefix_match(query: str) -> str:
    tokens = tokenize(query)
    return " OR ".join(f"{token}*" for token in tokens)


def _fts_ids(conn, table: str, match: str, limit: int) -> list[int]:
    if not match:
        return []
    rows = conn.execute(
        f"""
        SELECT rowid FROM {_quoted(table)}
        WHERE {_quoted(table)} MATCH ?
        ORDER BY bm25({_quoted(table)})
        LIMIT ?
        """,
        (match, int(limit)),
    ).fetchall()
    return [int(row[0]) for row in rows]


def fts_trigram(
    conn,
    query: str,
    *,
    limit: int = DEFAULT_POOL,
    statuses: Sequence[str] = ACTIVE_STATUSES,
    project_key: str | None = None,
    domain: str | None = None,
) -> list[int]:
    ids = _fts_ids(conn, TRIGRAM_TABLE, _trigram_match(query), limit * 3)
    return filter_ids(
        conn,
        ids,
        statuses=statuses,
        project_key=project_key,
        domain=domain,
    )[:limit]


def fts_prefix(
    conn,
    query: str,
    *,
    limit: int = DEFAULT_POOL,
    statuses: Sequence[str] = ACTIVE_STATUSES,
    project_key: str | None = None,
    domain: str | None = None,
) -> list[int]:
    ids = _fts_ids(conn, PREFIX_TABLE, _prefix_match(query), limit * 3)
    return filter_ids(
        conn,
        ids,
        statuses=statuses,
        project_key=project_key,
        domain=domain,
    )[:limit]


# -- vector list ---------------------------------------------------------


def vector_search(
    conn,
    query_vector: Sequence[float],
    *,
    limit: int = DEFAULT_POOL,
    statuses: Sequence[str] = ACTIVE_STATUSES,
    project_key: str | None = None,
    domain: str | None = None,
) -> list[int]:
    if len(query_vector) != schema.EMBEDDING_DIM:
        raise RetrievalError(
            f"query vector width {len(query_vector)} != vec table width "
            f"{schema.EMBEDDING_DIM}; re-index with a matching model"
        )
    try:
        import sqlite_vec  # type: ignore
    except ImportError as exc:  # pragma: no cover - depends on host
        raise schema.MissingDependency(
            "sqlite_vec is not importable; vector search needs the pinned package"
        ) from exc
    blob = sqlite_vec.serialize_float32([float(value) for value in query_vector])
    rows = conn.execute(
        f"""
        SELECT experience_id FROM {schema.VEC_TABLE}
        WHERE embedding MATCH ? AND k = {int(limit) * 3}
        ORDER BY distance
        """,
        (blob,),
    ).fetchall()
    ids = [int(row[0]) for row in rows]
    return filter_ids(
        conn,
        ids,
        statuses=statuses,
        project_key=project_key,
        domain=domain,
    )[:limit]


def store_embedding(conn, exp_id: int, vector: Sequence[float]) -> None:
    """Insert or replace one vector row for ``exp_id``."""
    if len(vector) != schema.EMBEDDING_DIM:
        raise RetrievalError(
            f"embedding width {len(vector)} != {schema.EMBEDDING_DIM}"
        )
    try:
        import sqlite_vec  # type: ignore
    except ImportError as exc:  # pragma: no cover - depends on host
        raise schema.MissingDependency(
            "sqlite_vec is not importable; cannot store vectors"
        ) from exc
    blob = sqlite_vec.serialize_float32([float(value) for value in vector])
    conn.execute(
        f"DELETE FROM {schema.VEC_TABLE} WHERE experience_id = ?", (exp_id,)
    )
    conn.execute(
        f"INSERT INTO {schema.VEC_TABLE}(experience_id, embedding) VALUES (?, ?)",
        (exp_id, blob),
    )
    conn.commit()


def embed_experiences(
    conn,
    embedder: Embedder,
    *,
    statuses: Sequence[str] = ACTIVE_STATUSES,
    batch: int = 32,
) -> int:
    """Embed every row whose status is in ``statuses`` into ``experiences_vec``."""
    placeholders = ",".join("?" for _ in statuses)
    rows = conn.execute(
        f"""
        SELECT id, "trigger", mistake, action_text, tags, domain
        FROM {schema.EXPERIENCE_TABLE}
        WHERE status IN ({placeholders})
        ORDER BY id ASC
        """,
        tuple(statuses),
    ).fetchall()
    count = 0
    for start in range(0, len(rows), batch):
        chunk = rows[start : start + batch]
        texts = [
            " ".join(
                str(part or "")
                for part in (row[1], row[2], row[3], row[4], row[5])
            )
            for row in chunk
        ]
        vectors = embedder.embed(texts)
        for row, vector in zip(chunk, vectors):
            store_embedding(conn, int(row[0]), vector)
            count += 1
    return count


# -- fusion --------------------------------------------------------------


def rrf_merge(
    lists: Mapping[str, Sequence[int]],
    *,
    k: int = RRF_K,
    top_k: int = TOP_K,
) -> list[Hit]:
    """Reciprocal Rank Fusion. Score = sum(1 / (k + rank)) per list."""
    if k < 0:
        raise ValueError("k must be >= 0")
    scores: dict[int, float] = {}
    ranks: dict[int, dict[str, int]] = {}
    for name, ids in lists.items():
        for rank, raw_id in enumerate(ids, start=1):
            exp_id = int(raw_id)
            scores[exp_id] = scores.get(exp_id, 0.0) + 1.0 / (k + rank)
            ranks.setdefault(exp_id, {})[name] = rank
    ordered = sorted(scores.items(), key=lambda item: (-item[1], item[0]))
    return [
        Hit(id=exp_id, score=score, ranks=ranks[exp_id])
        for exp_id, score in ordered[:top_k]
    ]


def search(
    conn,
    query: str,
    *,
    query_vector: Sequence[float] | None = None,
    embedder: Embedder | None = None,
    project_key: str | None = None,
    domain: str | None = None,
    top_k: int = TOP_K,
    pool: int = DEFAULT_POOL,
    statuses: Sequence[str] = ACTIVE_STATUSES,
) -> SearchResult:
    """Run the trigram + prefix + vector lists and fuse them with RRF."""
    if query_vector is None and embedder is not None:
        query_vector = embedder.embed([query])[0]

    common = {
        "statuses": statuses,
        "project_key": project_key,
        "domain": domain,
    }
    lists: dict[str, list[int]] = {
        "trigram": fts_trigram(conn, query, limit=pool, **common),
        "prefix": fts_prefix(conn, query, limit=pool, **common),
    }
    if query_vector is not None:
        lists["vector"] = vector_search(conn, query_vector, limit=pool, **common)

    hits = rrf_merge(lists, k=RRF_K, top_k=top_k)
    return SearchResult(
        hits=hits,
        lists=lists,
        eligible=len(eligible_ids(conn, **common)),
        k=RRF_K,
    )


# -- 16-cell fixture matrix ---------------------------------------------


_METHODS = ("fts5", "vector", "rrf", "hybrid")
_LANGUAGES = ("ko", "en")
_RERANKERS = (False, True)


def _rerank(conn, query: str, ids: Sequence[int]) -> list[int]:
    """Deterministic lexical-overlap reranker used only for the fixture cells."""
    wanted = set(tokenize(query))
    scores: list[tuple[float, int]] = []
    for exp_id in ids:
        row = conn.execute(
            f"""
            SELECT "trigger", mistake, action_text, tags, domain
            FROM {schema.EXPERIENCE_TABLE} WHERE id = ?
            """,
            (int(exp_id),),
        ).fetchone()
        if row is None:
            continue
        text = " ".join(str(part or "") for part in row)
        tokens = set(tokenize(text))
        overlap = len(wanted & tokens)
        scores.append((overlap / (1.0 + math.log1p(len(tokens))), int(exp_id)))
    scores.sort(key=lambda item: (-item[0], item[1]))
    return [exp_id for _, exp_id in scores]


def _rank_for_method(
    conn,
    query: str,
    embedder: Embedder,
    method: str,
    *,
    pool: int,
) -> list[int]:
    trigram = fts_trigram(conn, query, limit=pool)
    prefix = fts_prefix(conn, query, limit=pool)
    vector = vector_search(conn, embedder.embed([query])[0], limit=pool)
    if method == "fts5":
        return prefix
    if method == "vector":
        return vector
    if method == "rrf":
        return [hit.id for hit in rrf_merge(
            {"trigram": trigram, "vector": vector}, k=RRF_K, top_k=pool
        )]
    if method == "hybrid":
        return [hit.id for hit in rrf_merge(
            {"trigram": trigram, "prefix": prefix, "vector": vector},
            k=RRF_K,
            top_k=pool,
        )]
    raise RetrievalError(f"unknown method {method!r}")


def _percentile(values: Sequence[float], fraction: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round(fraction * (len(ordered) - 1))))
    return ordered[index]


def evaluate_matrix(
    conn,
    fixture: Mapping,
    *,
    embedder: Embedder,
    top_k: int = 10,
    pool: int = DEFAULT_POOL,
) -> dict:
    """Evaluate 4 methods x 2 languages x 2 rerankers = 16 cells.

    ``fixture`` carries queries with ``language`` and ``relevant_ids``. Metrics
    are recall@top_k and MRR per cell, plus p95 latency in milliseconds.
    """
    imports = list(fixture.get("queries", []))
    cells: list[dict] = []
    for method in _METHODS:
        for language in _LANGUAGES:
            for reranker in _RERANKERS:
                recalls: list[float] = []
                reciprocal: list[float] = []
                latencies: list[float] = []
                for query in imports:
                    if query.get("language") != language:
                        continue
                    started = time.perf_counter()
                    ranked = _rank_for_method(
                        conn, query["text"], embedder, method, pool=pool
                    )
                    if reranker:
                        ranked = _rerank(conn, query["text"], ranked)
                    latencies.append((time.perf_counter() - started) * 1000.0)
                    relevant = {int(item) for item in query.get("relevant_ids", [])}
                    if not relevant:
                        continue
                    found = set(ranked[:top_k]) & relevant
                    recalls.append(len(found) / len(relevant))
                    reciprocal.append(0.0)
                    for rank, exp_id in enumerate(ranked, start=1):
                        if exp_id in relevant:
                            reciprocal[-1] = 1.0 / rank
                            break
                cells.append(
                    {
                        "method": method,
                        "language": language,
                        "reranker": reranker,
                        "queries": len(recalls),
                        "recall10": (
                            round(sum(recalls) / len(recalls), 6) if recalls else 0.0
                        ),
                        "mrr": (
                            round(sum(reciprocal) / len(reciprocal), 6)
                            if reciprocal
                            else 0.0
                        ),
                        "p95_ms": round(_percentile(latencies, 0.95), 6),
                    }
                )
    return {
        "cell_count": len(cells),
        "methods": list(_METHODS),
        "languages": list(_LANGUAGES),
        "rerankers": list(_RERANKERS),
        "top_k": top_k,
        "rrf_k": RRF_K,
        "cells": cells,
    }
