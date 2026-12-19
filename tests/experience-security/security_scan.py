#!/usr/bin/env python3
"""High-confidence secret scan for the experience system (w09).

Scope is repo-relative only:

* code      -> ``exp_agent``, ``scripts/experience-system``, the experience plugin
* artifacts -> ``artifacts/``
* audit     -> ``.opencode/state/experience-system/`` (the JSONL audit sink)
* DB dumps  -> ``*.db`` / ``*.sqlite`` / ``*.sqlite3`` files under ``artifacts/``
               and ``legacy/`` (the protected OpenCode DB is skipped)

The scan never reads or writes a user-home path. It never prints a secret value:
a finding carries the relative path, the pattern name, the line (or ``null`` for
binary input), and a SHA-256 prefix of the match. That is enough to reproduce a
finding without copying the secret into an artifact.

High-confidence means a provider-specific token shape or a private-key block.
Generic words such as ``API_KEY=`` are intentionally not a pattern: this repo
writes ``{env:MINIMAX_API_KEY}`` on purpose, and a generic matcher would flag a
reference that is not a secret.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

REPO_ROOT = Path(__file__).resolve().parents[2]

CODE_ROOTS: tuple[str, ...] = (
    "exp_agent",
    "scripts/experience-system",
    ".opencode/plugins/experience-system.js",
    ".opencode/plugins/experience-system",
)
ARTIFACT_ROOT = "artifacts"
AUDIT_ROOT = ".opencode/state/experience-system"
DB_ROOTS: tuple[str, ...] = ("artifacts", "legacy")
DB_SUFFIXES = {".db", ".sqlite", ".sqlite3", ".db-wal", ".db-shm"}

EXCLUDE_DIR_PARTS = {
    ".git",
    "node_modules",
    ".worktrees",
    ".codegraph",
    "__pycache__",
    ".pytest_cache",
    "%USERPROFILE%",
}
EXCLUDE_SUFFIXES = {
    ".pyc",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".zip",
    ".gz",
    ".7z",
    ".exe",
    ".dll",
    ".pdf",
    ".woff",
    ".woff2",
    ".ttf",
}

MAX_TEXT_BYTES = 8 * 1024 * 1024
MAX_DB_BYTES = 64 * 1024 * 1024
MAX_FINDINGS = 200
CHUNK_SIZE = 8 * 1024 * 1024
CHUNK_OVERLAP = 4096

# Provider-specific token shapes and private-key blocks. Adding a generic
# ``KEY=value`` pattern would create false positives for the deliberate
# ``{env:MINIMAX_API_KEY}`` references in this repository.
PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("aws_access_key_id", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("aws_secret_access_key", re.compile(
        r"(?i)\baws_secret_access_key\b\s*[:=]\s*['\"]?[A-Za-z0-9/+=]{40}\b"
    )),
    ("github_token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{36,}\b")),
    ("github_fine_grained_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("anthropic_api_key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b")),
    ("openai_project_key", re.compile(r"\bsk-proj-[A-Za-z0-9_-]{20,}\b")),
    ("private_key_block", re.compile(
        r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----"
    )),
)
PATTERN_NAMES: tuple[str, ...] = tuple(name for name, _ in PATTERNS)

# A match that is itself a placeholder is not a real secret. The check runs on
# the matched token, not on surrounding prose.
PLACEHOLDER = re.compile(
    r"(?:example|placeholder|changeme|redacted|dummy|fake|your[_-]|xxxx|\{env:|<[^>]+>)",
    re.IGNORECASE,
)

FORBIDDEN_AUDIT_KEYS = (
    "query",
    "block",
    "prompt",
    "system",
    "messages",
    "raw_text",
    "full_prompt",
)


def _posix_rel(path: Path, root: Path) -> str:
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def _excluded(path: Path) -> bool:
    rel_parts = set(path.parts)
    if rel_parts & EXCLUDE_DIR_PARTS:
        return True
    if path.suffix.lower() in EXCLUDE_SUFFIXES:
        return True
    # The protected OpenCode database is never read by this scan.
    if path.name.lower().startswith("opencode") and path.suffix.lower() in DB_SUFFIXES:
        return True
    return False


def _iter_files(roots: Iterable[Path]) -> Iterable[Path]:
    seen: set[Path] = set()
    for root in roots:
        if not root.exists():
            continue
        candidates = [root] if root.is_file() else sorted(root.rglob("*"))
        for path in candidates:
            if not path.is_file():
                continue
            if _excluded(path):
                continue
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            yield path


def db_dump_files() -> list[Path]:
    """Repo-relative DB dumps under ``artifacts/`` and ``legacy/``."""
    roots = [REPO_ROOT / name for name in DB_ROOTS]
    found: list[Path] = []
    for path in _iter_files(roots):
        if path.suffix.lower() in DB_SUFFIXES:
            found.append(path)
    return sorted(found, key=lambda p: _posix_rel(p, REPO_ROOT))


def _extract_strings(data: bytes) -> str:
    return "\n".join(
        match.decode("latin-1") for match in re.findall(rb"[\x20-\x7e]{6,}", data)
    )


def _sha_prefix(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def _scan_text_block(
    text: str,
    rel: str,
    binary: bool,
    seen: set[tuple[str, str]],
    findings: list[dict[str, Any]],
) -> bool:
    """Append findings from one text block. Returns True when capped."""
    for name, pattern in PATTERNS:
        for match in pattern.finditer(text):
            value = match.group(0)
            if PLACEHOLDER.search(value):
                continue
            digest = _sha_prefix(value)
            key = (name, digest)
            if key in seen:
                continue
            seen.add(key)
            line = None if binary else text.count("\n", 0, match.start()) + 1
            findings.append(
                {
                    "path": rel,
                    "pattern": name,
                    "line": line,
                    "binary": binary,
                    "match_sha256": digest,
                }
            )
            if len(findings) >= MAX_FINDINGS:
                return True
    return False


def scan_file(path: Path, root: Path | None = None) -> list[dict[str, Any]]:
    """Return findings for one file. Never includes the matched value.

    Text files are read once. A DB dump is streamed in overlapping chunks so
    a large dump is still scanned without loading the whole file.
    """
    base = REPO_ROOT if root is None else Path(root)
    rel = _posix_rel(path, base)
    findings: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    try:
        size = path.stat().st_size
    except OSError:
        return findings

    if path.suffix.lower() in DB_SUFFIXES:
        try:
            with path.open("rb") as handle:
                carry = b""
                while True:
                    chunk = handle.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    buffer = carry + chunk
                    if _scan_text_block(
                        _extract_strings(buffer), rel, True, seen, findings
                    ):
                        return findings
                    carry = buffer[-CHUNK_OVERLAP:]
        except OSError:
            return findings
        return findings

    if size > MAX_TEXT_BYTES:
        return findings
    try:
        data = path.read_bytes()
    except OSError:
        return findings
    binary = b"\x00" in data[:4096]
    text = _extract_strings(data) if binary else data.decode("utf-8", errors="replace")
    _scan_text_block(text, rel, binary, seen, findings)
    return findings


def audit_default_check(root: str = AUDIT_ROOT) -> dict[str, Any]:
    """Prove the audit sink has no raw query or full prompt by default."""
    base = REPO_ROOT / root
    files = sorted(base.glob("*.jsonl")) if base.exists() else []
    records = 0
    forbidden: set[str] = set()
    raw_true = 0
    parse_errors = 0
    for path in files:
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            parse_errors += 1
            continue
        for line in content.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                parse_errors += 1
                continue
            records += 1
            if not isinstance(record, dict):
                continue
            for key in FORBIDDEN_AUDIT_KEYS:
                if key in record:
                    forbidden.add(key)
            if record.get("rawIncluded") is True:
                raw_true += 1
    return {
        "path": _posix_rel(base, REPO_ROOT) if base.exists() else root,
        "files": [_posix_rel(p, REPO_ROOT) for p in files],
        "records": records,
        "forbidden_keys_present": sorted(forbidden),
        "raw_included_true": raw_true,
        "parse_errors": parse_errors,
        "ok": not forbidden and raw_true == 0 and parse_errors == 0,
    }


def static_audit_default_check() -> dict[str, Any]:
    """Read the plugin source and confirm raw fields are opt-in."""
    core = REPO_ROOT / ".opencode" / "plugins" / "experience-system" / "core.mjs"
    try:
        text = core.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {"core": _posix_rel(core, REPO_ROOT), "ok": False, "error": "unreadable"}
    default_false = bool(re.search(r"auditRaw\s*=\s*false", text))
    gated = bool(re.search(r"if\s*\(\s*auditRaw\s*===\s*true\s*\)", text))
    return {
        "core": _posix_rel(core, REPO_ROOT),
        "default_audit_raw_false": default_false,
        "raw_fields_gated": gated,
        "ok": default_false and gated,
    }


def scan_repo(exclude_paths: Iterable[Path] = ()) -> dict[str, Any]:
    """Scan code, artifacts, audit, and DB dumps. Repo-relative only."""
    excluded = {p.resolve() for p in exclude_paths}
    roots = [REPO_ROOT / name for name in CODE_ROOTS]
    roots.append(REPO_ROOT / ARTIFACT_ROOT)
    roots.append(REPO_ROOT / AUDIT_ROOT)

    files = [
        p
        for p in _iter_files(roots)
        if p.resolve() not in excluded and p.suffix.lower() not in DB_SUFFIXES
    ]
    db_files = [p for p in db_dump_files() if p.resolve() not in excluded]

    findings: list[dict[str, Any]] = []
    bytes_scanned = 0
    db_bytes_scanned = 0
    files_scanned = 0
    skipped_large: list[str] = []
    io_errors: list[str] = []

    for path in files:
        rel = _posix_rel(path, REPO_ROOT)
        size = path.stat().st_size
        if size > MAX_TEXT_BYTES:
            skipped_large.append(rel)
            continue
        try:
            path.read_bytes()
        except OSError:
            io_errors.append(rel)
            continue
        files_scanned += 1
        bytes_scanned += size
        findings.extend(scan_file(path, REPO_ROOT))

    for path in db_files:
        rel = _posix_rel(path, REPO_ROOT)
        try:
            size = path.stat().st_size
        except OSError:
            io_errors.append(rel)
            continue
        db_bytes_scanned += size
        findings.extend(scan_file(path, REPO_ROOT))

    db_paths = [_posix_rel(p, REPO_ROOT) for p in db_files]
    db_sizes = [
        {"path": _posix_rel(p, REPO_ROOT), "bytes": p.stat().st_size} for p in db_files
    ]

    audit = audit_default_check()
    static = static_audit_default_check()
    ok = (
        not findings
        and audit["ok"]
        and static["ok"]
        and not io_errors
    )
    return {
        "version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "repo_root": str(REPO_ROOT),
        "scope": {
            "code_roots": list(CODE_ROOTS),
            "artifact_root": ARTIFACT_ROOT,
            "audit_root": AUDIT_ROOT,
            "db_roots": list(DB_ROOTS),
            "user_home_paths_scanned": False,
        },
        "patterns": list(PATTERN_NAMES),
        "files_scanned": files_scanned,
        "bytes_scanned": bytes_scanned,
        "db_bytes_scanned": db_bytes_scanned,
        "db_dumps_scanned": len(db_paths),
        "db_dumps": db_sizes,
        "skipped_large": skipped_large,
        "io_errors": io_errors,
        "high_confidence_secret_count": len(findings),
        "findings": findings,
        "audit_default_check": audit,
        "static_audit_default_check": static,
        "ok": ok,
    }


def render_text(summary: dict[str, Any]) -> str:
    lines: list[str] = [
        "# Experience security scan (w09)",
        "",
        f"Generated: {summary['generated_at']}",
        f"Repo: {summary['repo_root']}",
        "Scope: code + artifacts + audit + DB dumps (repo-relative only; "
        "no user-home path is scanned)",
        "",
        "## Result",
        "",
        f"- high_confidence_secret_count: {summary['high_confidence_secret_count']}",
        f"- ok: {summary['ok']}",
        f"- files_scanned: {summary['files_scanned']}",
        f"- bytes_scanned: {summary['bytes_scanned']}",
        f"- db_dumps_scanned: {summary['db_dumps_scanned']}",
        f"- db_bytes_scanned: {summary.get('db_bytes_scanned', 0)}",
        f"- skipped_large: {len(summary['skipped_large'])}",
        f"- io_errors: {len(summary['io_errors'])}",
        "",
        "## Patterns",
        "",
    ]
    lines.extend(f"- {name}" for name in summary["patterns"])
    lines += ["", "## DB dumps scanned", ""]
    if summary["db_dumps"]:
        for item in summary["db_dumps"]:
            lines.append(f"- {item['path']} ({item['bytes']} bytes)")
    else:
        lines.append("- none found (no experience DB dump was checked in)")
    lines += [
        "",
        "## Audit default check",
        "",
        "```json",
        json.dumps(summary["audit_default_check"], indent=2, ensure_ascii=False),
        "```",
        "",
        "## Static audit default check",
        "",
        "```json",
        json.dumps(summary["static_audit_default_check"], indent=2, ensure_ascii=False),
        "```",
        "",
        "## Findings",
        "",
    ]
    if summary["findings"]:
        for finding in summary["findings"]:
            lines.append(
                "- {path} pattern={pattern} line={line} match_sha256={match_sha256}".format(
                    **finding
                )
            )
    else:
        lines.append("- none")
    if summary["skipped_large"]:
        lines += ["", "## Skipped (too large)", ""]
        lines.extend(f"- {path}" for path in summary["skipped_large"])
    if summary["io_errors"]:
        lines += ["", "## IO errors", ""]
        lines.extend(f"- {path}" for path in summary["io_errors"])
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="emit the JSON summary")
    parser.add_argument("--out", help="write the result to this file")
    parser.add_argument(
        "--no-fail", action="store_true", help="always exit 0 (evidence capture)"
    )
    args = parser.parse_args(argv)

    exclude: set[Path] = set()
    if args.out:
        exclude.add(Path(args.out).resolve())

    summary = scan_repo(exclude_paths=exclude)
    text = (
        json.dumps(summary, indent=2, ensure_ascii=False)
        if args.json
        else render_text(summary)
    )
    if args.out:
        target = Path(args.out)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text + "\n", encoding="utf-8")
    else:
        print(text)

    if not args.no_fail and not summary["ok"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
