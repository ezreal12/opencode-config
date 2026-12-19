#!/usr/bin/env python3
"""Measure the production experience selection path after the w13 policy wiring.

This probe exercises the real HTTP path used by the plugin:

    plugin -> GET /retrieve?query=...&policy=<name>&top_k=0 -> service.py

It seeds the frozen lesson corpus into a temporary DB with the real local
embedding model, starts the real service on an ephemeral port, and measures
wall-clock latency for the validation split of the frozen w01 protocol.

Measured per policy:
  * p50 / p95 retrieval latency (HTTP request -> JSON response)
  * average injected rows, tokens, characters
  * budget compliance (max 3 rows / 1200 chars)
  * every selected row is active

Also recorded:
  * hang-timeout behavior of the plugin fetch bound (node probe)
  * cold-start latency of a fresh service process (no warm model)

Limits (pre-registered, confirmed by the parent verifier):
  * p95 <= 300 ms end-to-end (exp_agent/learn/lessons.json L03/L04/L07)
  * max 3 injected rows / 1200 injected characters
    (artifacts/experience-verification-2026-12-05/protocol.md sections 6-7)
  * no separate token limit; tokens are reported as observed

Raw private query text is never written to artifacts: only query_id,
text_sha256, scores, counts, and timings are stored.

Run from the repo root:
    python tests/experience-performance/perf_probe.py
"""

from __future__ import annotations

import argparse
import json
import math
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = REPO_ROOT / "scripts" / "experience-system"
VERIFICATION_DIR = REPO_ROOT / "artifacts" / "experience-verification-2026-12-05"
CORPUS_PATH = REPO_ROOT / "exp_agent" / "learn" / "lessons.json"
OUT_DIR = REPO_ROOT / "artifacts" / "experience-performance-2026-12-05"
HANG_PROBE = Path(__file__).resolve().parent / "hang_probe.mjs"
SERVICE_SCRIPT = SERVICE_DIR / "service.py"
RUN_ID = "run_inst_bf5a6c9b032e417eab11_2"

if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import selection  # noqa: E402
import service  # noqa: E402

P95_LIMIT_MS = 300.0
MAX_ROWS_BUDGET = 3
MAX_CHARS_BUDGET = 1200
DEFAULT_FETCH_TIMEOUT_MS = 10000

POLICIES = ["rerank_crossencoder", "baseline_budget", "baseline_current"]
# Final selected policy (service.mjs:37 SELECTED_POLICY): the measured
# latency-safe default. rerank_crossencoder is measured as the alternative.
FINAL_POLICY = "baseline_budget"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def percentile(values, fraction: float) -> float:
    """Nearest-rank percentile, matching service.queue.Metrics."""
    if not values:
        return 0.0
    ordered = sorted(float(value) for value in values)
    rank = max(1, math.ceil(fraction * len(ordered)))
    return ordered[min(len(ordered) - 1, rank - 1)]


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


def load_validation_queries() -> list[dict]:
    dataset = {row["query_id"]: row for row in load_jsonl(VERIFICATION_DIR / "dataset.jsonl")}
    split = load_json(VERIFICATION_DIR / "split.json")
    queries = []
    for query_id in split["validation"]:
        row = dataset[query_id]
        if row.get("text_redacted"):
            continue
        text = row.get("text")
        if not text:
            continue
        queries.append(
            {
                "query_id": query_id,
                "text": text,
                "text_sha256": row["text_sha256"],
            }
        )
    return queries


def seed_corpus(db_path: str) -> dict:
    corpus = load_json(CORPUS_PATH)
    lessons = corpus.get("lessons") or []
    if not lessons:
        raise RuntimeError("corpus has no lessons")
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
        service.learn(db_path, payload)
    return {"count": len(lessons), "sha256": None, "schema": corpus.get("schema")}


def render_text(item: dict) -> str:
    parts = [item.get("trigger") or ""]
    if item.get("mistake"):
        parts.append(str(item["mistake"]))
    if item.get("action_text"):
        parts.append(str(item["action_text"]))
    return "\n".join(part for part in parts if part)


def http_get_json(url: str, timeout: float) -> tuple[dict, float]:
    started = time.perf_counter()
    with urllib.request.urlopen(url, timeout=timeout) as response:
        body = json.loads(response.read().decode("utf-8"))
    elapsed_ms = (time.perf_counter() - started) * 1000.0
    return body, elapsed_ms


