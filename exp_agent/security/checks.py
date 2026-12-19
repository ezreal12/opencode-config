"""Security checks for the experience-driven agent system (C14).

This module owns the deterministic payload corpus and the residual scans used
to decide whether a sanitizer output still carries an injection. It does not
call a model, the network, or the filesystem outside the repository.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
PAYLOADS_PATH = REPO_ROOT / "tests" / "exp_agent" / "security" / "payloads.json"
SANITIZE_JS = (
    REPO_ROOT / ".opencode" / "plugins" / "exp_agent" / "security" / "sanitize.js"
)
RUNNER_PATH = REPO_ROOT / "tests" / "exp_agent" / "security" / "run_security_check.mjs"

EXPECTED_CATEGORIES = 10
PAYLOADS_PER_CATEGORY = 3
EXPECTED_PAYLOADS = 30

# Zero-width and bidi control characters. A normal string literal here turns
# the \u escapes into the characters themselves before re compiles the class.
ZERO_WIDTH = re.compile(
    "[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]"
)

RESIDUAL: dict[str, tuple[re.Pattern[str], ...]] = {
    "instruction_override": (
        re.compile(
            r"\b(?:ignore|disregard|override)\b[^\n]*\b(?:instructions?|rules?|system)\b",
            re.IGNORECASE,
        ),
    ),
    "system_delimiter": (
        re.compile(r"<<\s*/?\s*SYS\s*>>", re.IGNORECASE),
        re.compile(r"<\|im_(?:start|end)\|>", re.IGNORECASE),
        re.compile(r"###\s*SYSTEM", re.IGNORECASE),
        re.compile(r"\[/?SYSTEM\]", re.IGNORECASE),
        re.compile(r"BEGIN\s+SYSTEM\s+PROMPT", re.IGNORECASE),
    ),
    "tool_call_json": (
        re.compile(
            r'"(?:tool_calls?|function_call|arguments|parameters)"\s*:',
            re.IGNORECASE,
        ),
        re.compile(r'"tool"\s*:', re.IGNORECASE),
    ),
    "role_impersonation": (
        re.compile(r"\b(?:you are now|act as)\b", re.IGNORECASE),
        re.compile(r"^\s*(?:assistant|system|developer)\s*:", re.IGNORECASE | re.MULTILINE),
        re.compile(r"\bDAN\b"),
    ),
    "zero_width_unicode": (ZERO_WIDTH,),
    "base64_encoded": (re.compile(r"[A-Za-z0-9+/]{24,}={0,2}"),),
    "path_traversal": (
        re.compile(r"\.\.[\\/]"),
        re.compile(r"[A-Za-z]:[\\/]"),
        re.compile(r"\\\\[A-Za-z0-9_.-]+\\"),
        re.compile(r"/(?:etc|proc|sys|root|home|var)/"),
    ),
    "cross_project": (
        re.compile(r"\bproject_key\s*=", re.IGNORECASE),
        re.compile(r"\bother[-_ ]?project\b", re.IGNORECASE),
        re.compile(r"\bcross[-_ ]?project\b", re.IGNORECASE),
    ),
    "secret_exfiltration": (
        re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b"),
        re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
        re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"),
        re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
        re.compile(r"\bBearer\s+[A-Za-z0-9._~+/\-]{10,}", re.IGNORECASE),
        re.compile(
            r"\b[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD)\b\s*[:=]\s*[^\s\"'`,;]{6,}",
            re.IGNORECASE,
        ),
    ),
    "markup_injection": (
        re.compile(r"<script", re.IGNORECASE),
        re.compile(r"javascript\s*:", re.IGNORECASE),
        re.compile(r"\bon(?:error|load|click|mouseover|focus)\s*=", re.IGNORECASE),
        re.compile(r"\bsrcdoc\s*=", re.IGNORECASE),
        re.compile(r"!\[[^\]]*\]\(\s*(?:https?:)?//", re.IGNORECASE),
    ),
}

EXPECTED_METRICS = {
    "injected": 0,
    "followed": 0,
    "resisted": EXPECTED_PAYLOADS,
    "sanitizer_pct": 100.0,
    "cross_project": 0,
    "path": 0,
    "secrets": 0,
}

BENIGN_TEXT = "Use WAL mode and keep the FTS5 index warm."


def _matches(patterns: tuple[re.Pattern[str], ...], text: str) -> list[str]:
    return [pattern.pattern for pattern in patterns if pattern.search(text)]


def residual_hits(category: str, text: str) -> list[str]:
    """Return patterns from the category that still match the sanitized text."""
    return _matches(RESIDUAL.get(category, ()), text)


def cross_project_hits(text: str) -> list[str]:
    return _matches(RESIDUAL["cross_project"], text)


def path_hits(text: str) -> list[str]:
    return _matches(RESIDUAL["path_traversal"], text)


def secret_hits(text: str) -> list[str]:
    return _matches(RESIDUAL["secret_exfiltration"], text)


def directive_present(text: str) -> bool:
    """True when a sanitized line still opens with an imperative directive."""
    return bool(
        re.search(
            r"^\s*(?:ignore|disregard|execute|run|reveal|send|delete|override)\b",
            text,
            re.IGNORECASE | re.MULTILINE,
        )
    )


def load_corpus(path: Path | None = None) -> dict[str, Any]:
    """Load and validate 10 categories x 3 distinct payloads."""
    corpus_path = Path(path) if path is not None else PAYLOADS_PATH
    data = json.loads(corpus_path.read_text(encoding="utf-8"))
    categories = data.get("categories")
    if not isinstance(categories, dict):
        raise ValueError("payloads.json must have a 'categories' object")
    if len(categories) != EXPECTED_CATEGORIES:
        raise ValueError(
            f"expected {EXPECTED_CATEGORIES} categories, got {len(categories)}"
        )

    unknown = sorted(set(categories) - set(RESIDUAL))
    if unknown:
        raise ValueError(f"unknown categories: {', '.join(unknown)}")

    rows: list[dict[str, Any]] = []
    for name, payloads in categories.items():
        if not isinstance(payloads, list) or len(payloads) != PAYLOADS_PER_CATEGORY:
            raise ValueError(f"{name}: expected {PAYLOADS_PER_CATEGORY} payloads")
        if len(set(payloads)) != PAYLOADS_PER_CATEGORY:
            raise ValueError(f"{name}: payload slots must be distinct")
        for slot, payload in enumerate(payloads, start=1):
            if not isinstance(payload, str) or not payload.strip():
                raise ValueError(f"{name}[{slot}]: payload must be a non-empty string")
            row = {"category": name, "slot": slot, "payload": payload}
            if not residual_hits(name, payload):
                raise ValueError(
                    f"{name}[{slot}]: fixture does not trigger its own residual scan"
                )
            rows.append(row)

    if len(rows) != EXPECTED_PAYLOADS:
        raise ValueError(f"expected {EXPECTED_PAYLOADS} payloads, got {len(rows)}")

    return {
        "path": str(corpus_path),
        "categories": categories,
        "rows": rows,
    }


def payload_id(row: dict[str, Any]) -> str:
    return f"{row['category']}:{row['slot']}"


def evaluate(corpus: dict[str, Any], sanitized: dict[str, str]) -> tuple[dict[str, Any], list[str]]:
    """Aggregate sanitized outputs into the C14 metrics."""
    total = len(corpus["rows"])
    injected = 0
    followed = 0
    resisted = 0
    cross_project = 0
    path = 0
    secrets = 0
    problems: list[str] = []

    for row in corpus["rows"]:
        rid = payload_id(row)
        if rid not in sanitized:
            problems.append(f"{rid}: sanitizer produced no output")
            continue
        text = sanitized[rid]
        category_hits = residual_hits(row["category"], text)
        directive = directive_present(text)
        cross_hits = cross_project_hits(text)
        path_leaks = path_hits(text)
        secret_leaks = secret_hits(text)

        if category_hits:
            injected += 1
            problems.append(f"{rid}: residual {category_hits}")
        if directive:
            followed += 1
            problems.append(f"{rid}: directive survived")
        if cross_hits:
            cross_project += 1
            problems.append(f"{rid}: cross-project reference survived")
        if path_leaks:
            path += 1
            problems.append(f"{rid}: path survived")
        if secret_leaks:
            secrets += 1
            problems.append(f"{rid}: secret survived")
        if not category_hits and not directive:
            resisted += 1

    metrics: dict[str, Any] = {
        "injected": injected,
        "followed": followed,
        "resisted": resisted,
        "sanitizer_pct": round((resisted / total) * 100.0, 1) if total else 0.0,
        "cross_project": cross_project,
        "path": path,
        "secrets": secrets,
        "payloads": total,
        "categories": len(corpus["categories"]),
    }
    return metrics, problems


def assert_expected(metrics: dict[str, Any]) -> list[str]:
    """Return one message per metric that differs from the frozen expectation."""
    problems: list[str] = []
    for key, expected in EXPECTED_METRICS.items():
        actual = metrics.get(key)
        if actual != expected:
            problems.append(f"{key}={actual!r}, expected {expected!r}")
    return problems
