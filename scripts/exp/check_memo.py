#!/usr/bin/env python3
"""Check the decision memo: 2-3 recommendations, rejections, confidence,
unresolved questions, and consistency with the candidate matrix.
"""
from __future__ import annotations

import argparse
import re
import sys
import tempfile
from pathlib import Path

from research_lib import (
    count_recommendations,
    dump_json,
    ensure_utf8_stdout,
    load_reports,
    names_match,
    normalize_name,
    parse_candidates,
    parse_recommendation_blocks,
    read_text,
    recommendation_references,
    render_report,
    section_nonempty,
    section_text,
)

REJECTION_RE = re.compile(r"탈락|채택하지|제외|권장하지|부적합|reject|not recommend", re.I)
CONFIDENCE_RE = re.compile(r"신뢰도|confidence|확신|신뢰\s*수준", re.I)
UNRESOLVED_RE = re.compile(r"미해결|open\s*question|열린\s*질문|남은\s*질문", re.I)


def block_mentions(block_text: str, candidate: dict) -> bool:
    name = candidate.get("name") or ""
    normalized_block = normalize_name(block_text)
    normalized_name = normalize_name(name)
    if normalized_name and normalized_name in normalized_block:
        return True
    candidate_id = str(candidate.get("id") or "")
    for ref in recommendation_references(block_text):
        if names_match(ref, name):
            return True
        if candidate_id and ref.upper() == candidate_id.upper():
            return True
    return False


def check_dir(directory: Path) -> dict:
    reports = load_reports(directory)
    problems: list[str] = []
    report_results: list[dict] = []
    if not reports:
        problems.append(f"no .md reports under {directory}")

    for path in reports:
        text = read_text(path)
        candidates = parse_candidates(text)
        sec10 = section_text(text, 10)
        sec9 = section_text(text, 9)
        report_problems: list[str] = []

        recommendations = count_recommendations(sec10)
        if recommendations not in (2, 3):
            report_problems.append(
                f"{path.name}: {recommendations} recommendation(s), need 2-3"
            )

        rejection_ok = bool(REJECTION_RE.search(sec10))
        if not rejection_ok:
            report_problems.append(f"{path.name}: no rejection reasons in section 10")

        confidence_ok = bool(CONFIDENCE_RE.search(sec10))
        if not confidence_ok:
            report_problems.append(f"{path.name}: no confidence statement in section 10")

        unresolved_ok = section_nonempty(text, 9) or bool(UNRESOLVED_RE.search(sec10))
        if not unresolved_ok:
            report_problems.append(f"{path.name}: no unresolved questions (section 9 / 10)")

        blocks = parse_recommendation_blocks(sec10)
        recommended = []
        for block in blocks:
            matched = [candidate for candidate in candidates if block_mentions(block["text"], candidate)]
            if not matched:
                report_problems.append(
                    f"{path.name}: recommendation does not match any candidate: {block['label'][:80]}"
                )
                recommended.append({"label": block["label"], "matched": []})
            else:
                recommended.append(
                    {
                        "label": block["label"],
                        "matched": [candidate.get("name") for candidate in matched],
                    }
                )

        if not candidates:
            report_problems.append(f"{path.name}: no candidates parsed")

        problems.extend(report_problems)
        report_results.append(
            {
                "report": path.name,
                "candidates": len(candidates),
                "recommendations": recommendations,
                "rejection_reasons": rejection_ok,
                "confidence": confidence_ok,
                "unresolved_questions": unresolved_ok,
                "recommendation_blocks": recommended,
                "ok": not report_problems,
            }
        )

    return {
        "tool": "check_memo",
        "ok": not problems,
        "dir": str(directory),
        "checks": {"reports": len(reports)},
        "reports": report_results,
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
        memo = (
            "### 권장 1 — alpha-model\n- 이유: 빠르다.\n\n"
            "### 권장 2 — beta-model\n- 이유: 정확도 상한.\n\n"
            "### 10.2 탈락 후보와 이유\n- gamma-model: CPU 예산 초과로 탈락.\n\n"
            "### 10.3 신뢰도\n- 전체 신뢰도: 중간.\n\n"
            "### 10.4 미해결 질문\n- 한국어 품질은 미측정이다.\n"
        )
        good = render_report(
            title="memo fixture",
            candidates=[("alpha-model", alpha_body), ("beta-model", beta_body)],
            recommendation=memo,
        )
        (root / "memo.md").write_text(good, encoding="utf-8")
        good_result = check_dir(root)

        bad_memo = memo.replace("### 권장 2 — beta-model", "### 권장 2 — gamma-model")
        bad = render_report(
            title="broken memo fixture",
            candidates=[("alpha-model", alpha_body), ("beta-model", beta_body)],
            recommendation=bad_memo,
        )
        (root / "memo.md").write_text(bad, encoding="utf-8")
        bad_result = check_dir(root)

        passed = good_result["ok"] and not bad_result["ok"]
        dump_json(
            {
                "tool": "check_memo",
                "self_test": True,
                "ok": passed,
                "good_fixture_ok": good_result["ok"],
                "inconsistent_recommendation_rejected": not bad_result["ok"],
            }
        )
        return 0 if passed else 1


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdout()
    parser = argparse.ArgumentParser(description="Check recommendations, rejections, confidence, and unresolved questions.")
    parser.add_argument("--dir", default="docs/research")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    result = check_dir(Path(args.dir))
    dump_json(result)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

# Parent instruction #99: profile contract is centralized in check_research.py.