def query_url(base: str, policy: str, text: str) -> str:
    params = urllib.parse.urlencode(
        {"query": text, "policy": policy, "top_k": "0"}
    )
    return f"{base}/retrieve?{params}"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_health(base: str, deadline_s: float = 60.0) -> bool:
    deadline = time.monotonic() + deadline_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(base + "/health", timeout=2) as response:
                if response.status == 200:
                    return True
        except Exception:
            time.sleep(0.2)
    return False


def run_hang_probe() -> dict:
    """Run the node hang probe; it prints two JSON lines (configured + default)."""
    if not HANG_PROBE.exists():
        return {"ok": False, "error": "hang_probe.mjs missing"}
    completed = subprocess.run(
        ["node", str(HANG_PROBE)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=120,
    )
    cases = []
    for line in completed.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            cases.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return {
        "ok": completed.returncode == 0 and len(cases) >= 2,
        "exit": completed.returncode,
        "cases": cases,
        "stderr": completed.stderr[-1000:],
    }


def run_cold_start(db_path: str, timeout_s: float = 600.0) -> dict:
    """Start a fresh service with --no-warm-model and time its first retrieval."""
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stdout_path = OUT_DIR / "cold-start.service.out.log"
    stderr_path = OUT_DIR / "cold-start.service.err.log"
    out_handle = open(stdout_path, "w", encoding="utf-8")
    err_handle = open(stderr_path, "w", encoding="utf-8")
    started = time.perf_counter()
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
            "--no-warm-model",
            "--policy",
            "rerank_crossencoder",
        ],
        cwd=str(REPO_ROOT),
        stdout=out_handle,
        stderr=err_handle,
    )
    result: dict = {
        "started": False,
        "elapsed_ms": None,
        "fetch_timeout_ms": DEFAULT_FETCH_TIMEOUT_MS,
        "exceeded_fetch_timeout": None,
        "count": None,
        "error": None,
    }
    try:
        result["started"] = wait_health(base)
        if not result["started"]:
            result["error"] = "service health did not become ready"
            return result
        query = load_validation_queries()[0]
        url = query_url(base, "rerank_crossencoder", query["text"])
        request_started = time.perf_counter()
        try:
            body, _ = http_get_json(url, timeout=timeout_s)
            result["elapsed_ms"] = round((time.perf_counter() - request_started) * 1000.0, 3)
            result["count"] = body.get("count")
            result["policy"] = body.get("policy")
            result["degraded"] = body.get("degraded")
        except Exception as exc:  # noqa: BLE001 - record any failure
            result["elapsed_ms"] = round((time.perf_counter() - request_started) * 1000.0, 3)
            result["error"] = f"{type(exc).__name__}: {exc}"
        if result["elapsed_ms"] is not None:
            result["exceeded_fetch_timeout"] = result["elapsed_ms"] > DEFAULT_FETCH_TIMEOUT_MS
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=20)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        out_handle.close()
        err_handle.close()
    result["total_startup_s"] = round(time.perf_counter() - started, 3)
    result["stdout_log"] = str(stdout_path.relative_to(REPO_ROOT))
    result["stderr_log"] = str(stderr_path.relative_to(REPO_ROOT))
    return result


