#!/usr/bin/env python3
"""Check ADR, final report, and operations documents for release readiness.

What is checked
---------------
* **Roles** -- at least one ADR, one final report, and one operations document
  must exist under ``--root``.  A document declares its role explicitly with
  ``<!-- doc-role: adr|final|ops -->``; otherwise the filename is used
  (``adr``, ``final``, ``ops``/``operations``/``runbook``).  Historical files
  under an ``evidence/`` directory are excluded from role detection unless
  ``--include-evidence`` is passed.
* **Sections** -- an ADR must carry Status, Context, Decision, and Consequences
  (English or Korean headings).  The final report must have at least five
  headings, non-empty sections, and decision/evidence/limitation sections.
  The operations document must cover start, stop, health, and rollback.
* **Evidence index** -- the final report must link at least
  ``--min-evidence-links`` evidence files/directories, and every evidence link
  must resolve.
* **TODO = 0** -- no ``TODO``/``TBD``/``FIXME``/``XXX`` or Korean
  ``작성 예정``/``작성예정``/``미작성`` marker in a role document (fenced code
  blocks and inline code are ignored).
* **Links** -- local Markdown links in role documents must resolve.  With
  ``--all-links`` every Markdown document under ``--root`` is checked.

Exit codes
----------
0  every check passed
1  a check failed (missing role, bad section, broken link, TODO, ...)
2  bad command line usage (argparse)

Examples
--------
    python scripts/exp/check_final_docs.py --root docs
    python scripts/exp/check_final_docs.py --root docs --all-links --json
    python scripts/exp/check_final_docs.py --self-test
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import tempfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
SKIP_PARTS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache"}

ROLE_MARKER_RE = re.compile(r"<!--\s*doc-role:\s*(adr|final|ops)\s*-->", re.IGNORECASE)
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$", re.MULTILINE)
LINK_RE = re.compile(r"!?\[([^\]]*)\]\(\s*<?([^)>\s]+)>?(?:\s+[\"'][^\"']*[\"'])?\s*\)")
TODO_RE = re.compile(
    r"\b(TODO|TBD|FIXME|XXX)\b|작성\s*예정|미작성",
    re.IGNORECASE,
)
SKIP_LINK_PREFIXES = ("http://", "https://", "mailto:", "tel:", "data:", "#", "javascript:")


def ensure_utf8_stdout() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")


def strip_code(text: str) -> str:
    text = re.sub(r"```.*?```", "", text, flags=re.DOTALL)
    text = re.sub(r"~~~.*?~~~", "", text, flags=re.DOTALL)
    text = re.sub(r"`[^`]*`", "", text)
    return text


def markdown_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for path in root.rglob("*.md"):
        if path.is_file() and not SKIP_PARTS.intersection(path.parts):
            files.append(path)
    return sorted(files)


def heading_texts(text: str) -> list[str]:
    return [match.group(2).strip().lower() for match in HEADING_RE.finditer(text)]


def has_heading(text: str, *needles: str) -> bool:
    return any(any(needle in heading for needle in needles) for heading in heading_texts(text))


def role_of(path: Path, text: str) -> str | None:
    marker = ROLE_MARKER_RE.search(text)
    if marker:
        return marker.group(1).lower()
    stem = path.stem.lower()
    parts = [part.lower() for part in path.parts]
    if "adr" in stem.split("-") or "adr" in parts:
        return "adr"
    if {"ops", "operations", "runbook"}.intersection(stem.split("-")):
        return "ops"
    if "final" in stem.split("-"):
        return "final"
    return None


def sections_without_body(text: str) -> list[str]:
    """Return headings whose section has no non-blank content before the next heading."""
    matches = list(HEADING_RE.finditer(text))
    empty: list[str] = []
    for index, match in enumerate(matches):
        level = len(match.group(1))
        end = len(text)
        for later in matches[index + 1 :]:
            if len(later.group(1)) <= level:
                end = later.start()
                break
        body = text[match.end() : end].strip()
        if not body:
            empty.append(match.group(2).strip())
    return empty


def local_links(text: str) -> list[str]:
    links: list[str] = []
    for match in LINK_RE.finditer(text):
        target = match.group(2).strip()
        if not target or target.lower().startswith(SKIP_LINK_PREFIXES):
            continue
        target = target.split("#", 1)[0]
        if not target or any(char in target for char in "*?[]{}"):
            continue
        links.append(target)
    return links


def resolve_link(doc: Path, target: str) -> Path:
    candidate = Path(target)
    if candidate.is_absolute():
        return candidate
    return (doc.parent / candidate).resolve()


def check_role_content(role: str, path: Path, text: str, min_evidence_links: int) -> list[str]:
    errors: list[str] = []
    if role == "adr":
        groups = [
            ("status", ("status", "상태")),
            ("context", ("context", "맥락", "배경")),
            ("decision", ("decision", "결정")),
            ("consequences", ("consequences", "결과", "영향")),
        ]
        for label, needles in groups:
            if not has_heading(text, *needles):
                errors.append(f"{path}: ADR is missing the {label} section/heading")
    elif role == "final":
        headings = heading_texts(text)
        if len(headings) < 5:
            errors.append(f"{path}: final report needs at least 5 headings, found {len(headings)}")
        if not has_heading(text, "결정", "decision"):
            errors.append(f"{path}: final report is missing a decision section")
        if not has_heading(text, "증거", "evidence"):
            errors.append(f"{path}: final report is missing an evidence/증거 section")
        if not has_heading(text, "한계", "limitation"):
            errors.append(f"{path}: final report is missing a limitations/한계 section")
        empty = sections_without_body(text)
        if empty:
            errors.append(f"{path}: empty section(s): {', '.join(empty)}")
        evidence_links = [target for target in local_links(text) if "evidence" in target.lower()]
        if len(evidence_links) < min_evidence_links:
            errors.append(
                f"{path}: needs at least {min_evidence_links} evidence link(s), found {len(evidence_links)}"
            )
    elif role == "ops":
        groups = [
            ("start", ("start", "시작", "기동")),
            ("stop", ("stop", "중지", "종료")),
            ("health", ("health", "상태", "점검")),
            ("rollback", ("rollback", "복구", "되돌리", "롤백")),
        ]
        lowered = text.lower()
        for label, needles in groups:
            if not any(needle in lowered for needle in needles):
                errors.append(f"{path}: operations document is missing {label} instructions")
        if len(heading_texts(text)) < 3:
            errors.append(f"{path}: operations document needs at least 3 headings")
    return errors


def check_todos(path: Path, text: str) -> list[str]:
    match = TODO_RE.search(strip_code(text))
    if match is None:
        return []
    line = text[: match.start()].count("\n") + 1
    return [f"{path}:{line}: release blocker marker {match.group(0)!r} (TODO must be 0)"]


def check_links(path: Path, text: str) -> list[str]:
    errors: list[str] = []
    for target in local_links(text):
        resolved = resolve_link(path, target)
        if not resolved.exists():
            errors.append(f"{path}: broken link {target!r} -> {resolved}")
    return errors


def check_root(
    root: Path,
    evidence_root: Path | None = None,
    min_evidence_links: int = 2,
    all_links: bool = False,
    include_evidence: bool = False,
) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []
    if not root.is_dir():
        return {
            "tool": "check_final_docs",
            "ok": False,
            "root": str(root),
            "errors": [f"root is not a directory: {root}"],
            "warnings": [],
            "roles": {},
        }

    files = markdown_files(root)
    role_map: dict[str, list[Path]] = {"adr": [], "final": [], "ops": []}
    texts: dict[Path, str] = {}
    for path in files:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            errors.append(f"{path}: cannot read: {exc}")
            continue
        texts[path] = text
        # Historical evidence reports often end in -final.md; they are not the
        # system-level final document unless --include-evidence is explicit.
        if not include_evidence and "evidence" in [part.lower() for part in path.relative_to(root).parts[:-1]]:
            continue
        role = role_of(path, text)
        if role:
            role_map[role].append(path)

    for role in ("adr", "final", "ops"):
        if not role_map[role]:
            errors.append(f"{root}: missing a required {role} document")

    role_docs = {path for paths in role_map.values() for path in paths}
    for path in sorted(role_docs):
        text = texts[path]
        role = role_of(path, text)
        if role is None:
            continue
        errors.extend(check_role_content(role, path, text, min_evidence_links))
        errors.extend(check_todos(path, text))
        errors.extend(check_links(path, text))

    if all_links:
        for path in files:
            if path in role_docs:
                continue
            errors.extend(check_links(path, texts[path]))

    if evidence_root is not None:
        if not evidence_root.is_dir():
            warnings.append(f"evidence root does not exist: {evidence_root}")
        else:
            referenced = 0
            for path in role_docs:
                for target in local_links(texts[path]):
                    if "evidence" in target.lower() and resolve_link(path, target).exists():
                        referenced += 1
            if referenced == 0:
                errors.append(f"{evidence_root}: no role document links to an evidence file")

    result = {
        "tool": "check_final_docs",
        "ok": not errors,
        "root": str(root),
        "documents": len(files),
        "roles": {
            role: sorted(str(path) for path in paths) for role, paths in role_map.items()
        },
        "errors": errors,
        "warnings": warnings,
    }
    return result


def write_self_test_tree(root: Path) -> None:
    evidence = root / "evidence" / "2026-12-02-self-test"
    evidence.mkdir(parents=True)
    (evidence / "REPORT.md").write_text("# Evidence\n\nPASS\n", encoding="utf-8")
    (evidence / "metrics.json").write_text('{"ok": true}\n', encoding="utf-8")

    adr = root / "adr"
    adr.mkdir()
    (adr / "0001-self-test.md").write_text(
        """<!-- doc-role: adr -->
