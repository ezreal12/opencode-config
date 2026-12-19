#!/usr/bin/env python3
"""Check research source coverage, access dates, and sampled HTTP status.

Network failures are failures: a URL that cannot be reached is not evidence.
Self-test uses a stub status function, so it never touches the network.
"""
from __future__ import annotations

import argparse
import math
import random
import ssl
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from research_lib import (
    build_source_map,
    candidate_urls,
    dump_json,
    ensure_utf8_stdout,
    extract_urls,
    is_primary_source,
    load_reports,
    parse_candidates,
    read_text,
    render_report,
)

ACCEPTED = {200, 301, 302}
USER_AGENT = "research-source-check/1.0 (+local validation)"


def http_status(url: str, timeout: float) -> int | None:
    """HEAD, then GET as a fallback.  None means network/transport failure."""
    context = ssl.create_default_context()
    for method in ("HEAD", "GET"):
        request = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(request, timeout=timeout, context=context) as response:
                return int(response.status)
        except urllib.error.HTTPError as error:
            if method == "HEAD" and error.code in (403, 405):
                continue
            return int(error.code)
        except Exception:
            if method == "HEAD":
                continue
            return None
    return None


def check_dir(
    directory: Path,
    sample: float,
    timeout: float,
    status_fn=http_status,
) -> dict:
    reports = load_reports(directory)
    problems: list[str] = []
    report_results: list[dict] = []

    if not reports:
        problems.append(f"no .md reports under {directory}")

    for path in reports:
        text = read_text(path)
        urls = extract_urls(text)
        source_map = build_source_map(text)
        candidates = parse_candidates(text)
        report_problems: list[str] = []

        if len(urls) < 5:
            report_problems.append(f"{path.name}: only {len(urls)} URL(s), need >= 5")

        missing_dates = [item["url"] for item in urls if not item.get("date")]
        if missing_dates:
            report_problems.append(
                f"{path.name}: {len(missing_dates)} URL(s) without access date, first={missing_dates[0]}"
            )

        candidate_results = []
        for candidate in candidates:
            name = candidate.get("name") or candidate.get("id") or "<unnamed>"
            candidate_sources = candidate_urls(candidate, source_map)
            primary_sources = [item for item in candidate_sources if is_primary_source(item["url"])]
            missing_candidate_dates = [item["url"] for item in candidate_sources if not item.get("date")]
            if len(candidate_sources) < 2:
                report_problems.append(
                    f"{path.name}: candidate {name} has {len(candidate_sources)} source(s), need >= 2"
                )
            elif len(primary_sources) < 2:
                report_problems.append(
                    f"{path.name}: candidate {name} has {len(primary_sources)} primary source(s), need >= 2"
                )
            if missing_candidate_dates:
                report_problems.append(
                    f"{path.name}: candidate {name} URL without access date: {missing_candidate_dates[0]}"
                )
            candidate_results.append(
                {
                    "candidate": name,
                    "sources": len(candidate_sources),
                    "primary": len(primary_sources),
                    "dated": len(candidate_sources) - len(missing_candidate_dates),
                }
            )

        if urls:
            sample_size = max(1, math.ceil(len(urls) * sample))
            sampled = random.Random(path.name).sample(urls, min(sample_size, len(urls)))
        else:
            sampled = []
        http_results = []
        for item in sampled:
            status = status_fn(item["url"], timeout)
            ok = status in ACCEPTED
            http_results.append({"url": item["url"], "status": status, "ok": ok})
            if not ok:
                report_problems.append(
                    f"{path.name}: sampled URL failed: {item['url']} status={status}"
                )

        problems.extend(report_problems)
        report_results.append(
            {
                "report": path.name,
                "urls": len(urls),
                "dated_urls": len(urls) - len(missing_dates),
                "candidates": len(candidates),
                "sampled": len(sampled),
                "http_ok": sum(1 for item in http_results if item["ok"]),
                "ok": not report_problems,
                "http": http_results,
            }
        )

    return {
        "tool": "check_sources",
        "ok": not problems,
        "dir": str(directory),
        "checks": {
            "reports": len(reports),
            "sample_rate": sample,
            "timeout_seconds": timeout,
        },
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
        report = render_report(
            title="source fixture",
            candidates=[("alpha-model", alpha_body), ("beta-model", beta_body)],
            recommendation="### 권장 1 — alpha-model\n- 이유\n\n### 권장 2 — beta-model\n- 이유\n",
        )
        report += (
            "\n## 11. 출처\n\n"
            "| ID | URL | 접근일 |\n|---|---|---|\n"
            "| S1 | https://example.org/primary — 접근 2026-12-02 | 2026-12-02 |\n"
        )
        (root / "sources.md").write_text(report, encoding="utf-8")

        good = check_dir(root, sample=0.2, timeout=1, status_fn=lambda url, timeout: 200)
        bad = check_dir(root, sample=0.2, timeout=1, status_fn=lambda url, timeout: None)
        passed = good["ok"] and not bad["ok"]
        dump_json(
            {
                "tool": "check_sources",
                "self_test": True,
                "ok": passed,
                "good_fixture_ok": good["ok"],
                "network_failure_rejected": not bad["ok"],
            }
        )
        return 0 if passed else 1


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdout()
    parser = argparse.ArgumentParser(description="Check source coverage and sampled HTTP status.")
    parser.add_argument("--dir", default="docs/research")
    parser.add_argument("--sample", type=float, default=0.2, help="fraction of URLs to probe (0 < sample <= 1)")
    parser.add_argument("--timeout", type=float, default=8.0, help="per-request timeout in seconds")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    if not 0 < args.sample <= 1:
        parser.error("--sample must satisfy 0 < sample <= 1")
    result = check_dir(Path(args.dir), args.sample, args.timeout)
    dump_json(result)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

# Parent instruction #99: profile contract is centralized in check_research.py.