def measure_server(base: str, queries: list[dict], reps: int) -> dict:
    """Warm up, then measure every policy over the validation queries."""
    results: dict[str, dict] = {}
    request_rows: list[dict] = []
    for policy in POLICIES:
        # Warm the policy path (model is already loaded; this stabilises the
        # per-request FTS build and any lazy reranker load).
        for warm in range(2):
            warm_query = queries[warm % len(queries)]
            http_get_json(query_url(base, policy, warm_query["text"]), timeout=120)

        samples: list[float] = []
        per_query: dict[str, dict] = {}
        failures: list[dict] = []
        for rep in range(reps):
            for query in queries:
                try:
                    body, elapsed_ms = http_get_json(
                        query_url(base, policy, query["text"]), timeout=120
                    )
                except Exception as exc:  # noqa: BLE001 - record and continue
                    failures.append(
                        {
                            "query_id": query["query_id"],
                            "rep": rep,
                            "error": f"{type(exc).__name__}: {exc}",
                        }
                    )
                    continue
                items = body.get("items") or []
                tokens = sum(selection.token_count(render_text(item)) for item in items)
                chars = sum(len(render_text(item)) for item in items)
                rows = len(items)
                all_active = all(str(item.get("status")) == "active" for item in items)
                budget_ok = rows <= MAX_ROWS_BUDGET and chars <= MAX_CHARS_BUDGET
                samples.append(elapsed_ms)
                request_rows.append(
                    {
                        "policy": policy,
                        "query_id": query["query_id"],
                        "text_sha256": query["text_sha256"],
                        "rep": rep,
                        "elapsed_ms": round(elapsed_ms, 3),
                        "http_status": 200,
                        "count": rows,
                        "tokens": tokens,
                        "chars": chars,
                        "budget_ok": budget_ok,
                        "all_active": all_active,
                        "policy_echo": body.get("policy"),
                        "ranker": body.get("ranker"),
                        "degraded": body.get("degraded"),
                    }
                )
                per_query[query["query_id"]] = {
                    "query_id": query["query_id"],
                    "text_sha256": query["text_sha256"],
                    "rows": rows,
                    "tokens": tokens,
                    "chars": chars,
                    "budget_ok": budget_ok,
                    "all_active": all_active,
                    "last_elapsed_ms": round(elapsed_ms, 3),
                }

        if not samples:
            results[policy] = {
                "samples": 0,
                "failures": failures,
                "p50_ms": None,
                "p95_ms": None,
                "budget_ok": False,
            }
            continue

        q_rows = [entry["rows"] for entry in per_query.values()]
        q_tokens = [entry["tokens"] for entry in per_query.values()]
        q_chars = [entry["chars"] for entry in per_query.values()]
        results[policy] = {
            "samples": len(samples),
            "queries": len(per_query),
            "failures": failures,
            "p50_ms": round(percentile(samples, 0.50), 3),
            "p95_ms": round(percentile(samples, 0.95), 3),
            "min_ms": round(min(samples), 3),
            "max_ms": round(max(samples), 3),
            "mean_ms": round(sum(samples) / len(samples), 3),
            "avg_rows": round(sum(q_rows) / len(q_rows), 4) if q_rows else None,
            "avg_tokens": round(sum(q_tokens) / len(q_tokens), 4) if q_tokens else None,
            "avg_chars": round(sum(q_chars) / len(q_chars), 4) if q_chars else None,
            "max_rows": max(q_rows) if q_rows else None,
            "max_chars": max(q_chars) if q_chars else None,
            "budget_ok": all(entry["budget_ok"] for entry in per_query.values()),
            "all_active": all(entry["all_active"] for entry in per_query.values()),
            "per_query": list(per_query.values()),
        }
    return {"policies": results, "requests": request_rows}


