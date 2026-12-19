#!/usr/bin/env python3
"""Validate one research report against the 10-section research contract.

Profiles map to the default report path under docs/research.  A caller may pass
--report to point at a fixture or a differently named report.
"""
from __future__ import annotations

import argparse
import sys
import tempfile
from pathlib import Path

from research_lib import (
    candidate_text,
    candidate_urls,
    check_required_sections,
    count_recommendations,
    dump_json,
    ensure_utf8_stdout,
    extract_urls,
    is_primary_source,
    has_license_statement,
    load_reports,
    parse_candidates,
    read_text,
    render_report,
    section_nonempty,
)

PROFILE_PATTERNS = {
    "decision": ["2026-12-02-decision-models.md", "*decision*.md"],
    "reranker": ["2026-12-02-reranker*.md", "*reranker*.md"],
    "reward": ["2026-12-02-reward-scorers.md", "*reward*.md"],
    "embedding-general": ["2026-12-02-embedding-general.md", "*embedding-general*.md"],
    "embedding-ko": ["2026-12-02-embedding-ko-light.md", "*embedding-ko*.md"],
    "retrieval": ["2026-12-02-retrieval*.md", "*retrieval*.md"],
    "runtime": ["2026-12-02-runtime*.md", "*runtime*.md"],
    "security": ["2026-12-02-security*.md", "*security*.md"],
}


# Profile-specific contract (parent instruction #99).
PER_CANDIDATE_URL_PROFILES = {"decision"}
CANDIDATE_LICENSE_PROFILES = {"decision", "reranker", "embedding-general", "embedding-ko"}
TOTAL_URL_MIN_PROFILES = {"reranker", "reward", "embedding-general", "embedding-ko"}
PRIMARY_SOURCE_MIN_PROFILES = {"retrieval", "runtime", "security"}


def resolve_report(profile: str, directory: Path, explicit: str | None) -> tuple[Path | None, str | None]:
    if explicit:
        path = Path(explicit)
        return (path, None) if path.exists() else (None, f"report not found: {path}")
    for pattern in PROFILE_PATTERNS[profile]:
        matches = sorted(directory.glob(pattern))
        if matches:
            return matches[0], None
    return None, f"no report for profile {profile!r} under {directory}"


def check_report(path: Path, profile: str, min_candidates: int) -> dict:
    text = read_text(path)
    problems: list[str] = []

    section_problems = check_required_sections(text)
    problems.extend(section_problems)

    candidates = parse_candidates(text)
    if len(candidates) < min_candidates:
        problems.append(f"candidate count {len(candidates)} < min {min_candidates}")

    # Source map is needed when candidates are table rows that cite S1/S2.
    from research_lib import build_source_map

    source_map = build_source_map(text)
    enforce_candidate_urls = profile in PER_CANDIDATE_URL_PROFILES
    enforce_candidate_license = profile in CANDIDATE_LICENSE_PROFILES

    candidate_results = []
    for candidate in candidates:
        name = candidate.get("name") or candidate.get("id") or "<unnamed>"
        urls = candidate_urls(candidate, source_map)
        missing_dates = [item["url"] for item in urls if not item.get("date")]
        has_license = has_license_statement(candidate_text(candidate))
        candidate_problems: list[str] = []
        if enforce_candidate_urls:
            if len(urls) < 2:
                candidate_problems.append(f"{name}: only {len(urls)} URL(s), need 2")
            if missing_dates:
                candidate_problems.append(f"{name}: URL without access date: {missing_dates[0]}")
        if enforce_candidate_license and not has_license:
            candidate_problems.append(f"{name}: no license statement")
        problems.extend(candidate_problems)
        candidate_results.append(
            {
                "candidate": name,
                "urls": len(urls),
                "with_access_date": len(urls) - len(missing_dates),
                "license": has_license,
                "ok": not candidate_problems,
            }
        )

    unverified_ok = section_nonempty(text, 9)
    if not unverified_ok:
        problems.append("section 9 (미검증) is empty")

    recommendations = count_recommendations(text)
    low, high = (2, 3) if profile == "decision" else (1, 12)
    if not (low <= recommendations <= high):
        problems.append(f"section 10 recommends {recommendations} item(s), need {low}-{high}")

    all_urls = extract_urls(text)
    dated_urls = sum(1 for item in all_urls if item.get("date"))
    if all_urls and not dated_urls:
        problems.append("no URL has an access date")
    if profile in TOTAL_URL_MIN_PROFILES and len(all_urls) < 5:
        problems.append(f"total source URLs {len(all_urls)} < 5")
    primary_sources = [item for item in all_urls if is_primary_source(item["url"])]
    if profile in PRIMARY_SOURCE_MIN_PROFILES and len(primary_sources) < 3:
        problems.append(f"primary source URLs {len(primary_sources)} < 3")

    return {
        "tool": "check_research",
        "ok": not problems,
        "profile": profile,
        "report": str(path),
        "checks": {
            "sections": not section_problems,
            "candidates": len(candidates),
            "min_candidates": min_candidates,
            "candidate_ok_count": sum(1 for item in candidate_results if item["ok"]),
            "unverified_nonempty": unverified_ok,
            "recommendations": recommendations,
            "recommendation_range": [low, high],
            "total_urls": len(all_urls),
            "dated_urls": dated_urls,
            "primary_sources": len(primary_sources),
            "per_candidate_urls": enforce_candidate_urls,
            "per_candidate_license": enforce_candidate_license,
        },
        "candidates": candidate_results,
        "problems": problems,
    }


