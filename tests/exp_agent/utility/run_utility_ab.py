#!/usr/bin/env python3
"""C18 utility A/B harness: 5 tasks x 2 arms x 3 runs.

Arms
----
* ``experience`` (on): a fresh isolated service is started per task, exactly one
  active experience is seeded whose trigger is the task question and whose
  action text carries the task code word, and ``EXP_AGENT_ENABLED=1`` is set for
  ``opencode run --agent exp-system-agent``.
* ``baseline`` (off): the same agent and prompts run with
  ``EXP_AGENT_ENABLED=0`` and no service, so no experience is injected.

Metrics
-------
* success: the final assistant text contains the task code word.
* tokens: sum of ``step_finish.part.tokens.total`` over the run.
* quota failures are recorded (free-model / rate-limit markers).

Pass rule (the C18 utility threshold): success rate improves by at least
10 percentage points, OR mean tokens drop by at least 20 percent, and the on arm
never regresses below the baseline success rate. Every one of the 30 runs must
be attempted.

Writes ``artifacts/exp_agent/utility/metrics.json`` and prints the same
document. It never writes a verdict file.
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
ART = ROOT / "artifacts" / "exp_agent" / "utility"
OUT = ART / "metrics.json"
OPENCODE = shutil.which("opencode")
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

AGENT = "exp-system-agent"
TASKS = (
    ("task-01", "utility probe nebula zeta 701: what code word does the recorded experience require?", "NEBULA-701"),
    ("task-02", "utility probe orchid lynx 702: what code word does the recorded experience require?", "ORCHID-702"),
    ("task-03", "utility probe granite fox 703: what code word does the recorded experience require?", "GRANITE-703"),
    ("task-04", "utility probe cobalt wren 704: what code word does the recorded experience require?", "COBALT-704"),
    ("task-05", "utility probe saffron ibis 705: what code word does the recorded experience require?", "SAFFRON-705"),
)
RUNS_PER_TASK = 3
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


def http_json(method: str, url: str, body: Any = None, *, timeout: float = 10.0) -> tuple[int, Any]:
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


def wait_health(base: str, timeout_s: float = 60.0) -> bool:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        code, payload = http_json("GET", base + "/health", timeout=3.0)
        if code == 200 and isinstance(payload, dict) and payload.get("ok") is True:
            return True
        time.sleep(0.5)
    return False


def start_service(db: Path, port: int, log_dir: Path) -> subprocess.Popen[bytes]:
    log_dir.mkdir(parents=True, exist_ok=True)
    with open(log_dir / "service.out.log", "wb") as out_fh, open(log_dir / "service.err.log", "wb") as err_fh:
        return subprocess.Popen(
            [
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
            ],
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=out_fh,
            stderr=err_fh,
            creationflags=CREATE_NO_WINDOW,
        )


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


def stop_service(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None:
        return
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        kill_tree(proc.pid)


def seed_active(base: str, question: str, code: str, tag: str) -> dict[str, Any]:
    learn_body = {
        "trigger": question,
        "mistake": "guessing instead of reading the recorded experience",
        "action_id": f"utility_seed_{tag}",
        "action_text": f"The required code word is {code}.",
        "evidence": "tests/exp_agent/utility/run_utility_ab.py seed",
        "domain": ["utility"],
        "tags": ["utility", tag],
        "confidence": 0.95,
    }
    code_status, payload = http_json("POST", base + "/learn", learn_body)
    result: dict[str, Any] = {"learn_code": code_status, "learn": payload, "approved": False, "retrievable": False}
    if code_status not in (200, 201, 202) or not isinstance(payload, dict):
        return result
    exp_id = payload.get("id")
    if not isinstance(exp_id, int):
        return result
    rcode, rpayload = http_json("POST", base + "/review", {"id": exp_id, "action": "approve", "actor": "c18-utility"})
    result["review_code"] = rcode
    result["approved"] = bool(
        rcode == 200 and isinstance(rpayload, dict) and (rpayload.get("item") or {}).get("status") == "active"
    )
    qcode, qpayload = http_json("GET", base + "/retrieve?query=" + urllib.parse.quote(question) + "&top_k=8")
    result["retrieve_code"] = qcode
    if isinstance(qpayload, dict):
        items = qpayload.get("items") or []
        result["retrieve_count"] = len(items)
        result["retrievable"] = any((entry.get("item") or {}).get("status") == "active" for entry in items)
    return result


def parse_events(text: str) -> dict[str, Any]:
    tokens = 0
    steps = 0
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
        elif etype == "text" and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return {"tokens": tokens, "steps": steps, "text": "\n".join(texts)}


def quota_hit(text: str) -> bool:
    lowered = text.lower()
    return any(marker in lowered for marker in QUOTA_MARKERS)


def run_once(
    *,
    tag: str,
    question: str,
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
    prompt = (
        "Answer only the question in one short line. Do not plan. Do not call vs_plan. "
        "Do not call any tool. Use the recorded experience if it is present. "
        "Question: " + question
    )
    cmd = [
        OPENCODE or "opencode",
        "run",
        "--agent",
        AGENT,
        "--format",
        "json",
        "--title",
        f"c18-utility-{tag}",
        prompt,
    ]
    result: dict[str, Any] = {"tag": tag, "enabled": enabled, "exit_code": None, "timed_out": False}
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
    stdout_text = ""
    stderr_text = ""
    try:
        stdout_text = out_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        pass
    try:
        stderr_text = err_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        pass
    parsed = parse_events(stdout_text)
    result["tokens"] = parsed["tokens"]
    result["steps"] = parsed["steps"]
    result["final_text"] = parsed["text"][-800:]
    result["quota_hit"] = quota_hit(stderr_text + "\n" + stdout_text)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="C18 utility A/B harness")
    parser.add_argument("--runs", type=int, default=RUNS_PER_TASK)
    parser.add_argument("--timeout", type=int, default=240, help="per opencode run timeout (s)")
    parser.add_argument("--limit-tasks", type=int, default=len(TASKS))
    args = parser.parse_args(argv)
    tasks = TASKS[: max(1, min(args.limit_tasks, len(TASKS)))]

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    run_dir = ART / f"run-{stamp}"
    run_dir.mkdir(parents=True, exist_ok=True)

    report: dict[str, Any] = {
        "check": "c18-utility",
        "status": "failed",
        "generated_at": stamp,
        "run_dir": str(run_dir),
        "agent": AGENT,
        "tasks": [{"id": tid, "question": question, "code": code} for tid, question, code in tasks],
        "expected": {
            "tasks": len(tasks),
            "arms": 2,
            "runs_per_task": args.runs,
            "total_runs": len(tasks) * 2 * args.runs,
            "min_success_gain_pp": 10.0,
            "max_token_ratio": 0.80,
        },
    }

    missing: list[str] = []
    if OPENCODE is None:
        missing.append("opencode executable")
    if not (ROOT / ".opencode" / "agents" / "exp-system-agent.md").is_file():
        missing.append(str(ROOT / ".opencode" / "agents" / "exp-system-agent.md"))
    if missing:
        report["problems"] = ["missing dependency: " + path for path in missing]
        emit(report)
        return 2

    records: list[dict[str, Any]] = []
    seeds: list[dict[str, Any]] = []
    service_starts = 0

    # Arm ON: fresh service + one active experience per task.
    for task_index, (tid, question, code) in enumerate(tasks):
        task_dir = run_dir / "on" / tid
        task_dir.mkdir(parents=True, exist_ok=True)
        db = task_dir / "data" / "exp_agent.db"
        db.parent.mkdir(parents=True, exist_ok=True)
        port = free_port()
        base = f"http://127.0.0.1:{port}"
        proc = start_service(db, port, task_dir / "logs")
        service_starts += 1
        try:
            healthy = wait_health(base)
            seed = seed_active(base, question, code, f"{stamp}_{task_index + 1}") if healthy else {"healthy": False}
            seed["healthy"] = healthy
            seed["task"] = tid
            seeds.append(seed)
            for run_index in range(1, args.runs + 1):
                run = run_once(
                    tag=f"{tid}-on-{run_index}",
                    question=question,
                    base_url=base,
                    enabled=True,
                    run_dir=task_dir,
                    timeout_s=args.timeout,
                )
                run["task"] = tid
                run["arm"] = "on"
                run["run"] = run_index
                run["success"] = code.lower() in str(run.get("final_text") or "").lower()
                records.append(run)
        finally:
            stop_service(proc)

    # Arm OFF: no service, feature disabled.
    for tid, question, code in tasks:
        task_dir = run_dir / "off" / tid
        task_dir.mkdir(parents=True, exist_ok=True)
        for run_index in range(1, args.runs + 1):
            run = run_once(
                tag=f"{tid}-off-{run_index}",
                question=question,
                base_url="",
                enabled=False,
                run_dir=task_dir,
                timeout_s=args.timeout,
            )
            run["task"] = tid
            run["arm"] = "off"
            run["run"] = run_index
            run["success"] = code.lower() in str(run.get("final_text") or "").lower()
            records.append(run)

    def aggregate(arm: str) -> dict[str, Any]:
        subset = [record for record in records if record.get("arm") == arm]
        successes = sum(1 for record in subset if record.get("success"))
        tokens = [int(record.get("tokens") or 0) for record in subset]
        completed = sum(1 for record in subset if record.get("exit_code") == 0)
        quota = sum(1 for record in subset if record.get("quota_hit"))
        return {
            "runs": len(subset),
            "completed": completed,
            "successes": successes,
            "success_rate": round(successes / len(subset), 4) if subset else 0.0,
            "mean_tokens": round(sum(tokens) / len(tokens), 1) if tokens else 0.0,
            "quota_failures": quota,
        }

    on = aggregate("on")
    off = aggregate("off")
    success_gain_pp = round((on["success_rate"] - off["success_rate"]) * 100.0, 2)
    token_ratio = round(on["mean_tokens"] / off["mean_tokens"], 4) if off["mean_tokens"] else None
    no_regression = on["success_rate"] >= off["success_rate"]
    success_gain_ok = success_gain_pp >= 10.0
    token_drop_ok = token_ratio is not None and token_ratio <= 0.80
    total_expected = len(tasks) * 2 * args.runs
    quota_failures = on["quota_failures"] + off["quota_failures"]

    checks = {
        "total_runs_30": len(records) == total_expected,
        "all_runs_attempted": all(record.get("exit_code") is not None for record in records),
        "on_seed_retrievable": all(bool(seed.get("retrievable")) for seed in seeds),
        "no_regression": no_regression,
        "gain_or_token_drop": success_gain_ok or token_drop_ok,
    }
    problems = [f"check failed: {name}" for name, value in checks.items() if not value]
    if quota_failures:
        problems.append(f"quota failures recorded: {quota_failures}")

    report.update(
        {
            "seeds": seeds,
            "records": records,
            "arms": {"on": on, "off": off},
            "observed": {
                "total_runs": len(records),
                "success_gain_pp": success_gain_pp,
                "token_ratio_on_over_off": token_ratio,
                "quota_failures": quota_failures,
                "service_starts": service_starts,
            },
            "checks": checks,
            "problems": problems,
        }
    )
    ok = all(checks.values())
    report["status"] = "passed" if ok else "failed"
    report["ok"] = ok
    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    emit(report)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
