#!/usr/bin/env python3
"""Run the 14 acceptance checks C13..C26 and aggregate one JSON report.

Each check runs as a subprocess. Its exit code and stdout JSON are captured.
A failing check never fails this aggregator: the document always carries the
14 keys C13..C26 and the process exits 0 unless writing the output fails.

Mapping
-------
C13 selection-coverage, C14 selection-metrics, C15 selection-decision,
C16 embedding, C17 retrieval, C18 scale, C19 service, C20 failclosed,
C21 db100k, C22 identity, C23 toolgate, C24 injection
    -> scripts/exp/check_results.py --kind <kind> --json

C25 adr
    -> scripts/exp/check_final_docs.py --root docs --json
       (ADR role: Status/Context/Decision/Consequences + release markers)

C26 final-docs
    -> scripts/exp/check_final_docs.py --root docs --all-links --json
       (final report role plus every local Markdown link resolving)

The two document checks share one validator but are distinct gates: C25 is the
ADR/document-role gate, C26 additionally requires every local link to resolve.

Exit codes
----------
0  the aggregate report was written (individual checks may have failed)
1  the output file could not be written, or --self-test failed
2  bad command line usage (argparse)

Examples
--------
    python scripts/exp/check_all_exp.py --out scripts/exp/all_exp.json
    python scripts/exp/check_all_exp.py --only C13,C26
    python scripts/exp/check_all_exp.py --self-test
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

EXP_DIR = Path(__file__).resolve().parent
REPO_ROOT = EXP_DIR.parents[1]

# The 14 acceptance conditions in contract order.
CHECK_IDS = [f"C{i}" for i in range(13, 27)]


def _results_check(check_id: str, kind: str) -> dict[str, object]:
    """One experiment metrics gate backed by check_results.py."""
    return {
        "id": check_id,
        "script": "check_results.py",
        "args": ["--kind", kind, "--json"],
    }


CHECKS: list[dict[str, object]] = [
    _results_check("C13", "selection-coverage"),
    _results_check("C14", "selection-metrics"),
    _results_check("C15", "selection-decision"),
    _results_check("C16", "embedding"),
    _results_check("C17", "retrieval"),
    _results_check("C18", "scale"),
    _results_check("C19", "service"),
    _results_check("C20", "failclosed"),
    _results_check("C21", "db100k"),
    _results_check("C22", "identity"),
    _results_check("C23", "toolgate"),
    _results_check("C24", "injection"),
    {"id": "C25", "script": "check_final_docs.py", "args": ["--root", "docs", "--json"]},
    {
        "id": "C26",
        "script": "check_final_docs.py",
        "args": ["--root", "docs", "--all-links", "--json"],
    },
]


def ensure_utf8_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")


def parse_stdout(text: str) -> tuple[object | None, str | None]:
    """Return the first parseable JSON value in stdout, or an error string."""
    stripped = text.strip()
    if not stripped:
        return None, "empty stdout"
    try:
        return json.loads(stripped), None
    except json.JSONDecodeError:
        pass
    start = stripped.find("{")
    end = stripped.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(stripped[start : end + 1]), None
        except json.JSONDecodeError as exc:
            return None, f"invalid JSON: {exc}"
    return None, "no JSON object in stdout"


def tail(text: str, limit: int = 1500) -> str:
    text = text.strip()
    return text if len(text) <= limit else "..." + text[-limit:]


def run_check(spec: dict[str, object], timeout_s: float) -> dict[str, object]:
    script = EXP_DIR / str(spec["script"])
    check_id = str(spec["id"])
    if not script.is_file():
        return {
            "pass": False,
            "exit": -1,
            "detail": {"error": f"missing script: {script.name}"},
            "check": check_id,
        }

    command = [sys.executable, str(script), *[str(arg) for arg in spec["args"]]]  # type: ignore[index]
    started = time.monotonic()
    try:
        proc = subprocess.run(
            command,
            cwd=str(REPO_ROOT),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_s,
        )
    except subprocess.TimeoutExpired:
        return {
            "pass": False,
            "exit": -1,
            "detail": {"error": f"timeout after {timeout_s:g}s"},
            "elapsed_s": round(time.monotonic() - started, 2),
            "check": check_id,
        }
    except OSError as exc:
        return {
            "pass": False,
            "exit": -1,
            "detail": {"error": f"spawn failed: {exc}"},
            "check": check_id,
        }

    payload, parse_error = parse_stdout(proc.stdout)
    ok_field = payload.get("ok") if isinstance(payload, dict) else None
    passed = proc.returncode == 0 and ok_field is not False
    if payload is None:
        detail: object = {
            "parse_error": parse_error,
            "stdout_tail": tail(proc.stdout),
            "stderr_tail": tail(proc.stderr),
        }
    else:
        detail = payload
    return {
        "pass": passed,
        "exit": proc.returncode,
        "detail": detail,
        "elapsed_s": round(time.monotonic() - started, 2),
        "check": check_id,
    }


def build_document(results: dict[str, dict[str, object]]) -> dict[str, dict[str, object]]:
    """Order the document C13..C26 and guarantee every key exists."""
    missing = {"pass": False, "exit": -1, "detail": {"error": "check did not run"}}
    return {key: results.get(key, dict(missing)) for key in CHECK_IDS}


def write_document(path: Path, document: dict[str, dict[str, object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True)
    path.write_text(text + "\n", encoding="utf-8")


def self_test() -> int:
    """Write a synthetic document to a temp --out and verify the 14-key contract."""
    synthetic: dict[str, dict[str, object]] = {}
    for index, key in enumerate(CHECK_IDS):
        synthetic[key] = {
            "pass": index % 3 != 2,
            "exit": 0 if index % 3 != 2 else 1,
            "detail": {"synthetic": True},
        }
    with tempfile.TemporaryDirectory(prefix="check-all-exp-self-test-") as tmp:
        out = Path(tmp) / "all_exp.json"
        write_document(out, build_document(synthetic))
        reloaded = json.loads(out.read_text(encoding="utf-8"))
        keys_ok = sorted(reloaded) == sorted(CHECK_IDS)
        shape_ok = all(
            isinstance(value, dict) and {"pass", "exit", "detail"} <= set(value)
            for value in reloaded.values()
        )
        raw = out.read_bytes()
        utf8_ok = raw.decode("utf-8") is not None
    passed = keys_ok and shape_ok and utf8_ok
    print(
        json.dumps(
            {
                "tool": "check_all_exp",
                "self_test": True,
                "ok": passed,
                "keys": len(reloaded),
                "keys_ok": keys_ok,
                "shape_ok": shape_ok,
                "utf8_ok": utf8_ok,
            },
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )
    )
    return 0 if passed else 1


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdout()
    parser = argparse.ArgumentParser(
        description="Run the 14 acceptance checks C13..C26 and write one JSON report."
    )
    parser.add_argument(
        "--out",
        default=str(EXP_DIR / "all_exp.json"),
        help="output JSON path (default: scripts/exp/all_exp.json)",
    )
    parser.add_argument("--timeout", type=float, default=600.0, help="per-check timeout in seconds")
    parser.add_argument("--only", default=None, help="comma list of check ids to run (others marked skipped)")
    parser.add_argument("--self-test", action="store_true", help="write a synthetic temp report and verify 14 keys")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()

    selected: set[str] | None = None
    if args.only:
        selected = {part.strip().upper() for part in args.only.split(",") if part.strip()}
        unknown = sorted(selected - set(CHECK_IDS))
        if unknown:
            print(f"unknown check id(s): {', '.join(unknown)}", file=sys.stderr)
            return 2

    results: dict[str, dict[str, object]] = {}
    for spec in CHECKS:
        check_id = str(spec["id"])
        if selected is not None and check_id not in selected:
            results[check_id] = {"pass": False, "exit": -1, "detail": {"error": "skipped by --only"}}
            continue
        results[check_id] = run_check(spec, args.timeout)

    document = build_document(results)
    out = Path(args.out)
    if not out.is_absolute():
        out = Path.cwd() / out
    try:
        write_document(out, document)
    except OSError as exc:
        print(f"failed to write {out}: {exc}", file=sys.stderr)
        return 1

    summary = {
        "tool": "check_all_exp",
        "ok": True,
        "out": str(out),
        "passed": sum(1 for value in document.values() if value.get("pass")),
        "total": len(document),
        "results": {key: value.get("pass") for key, value in document.items()},
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
