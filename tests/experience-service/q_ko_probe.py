#!/usr/bin/env python3
"""q_ko_hash_pass probe against the FINAL default policy over real HTTP.

This probe drives the same production path the plugin uses:

    plugin -> GET /retrieve?query=...&policy=baseline_budget&top_k=0 -> service.py

It seeds the frozen lesson corpus in order (so the SQLite row id maps 1:1 to
the corpus lesson id), starts the real service with the final default policy,
sends the dedicated `q_ko_hash_pass` query, and records whether `L01` is
selected.

Privacy: the raw query text is read from the frozen dataset at runtime and is
never written to a test or an artifact. Only query_id, text_sha256, selected
lesson ids, scores and timings are stored.

Run from the repo root:

    python tests/experience-service/q_ko_probe.py

Artifacts:
    artifacts/experience-performance-2026-12-05/q_ko.txt
    artifacts/experience-performance-2026-12-05/q_ko.json
"""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = REPO_ROOT / "scripts" / "experience-system"
SERVICE_SCRIPT = SERVICE_DIR / "service.py"
CORPUS_PATH = REPO_ROOT / "exp_agent" / "learn" / "lessons.json"
DATASET_PATH = REPO_ROOT / "artifacts" / "experience-verification-2026-12-05" / "dataset.jsonl"
ARTIFACT_DIR = REPO_ROOT / "artifacts" / "experience-performance-2026-12-05"
REPORT_TXT = ARTIFACT_DIR / "q_ko.txt"
REPORT_JSON = ARTIFACT_DIR / "q_ko.json"

FINAL_POLICY = "baseline_budget"
QUERY_ID = "q_ko_hash_pass"
TARGET_LESSON = "L01"  # the adjudicated grade-2 target of q_ko_hash_pass
FETCH_TIMEOUT_MS = 10000
STARTUP_DEADLINE_S = 240.0