def self_test() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        alpha_body = (
            "- 라이선스: MIT\n"
            "- URL:\n"
            "  - https://huggingface.co/org/alpha — 접근 2026-12-02\n"
            "  - https://github.com/org/alpha — 접근 2026-12-02\n"
        )
        beta_body = (
            "- 라이선스: Apache-2.0\n"
            "- URL:\n"
            "  - https://huggingface.co/org/beta — 접근 2026-12-02\n"
            "  - https://github.com/org/beta — 접근 2026-12-02\n"
        )
        recommendation = (
            "### 권장 1 — alpha-model\n- 이유: 빠르다.\n\n"
            "### 권장 2 — beta-model\n- 이유: 정확도 상한.\n"
        )
        good = render_report(
            title="decision fixture",
            candidates=[("alpha-model", alpha_body), ("beta-model", beta_body)],
            spec="| 후보 | 라이선스 |\n|---|---|\n| alpha-model | MIT |\n| beta-model | Apache-2.0 |",
            recommendation=recommendation,
        )
        good_path = root / "decision.md"
        good_path.write_text(good, encoding="utf-8")
        good_result = check_report(good_path, "decision", 2)

        bad_body = (
            "- 라이선스: MIT\n"
            "- URL:\n"
            "  - https://huggingface.co/org/beta — 접근 2026-12-02\n"
        )
        bad = render_report(
            title="broken fixture",
            candidates=[("beta-model", bad_body)],
            unverified="",
            recommendation="### 권장 1 — beta-model\n- 이유: 하나뿐.\n",
        )
        bad_path = root / "broken.md"
        bad_path.write_text(bad, encoding="utf-8")
        bad_result = check_report(bad_path, "decision", 1)

        reward = render_report(
            title="reward fixture",
            candidates=[("reward-model", "- 한 줄 요약만 있다.\n")],
            recommendation="### 권장 1 — reward-model\n- 이유: 단일 권장.\n",
        )
        reward += (
            "\n## 11. 출처\n\n| ID | URL | 접근일 |\n|---|---|---|\n"
            "| S1 | https://huggingface.co/org/reward | 2026-12-02 |\n"
            "| S2 | https://github.com/org/reward | 2026-12-02 |\n"
            "| S3 | https://arxiv.org/abs/2403.13787 | 2026-12-02 |\n"
            "| S4 | https://example.org/one | 2026-12-02 |\n"
            "| S5 | https://example.org/two | 2026-12-02 |\n"
        )
        reward_path = root / "reward.md"
        reward_path.write_text(reward, encoding="utf-8")
        reward_result = check_report(reward_path, "reward", 1)

        retrieval = render_report(
            title="retrieval fixture",
            candidates=[("retrieval-stack", "- 한 줄 요약만 있다.\n")],
            recommendation="### 권장 1 — retrieval-stack\n- 이유: 단일 권장.\n",
        )
        retrieval += (
            "\n## 11. 출처\n\n| ID | URL | 접근일 |\n|---|---|---|\n"
            "| S1 | https://www.sqlite.org/fts5.html | 2026-12-02 |\n"
            "| S2 | https://github.com/asg017/sqlite-vec | 2026-12-02 |\n"
            "| S3 | https://docs.python.org/3.12/library/sqlite3.html | 2026-12-02 |\n"
        )
        retrieval_path = root / "retrieval.md"
        retrieval_path.write_text(retrieval, encoding="utf-8")
        retrieval_result = check_report(retrieval_path, "retrieval", 1)

        passed = (
            good_result["ok"]
            and reward_result["ok"]
            and retrieval_result["ok"]
            and not bad_result["ok"]
        )
        dump_json(
            {
                "tool": "check_research",
                "self_test": True,
                "ok": passed,
                "good_fixture_ok": good_result["ok"],
                "reward_fixture_ok": reward_result["ok"],
                "retrieval_fixture_ok": retrieval_result["ok"],
                "bad_fixture_rejected": not bad_result["ok"],
            }
        )
        return 0 if passed else 1


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdout()
    parser = argparse.ArgumentParser(
        description="Check a research report for sections, candidates, URLs, licenses, and recommendations."
    )
    parser.add_argument("--profile", choices=sorted(PROFILE_PATTERNS), default="decision")
    parser.add_argument("--report", default=None, help="explicit report path (overrides the profile default)")
    parser.add_argument("--dir", default="docs/research", help="directory holding profile reports")
    parser.add_argument("--min-candidates", type=int, default=1)
    parser.add_argument("--self-test", action="store_true", help="run built-in fixture checks and exit")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()

    path, error = resolve_report(args.profile, Path(args.dir), args.report)
    if error or path is None:
        dump_json({"tool": "check_research", "ok": False, "profile": args.profile, "problems": [error]})
        return 1

    result = check_report(path, args.profile, args.min_candidates)
    dump_json(result)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
