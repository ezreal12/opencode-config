"""Deterministic retrieval fixture.

Rows cover every status the filter must reject (candidate, quarantined,
retired, incomplete), two project scopes (``proj-a``, ``proj-b``), an unrelated
project (``proj-other``), and both languages (ko, en). Queries carry the keys
of their relevant rows; :func:`load` resolves those keys to inserted row ids.
"""

from __future__ import annotations

ROWS: list[dict] = [
    {
        "key": "ko_deploy",
        "lang": "ko",
        "domain": ["devops"],
        "tags": ["deploy", "env"],
        "trigger": "배포 실패 환경변수가 누락되었다",
        "action_text": "배포 전에 환경변수를 확인한다",
        "status": "active",
        "project_key": None,
    },
    {
        "key": "ko_dep",
        "lang": "ko",
        "domain": ["dev"],
        "tags": ["dependency"],
        "trigger": "테스트 실패 의존성 버전이 충돌했다",
        "action_text": "의존성 버전을 고정하고 확인한다",
        "status": "active",
        "project_key": "proj-a",
    },
    {
        "key": "ko_mig",
        "lang": "ko",
        "domain": ["db"],
        "tags": ["migration"],
        "trigger": "마이그레이션 잠금이 걸렸다",
        "action_text": "마이그레이션 전에 잠금을 확인한다",
        "status": "active",
        "project_key": None,
    },
    {
        "key": "ko_build",
        "lang": "ko",
        "domain": ["build"],
        "tags": ["cache"],
        "trigger": "빌드 캐시가 오염되었다",
        "action_text": "빌드 캐시를 지우고 확인한다",
        "status": "active",
        "project_key": "proj-b",
    },
    {
        "key": "ko_deploy_candidate",
        "lang": "ko",
        "domain": ["devops"],
        "tags": ["deploy"],
        "trigger": "배포 실패 환경변수가 누락되었다 복제",
        "action_text": "배포 전에 환경변수를 확인한다 복제",
        "status": "candidate",
        "project_key": None,
    },
    {
        "key": "ko_dep_quarantined",
        "lang": "ko",
        "domain": ["dev"],
        "tags": ["dependency"],
        "trigger": "테스트 실패 의존성 버전이 충돌했다 격리",
        "action_text": "의존성 버전을 고정하고 확인한다 격리",
        "status": "quarantined",
        "project_key": None,
    },
    {
        "key": "ko_deploy_retired",
        "lang": "ko",
        "domain": ["devops"],
        "tags": ["deploy"],
        "trigger": "배포 실패 환경변수가 누락되었다 은퇴",
        "action_text": "배포 전에 환경변수를 확인한다 은퇴",
        "status": "retired",
        "project_key": None,
    },
    {
        "key": "ko_deploy_incomplete",
        "lang": "ko",
        "domain": ["devops"],
        "tags": ["deploy"],
        "trigger": "배포 실패 환경변수가 누락되었다 미완성",
        "action_text": "배포 전에 환경변수를 확인한다 미완성",
        "status": "incomplete",
        "project_key": None,
    },
    {
        "key": "en_deploy",
        "lang": "en",
        "domain": ["devops"],
        "tags": ["deploy", "env"],
        "trigger": "deploy failed environment variable missing",
        "action_text": "check environment variable before deploy",
        "status": "active",
        "project_key": None,
    },
    {
        "key": "en_dep",
        "lang": "en",
        "domain": ["dev"],
        "tags": ["dependency"],
        "trigger": "test failed dependency version conflict",
        "action_text": "check and pin dependency version",
        "status": "active",
        "project_key": "proj-a",
    },
    {
        "key": "en_mig",
        "lang": "en",
        "domain": ["db"],
        "tags": ["migration"],
        "trigger": "database migration lock timeout",
        "action_text": "check lock before migration",
        "status": "active",
        "project_key": None,
    },
    {
        "key": "en_build",
        "lang": "en",
        "domain": ["build"],
        "tags": ["cache"],
        "trigger": "build cache corruption detected",
        "action_text": "clear build cache and check",
        "status": "active",
        "project_key": "proj-b",
    },
    {
        "key": "en_deploy_other",
        "lang": "en",
        "domain": ["devops"],
        "tags": ["deploy"],
        "trigger": "deploy rollback secret missing",
        "action_text": "check secret before rollback",
        "status": "active",
        "project_key": "proj-other",
    },
    {
        "key": "en_dep_other",
        "lang": "en",
        "domain": ["dev"],
        "tags": ["dependency"],
        "trigger": "dependency conflict in other project",
        "action_text": "check dependency in other project",
        "status": "active",
        "project_key": "proj-other",
    },
]

QUERIES: list[dict] = [
    {
        "id": "ko_deploy",
        "language": "ko",
        "text": "배포 환경변수가 누락되었다",
        "relevant": ["ko_deploy"],
    },
    {
        "id": "ko_dep",
        "language": "ko",
        "text": "의존성 버전이 충돌했다",
        "relevant": ["ko_dep"],
    },
    {
        "id": "ko_mig",
        "language": "ko",
        "text": "마이그레이션 잠금이 걸렸다",
        "relevant": ["ko_mig"],
    },
    {
        "id": "ko_build",
        "language": "ko",
        "text": "빌드 캐시가 오염되었다",
        "relevant": ["ko_build"],
    },
    {
        "id": "en_deploy",
        "language": "en",
        "text": "deploy environment variable missing",
        "relevant": ["en_deploy"],
    },
    {
        "id": "en_dep",
        "language": "en",
        "text": "dependency version conflict",
        "relevant": ["en_dep"],
    },
    {
        "id": "en_mig",
        "language": "en",
        "text": "migration lock timeout",
        "relevant": ["en_mig"],
    },
    {
        "id": "en_build",
        "language": "en",
        "text": "build cache corruption",
        "relevant": ["en_build"],
    },
]


def load(store) -> dict:
    """Insert ``ROWS`` through the real store and resolve query keys to ids."""
    id_map: dict[str, int] = {}
    for index, row in enumerate(ROWS):
        result = store.insert(
            trigger=row["trigger"],
            action_id="fixture-" + row["key"],
            domain=row["domain"],
            tags=row["tags"],
            action_text=row["action_text"],
            source="agent",
            confidence=0.5,
            status=row["status"],
            project_key=row["project_key"],
            lang=row["lang"],
            created_at=1000 + index,
        )
        id_map[row["key"]] = result.id

    queries = []
    for query in QUERIES:
        queries.append(
            {
                "id": query["id"],
                "language": query["language"],
                "text": query["text"],
                "relevant_ids": [id_map[key] for key in query["relevant"]],
            }
        )
    return {"rows": ROWS, "id_map": id_map, "queries": queries}


def active_count() -> int:
    return sum(1 for row in ROWS if row["status"] == "active")