if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import selection  # noqa: E402
import service  # noqa: E402


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_json(path: Path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def load_jsonl(path: Path):
    rows = []
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_health(base: str, deadline_s: float = STARTUP_DEADLINE_S):
    deadline = time.monotonic() + deadline_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(base + "/health", timeout=2) as response:
                if response.status == 200:
                    return json.loads(response.read().decode("utf-8"))
        except Exception:  # noqa: BLE001 - service may not be bound yet
            time.sleep(0.2)
    return None


def http_json(url: str, method: str = "GET", payload=None, timeout: float = 300.0):
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    started = time.perf_counter()
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = json.loads(response.read().decode("utf-8"))
    return body, (time.perf_counter() - started) * 1000.0


def _terminate(proc: subprocess.Popen) -> None:
    try:
        proc.terminate()
        proc.wait(timeout=20)
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass


def lesson_maps() -> tuple[list[dict], dict[str, str], dict[str, str]]:
    """Return lessons in corpus order plus two id maps.

    * ``id_to_lesson`` maps the raw response item id (``"11"``) to a lesson id.
    * ``candidate_to_lesson`` maps the zero-padded candidate id used by the FTS
      BM25 ranker (``service._candidate_id``) to a lesson id.

    The corpus is seeded in order, so row N is corpus lesson N (1-based). This
    is the only id mapping used; nothing about L01 is special-cased.
    """
    corpus = load_json(CORPUS_PATH)
    lessons = corpus.get("lessons") or []
    if not lessons:
        raise RuntimeError("corpus has no lessons")
    id_to_lesson = {str(index + 1): lesson["id"] for index, lesson in enumerate(lessons)}
    candidate_to_lesson = {
        service._candidate_id(index + 1): lesson["id"] for index, lesson in enumerate(lessons)
    }
    return lessons, id_to_lesson, candidate_to_lesson


def resolve_query_text() -> dict:
    row = next(r for r in load_jsonl(DATASET_PATH) if r.get("query_id") == QUERY_ID)
    if row.get("text_redacted") or not row.get("text"):
        raise RuntimeError("q_ko_hash_pass text is redacted or empty")
    tokens = selection.tokenize(row["text"])
    return {
        "query_id": row["query_id"],
        "text": row["text"],
        "text_sha256": row["text_sha256"],
        "token_count": len(tokens),
        "ascii_token_count": sum(1 for token in tokens if token.isascii()),
        "hangul_token_count": sum(1 for token in tokens if not token.isascii()),
    }


def lexical_diagnostics(
    db_path: str,
    query_text: str,
    id_to_lesson: dict[str, str],
    candidate_to_lesson: dict[str, str],
) -> dict:
    """General lexical/tag diagnostics for the same query (no hardcoding)."""
    rows = service._active_rows(db_path)
    fts = service._FtsBm25(rows)
    token_set = set(selection.tokenize(query_text))
    bm25 = fts.rank(query_text)
    ranked_lessons = [
        candidate_to_lesson.get(candidate_id, candidate_id)
        for candidate_id, _ in bm25
    ]
    target_rank = (
        ranked_lessons.index(TARGET_LESSON) + 1
        if TARGET_LESSON in ranked_lessons
        else None
    )

    # Tag/domain token overlap per lesson (a general lexical signal).
    overlaps = {}
    for index, row in enumerate(rows):
        lesson_id = id_to_lesson.get(str(index + 1))
        if lesson_id is None:
            continue
        tags = set()
        for field in ("tags", "domain"):
            raw = row[field] if field in row.keys() else None
            if raw:
                for token in selection.tokenize(str(raw).replace(",", " ")):
                    tags.add(token)
        overlaps[lesson_id] = len(token_set & tags)
    top_overlap = sorted(overlaps.items(), key=lambda kv: (-kv[1], kv[0]))[:5]
    return {
        "bm25_enabled": True,
        "bm25_top5_lessons": ranked_lessons[:5],
        "target_bm25_rank": target_rank,
        "target_tag_domain_overlap": overlaps.get(TARGET_LESSON, 0),
        "max_tag_domain_overlap": max(overlaps.values()) if overlaps else 0,
        "top_tag_domain_overlap_lessons": [
            {"lesson_id": lesson_id, "shared_tokens": count} for lesson_id, count in top_overlap
        ],
        "query_token_count": len(token_set),
    }


def run_probe() -> dict:
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    db_dir = ARTIFACT_DIR / "q_ko-db"
    db_dir.mkdir(parents=True, exist_ok=True)
    db_path = str(db_dir / "experience.db")
    if Path(db_path).exists():
        Path(db_path).unlink()

    lessons, id_to_lesson, candidate_to_lesson = lesson_maps()
    query = resolve_query_text()

    port = free_port()
    base = f"http://127.0.0.1:{port}"
    out_path = ARTIFACT_DIR / "q_ko.service.out.log"
    err_path = ARTIFACT_DIR / "q_ko.service.err.log"

    result: dict = {
        "generated_at_utc": utc_now(),
        "query_id": query["query_id"],
        "text_sha256": query["text_sha256"],
        "query_token_count": query["token_count"],
        "query_ascii_token_count": query["ascii_token_count"],
        "query_hangul_token_count": query["hangul_token_count"],
        "final_policy": FINAL_POLICY,
        "target_lesson": TARGET_LESSON,
        "python": sys.version.split()[0],
        "fetch_timeout_ms": FETCH_TIMEOUT_MS,
        "timeout_or_error": None,
        "health_ready": None,
        "startup_to_health_ready_ms": None,
        "seed_count": 0,
        "seed_ms": None,
        "retrieve_ms": None,
        "policy_echo": None,
        "ranker": None,
        "degraded": None,
        "count": None,
        "selected_service_ids": [],
        "selected_lesson_ids": [],
        "selected_items": [],
        "target_selected": None,
        "lexical": None,
        "service_logs": {
            "stdout": str(out_path.relative_to(REPO_ROOT)),
            "stderr": str(err_path.relative_to(REPO_ROOT)),
        },
    }

    out_handle = open(out_path, "w", encoding="utf-8")
    err_handle = open(err_path, "w", encoding="utf-8")
    spawn_started = time.perf_counter()
    proc = subprocess.Popen(
        [
            sys.executable,
            str(SERVICE_SCRIPT),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--db",
            db_path,
            "--policy",
            FINAL_POLICY,
        ],
        cwd=str(REPO_ROOT),
        stdout=out_handle,
        stderr=err_handle,
    )
    try:
        health = wait_health(base)
        result["startup_to_health_ready_ms"] = round(
            (time.perf_counter() - spawn_started) * 1000.0, 3
        )
        if health is None:
            result["timeout_or_error"] = "service /health did not become ready"
            return result
        result["health_ready"] = health.get("ready")

        seed_started = time.perf_counter()
        for lesson in lessons:
            payload = {
                "trigger": lesson["trigger"],
                "mistake": lesson.get("mistake"),
                "action_text": lesson.get("action_text"),
                "evidence": lesson.get("evidence"),
                "domain": lesson.get("domain") or [],
                "tags": lesson.get("tags") or [],
                "confidence": lesson.get("confidence", 0.5),
            }
            try:
                http_json(base + "/learn", "POST", payload, timeout=120.0)
            except (urllib.error.URLError, TimeoutError) as exc:  # noqa: PERF203
                result["timeout_or_error"] = f"learn failed: {type(exc).__name__}: {exc}"
                return result
            result["seed_count"] += 1
        result["seed_ms"] = round((time.perf_counter() - seed_started) * 1000.0, 3)

        url = (
            base
            + "/retrieve?"
            + urllib.parse.urlencode(
                {"query": query["text"], "policy": FINAL_POLICY, "top_k": "0"}
            )
        )
        try:
            body, retrieve_ms = http_json(url, timeout=60.0)
        except (urllib.error.URLError, TimeoutError) as exc:
            result["timeout_or_error"] = f"retrieve failed: {type(exc).__name__}: {exc}"
            return result

        result["retrieve_ms"] = round(retrieve_ms, 3)
        if retrieve_ms > FETCH_TIMEOUT_MS:
            result["timeout_or_error"] = (
                f"retrieve exceeded {FETCH_TIMEOUT_MS} ms: {retrieve_ms:.3f} ms"
            )
        result["policy_echo"] = body.get("policy")
        result["ranker"] = body.get("ranker")
        result["degraded"] = body.get("degraded")
        result["count"] = body.get("count")

        items = body.get("items") or []
        for item in items:
            service_id = str(item.get("id"))
            lesson_id = id_to_lesson.get(service_id)
            result["selected_service_ids"].append(service_id)
            result["selected_lesson_ids"].append(lesson_id)
            result["selected_items"].append(
                {
                    "service_id": service_id,
                    "lesson_id": lesson_id,
                    "score": item.get("score"),
                    "vector_score": item.get("vector_score"),
                    "rank": item.get("rank"),
                }
            )
        result["target_selected"] = TARGET_LESSON in result["selected_lesson_ids"]

        result["lexical"] = lexical_diagnostics(
            db_path, query["text"], id_to_lesson, candidate_to_lesson
        )
    finally:
        _terminate(proc)
        out_handle.close()
        err_handle.close()
    return result


def write_report(result: dict) -> None:
    lines = [
        "experience service q_ko_hash_pass probe (final default policy)",
        f"generated_at_utc: {result['generated_at_utc']}",
        f"query_id: {result['query_id']}",
        f"text_sha256: {result['text_sha256']}",
        f"query_token_count: {result['query_token_count']}",
        f"query_ascii_token_count: {result['query_ascii_token_count']}",
        f"query_hangul_token_count: {result['query_hangul_token_count']}",
        f"final_policy: {result['final_policy']}",
        f"target_lesson: {result['target_lesson']}",
        f"plugin_fetch_timeout_ms: {result['fetch_timeout_ms']}",
        "",
        "Production HTTP path: plugin URL -> service.py /retrieve.",
        f"health_ready: {result['health_ready']}",
        f"startup_to_health_ready_ms: {result['startup_to_health_ready_ms']}",
        f"seed_count: {result['seed_count']}",
        f"seed_ms: {result['seed_ms']}",
        f"retrieve_ms: {result['retrieve_ms']}",
        f"policy_echo: {result['policy_echo']}",
        f"ranker: {result['ranker']}",
        f"degraded: {result['degraded']}",
        f"count: {result['count']}",
        f"selected_service_ids: {result['selected_service_ids']}",
        f"selected_lesson_ids: {result['selected_lesson_ids']}",
        f"target_selected ({result['target_lesson']}): {result['target_selected']}",
        f"timeout_or_error: {result['timeout_or_error']}",
        f"service_stdout_log: {result['service_logs']['stdout']}",
        f"service_stderr_log: {result['service_logs']['stderr']}",
        "",
        "lexical/tag diagnostics (general, not L01-specific):",
        json.dumps(result["lexical"], ensure_ascii=False, indent=2),
        "",
        f"overall: {'PASS' if result['target_selected'] else 'FAIL (open)'}",
        "A FAIL here is recorded as an open retrieval failure; it is not relabeled PASS.",
    ]
    REPORT_TXT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    REPORT_JSON.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    result = run_probe()
    write_report(result)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print(f"report: {REPORT_TXT}")
    return 0 if result["target_selected"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
