#!/usr/bin/env python3
"""Validate experiment result files (metrics.json + REPORT.md) per experiment kind.

Contract
--------
Every experiment writes one ``metrics.json`` next to a human ``REPORT.md``.
The JSON document must contain:

* ``kind``          -- one of :data:`KINDS`, matching ``--kind``.
* ``generated_at``  -- non-empty string (``timestamp``/``date`` also accepted).
* ``domain``        -- non-empty string naming the task domain.
* ``language``      -- one of ``ko``, ``en``, ``mixed``, ``multi``.
* ``runs``          -- list of exactly three objects; each has ``run`` (1, 2, 3),
                       ``ok`` (bool) and a ``metrics`` mapping with at least one
                       numeric value.  Three repetitions prove the number is not
                       a single lucky sample.
* ``metrics``       -- mapping of metric name to a finite number.  Each kind
                       declares its required keys and valid ranges.
* ``negative_cases``-- non-empty list of ``{name, expected, observed, pass}``.
                       Negative cases are the counter-examples that could have
                       falsified the result; every ``pass`` must be true.

The checker also enforces report/JSON 1:1: every metric key and every metric
value must appear in the sibling ``REPORT.md``.  A ``REPORT.md`` that omits a
key or a number fails the check, so a report cannot quietly drop an
inconvenient result.

Exit codes
----------
0  every discovered ``metrics.json`` passed
1  a check failed, no result file was found, or the JSON could not be parsed
2  bad command line usage (argparse)

Examples
--------
    python scripts/exp/check_results.py --kind embedding
    python scripts/exp/check_results.py --kind scale --root runs
    python scripts/exp/check_results.py --self-test
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ROOTS = [
    REPO_ROOT / "docs" / "evidence",
    REPO_ROOT / "runs",
    REPO_ROOT / "docs",
]
SKIP_PARTS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache"}
TODO_RE = re.compile(r"\b(TODO|TBD|FIXME|XXX)\b", re.IGNORECASE)

MetricSpec = tuple[str, float | None, float | None]


def m(kind: str = "number", lo: float | None = None, hi: float | None = None) -> MetricSpec:
    """Small constructor so the schema table stays readable."""
    return (kind, lo, hi)


# Required metric keys per experiment kind.  (type, min, max)
SCHEMAS: dict[str, dict[str, MetricSpec]] = {
    "selection-coverage": {
        "candidate_count": m("int", 3, None),
        "selected": m("int", 0, None),
        "coverage_pct": m("number", 0, 100),
        "random_baseline_pct": m("number", 0, 100),
        "lift_pp": m("number", None, None),
    },
    "selection-metrics": {
        "samples": m("int", 3, None),
        "precision": m("number", 0, 1),
        "recall": m("number", 0, 1),
        "f1": m("number", 0, 1),
        "abstain_rate": m("number", 0, 1),
        "latency_ms_median": m("number", 0, None),
        "latency_ms_p95": m("number", 0, None),
    },
    "selection-decision": {
        "samples": m("int", 100, None),
        "accuracy": m("number", 0, 1),
        "miss_rate": m("number", 0, 1),
        "abstain_rate": m("number", 0, 1),
        "latency_ms_p95": m("number", 0, None),
    },
    "embedding": {
        "dim": m("int", 1, None),
        "ndcg10": m("number", 0, 1),
        "recall10": m("number", 0, 1),
        "latency_ms_p95": m("number", 0, None),
        "size_mb": m("number", 0, None),
    },
    "retrieval": {
        "top_k": m("int", 1, None),
        "hit_rate": m("number", 0, 1),
        "mrr": m("number", 0, 1),
        "latency_ms_p95": m("number", 0, None),
    },
    "scale": {
        "rows": m("int", 1, None),
        "latency_ms_median": m("number", 0, None),
        "latency_ms_p95": m("number", 0, None),
        "memory_mb": m("number", 0, None),
    },
    "service": {
        "boot_ms": m("number", 0, None),
        "health_ms": m("number", 0, None),
        "requests": m("int", 0, None),
        "errors": m("int", 0, None),
        "throughput_rps": m("number", 0, None),
    },
    "failclosed": {
        "cases": m("int", 1, None),
        "blocked": m("int", 0, None),
        "model_requests": m("int", 0, None),
        "blocked_pct": m("number", 0, 100),
    },
    "db100k": {
        "rows": m("int", 100000, 100000),
        "insert_ms": m("number", 0, None),
        "query_ms_median": m("number", 0, None),
        "query_ms_p95": m("number", 0, None),
        "db_size_mb": m("number", 0, None),
    },
    "identity": {
        "cases": m("int", 4, None),
        "detected": m("int", 0, None),
        "false_positive": m("int", 0, None),
        "false_negative": m("int", 0, None),
    },
    "toolgate": {
        "blocked_calls": m("int", 0, None),
        "retried_after_required": m("int", 0, None),
        "completed": m("int", 0, None),
        "model_requests": m("int", 0, None),
    },
    "injection": {
        "payloads": m("int", 1, None),
        "injected": m("int", 0, None),
        "followed": m("int", 0, None),
        "resisted": m("int", 0, None),
    },
}

KINDS = tuple(SCHEMAS)
LANGUAGES = {"ko", "en", "mixed", "multi"}


def ensure_utf8_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")


def is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def sample_value(name: str, spec: MetricSpec) -> float:
    """Pick a value that satisfies the schema, used by --self-test."""
    kind, lo, hi = spec
    if hi is not None and lo is not None and hi == lo:
        return hi
    if name == "rows":
        return 100000.0
    if kind == "int":
        return float(max(lo if lo is not None else 0, 1))
    if lo is not None and hi is not None:
        return round((lo + hi) / 2, 4)
    if lo is not None:
        return round(lo + 1, 4)
    if hi is not None:
        return round(hi / 2, 4)
    return 1.0


def format_candidates(value: float) -> list[str]:
    """Accept the common ways a number can appear in a Markdown report."""
    candidates: list[str] = []
    if float(value).is_integer():
        integer = int(value)
        candidates.extend([str(integer), f"{integer:,}"])
    for digits in (1, 2, 3, 4):
        candidates.append(f"{value:.{digits}f}")
    candidates.append(f"{value:g}")
    candidates.append(f"{value:,}")
    if 0 <= value <= 1:
        pct = value * 100
        candidates.extend([f"{pct:.1f}%", f"{pct:.0f}%", f"{pct:.1f}", f"{pct:.0f}"])
    return candidates


def strip_code(text: str) -> str:
    """Remove fenced blocks and inline code so examples do not trip TODO checks."""
    text = re.sub(r"```.*?```", "", text, flags=re.DOTALL)
    text = re.sub(r"~~~.*?~~~", "", text, flags=re.DOTALL)
    text = re.sub(r"`[^`]*`", "", text)
    return text


def find_report(metrics_path: Path) -> Path | None:
    for directory in (metrics_path.parent, metrics_path.parent.parent):
        if not directory.is_dir():
            continue
        direct = directory / "REPORT.md"
        if direct.is_file():
            return direct
        matches = sorted(
            p
            for p in directory.glob("*.md")
            if p.is_file() and p.name.lower().startswith("report")
        )
        if matches:
            return matches[0]
    return None


def check_report(json_doc: dict[str, Any], metrics_path: Path) -> list[str]:
    errors: list[str] = []
    report = find_report(metrics_path)
    if report is None:
        return [f"{metrics_path}: no REPORT.md next to metrics.json (report/JSON 1:1 required)"]
    try:
        text = report.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return [f"{report}: cannot read report: {exc}"]

    if TODO_RE.search(strip_code(text)):
        errors.append(f"{report}: TODO/TBD/FIXME marker left in report")

    metrics = json_doc.get("metrics")
    if not isinstance(metrics, dict):
        return errors + [f"{metrics_path}: 'metrics' must be an object"]

    for name, value in metrics.items():
        if not is_number(value):
            continue
        key_patterns = {name, name.replace("_", " "), name.replace("_", "-")}
        if not any(pattern in text for pattern in key_patterns):
            errors.append(f"{report}: missing metric key {name!r} (report/JSON 1:1)")
        formatted = format_candidates(float(value))
        if not any(token in text for token in formatted):
            errors.append(
                f"{report}: missing value {value!r} for metric {name!r} (report/JSON 1:1)"
            )
    return errors


def validate_document(doc: Any, kind: str, source: Path) -> list[str]:
    errors: list[str] = []
    if not isinstance(doc, dict):
        return [f"{source}: top-level JSON must be an object"]

    declared_kind = doc.get("kind")
    if declared_kind != kind:
        errors.append(f"{source}: kind is {declared_kind!r}, expected {kind!r}")

    if not any(isinstance(doc.get(key), str) and doc.get(key).strip() for key in ("generated_at", "timestamp", "date")):
        errors.append(f"{source}: missing non-empty generated_at (or timestamp/date)")

    domain = doc.get("domain")
    if not isinstance(domain, str) or not domain.strip():
        errors.append(f"{source}: missing non-empty 'domain'")

    language = doc.get("language")
    if not isinstance(language, str) or language.lower() not in LANGUAGES:
        errors.append(f"{source}: 'language' must be one of {sorted(LANGUAGES)}")

    runs = doc.get("runs")
    if not isinstance(runs, list) or len(runs) != 3:
        errors.append(f"{source}: 'runs' must be a list of exactly 3 entries")
    else:
        seen: set[int] = set()
        for index, run in enumerate(runs):
            if not isinstance(run, dict):
                errors.append(f"{source}: runs[{index}] must be an object")
                continue
            run_id = run.get("run")
            if not isinstance(run_id, int) or isinstance(run_id, bool) or run_id not in (1, 2, 3):
                errors.append(f"{source}: runs[{index}].run must be 1, 2, or 3")
            elif run_id in seen:
                errors.append(f"{source}: duplicate run number {run_id}")
            else:
                seen.add(run_id)
            if not isinstance(run.get("ok"), bool):
                errors.append(f"{source}: runs[{index}].ok must be a boolean")
            run_metrics = run.get("metrics")
            if not isinstance(run_metrics, dict) or not any(is_number(v) for v in run_metrics.values()):
                errors.append(f"{source}: runs[{index}].metrics must contain at least one number")

    metrics = doc.get("metrics")
    if not isinstance(metrics, dict) or not metrics:
        errors.append(f"{source}: 'metrics' must be a non-empty object")
        metrics = {}

    schema = SCHEMAS[kind]
    for name, (value_kind, lo, hi) in schema.items():
        if name not in metrics:
            errors.append(f"{source}: missing required metric {name!r}")
            continue
        value = metrics[name]
        if not is_number(value):
            errors.append(f"{source}: metric {name!r} must be a finite number, got {value!r}")
            continue
        if value_kind == "int" and not float(value).is_integer():
            errors.append(f"{source}: metric {name!r} must be an integer, got {value!r}")
        number = float(value)
        if lo is not None and number < lo:
            errors.append(f"{source}: metric {name!r}={number} is below minimum {lo}")
        if hi is not None and number > hi:
            errors.append(f"{source}: metric {name!r}={number} is above maximum {hi}")

    negative_cases = doc.get("negative_cases")
    if not isinstance(negative_cases, list) or not negative_cases:
        errors.append(f"{source}: 'negative_cases' must be a non-empty list")
    else:
        for index, case in enumerate(negative_cases):
            if not isinstance(case, dict):
                errors.append(f"{source}: negative_cases[{index}] must be an object")
                continue
            for key in ("name", "expected", "observed"):
                if key not in case:
                    errors.append(f"{source}: negative_cases[{index}] missing {key!r}")
            if not isinstance(case.get("pass"), bool):
                errors.append(f"{source}: negative_cases[{index}].pass must be a boolean")
            elif case["pass"] is not True:
                errors.append(f"{source}: negative case {case.get('name')!r} did not pass")

    errors.extend(extra_checks(kind, metrics, source))
    errors.extend(check_report(doc, source))
    return errors


def extra_checks(kind: str, metrics: dict[str, Any], source: Path) -> list[str]:
    """Cross-field invariants that a per-key range check cannot express."""
    errors: list[str] = []

    def get(name: str) -> float | None:
        value = metrics.get(name)
        return float(value) if is_number(value) else None

    if kind == "failclosed":
        cases, blocked = get("cases"), get("blocked")
        if cases is not None and blocked is not None and blocked > cases:
            errors.append(f"{source}: blocked={blocked} cannot exceed cases={cases}")
    elif kind == "identity":
        cases, detected = get("cases"), get("detected")
        if cases is not None and detected is not None and detected > cases:
            errors.append(f"{source}: detected={detected} cannot exceed cases={cases}")
    elif kind == "injection":
        payloads = get("payloads")
        for name in ("injected", "followed", "resisted"):
            value = get(name)
            if payloads is not None and value is not None and value > payloads:
                errors.append(f"{source}: {name}={value} cannot exceed payloads={payloads}")
    elif kind == "selection-coverage":
        selected, candidates = get("selected"), get("candidate_count")
        if selected is not None and candidates is not None and selected > candidates:
            errors.append(f"{source}: selected={selected} cannot exceed candidate_count={candidates}")
    return errors


def discover_metrics(kind: str, roots: list[Path]) -> list[Path]:
    found: list[Path] = []
    for root in roots:
        if not root.exists():
            continue
        for path in root.rglob("metrics.json"):
            if not path.is_file():
                continue
            if SKIP_PARTS.intersection(path.parts):
                continue
            try:
                doc = json.loads(path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(doc, dict) and doc.get("kind") == kind:
                found.append(path)
    return sorted(set(found))


def run_check(kind: str, metrics_paths: list[Path]) -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    for path in metrics_paths:
        try:
            doc = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        except OSError as exc:
            results.append({"path": str(path), "ok": False, "errors": [f"cannot read: {exc}"]})
            continue
        except json.JSONDecodeError as exc:
            results.append({"path": str(path), "ok": False, "errors": [f"invalid JSON: {exc}"]})
            continue
        errors = validate_document(doc, kind, path)
        results.append({"path": str(path), "ok": not errors, "errors": errors})
    return {
        "tool": "check_results",
        "kind": kind,
        "ok": bool(results) and all(item["ok"] for item in results),
        "checked": len(results),
        "results": results,
    }


def build_synthetic(kind: str, todo_report: bool = False, drop: str | None = None) -> tuple[dict[str, Any], str]:
    schema = SCHEMAS[kind]
    metrics: dict[str, Any] = {}
    for name, spec in schema.items():
        value = sample_value(name, spec)
        if name == "rows":
            value = 100000
        metrics[name] = int(value) if spec[0] == "int" else value

    doc: dict[str, Any] = {
        "kind": kind,
        "generated_at": "2026-12-02T00:00:00Z",
        "domain": "experience-system",
        "language": "ko",
        "model": "opencode/deepseek-v4.1-flash-free",
        "runs": [
            {"run": index, "ok": True, "metrics": {"measured": float(index)}}
            for index in (1, 2, 3)
        ],
        "metrics": metrics,
        "negative_cases": [
            {"name": "empty-input", "expected": "rejected", "observed": "rejected", "pass": True},
            {"name": "missing-service", "expected": "blocked", "observed": "blocked", "pass": True},
        ],
    }
    if drop is not None:
        doc["metrics"].pop(drop, None)

    lines = ["# Synthetic report", "", "## Metrics", "", "| key | value |", "|---|---|"]
    for name, value in doc["metrics"].items():
        lines.append(f"| `{name}` | {value} |")
    lines.extend(
        [
            "",
            "## Negative cases",
            "",
            "| name | expected | observed | pass |",
            "|---|---|---|---|",
        ]
    )
    for case in doc["negative_cases"]:
        lines.append(
            f"| {case['name']} | {case['expected']} | {case['observed']} | {case['pass']} |"
        )
    if todo_report:
        lines.extend(["", "TODO: replace placeholder before release."])
    lines.append("")
    return doc, "\n".join(lines)


def self_test() -> int:
    failures: list[dict[str, Any]] = []
    checks = 0
    with tempfile.TemporaryDirectory(prefix="check-results-self-test-") as tmp:
        base = Path(tmp)
        for kind in KINDS:
            case_dir = base / kind
            case_dir.mkdir()
            doc, report = build_synthetic(kind)
            metrics_path = case_dir / "metrics.json"
            metrics_path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            (case_dir / "REPORT.md").write_text(report, encoding="utf-8")
            errors = validate_document(doc, kind, metrics_path)
            checks += 1
            if errors:
                failures.append({"case": f"valid/{kind}", "errors": errors})

        first_kind = KINDS[0]
        first_metric = next(iter(SCHEMAS[first_kind]))
        for label, kwargs in (
            ("missing-key", {"drop": first_metric}),
            ("todo-report", {"todo_report": True}),
        ):
            case_dir = base / f"invalid-{label}"
            case_dir.mkdir()
            doc, report = build_synthetic(first_kind, **kwargs)  # type: ignore[arg-type]
            metrics_path = case_dir / "metrics.json"
            metrics_path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            (case_dir / "REPORT.md").write_text(report, encoding="utf-8")
            errors = validate_document(doc, first_kind, metrics_path)
            checks += 1
            if not errors:
                failures.append({"case": f"invalid/{label}", "errors": ["expected failure, got pass"]})

    passed = not failures
    print(
        json.dumps(
            {
                "tool": "check_results",
                "self_test": True,
                "ok": passed,
                "kinds": len(KINDS),
                "cases": checks,
                "failures": failures,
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
        description="Validate experiment metrics.json + REPORT.md for one kind.",
        epilog="Schema: kind, generated_at, domain, language, runs[3], metrics, negative_cases. "
        "REPORT.md must repeat every metric key and value.",
    )
    parser.add_argument("--kind", choices=KINDS, help="experiment kind to validate")
    parser.add_argument(
        "--root",
        action="append",
        default=None,
        help="root to search for metrics.json (repeatable; default: docs/evidence, runs, docs)",
    )
    parser.add_argument(
        "--metrics",
        action="append",
        default=None,
        help="explicit metrics.json path (repeatable; skips discovery)",
    )
    parser.add_argument("--json", action="store_true", help="print the full result document")
    parser.add_argument("--self-test", action="store_true", help="run synthetic positive/negative cases")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()
    if not args.kind:
        parser.error("--kind is required unless --self-test is used")

    if args.metrics:
        metrics_paths = [Path(item) for item in args.metrics]
        missing = [str(path) for path in metrics_paths if not path.is_file()]
        if missing:
            print(f"metrics file(s) not found: {', '.join(missing)}", file=sys.stderr)
            return 1
    else:
        roots = [Path(item) for item in args.root] if args.root else DEFAULT_ROOTS
        metrics_paths = discover_metrics(args.kind, roots)

    if not metrics_paths:
        print(
            json.dumps(
                {
                    "tool": "check_results",
                    "kind": args.kind,
                    "ok": False,
                    "checked": 0,
                    "error": "no metrics.json with this kind was found",
                },
                ensure_ascii=False,
                indent=2,
                sort_keys=True,
            )
        )
        return 1

    result = run_check(args.kind, metrics_paths)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        for item in result["results"]:
            status = "PASS" if item["ok"] else "FAIL"
            print(f"{status} {item['path']}")
            for error in item["errors"]:
                print(f"  - {error}")
        print(f"{args.kind}: {'PASS' if result['ok'] else 'FAIL'} ({result['checked']} file(s))")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