def write_csv(path: Path, rows: list[dict]) -> None:
    columns = [
        "policy",
        "query_id",
        "text_sha256",
        "rep",
        "elapsed_ms",
        "http_status",
        "count",
        "tokens",
        "chars",
        "budget_ok",
        "all_active",
        "policy_echo",
        "ranker",
        "degraded",
    ]
    import csv

    with open(path, "w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=columns)
        writer.writeheader()
        for row in rows:
            writer.writerow({key: row.get(key) for key in columns})


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Experience retrieval performance probe")
    parser.add_argument("--reps", type=int, default=5)
    parser.add_argument("--max-queries", type=int, default=None)
    parser.add_argument("--skip-hang", action="store_true")
    parser.add_argument("--skip-cold-start", action="store_true")
    parser.add_argument("--out-dir", default=str(OUT_DIR))
    parser.add_argument("--final-policy", default=FINAL_POLICY)
    args = parser.parse_args(argv)

    out_dir = Path(args.out_dir)
    if not out_dir.is_absolute():
        out_dir = REPO_ROOT / out_dir
    out_dir.mkdir(parents=True, exist_ok=True)

    started = time.perf_counter()
    print(f"repo={REPO_ROOT}")
    print(f"out_dir={out_dir}")
    print(f"run_id={RUN_ID}")

    queries = load_validation_queries()
    if args.max_queries is not None:
        queries = queries[: args.max_queries]
    print(f"validation_queries={len(queries)} reps={args.reps}")

    tmp_dir = tempfile.mkdtemp(prefix="exp-perf-")
    db_path = os.path.abspath(os.path.join(tmp_dir, "experience.db"))
    service.init_db(db_path)

    print("loading real embedding model and seeding corpus...")
    seed_started = time.perf_counter()
    corpus = seed_corpus(db_path)
    corpus["seed_elapsed_s"] = round(time.perf_counter() - seed_started, 3)
    print(f"seeded lessons={corpus['count']} in {corpus['seed_elapsed_s']}s")

    print("loading cross-encoder reranker...")
    reranker_started = time.perf_counter()
    reranker = service.get_reranker()
    reranker_name = getattr(reranker, "model_name", None) if reranker else None
    reranker_elapsed = round(time.perf_counter() - reranker_started, 3)
    print(f"reranker={reranker_name} load_s={reranker_elapsed}")

    server = service.create_server("127.0.0.1", 0, db_path)
    port = server.server_address[1]
    base = f"http://127.0.0.1:{port}"
    import threading

    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print(f"service={base}")

    try:
        measured = measure_server(base, queries, args.reps)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)

    hang = {"skipped": True}
    if not args.skip_hang:
        print("running hang-timeout probe...")
        hang = run_hang_probe()
        print(
            "hang cases="
            + json.dumps([case.get("case") for case in hang.get("cases", [])])
        )

    cold = {"skipped": True}
    if not args.skip_cold_start:
        print("running cold-start probe (fresh process, no warm model)...")
        cold = run_cold_start(db_path)
        print(f"cold_start elapsed_ms={cold.get('elapsed_ms')}")

    selected = measured["policies"].get(args.final_policy, {})
    alternative = measured["policies"].get("rerank_crossencoder", {})
    failures = selected.get("failures") or []
    p95 = selected.get("p95_ms")
    budget_ok = selected.get("budget_ok") is True
    all_active = selected.get("all_active") is True
    steady_state_pass = bool(
        p95 is not None
        and p95 <= P95_LIMIT_MS
        and budget_ok
        and all_active
        and not failures
    )

    result = {
        "task": "w18",
        "run_id": RUN_ID,
        "generated_at_utc": utc_now(),
        "repo_root": str(REPO_ROOT),
        "python": sys.version.split()[0],
        "service": "scripts/experience-system/service.py",
        "service_script_sha256": None,
        "split": "validation",
        "queries": len(queries),
        "reps": args.reps,
        "corpus": corpus,
        "model": service.MODEL_NAME,
        "reranker": reranker_name,
        "reranker_load_s": reranker_elapsed,
        "limits": {
            "p95_ms_max": P95_LIMIT_MS,
            "max_rows": MAX_ROWS_BUDGET,
            "max_chars": MAX_CHARS_BUDGET,
            "token_limit": None,
            "sources": [
                "exp_agent/learn/lessons.json L03/L04/L07 (300 ms e2e p95)",
                "artifacts/experience-verification-2026-12-05/protocol.md sections 6-7 (3 rows / 1200 chars)",
            ],
        },
        "policies": measured["policies"],
        "final_policy": args.final_policy,
        "comparison": {
            "selected": args.final_policy,
            "alternative": "rerank_crossencoder",
            "selected_p95_ms": p95,
            "alternative_p95_ms": alternative.get("p95_ms"),
            "p95_delta_ms": (
                round(p95 - alternative["p95_ms"], 3)
                if p95 is not None and alternative.get("p95_ms") is not None
                else None
            ),
            "selected_avg_tokens": selected.get("avg_tokens"),
            "alternative_avg_tokens": alternative.get("avg_tokens"),
            "selected_avg_rows": selected.get("avg_rows"),
            "alternative_avg_rows": alternative.get("avg_rows"),
        },
        "hang_timeout": hang,
        "cold_start": cold,
        "verdict": {
            "steady_state": "PASS" if steady_state_pass else "FAIL",
            "p95_ok": bool(p95 is not None and p95 <= P95_LIMIT_MS),
            "budget_ok": budget_ok,
            "all_active": all_active,
            "request_failures": len(failures),
            "cold_start_exceeded_fetch_timeout": cold.get("exceeded_fetch_timeout"),
        },
    }

    with open(out_dir / "measurements.json", "w", encoding="utf-8") as handle:
        json.dump(result, handle, ensure_ascii=False, indent=2)
    write_csv(out_dir / "requests.csv", measured["requests"])
    print(json.dumps(result["verdict"], ensure_ascii=False))
    print(f"elapsed_s={round(time.perf_counter() - started, 1)}")
    return 0 if steady_state_pass else 1


if __name__ == "__main__":
    raise SystemExit(main())