# ADR 0001: self test

## Status

Accepted.

## Context

A release needs a recorded decision.

## Decision

Keep the checker strict.

## Consequences

A broken document fails the gate.

## Evidence

- [report](../evidence/2026-12-02-self-test/REPORT.md)
""",
        encoding="utf-8",
    )

    (root / "final-report.md").write_text(
        """# Final report

## 1. Summary

The experiment completed.

## 2. Decision

Ship the checker.

## 3. Evidence

- [report](evidence/2026-12-02-self-test/REPORT.md)
- [metrics](evidence/2026-12-02-self-test/metrics.json)

## 4. Limitations

Only one self-test fixture was used.

## 5. Next steps

Run it against the real experiment.
""",
        encoding="utf-8",
    )

    (root / "ops-runbook.md").write_text(
        """# Operations runbook

## Start

Start the service.

## Stop

Stop the service.

## Health

Check the health endpoint.

## Rollback

Restore the previous version.
""",
        encoding="utf-8",
    )


def self_test() -> int:
    failures: list[dict[str, Any]] = []
    checks = 0
    with tempfile.TemporaryDirectory(prefix="check-final-docs-self-test-") as tmp:
        base = Path(tmp) / "docs"
        base.mkdir()
        write_self_test_tree(base)

        result = check_root(base, evidence_root=base / "evidence")
        checks += 1
        if not result["ok"]:
            failures.append({"case": "valid-tree", "errors": result["errors"]})

        final = base / "final-report.md"
        original = final.read_text(encoding="utf-8")

        final.write_text(original + "\nTODO: fill this in later.\n", encoding="utf-8")
        result = check_root(base, evidence_root=base / "evidence")
        checks += 1
        if result["ok"]:
            failures.append({"case": "todo", "errors": ["expected failure, got pass"]})
        final.write_text(original, encoding="utf-8")

        broken = original.replace(
            "evidence/2026-12-02-self-test/metrics.json",
            "evidence/2026-12-02-self-test/missing.json",
        )
        final.write_text(broken, encoding="utf-8")
        result = check_root(base, evidence_root=base / "evidence")
        checks += 1
        if result["ok"]:
            failures.append({"case": "broken-link", "errors": ["expected failure, got pass"]})
        final.write_text(original, encoding="utf-8")

        ops = base / "ops-runbook.md"
        ops_original = ops.read_text(encoding="utf-8")
        ops.unlink()
        result = check_root(base, evidence_root=base / "evidence")
        checks += 1
        if result["ok"]:
            failures.append({"case": "missing-ops", "errors": ["expected failure, got pass"]})
        ops.write_text(ops_original, encoding="utf-8")

        adr = base / "adr" / "0001-self-test.md"
        adr_original = adr.read_text(encoding="utf-8")
        adr.write_text(adr_original.replace("## Decision", "## Choice"), encoding="utf-8")
        result = check_root(base, evidence_root=base / "evidence")
        checks += 1
        if result["ok"]:
            failures.append({"case": "adr-section", "errors": ["expected failure, got pass"]})

    passed = not failures
    print(
        json.dumps(
            {
                "tool": "check_final_docs",
                "self_test": True,
                "ok": passed,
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
        description="Check ADR, final report, and operations documents for release readiness.",
        epilog="A document declares its role with <!-- doc-role: adr|final|ops --> or a filename keyword.",
    )
    parser.add_argument("--root", default="docs", help="documentation root (default: docs)")
    parser.add_argument(
        "--evidence-root",
        default=None,
        help="evidence directory to require links into (default: <root>/evidence when it exists)",
    )
    parser.add_argument(
        "--min-evidence-links",
        type=int,
        default=2,
        help="minimum evidence links required in the final report (default: 2)",
    )
    parser.add_argument(
        "--all-links",
        action="store_true",
        help="also check local links in every Markdown file, not only role documents",
    )
    parser.add_argument(
        "--include-evidence",
        action="store_true",
        help="let files under an evidence/ directory claim a role (default: excluded)",
    )
    parser.add_argument("--json", action="store_true", help="print the full result document")
    parser.add_argument("--self-test", action="store_true", help="run synthetic positive/negative cases")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()

    root = Path(args.root)
    if not root.is_absolute():
        root = (Path.cwd() / root).resolve()
    evidence_root = Path(args.evidence_root) if args.evidence_root else None
    if evidence_root is None and (root / "evidence").is_dir():
        evidence_root = root / "evidence"

    result = check_root(
        root,
        evidence_root=evidence_root,
        min_evidence_links=args.min_evidence_links,
        all_links=args.all_links,
        include_evidence=args.include_evidence,
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
    else:
        for role, paths in result["roles"].items():
            print(f"{role}: {len(paths)} document(s)")
            for path in paths:
                print(f"  - {path}")
        for warning in result["warnings"]:
            print(f"WARN {warning}")
        for error in result["errors"]:
            print(f"FAIL {error}")
        print(f"{root}: {'PASS' if result['ok'] else 'FAIL'} ({result['documents']} markdown file(s))")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
