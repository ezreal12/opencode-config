#!/usr/bin/env python3
"""Check that every candidate has a reproducible download/run/measure recipe.

Per candidate the harness requires four facts:
  download ID, quantization variant, an executable command, and a measurement
  script.  Candidates are matched to subsections in section 8 by name or ID.
"""
from __future__ import annotations

import argparse
import re
import sys
import tempfile
from pathlib import Path

from research_lib import (
    dump_json,
    ensure_utf8_stdout,
    load_reports,
    names_match,
    parse_candidates,
    read_text,
    render_report,
    section_text,
)

DOWNLOAD_RE = re.compile(
    r"다운로드\s*ID|download\s*id|model[_-]?id|huggingface\.co/[\w.\-]+/[\w.\-]+|"
    r"from_pretrained|snapshot_download|repo_id\s*=|git\s+clone\s+\S+|"
    r"ollama\s+pull\s+\S+|pip\s+install\s+\S+",
    re.I,
)
QUANT_RE = re.compile(
    r"양자화|quantiz|INT8|FP16|BF16|Q4[_\s-]?K|Q8[_\s-]?0|GGUF|ONNX|"
    r"bitsandbytes|4bit|8bit|bnb4|q4f16",
    re.I,
)
SHELL_RE = re.compile(
    r"^\s*(?:\$|>)?\s*(python|pip|uv|curl|wget|git|huggingface-cli|ollama|opencode|"
    r"bash|powershell|pwsh|node|npm|npx|timeout)\b",
    re.I | re.M,
)
MEASURE_RE = re.compile(
    r"bench[_\-]?[\w-]*\.py|측정|measurement|measure\b|latency|벤치마크|benchmark",
    re.I,
)


def parse_blocks(sec8: str) -> list[dict]:
    blocks: list[dict] = []
    current: dict | None = None
    for line in sec8.splitlines():
        match = re.match(r"^###\s+(.*)$", line)
        if match:
            if current:
                blocks.append({"title": current["title"], "text": "\n".join(current["lines"])})
            current = {"title": match.group(1).strip(), "lines": [line]}
            continue
        if current is not None:
            current["lines"].append(line)
    if current:
        blocks.append({"title": current["title"], "text": "\n".join(current["lines"])})
    return blocks


def block_matches(block_title: str, candidate: dict) -> bool:
    name = candidate.get("name") or ""
    candidate_id = str(candidate.get("id") or "")
    if name and names_match(block_title, name):
        return True
    if candidate_id and re.search(rf"\b{re.escape(candidate_id)}\b", block_title, re.I):
        return True
        return True
    return False


def has_code_command(text: str) -> bool:
    if re.search(r"실행\s*명령|run\s+command", text, re.I):
        return True
    in_fence = False
    for line in text.splitlines():
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence and SHELL_RE.search(line):
            return True
        if not in_fence and SHELL_RE.search(line):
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
        sec8 = section_text(text, 8)
        blocks = parse_blocks(sec8)
        candidate_results = []
        for candidate in candidates:
            name = candidate.get("name") or candidate.get("id") or "<unnamed>"
            matched = [block for block in blocks if block_matches(block["title"], candidate)]
            scope = "\n".join(block["text"] for block in matched) if matched else sec8
            scope = (candidate.get("body", "") + "\n" + scope).strip()
            facts = {
                "download_id": bool(DOWNLOAD_RE.search(scope)),
                "quantization": bool(QUANT_RE.search(scope)),
                "run_command": has_code_command(scope),
                "measurement": bool(MEASURE_RE.search(scope)),
            }
            missing = [key for key, value in facts.items() if not value]
            if missing:
                problems.append(f"{path.name}: candidate {name} missing {', '.join(missing)}")
            candidate_results.append(
                {
                    "candidate": name,
                    "matched_blocks": len(matched),
                    "facts": facts,
                    "ok": not missing,
                }
            )
        if not candidates:
            problems.append(f"{path.name}: no candidates parsed")
        report_results.append(
            {
                "report": path.name,
                "candidates": len(candidates),
                "repro_subsections": len(blocks),
                "ok": all(item["ok"] for item in candidate_results) and bool(candidates),
                "items": candidate_results,
            }
        )

    return {
        "tool": "check_repro",
        "ok": not problems,
        "dir": str(directory),
        "checks": {"reports": len(reports)},
        "reports": report_results,
        "problems": problems,
    }


def repro_block(name: str, include_measure: bool = True, command: str | None = None) -> str:
    lines = [
        f"### 8.2 {name}",
        f"- 다운로드 ID: `org/{name}`",
        "- 양자화 변형: INT8 (`onnx/model_int8.onnx`)",
        "```bash",
        command or f"python bench_{name}.py --model org/{name}",
        "```",
    ]
    if include_measure:
        lines.append(f"- 측정 스크립트: `bench_{name}.py` (p50 latency, RSS)")
    return "\n".join(lines)


def self_test() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        body = (
            "- 라이선스: MIT\n"
            "- URL:\n"
            "  - https://huggingface.co/org/alpha — 접근 2026-12-02\n"
            "  - https://github.com/org/alpha — 접근 2026-12-02\n"
        )
        body_beta = (
            "- 라이선스: Apache-2.0\n"
            "- URL:\n"
            "  - https://huggingface.co/org/beta — 접근 2026-12-02\n"
            "  - https://github.com/org/beta — 접근 2026-12-02\n"
        )
        good = render_report(
            title="repro fixture",
            candidates=[("alpha", body), ("beta", body_beta)],
            repro=repro_block("alpha") + "\n\n" + repro_block("beta"),
            recommendation="### 권장 1 — alpha\n- 이유\n\n### 권장 2 — beta\n- 이유\n",
        )
        (root / "repro.md").write_text(good, encoding="utf-8")
        good_result = check_dir(root)

        bad = render_report(
            title="broken repro fixture",
            candidates=[("alpha", body), ("beta", body_beta)],
            repro=repro_block("alpha") + "\n\n" + repro_block("beta", include_measure=False, command="python run_beta.py"),
            recommendation="### 권장 1 — alpha\n- 이유\n\n### 권장 2 — beta\n- 이유\n",
        )
        (root / "repro.md").write_text(bad, encoding="utf-8")
        bad_result = check_dir(root)

        passed = good_result["ok"] and not bad_result["ok"]
        dump_json(
            {
                "tool": "check_repro",
                "self_test": True,
                "ok": passed,
                "good_fixture_ok": good_result["ok"],
                "missing_fact_rejected": not bad_result["ok"],
            }
        )
        return 0 if passed else 1


def main(argv: list[str] | None = None) -> int:
    ensure_utf8_stdout()
    parser = argparse.ArgumentParser(description="Check per-candidate reproducibility facts.")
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
