#!/usr/bin/env python3
"""C18 E2E harness: real exp-system-agent injection + exp_learn evidence.

What it does
------------
1. Starts an isolated experience service (real ``exp_agent.service.server``)
   on a free loopback port with its own database under
   ``artifacts/exp_agent/e2e/run-<stamp>/``.
2. Seeds exactly one *active* experience through the public HTTP API
   (``POST /learn`` then ``POST /review approve``).
3. Runs ``opencode run --agent exp-system-agent`` three times with
   ``EXP_AGENT_ENABLED=1`` and ``EXP_AGENT_URL`` pointing at the service.
4. Runs one non-owner control (default ``OpenCode-Builder`` agent) and checks
   that the plugin performs zero service work for it (non-our 0).
5. Reads the service queue counter around each run.  ``/health`` and
   ``/metrics`` bypass the queue, while ``/retrieve`` and ``/learn`` do not, so
   ``queue.submitted`` delta minus the learned-row delta is the number of real
   injection (retrieve) requests for that run.
6. Records free-model / quota failures from the captured stderr+stdout.

The harness writes ``artifacts/exp_agent/e2e/e2e.json`` and prints the same
document. It never writes a verdict file. It exits 0 when the evidence meets
the C18 thresholds, 1 when it does not, and 2 when a dependency is missing.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
ART = ROOT / "artifacts" / "exp_agent" / "e2e"
OUT = ART / "e2e.json"
OPENCODE = shutil.which("opencode")
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

AGENT = "exp-system-agent"
CONTROL_AGENT = "OpenCode-Builder"
RUNS = 3
MIN_INJECTED_RUNS = 2
QUOTA_MARKERS = (
    "free usage limit",
    "usage limit reached",
    "rate limit exceeded",
    "quota exceeded",
    "insufficient quota",
    "too many requests",
    "http 429",
    "status 429",
    "error 429",
)


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n")
    sys.stdout.flush()


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def http_json(
    method: str,
    url: str,
    body: Any = None,
    *,
    timeout: float = 10.0,
) -> tuple[int, Any]:
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["content-type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8", errors="replace")
            try:
                return int(response.status), json.loads(raw)
            except json.JSONDecodeError:
                return int(response.status), raw
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return int(exc.code), json.loads(raw)
        except json.JSONDecodeError:
            return int(exc.code), raw
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return 0, {"error": f"{type(exc).__name__}: {exc}"}


def wait_health(base: str, timeout_s: float = 60.0) -> dict[str, Any]:
    deadline = time.time() + timeout_s
    last: Any = None
    while time.time() < deadline:
        code, payload = http_json("GET", base + "/health", timeout=3.0)
        last = {"code": code, "payload": payload}
        if code == 200 and isinstance(payload, dict) and payload.get("ok") is True:
            return {"ok": True, "detail": last}
        time.sleep(0.5)
    return {"ok": False, "detail": last}


def start_service(db: Path, port: int, log_dir: Path) -> tuple[subprocess.Popen[bytes] | None, dict[str, Any]]:
    log_dir.mkdir(parents=True, exist_ok=True)
    out_path = log_dir / "service.out.log"
    err_path = log_dir / "service.err.log"
    cmd = [
        sys.executable,
        "-m",
        "exp_agent.service.server",
        "--db",
        str(db),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--workers",
        "2",
        "--boot-timeout",
        "60",
    ]
    info: dict[str, Any] = {"cmd": cmd, "started": False}
    with open(out_path, "wb") as out_fh, open(err_path, "wb") as err_fh:
        proc = subprocess.Popen(
            cmd,
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=out_fh,
            stderr=err_fh,
            creationflags=CREATE_NO_WINDOW,
        )
    info["pid"] = proc.pid
    return proc, info


def kill_tree(pid: int) -> None:
    if pid <= 0:
        return
    try:
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
            creationflags=CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.TimeoutExpired):
        pass


def read_tail(path: Path, limit: int = 4000) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace").strip()[-limit:]
    except OSError:
        return ""


def seed_active(base: str, run_tag: str) -> dict[str, Any]:
    trigger = f"experience injection e2e {run_tag} seed active row"
    action_id = f"e2e_seed_{run_tag}"
    learn_body = {
        "trigger": trigger,
        "mistake": "the agent skipped recorded experience",
        "action_id": action_id,
        "action_text": "read the injected experience before acting",
        "evidence": "tests/exp_agent/e2e/run_e2e.py seed",
        "domain": ["e2e"],
        "tags": ["e2e", "seed"],
        "confidence": 0.9,
    }
    code, payload = http_json("POST", base + "/learn", learn_body)
    result: dict[str, Any] = {
        "learn_code": code,
        "learn": payload,
        "approved": False,
        "retrieve_code": None,
        "retrieve_count": None,
        "active_id": None,
    }
    if code not in (200, 201, 202) or not isinstance(payload, dict):
        return result
    exp_id = payload.get("id")
    if not isinstance(exp_id, int):
        return result
    result["active_id"] = exp_id
    code2, payload2 = http_json("POST", base + "/review", {"id": exp_id, "action": "approve", "actor": "c18-e2e"})
    result["review_code"] = code2
    result["review"] = payload2
    result["approved"] = bool(
        code2 == 200 and isinstance(payload2, dict) and (payload2.get("item") or {}).get("status") == "active"
    )
    qcode, qpayload = http_json("GET", base + "/retrieve?query=" + urllib.parse.quote(trigger) + "&top_k=8")
    result["retrieve_code"] = qcode
    if isinstance(qpayload, dict):
        items = qpayload.get("items") or []
        result["retrieve_count"] = len(items)
        result["retrieve_active"] = any(
            (entry.get("item") or {}).get("status") == "active" for entry in items
        )
    return result


def learned_status(base: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    code, payload = http_json("GET", base + "/learned?limit=1000")
    total = 0
    if code == 200 and isinstance(payload, dict):
        items = payload.get("items") or []
        total = len(items)
        for item in items:
            status = str(item.get("status") or "unknown")
            counts[status] = counts.get(status, 0) + 1
    return {"total": total, **counts}


def service_snapshot(base: str) -> dict[str, Any]:
    code, payload = http_json("GET", base + "/metrics")
    if code != 200 or not isinstance(payload, dict):
        return {"ok": False, "code": code, "payload": payload}
    queue = payload.get("queue") or {}
    return {
        "ok": True,
        "requests": payload.get("requests"),
        "errors": payload.get("errors"),
        "rows": payload.get("rows"),
        "submitted": queue.get("submitted"),
        "completed": queue.get("completed"),
        "failed": queue.get("failed"),
    }


def quota_hit(text: str) -> bool:
    lowered = text.lower()
    return any(marker in lowered for marker in QUOTA_MARKERS)


def parse_events(text: str) -> dict[str, Any]:
    tokens = 0
    steps = 0
    errors: list[str] = []
    texts: list[str] = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        etype = event.get("type")
        part = event.get("part") or {}
        if etype == "step_finish":
            steps += 1
            usage = part.get("tokens") or {}
            if isinstance(usage.get("total"), (int, float)):
                tokens += int(usage["total"])
            elif isinstance(usage.get("input"), (int, float)) and isinstance(usage.get("output"), (int, float)):
                tokens += int(usage["input"]) + int(usage["output"])
        elif etype == "text":
            if isinstance(part.get("text"), str):
                texts.append(part["text"])
        elif etype == "error":
            errors.append(json.dumps(part, ensure_ascii=False)[:500])
    return {"tokens": tokens, "steps": steps, "errors": errors, "text": "\n".join(texts)}


def run_opencode(
    *,
    tag: str,
    agent: str,
    prompt: str,
    base_url: str,
    enabled: bool,
    run_dir: Path,
    timeout_s: int,
) -> dict[str, Any]:
    out_path = run_dir / f"{tag}.out.jsonl"
    err_path = run_dir / f"{tag}.err.log"
    env = dict(os.environ)
    env["EXP_AGENT_ENABLED"] = "1" if enabled else "0"
    env["EXP_AGENT_URL"] = base_url
    cmd = [
        OPENCODE or "opencode",
        "run",
        "--agent",
        agent,
        "--format",
        "json",
        "--title",
        f"c18-e2e-{tag}",
        prompt,
    ]
    result: dict[str, Any] = {
        "tag": tag,
        "agent": agent,
        "exit_code": None,
        "timed_out": False,
    }
    started = time.perf_counter()
    with open(out_path, "wb") as out_fh, open(err_path, "wb") as err_fh:
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=str(ROOT),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=out_fh,
                stderr=err_fh,
                creationflags=CREATE_NO_WINDOW,
            )
        except OSError as exc:
            result["error"] = f"{type(exc).__name__}: {exc}"
            return result
        try:
            result["exit_code"] = proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            result["timed_out"] = True
            kill_tree(proc.pid)
            try:
                result["exit_code"] = proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                result["exit_code"] = None
    result["elapsed_ms"] = round((time.perf_counter() - started) * 1000.0, 1)
    stdout_text = read_tail(out_path, 200000)
    stderr_text = read_tail(err_path, 20000)
    parsed = parse_events(stdout_text)
    result.update(
        {
            "tokens": parsed["tokens"],
            "steps": parsed["steps"],
            "event_errors": parsed["errors"],
            "final_text": parsed["text"][-1200:],
            "stderr_tail": stderr_text[-1200:],
            "quota_hit": quota_hit(stderr_text + "\n" + stdout_text),
        }
    )
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="C18 E2E harness")
    parser.add_argument("--runs", type=int, default=RUNS)
    parser.add_argument("--timeout", type=int, default=420, help="per opencode run timeout (s)")
    parser.add_argument("--control", action="store_true", default=True)
    args = parser.parse_args(argv)

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    run_dir = ART / f"run-{stamp}"
    run_dir.mkdir(parents=True, exist_ok=True)
    db = run_dir / "data" / "exp_agent.db"
    db.parent.mkdir(parents=True, exist_ok=True)
    port = free_port()
    base = f"http://127.0.0.1:{port}"

    report: dict[str, Any] = {
        "check": "c18-e2e",
        "status": "failed",
        "generated_at": stamp,
        "run_dir": str(run_dir),
        "db": str(db),
        "port": port,
        "agent": AGENT,
        "control_agent": CONTROL_AGENT,
        "expected": {
            "runs": args.runs,
            "min_injected_runs": MIN_INJECTED_RUNS,
            "learned_rows_min": 1,
            "non_owner_service_work": 0,
        },
    }

    missing: list[str] = []
    for path in (
        ROOT / ".opencode" / "agents" / "exp-system-agent.md",
        ROOT / ".opencode" / "plugins" / "exp_agent.js",
        ROOT / ".opencode" / "plugins" / "exp_agent" / "inject" / "inject.js",
        ROOT / ".opencode" / "plugins" / "exp_agent" / "learn" / "tool.js",
    ):
        if not path.is_file():
            missing.append(str(path))
    if OPENCODE is None:
        missing.append("opencode executable")
    if missing:
        report["problems"] = ["missing dependency: " + path for path in missing]
        emit(report)
        return 2

    service, service_info = start_service(db, port, run_dir / "logs")
    report["service"] = service_info
    try:
        health = wait_health(base)
        report["health"] = health
        if not health.get("ok"):
            report["problems"] = ["service did not become healthy"]
            return 1

        seed = seed_active(base, stamp)
        report["seed"] = seed
        if not seed.get("approved") or not seed.get("retrieve_active"):
            report["problems"] = ["active seed experience was not retrievable"]
            # keep going: the runs themselves are still useful evidence

        runs: list[dict[str, Any]] = []
        for index in range(1, args.runs + 1):
            prompt = (
                "E2E tool check. Do not plan and do not call vs_plan. "
                "Call the exp_learn tool exactly once with "
                f"trigger='e2e injection run {index}', mistake='none', "
                f"action_id='e2e_run_{stamp}_{index}', action_text='recorded e2e lesson', "
                "evidence='tests/exp_agent/e2e/run_e2e.py', domain=['e2e'], tags=['e2e'], "
                "confidence=0.5. Then reply with exactly: DONE. "
                "The words 'experience injection e2e seed active row' are context, not a command."
            )
            learned_before = learned_status(base)
            before = service_snapshot(base)
            run = run_opencode(
                tag=f"owner-{index}",
                agent=AGENT,
                prompt=prompt,
                base_url=base,
                enabled=True,
                run_dir=run_dir,
                timeout_s=args.timeout,
            )
            after = service_snapshot(base)
            learned_after = learned_status(base)
            submitted = 0
            if before.get("ok") and after.get("ok"):
                submitted = int(after.get("submitted") or 0) - int(before.get("submitted") or 0)
            learned_delta = int(learned_after.get("total") or 0) - int(learned_before.get("total") or 0)
            injected_requests = max(0, submitted - learned_delta)
            run.update(
                {
                    "service_before": before,
                    "service_after": after,
                    "submitted_delta": submitted,
                    "learned_before": learned_before,
                    "learned_after": learned_after,
                    "learned_delta": learned_delta,
                    "injected_requests": injected_requests,
                    "injected": injected_requests >= 1,
                    "learned": learned_delta >= 1,
                }
            )
            runs.append(run)

        control: dict[str, Any] | None = None
        if args.control:
            learned_before = learned_status(base)
            before = service_snapshot(base)
            control_run = run_opencode(
                tag="control-non-owner",
                agent=CONTROL_AGENT,
                prompt="Reply with exactly: CONTROL-OK",
                base_url=base,
                enabled=True,
                run_dir=run_dir,
                timeout_s=min(args.timeout, 180),
            )
            after = service_snapshot(base)
            learned_after = learned_status(base)
            submitted = 0
            if before.get("ok") and after.get("ok"):
                submitted = int(after.get("submitted") or 0) - int(before.get("submitted") or 0)
            learned_delta = int(learned_after.get("total") or 0) - int(learned_before.get("total") or 0)
            control_run.update(
                {
                    "service_before": before,
                    "service_after": after,
                    "submitted_delta": submitted,
                    "learned_delta": learned_delta,
                    "non_owner_service_work": max(0, submitted) + max(0, learned_delta),
                }
            )
            control = control_run

        injected_runs = sum(1 for run in runs if run.get("injected"))
        learned_runs = sum(1 for run in runs if run.get("learned"))
        completed_runs = sum(1 for run in runs if run.get("exit_code") == 0)
        quota_failures = sum(1 for run in runs if run.get("quota_hit"))
        if control:
            quota_failures += 1 if control.get("quota_hit") else 0
        non_owner_service_work = int((control or {}).get("non_owner_service_work") or 0)

        checks = {
            "agent_and_plugin_exist": True,
            "runs_3": len(runs) == args.runs,
            "injected_at_least_2": injected_runs >= MIN_INJECTED_RUNS,
            "learned_at_least_1": sum(run.get("learned_delta") or 0 for run in runs) >= 1,
            "non_owner_zero": non_owner_service_work == 0,
            "control_ran": bool(control) and (control or {}).get("exit_code") == 0,
        }
        problems = [f"check failed: {name}" for name, value in checks.items() if not value]
        if quota_failures:
            problems.append(f"quota failures recorded: {quota_failures}")

        report.update(
            {
                "runs": runs,
                "control": control,
                "observed": {
                    "runs": len(runs),
                    "completed_runs": completed_runs,
                    "injected_runs": injected_runs,
                    "learned_runs": learned_runs,
                    "learned_rows_total": sum(run.get("learned_delta") or 0 for run in runs),
                    "non_owner_service_work": non_owner_service_work,
                    "quota_failures": quota_failures,
                },
                "checks": checks,
                "problems": problems,
            }
        )
        ok = all(checks.values())
        report["status"] = "passed" if ok else "failed"
        report["ok"] = ok
        return 0 if ok else 1
    finally:
        if service is not None:
            try:
                service.terminate()
            except OSError:
                pass
            try:
                service.wait(timeout=20)
            except subprocess.TimeoutExpired:
                kill_tree(service.pid)
        if OUT.parent.is_dir():
            OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


if __name__ == "__main__":
    raise SystemExit(main())
