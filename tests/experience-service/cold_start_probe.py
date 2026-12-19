#!/usr/bin/env python3
"""Cold-start / warmup probe for the experience service.

The service loads the local embedding model (and, when the policy reranks, the
cross-encoder) before `/health` answers. This probe measures the real HTTP path
from a fresh process:

    spawn -> /health ready -> /learn seed -> first GET /retrieve

and checks the first `/retrieve` fits the plugin's 10 s fetch bound.

Two scenarios are measured:

  * startup_warm   - default startup warmup, rerank policy requested.
  * explicit_warmup - service started with `--no-warm-model`, then the
                     `/warmup` endpoint is called before the first request.
                     This proves the diagnostic skip-warmup mode can still be
                     made ready on demand.

Query text here is a synthetic string. No private query text is written to the
report. Run from the repo root:

    python tests/experience-service/cold_start_probe.py

It writes ``artifacts/experience-performance-2026-12-05/cold-start.txt``.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVICE_SCRIPT = REPO_ROOT / "scripts" / "experience-system" / "service.py"
ARTIFACT_DIR = REPO_ROOT / "artifacts" / "experience-performance-2026-12-05"
REPORT_PATH = ARTIFACT_DIR / "cold-start.txt"

# Mirrors .opencode/plugins/experience-system/service.mjs
# DEFAULT_FETCH_TIMEOUT_MS / MAX_FETCH_TIMEOUT_MS.
FETCH_TIMEOUT_MS = 10000
STARTUP_DEADLINE_S = 240.0

# Synthetic, non-private query. It matches the first seed lesson so the
# first request has a candidate and actually exercises the rerank path.
QUERY = "a sqlite connection leaked in a test fixture"
SEED_LESSONS = [
    {
        "trigger": "a sqlite connection leaked in a test fixture",
        "mistake": "the connection was not closed",
        "action_text": "close the connection in a finally block",
        "evidence": "cold_start_probe",
        "domain": ["test"],
        "tags": ["sqlite"],
        "confidence": 0.6,
    },
    {
        "trigger": "the first retrieve paid a model load stall",
        "mistake": "the model was loaded lazily on the first request",
        "action_text": "warm the model before the server binds",
        "evidence": "cold_start_probe",
        "domain": ["service"],
        "tags": ["warmup"],
        "confidence": 0.7,
    },
]


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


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


def _terminate(proc: subprocess.Popen) -> None:
    try:
        proc.terminate()
        proc.wait(timeout=20)
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass


def run_scenario(no_warm: bool, policy: str = "rerank_crossencoder", seed_rows: int = 2):
    """Start one fresh service process and time startup and the first retrieve.

    Returns a plain dict with the exact timings. Never raises for a slow
    request; the caller asserts on ``first_request_ms``.
    """
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    run_dir = ARTIFACT_DIR / ("cold-start-db.explicit" if no_warm else "cold-start-db.startup")
    run_dir.mkdir(parents=True, exist_ok=True)
    db_path = str(run_dir / "experience.db")
    if os.path.exists(db_path):
        os.remove(db_path)
    port = free_port()
    base = f"http://127.0.0.1:{port}"
    tag = "explicit_warmup" if no_warm else "startup_warm"
    out_path = ARTIFACT_DIR / f"cold-start.{tag}.out.log"
    err_path = ARTIFACT_DIR / f"cold-start.{tag}.err.log"

    args = [
        sys.executable,
        str(SERVICE_SCRIPT),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--db",
        db_path,
        "--policy",
        policy,
    ]
    if no_warm:
        args.append("--no-warm-model")

    result = {
        "scenario": tag,
        "started": False,
        "no_warm": no_warm,
        "policy": policy,
        "fetch_timeout_ms": FETCH_TIMEOUT_MS,
        "python": sys.version.split()[0],
        "stdout_log": str(out_path.relative_to(REPO_ROOT)),
        "stderr_log": str(err_path.relative_to(REPO_ROOT)),
        "startup_ms": None,
        "first_request_ms": None,
        "warmup_endpoint_ms": None,
        "health": None,
        "health_ready": None,
        "count": None,
        "degraded": None,
        "seed_ms": None,
        "under_fetch_timeout": None,
        "error": None,
    }

    out_handle = open(out_path, "w", encoding="utf-8")
    err_handle = open(err_path, "w", encoding="utf-8")
    spawn_started = time.perf_counter()
    proc = subprocess.Popen(args, cwd=str(REPO_ROOT), stdout=out_handle, stderr=err_handle)
    try:
        health = wait_health(base)
        result["startup_ms"] = round((time.perf_counter() - spawn_started) * 1000.0, 3)
        if health is None:
            result["error"] = "service /health did not become ready"
            return result
        result["started"] = True
        result["health"] = {
            "model": health.get("model"),
            "policy": health.get("policy"),
            "ready": health.get("ready"),
            "warm": health.get("warm"),
        }
        result["health_ready"] = health.get("ready")

        if no_warm:
            _, warm_ms = http_json(base + "/warmup", timeout=STARTUP_DEADLINE_S)
            result["warmup_endpoint_ms"] = round(warm_ms, 3)
            health = wait_health(base, deadline_s=5.0)
            result["health_ready"] = health.get("ready") if health else None

        seed_started = time.perf_counter()
        for lesson in SEED_LESSONS[:seed_rows]:
            http_json(base + "/learn", "POST", lesson, timeout=120.0)
        result["seed_ms"] = round((time.perf_counter() - seed_started) * 1000.0, 3)

        url = (
            base
            + "/retrieve?"
            + urllib.parse.urlencode({"query": QUERY, "policy": policy, "top_k": "0"})
        )
        body, first_ms = http_json(url, timeout=300.0)
        result["first_request_ms"] = round(first_ms, 3)
        result["count"] = body.get("count")
        result["degraded"] = body.get("degraded")
        result["under_fetch_timeout"] = first_ms <= FETCH_TIMEOUT_MS
        return result
    except urllib.error.URLError as exc:  # noqa: PERF203
        result["error"] = f"{type(exc).__name__}: {exc}"
        return result
    finally:
        _terminate(proc)
        out_handle.close()
        err_handle.close()


def _fmt(value, suffix=""):
    return "none" if value is None else f"{value}{suffix}"


def write_report(results: list[dict]) -> dict:
    lines = [
        "experience service cold-start / warmup probe",
        f"generated_at_utc: {datetime.now(timezone.utc).isoformat()}",
        f"repo_root: {REPO_ROOT}",
        f"service: {SERVICE_SCRIPT.relative_to(REPO_ROOT)}",
        f"python: {sys.version.split()[0]}",
        f"plugin_fetch_timeout_ms (hard ceiling): {FETCH_TIMEOUT_MS}",
        "",
        "PASS means the first GET /retrieve after the service is ready took no",
        "more than the 10 s plugin fetch timeout.",
        "",
    ]
    all_pass = True
    for result in results:
        passed = bool(result.get("under_fetch_timeout"))
        all_pass = all_pass and passed
        lines.extend(
            [
                f"[{result['scenario']}] {'PASS' if passed else 'FAIL'}",
                f"  no_warm: {result['no_warm']}",
                f"  policy: {result['policy']}",
                f"  startup_to_health_ready_ms: {_fmt(result['startup_ms'])}",
                f"  health_ready: {result['health_ready']}",
                f"  warmup_endpoint_ms: {_fmt(result['warmup_endpoint_ms'])}",
                f"  seed_ms: {_fmt(result['seed_ms'])}",
                f"  first_retrieve_ms: {_fmt(result['first_request_ms'])}",
                f"  under_fetch_timeout ({FETCH_TIMEOUT_MS} ms): {result['under_fetch_timeout']}",
                f"  count: {result['count']}",
                f"  degraded: {result['degraded']}",
                f"  error: {result['error']}",
                f"  stderr_log: {result['stderr_log']}",
                "",
            ]
        )
    lines.append(f"overall: {'PASS' if all_pass else 'FAIL'}")
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {"pass": all_pass, "report": str(REPORT_PATH)}


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    scenarios = ["startup_warm", "explicit_warmup"]
    if "--only" in argv:
        scenarios = [argv[argv.index("--only") + 1]]
    policy = "rerank_crossencoder"
    if "--policy" in argv:
        policy = argv[argv.index("--policy") + 1]

    results = []
    if "startup_warm" in scenarios:
        print(f"measuring startup_warm (default startup warmup, policy={policy})...")
        results.append(run_scenario(no_warm=False, policy=policy))
    if "explicit_warmup" in scenarios:
        print(f"measuring explicit_warmup (--no-warm-model + /warmup, policy={policy})...")
        results.append(run_scenario(no_warm=True, policy=policy))

    summary = write_report(results)
    print(json.dumps(results, ensure_ascii=False, indent=2))
    print(f"report: {summary['report']}")
    print(f"overall: {'PASS' if summary['pass'] else 'FAIL'}")
    return 0 if summary["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
