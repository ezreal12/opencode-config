#!/usr/bin/env python3
"""Record one free-model quota probe.

The utility A/B uses the session default model. This probe separately runs one
short turn on ``opencode/deepseek-v4.1-flash-free`` so a free-model quota
failure (or success) is recorded as evidence instead of being retried away.

Writes ``artifacts/exp_agent/utility/free_model_probe.json`` and prints it.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
ART = ROOT / "artifacts" / "exp_agent" / "utility"
OUT = ART / "free_model_probe.json"
OPENCODE = shutil.which("opencode")
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
MODEL = "opencode/deepseek-v4.1-flash-free"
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


def main() -> int:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    ART.mkdir(parents=True, exist_ok=True)
    out_path = ART / f"free-model-{stamp}.out.jsonl"
    err_path = ART / f"free-model-{stamp}.err.log"
    report: dict[str, Any] = {
        "check": "c18-free-model-probe",
        "generated_at": stamp,
        "model": MODEL,
        "exit_code": None,
        "timed_out": False,
        "quota_hit": False,
    }
    if OPENCODE is None:
        report["error"] = "opencode executable not found"
        OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
        return 2

    env = dict(os.environ)
    env["EXP_AGENT_ENABLED"] = "0"
    env["EXP_AGENT_URL"] = ""
    started = time.perf_counter()
    with open(out_path, "wb") as out_fh, open(err_path, "wb") as err_fh:
        proc = subprocess.Popen(
            [
                OPENCODE,
                "run",
                "--agent",
                "OpenCode-Builder",
                "-m",
                MODEL,
                "--format",
                "json",
                "Reply with exactly: FREE-OK",
            ],
            cwd=str(ROOT),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=out_fh,
            stderr=err_fh,
            creationflags=CREATE_NO_WINDOW,
        )
        try:
            report["exit_code"] = proc.wait(timeout=180)
        except subprocess.TimeoutExpired:
            report["timed_out"] = True
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=30,
                check=False,
                creationflags=CREATE_NO_WINDOW,
            )
            try:
                report["exit_code"] = proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                report["exit_code"] = None

    report["elapsed_ms"] = round((time.perf_counter() - started) * 1000.0, 1)
    stdout_text = out_path.read_text(encoding="utf-8", errors="replace") if out_path.is_file() else ""
    stderr_text = err_path.read_text(encoding="utf-8", errors="replace") if err_path.is_file() else ""
    combined = (stdout_text + "\n" + stderr_text).lower()
    report["quota_hit"] = any(marker in combined for marker in QUOTA_MARKERS)
    report["stdout_tail"] = stdout_text[-2000:]
    report["stderr_tail"] = stderr_text[-2000:]
    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True))
    return 0 if report["exit_code"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
