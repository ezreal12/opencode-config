"""Retrieval tests: FTS5 trigram/prefix, sqlite-vec, RRF, filters, 16 cells."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from exp_agent.db import schema  # noqa: E402
from exp_agent.repo import store as repo  # noqa: E402
from exp_agent.retrieval import embedding, fixtures, search  # noqa: E402


@pytest.fixture()
def loaded():
    try:
        store = repo.ExperienceStore.open(":memory:", with_vec=True)
    except schema.MissingDependency as exc:  # pragma: no cover - host dependent
        pytest.skip(str(exc))
    fixture = fixtures.load(store)
    search.ensure_indexes(store.conn, rebuild=True)
    embedder = embedding.HashEmbedder()
    search.embed_experiences(store.conn, embedder)
    try:
        yield store, fixture, embedder
    finally:
        store.conn.close()


def test_hash_embedder_is_deterministic_and_normalized() -> None:
    embedder = embedding.HashEmbedder()
    first = embedder.embed(["deploy environment"])[0]
    second = embedder.embed(["deploy environment"])[0]
    other = embedder.embed(["build cache"])[0]
    assert embedder.dim == schema.EMBEDDING_DIM
    assert first == second
    assert first != other
    assert abs(sum(value * value for value in first) ** 0.5 - 1.0) < 1e-9


def test_embedding_roles_order() -> None:
    assert embedding.MODEL_ORDER == (
        embedding.PRIMARY_MODEL,
        embedding.FALLBACK_MODEL,
        embedding.HASH_MODEL,
    )
    roles = dict(embedding.EMBEDDER_ROLES)
    assert roles == {
        "primary": "BAAI/bge-m3",
        "fallback": "intfloat/multilingual-e5-small",
        "fixture": "hash-fixture",
    }
    selection = embedding.resolve_embedder(allow_models=False)
    assert isinstance(selection.embedder, embedding.HashEmbedder)
    assert selection.source == embedding.HASH_MODEL


def test_rrf_order_and_tie_break() -> None:
    fused = search.rrf_merge(
        {"trigram": [1, 2, 3], "prefix": [2, 3, 4], "vector": [3, 1]},
        k=60,
        top_k=10,
    )
    # id 1 and id 2 tie at 1/61 + 1/62; the tie-break keeps the lower id.
    assert [hit.id for hit in fused] == [3, 1, 2, 4]
    assert fused[0].ranks == {"trigram": 3, "prefix": 2, "vector": 1}
    tie = search.rrf_merge({"a": [5], "b": [6]}, k=60, top_k=10)
    assert [hit.id for hit in tie] == [5, 6]


def test_top_k_caps_at_eight() -> None:
    fused = search.rrf_merge(
        {"a": list(range(1, 21))}, k=60, top_k=search.TOP_K
    )
    assert search.TOP_K == 8
    assert len(fused) == 8


def test_indexes_and_lists_find_targets(loaded) -> None:
    store, fixture, embedder = loaded
    ids = fixture["id_map"]
    conn = store.conn

    trigram = search.fts_trigram(conn, "환경변수가 누락되었다")
    prefix = search.fts_prefix(conn, "의존성")
    vector = search.vector_search(
        conn, embedder.embed(["배포 환경변수가 누락되었다"])[0], limit=10
    )
    assert ids["ko_deploy"] in trigram
    assert ids["ko_dep"] in prefix
    assert ids["ko_deploy"] in vector


def test_filters_active_project_domain(loaded) -> None:
    store, fixture, _ = loaded
    ids = fixture["id_map"]
    conn = store.conn

    eligible = search.eligible_ids(conn)
    assert ids["ko_deploy_candidate"] not in eligible
    assert ids["ko_dep_quarantined"] not in eligible
    assert ids["ko_deploy_retired"] not in eligible
    assert ids["ko_deploy_incomplete"] not in eligible
    assert ids["ko_deploy"] in eligible

    project = search.eligible_ids(conn, project_key="proj-a")
    assert ids["ko_deploy"] in project
    assert ids["ko_dep"] in project
    assert ids["ko_build"] not in project
    assert ids["en_deploy_other"] not in project

    domain = search.eligible_ids(conn, domain="db")
    assert domain == {ids["ko_mig"], ids["en_mig"]}


def test_search_applies_filters_and_cap(loaded) -> None:
    store, fixture, embedder = loaded
    ids = fixture["id_map"]
    conn = store.conn

    result = search.search(conn, "확인한다", embedder=embedder, domain="devops")
    assert result.hits
    assert len(result.hits) <= search.TOP_K
    allowed = search.eligible_ids(conn, domain="devops")
    assert {hit.id for hit in result.hits} <= allowed
    assert ids["ko_deploy"] in {hit.id for hit in result.hits}

    project = search.search(
        conn, "check dependency", embedder=embedder, project_key="proj-a"
    )
    allowed_project = search.eligible_ids(conn, project_key="proj-a")
    assert {hit.id for hit in project.hits} <= allowed_project


def test_fixture_matrix_has_16_cells(loaded) -> None:
    store, fixture, embedder = loaded
    matrix = search.evaluate_matrix(store.conn, fixture, embedder=embedder)
    assert matrix["cell_count"] == 16
    triples = {
        (cell["method"], cell["language"], cell["reranker"])
        for cell in matrix["cells"]
    }
    assert len(triples) == 16
    assert set(matrix["methods"]) == {"fts5", "vector", "rrf", "hybrid"}
    assert set(matrix["languages"]) == {"ko", "en"}
    assert set(matrix["rerankers"]) == {False, True}
    for cell in matrix["cells"]:
        assert cell["queries"] == 4
        assert 0.0 <= cell["recall10"] <= 1.0
        assert 0.0 <= cell["mrr"] <= 1.0
        assert cell["p95_ms"] >= 0.0
