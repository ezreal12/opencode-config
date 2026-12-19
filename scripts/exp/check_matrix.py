#!/usr/bin/env python3
"""Cross-check candidate, spec, and license facts across research reports.

A contradiction is either (a) the same model named with disjoint license values
in different reports, (b) the same model with different dimension/token values,
or (c) a single report whose candidate table and spec table disagree on license.
"""
from __future__ import annotations

import argparse
import re
import sys
import tempfile
from pathlib import Path

from research_lib import (
    candidate_text,
    dump_json,
    ensure_utf8_stdout,
    license_tokens,
    load_reports,
    normalize_name,
    parse_candidates,
    read_text,
)

LICENSE_ALIASES = {
    "cc-by-nc-4.0": {"cc-by-nc-4.0", "noncommercial"},
}


def expand_license(tokens: set[str]) -> set[str]:
    expanded = set(tokens)
    for token in list(tokens):
        expanded.update(LICENSE_ALIASES.get(token, set()))
    return expanded


def first_int(value: str | None) -> int | None:
    if not value:
        return None
    cleaned = value.replace(",", "")
    match = re.search(r"\d+", cleaned)
    return int(match.group(0)) if match else None


def collect(directory: Path, expect_reports: int = 0) -> dict:
    reports = load_reports(directory)
    problems: list[str] = []
    conflicts: list[dict] = []
    errors: list[str] = []
    occurrences: dict[str, list[dict]] = {}

    if expect_reports and len(reports) != expect_reports:
        errors.append(f"expected {expect_reports} reports, found {len(reports)}")
    if not reports:
        errors.append(f"no .md reports under {directory}")

    for path in reports:
        text = read_text(path)
        candidates = parse_candidates(text)
        if not candidates:
            errors.append(f"{path.name}: no candidates parsed")
            continue
        for candidate in candidates:
            name = candidate.get("name") or candidate.get("id") or ""
            key = normalize_name(name)
            if not key:
                continue
            row_licenses = license_tokens(candidate.get("row", ""))
            spec_licenses = license_tokens(candidate.get("spec_row", ""))
            if not spec_licenses and candidate.get("spec", {}).get("license"):
                spec_licenses = license_tokens(candidate["spec"]["license"])
            if row_licenses and spec_licenses and not (expand_license(row_licenses) & expand_license(spec_licenses)):
                conflicts.append(
                    {
                        "type": "license-within-report",
                        "model": name,
                        "report": path.name,
                        "candidate_row": sorted(row_licenses),
                        "spec_row": sorted(spec_licenses),
                    }
                )
            combined = set(row_licenses) | set(spec_licenses)
            if not combined:
                combined = license_tokens(candidate_text(candidate))
            spec = candidate.get("spec", {})
            occurrences.setdefault(key, []).append(
                {
                    "model": name,
                    "report": path.name,
                    "id": candidate.get("id"),
                    "licenses": combined,
                    "dim": first_int(spec.get("dim")),
                    "tokens": first_int(spec.get("tokens")),
                }
            )

    for key, rows in occurrences.items():
        for index in range(len(rows)):
            for other in range(index + 1, len(rows)):
                left, right = rows[index], rows[other]
                left_lic = expand_license(left["licenses"])
                right_lic = expand_license(right["licenses"])
                if left_lic and right_lic and not (left_lic & right_lic):
                    conflicts.append(
                        {
                            "type": "license",
                            "model": left["model"],
                            "left": {"report": left["report"], "licenses": sorted(left_lic)},
                            "right": {"report": right["report"], "licenses": sorted(right_lic)},
                        }
                    )
                for field in ("dim", "tokens"):
                    if left[field] is not None and right[field] is not None and left[field] != right[field]:
                        conflicts.append(
                            {
                                "type": field,
                                "model": left["model"],
                                "left": {"report": left["report"], "value": left[field]},
                                "right": {"report": right["report"], "value": right[field]},
                            }
                        )

    problems.extend(errors)
    problems.extend(f"conflict: {conflict}" for conflict in conflicts)
    return {
        "tool": "check_matrix",
        "ok": not problems,
        "dir": str(directory),
        "checks": {
            "reports": len(reports),
            "models": len(occurrences),
            "occurrences": sum(len(rows) for rows in occurrences.values()),
            "conflicts": len(conflicts),
            "expected_reports": expect_reports or None,
        },
        "problems": problems,
        "conflicts": conflicts,
    }


def fixture_report(index: int, model: str, license_value: str) -> str:
    return "\n".join(
        [
            f"# fixture report {index}",
            "",
            "## 1. 후보",
            "",
            "| ID | 모델 | 라이선스 |",
            "|---|---|---|",
            f"| C1 | `{model}` | {license_value} |",
            "",
            "## 2. 스펙",
            "",
            "| ID | 차원 | 최대 입력(토큰) | 라이선스 |",
            "|---|---|---|---|",
            f"| C1 | 384 | 512 | {license_value} |",
            "",
        ]
    )


def self_test() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        models = ["org/model-a", "org/model-a", "org/model-b", "org/model-c",
                  "org/model-d", "org/model-e", "org/model-f", "org/model-g"]
        for index, model in enumerate(models):
            (root / f"r{index}.md").write_text(fixture_report(index, model, "MIT"), encoding="utf-8")
        good = collect(root, expect_reports=8)

        (root / "r9.md").write_text(fixture_report(9, "org/model-a", "Apache-2.0"), encoding="utf-8")
        bad = collect(root, expect_reports=9)
        passed = good["ok"] and not bad["ok"] and bad["checks"]["conflicts"] >= 1
        dump_json(
            {
                "tool": "check_matrix",
                "self_test": True,
                "ok": passed,
                "good_fixture_ok": good["ok"],
                "conflict_fixture_rejected": not bad["ok"],
                "conflict_count": bad["checks"]["conflicts"],
            }
        )
        return 0 if passed else 1


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdout()
    parser = argparse.ArgumentParser(description="Check candidate/spec/license consistency across reports.")
    parser.add_argument("--dir", default="docs/research")
    parser.add_argument("--expect-reports", type=int, default=0, help="require exactly N reports (0 = any)")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    result = collect(Path(args.dir), args.expect_reports)
    dump_json(result)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

# Parent instruction #99: profile contract is centralized in check_research.py.
