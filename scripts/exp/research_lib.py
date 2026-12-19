#!/usr/bin/env python3
"""Shared parsing and validation helpers for docs/research research reports.

The helpers are intentionally tolerant: research reports in this repository use
two layouts (numbered candidate subsections and candidate/spec tables).  Every
checker imports these helpers so all five harnesses agree on what a candidate,
a source URL, an access date, a license, and a recommendation are.
"""
from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

DATE_RE = re.compile(r"\b(20\d{2}-\d{2}-\d{2})\b")
URL_RE = re.compile(r"https?://[^\s<>)\]\"'`]+")
SECTION_RE = re.compile(r"^##\s+(\d+)\.?\s*(.*)$")
SUBSECTION_RE = re.compile(r"^###\s+(.*)$")
TABLE_SEP_RE = re.compile(r"^\s*\|?[\s:|\-]+\|?\s*$")

REQUIRED_SECTIONS = {
    1: ("후보", ("후보", "candidate")),
    2: ("스펙", ("스펙", "spec")),
    3: ("CPU 지연", ("cpu", "지연", "latency")),
    4: ("메모리", ("메모리", "memory")),
    5: ("언어 근거", ("언어", "language")),
    6: ("실패 모드", ("실패", "failure")),
    7: ("반대 증거", ("반대", "counter")),
    8: ("재현 명령", ("재현", "repro")),
    9: ("미검증", ("미검증", "unverified")),
    10: ("권장", ("권장", "recommend")),
}

LICENSE_PATTERNS = (
    ("apache-2.0", re.compile(r"apache(?:\s*license)?[\s\-]*2\.0", re.I)),
    ("mit", re.compile(r"\bMIT\b", re.I)),
    ("bsd-3", re.compile(r"BSD[\s\-]*3", re.I)),
    ("bsd-2", re.compile(r"BSD[\s\-]*2", re.I)),
    ("cc-by-nc-4.0", re.compile(r"CC[\s\-]*BY[\s\-]*NC[\s\-]*4\.0|cc-by-nc-4\.0", re.I)),
    ("cc-by-4.0", re.compile(r"CC[\s\-]*BY[\s\-]*4\.0", re.I)),
    ("llama-3.1", re.compile(r"Llama[\s\-]*3\.1", re.I)),
    ("llama-3.2", re.compile(r"Llama[\s\-]*3\.2", re.I)),
    ("llama-3", re.compile(r"Llama[\s\-]*3(?!\.)", re.I)),
    ("proprietary", re.compile(r"비공개|proprietary|관리형\s*API", re.I)),
    ("noncommercial", re.compile(r"비상업|non-?commercial", re.I)),
    ("unlicensed", re.compile(r"라이선스\s*(?:필드\s*)?(?:없음|미기재)|license\s*(?:field\s*)?(?:missing|none)", re.I)),
)

LICENSE_WORD_RE = re.compile(
    r"라이선스|license|Apache|MIT|BSD|CC[\s\-]*BY|Llama|비상업|비공개|proprietary|"
    r"관리형\s*API|공개\s*가중치|미기재",
    re.I,
)


def ensure_utf8_stdout() -> None:
    """Avoid UnicodeEncodeError on legacy Windows consoles."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def read_text(path: Path) -> str:
    return Path(path).read_text(encoding="utf-8", errors="replace")


def split_sections(text: str) -> dict[int, dict]:
    """Return {number: {'title', 'lines', 'body'}} for numbered level-2 sections."""
    sections: dict[int, dict] = {}
    current: int | None = None
    for line in text.splitlines():
        match = SECTION_RE.match(line)
        if match:
            current = int(match.group(1))
            sections[current] = {"title": match.group(2).strip(), "lines": []}
            continue
        if re.match(r"^##\s+", line):
            current = None
            continue
        if current is not None:
            sections[current]["lines"].append(line)
    for section in sections.values():
        section["body"] = "\n".join(section["lines"]).strip()
    return sections


def section_text(text: str, number: int) -> str:
    return split_sections(text).get(number, {}).get("body", "")


def section_title(text: str, number: int) -> str:
    return split_sections(text).get(number, {}).get("title", "")


def clean_inline(value: str) -> str:
    value = value.strip()
    value = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", value)
    value = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", value)
    value = value.replace("**", "").replace("__", "").replace("`", "")
    value = value.strip(" \t|")
    return value.strip()


def split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def is_separator_row(line: str) -> bool:
    return bool(TABLE_SEP_RE.match(line)) and "-" in line


def parse_tables(text: str) -> list[tuple[list[str], list[tuple[list[str], str]]]]:
    """Return [(header_cells, [(row_cells, raw_line), ...]), ...]."""
    tables: list[tuple[list[str], list[tuple[list[str], str]]]] = []
    lines = text.splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        if line.strip().startswith("|") and index + 1 < len(lines) and is_separator_row(lines[index + 1]):
            header = split_table_row(line)
            rows: list[tuple[list[str], str]] = []
            index += 2
            while index < len(lines) and lines[index].strip().startswith("|"):
                if not is_separator_row(lines[index]):
                    rows.append((split_table_row(lines[index]), lines[index]))
                index += 1
            tables.append((header, rows))
            continue
        index += 1
    return tables


def header_index(header: list[str], keywords: tuple[str, ...], default: int | None = None) -> int | None:
    lowered = [cell.lower() for cell in header]
    for idx, cell in enumerate(lowered):
        if any(keyword.lower() in cell for keyword in keywords):
            return idx
    return default


def table_with_header(text: str, keywords: tuple[str, ...]):
    for header, rows in parse_tables(text):
        if header_index(header, keywords) is not None:
            return header, rows
    return None, []


def normalize_name(value: str) -> str:
    value = clean_inline(value).lower()
    value = re.sub(r"\([^)]*\)", " ", value)
    value = re.sub(r"[^0-9a-z가-힣_./+\- ]+", " ", value)
    return re.sub(r"\s+", " ", value).strip()


def names_match(left: str, right: str) -> bool:
    a, b = normalize_name(left), normalize_name(right)
    if not a or not b:
        return False
    return a == b or a in b or b in a


def extract_refs(text: str) -> list[str]:
    refs = re.findall(r"\b([SC]\d{1,3})\b", text)
    return sorted(set(refs), key=lambda ref: (ref[0], int(ref[1:])))


def extract_date(line: str) -> str | None:
    match = DATE_RE.search(line)
    return match.group(1) if match else None


def clean_url(url: str) -> str:
    url = url.strip()
    url = url.strip("<>")
    url = url.rstrip(".,;:!?")
    return url


SECONDARY_HOSTS = (
    "medium.com", "dev.to", "reddit.com", "news.ycombinator.com",
    "x.com", "twitter.com", "youtube.com", "linkedin.com",
    "velog.io", "tistory.com", "brunch.co.kr", "blog.naver.com",
)


def is_primary_source(url: str) -> bool:
    host = urlparse(url).netloc.lower().split(":")[0]
    return not any(host == blocked or host.endswith("." + blocked) for blocked in SECONDARY_HOSTS)


def extract_urls(text: str) -> list[dict]:
    """Return [{'url', 'date', 'line'}] in first-seen order (unique by URL)."""
    seen: set[str] = set()
    found: list[dict] = []
    for line in text.splitlines():
        for raw in URL_RE.findall(line):
            url = clean_url(raw)
            if not url or url in seen:
                continue
            seen.add(url)
            found.append({"url": url, "date": extract_date(line), "line": line.strip()})
    return found


def build_source_map(text: str) -> dict[str, list[dict]]:
    """Map source IDs (S1, S2, ...) to URLs declared in source tables/lists."""
    source_map: dict[str, list[dict]] = {}
    for line in text.splitlines():
        urls = extract_urls(line)
        if not urls:
            continue
        match = (
            re.match(r"^\|\s*([A-Z]\d{1,3})\s*\|", line)
            or re.search(r"\[([A-Z]\d{1,3})\]", line)
            or re.match(r"^\s*[-*]\s*([A-Z]\d{1,3})\b", line)
        )
        if not match:
            continue
        source_id = match.group(1)
        for url in urls:
            source_map.setdefault(source_id, [])
            if not any(existing["url"] == url["url"] for existing in source_map[source_id]):
                source_map[source_id].append(url)
    return source_map


GENERIC_SUBSECTION_WORDS = (
    "출처", "목록", "정의", "비교", "약점", "요약", "표", "스펙",
    "방법", "범위", "목적", "질문", "축", "매트릭스", "후보군", "개요", "현황",
)


def is_generic_candidate_name(name: str) -> bool:
    return any(word in name for word in GENERIC_SUBSECTION_WORDS)


def parse_candidates(text: str) -> list[dict]:
    """Parse candidates from section 1 (subsections first, then tables)."""
    sec1 = section_text(text, 1)
    candidates: list[dict] = []
    current: dict | None = None
    for line in sec1.splitlines():
        match = re.match(r"^###\s+1\.(\d+)\.?\s*(.+?)\s*$", line)
        if match:
            name = clean_inline(match.group(2))
            if not name:
                continue
            current = {
                "id": f"1.{match.group(1)}",
                "num": match.group(1),
                "name": name,
                "body_lines": [],
                "row": "",
                "row_cells": [],
                "spec_row": "",
                "spec_cells": [],
                "spec_header": [],
                "source_refs": [],
            }
            candidates.append(current)
            continue
        if current is not None and SUBSECTION_RE.match(line):
            current = None
            continue
        if current is not None:
            current["body_lines"].append(line)

    if candidates:
        for candidate in candidates:
            candidate["body"] = "\n".join(candidate["body_lines"]).strip()
        filtered = [candidate for candidate in candidates if not is_generic_candidate_name(candidate["name"])]
        if filtered:
            _attach_table_context(text, filtered)
            return filtered
        # All numbered subsections were organizational (e.g. "1.1 출처 목록").
        # Fall through to the candidate table below.
        candidates = []

    header, rows = table_with_header(sec1, ("후보", "모델", "model", "candidate", "name"))
    if not header:
        for candidate in candidates:
            _attach_table_context(text, candidates)
        return candidates
    name_idx = header_index(header, ("후보", "모델", "model", "candidate", "name"), default=1)
    id_idx = header_index(header, ("id", "#", "번호"), default=0)
    for cells, raw in rows:
        if name_idx is None or len(cells) <= name_idx:
            continue
        name = clean_inline(cells[name_idx])
        if not name or normalize_name(name) in {"후보", "모델", "model", "candidate", "name"}:
            continue
        candidate_id = clean_inline(cells[id_idx]) if id_idx is not None and len(cells) > id_idx else name
        candidates.append(
            {
                "id": candidate_id or name,
                "num": candidate_id,
                "name": name,
                "body": "",
                "body_lines": [],
                "row": raw.strip(),
                "row_cells": cells,
                "spec_row": "",
                "spec_cells": [],
                "spec_header": [],
                "source_refs": extract_refs(raw),
            }
        )
    _attach_table_context(text, candidates)
    return candidates


def _find_matching_row(rows, candidate: dict):
    identifiers = {candidate.get("id"), candidate.get("num"), candidate.get("name")}
    identifiers = {str(value).strip() for value in identifiers if value}
    for cells, raw in rows:
        if not cells:
            continue
        first = clean_inline(cells[0])
        if first in identifiers:
            return cells, raw
        for cell in cells[:2]:
            if names_match(cell, candidate.get("name", "")):
                return cells, raw
    return None


def _attach_table_context(text: str, candidates: list[dict]) -> None:
    sec1 = section_text(text, 1)
    sec2 = section_text(text, 2)
    header1, rows1 = table_with_header(sec1, ("후보", "모델", "model", "candidate", "name"))
    spec_tables = []
    for header, rows in parse_tables(sec2):
        if header_index(header, ("차원", "dimension", "최대", "tokens", "라이선스", "license")) is not None:
            spec_tables.append((header, rows))

    for candidate in candidates:
        if not candidate.get("row") and rows1:
            found = _find_matching_row(rows1, candidate)
            if found:
                candidate["row_cells"], candidate["row"] = found
        for header, rows in spec_tables:
            found = _find_matching_row(rows, candidate)
            if found:
                candidate["spec_header"] = header
                candidate["spec_cells"], candidate["spec_row"] = found
                break
        source_refs = {
            ref
            for ref in extract_refs(candidate.get("row", "")) + extract_refs(candidate.get("spec_row", ""))
            if ref.startswith("S")
        }
        candidate["source_refs"] = sorted(source_refs, key=lambda ref: (ref[0], int(ref[1:])))
        candidate["spec"] = _spec_values(candidate)


def _spec_values(candidate: dict) -> dict:
    header = candidate.get("spec_header") or []
    cells = candidate.get("spec_cells") or []
    result: dict[str, str] = {}
    if not header or not cells:
        return result
    mapping = {
        "dim": ("차원", "dimension", "dim"),
        "tokens": ("최대 입력", "최대 컨텍스트", "토큰", "token", "context"),
        "license": ("라이선스", "license", "접근"),
    }
    for key, keywords in mapping.items():
        idx = header_index(header, keywords)
        if idx is not None and idx < len(cells):
            result[key] = clean_inline(cells[idx])
    return result


def candidate_text(candidate: dict) -> str:
    return "\n".join(
        part
        for part in (
            candidate.get("body", ""),
            candidate.get("row", ""),
            candidate.get("spec_row", ""),
        )
        if part
    )


def candidate_urls(candidate: dict, source_map: dict[str, list[dict]]) -> list[dict]:
    urls: list[dict] = []
    seen: set[str] = set()
    for url in extract_urls(candidate.get("body", "")):
        if url["url"] not in seen:
            seen.add(url["url"])
            urls.append(url)
    for ref in candidate.get("source_refs", []):
        for url in source_map.get(ref, []):
            if url["url"] not in seen:
                seen.add(url["url"])
                urls.append(url)
    return urls


def license_tokens(text: str) -> set[str]:
    tokens: set[str] = set()
    for name, pattern in LICENSE_PATTERNS:
        if pattern.search(text):
            tokens.add(name)
    return tokens


def has_license_statement(text: str) -> bool:
    return bool(LICENSE_WORD_RE.search(text)) or bool(license_tokens(text))


def count_recommendations(sec10: str) -> int:
    markers: set[str] = set()
    for line in sec10.splitlines():
        heading = re.match(r"^###\s+.*?권장\s*(\d+)\s*(?:[—–\-:]|$)", line)
        if heading:
            markers.add(f"h{heading.group(1)}")
            continue
        bold = re.match(r"^\s*\*\*\s*(R\d+|권장\s*\d+|\d+순위)\b", line, re.I)
        if bold:
            markers.add(f"b{normalize_name(bold.group(1))}")
    if markers:
        return len(markers)
    numbered: set[str] = set()
    for line in sec10.splitlines():
        match = re.match(r"^\s*(\d+)[.)]\s+\S", line)
        if match:
            numbered.add(match.group(1))
    return len(numbered)


def parse_recommendation_blocks(sec10: str) -> list[dict]:
    """Return recommendation blocks as {'label', 'text'}."""
    blocks: list[dict] = []
    current: dict | None = None
    for line in sec10.splitlines():
        heading = re.match(r"^###\s+.*?권장\s*\d+\s*(?:[—–\-:]|$)", line)
        if heading:
            if current:
                blocks.append({"label": current["label"], "text": "\n".join(current["lines"])})
            current = {"label": line.strip(), "lines": [line]}
            continue
        if re.match(r"^###\s+", line):
            if current:
                blocks.append({"label": current["label"], "text": "\n".join(current["lines"])})
                current = None
            continue
        if current is not None:
            current["lines"].append(line)
    if current:
        blocks.append({"label": current["label"], "text": "\n".join(current["lines"])})
    if blocks:
        return blocks

    current = None
    for line in sec10.splitlines():
        bold = re.match(r"^\s*\*\*\s*(R\d+|권장\s*\d+|\d+순위)\b", line, re.I)
        if bold:
            if current:
                blocks.append({"label": current["label"], "text": "\n".join(current["lines"])})
            current = {"label": line.strip(), "text": ""}
            current["lines"] = [line]
            continue
        if re.match(r"^###\s+", line):
            if current:
                blocks.append({"label": current["label"], "text": "\n".join(current["lines"])})
                current = None
            continue
        if current is not None:
            current["lines"].append(line)
    if current:
        blocks.append({"label": current["label"], "text": "\n".join(current["lines"])})
    return blocks


def recommendation_references(block_text: str) -> list[str]:
    refs: list[str] = []
    for match in re.findall(r"`([^`]+)`", block_text):
        cleaned = clean_inline(match)
        if cleaned and (re.search(r"[A-Za-z가-힣]", cleaned) or "/" in cleaned):
            refs.append(cleaned)
    for match in re.findall(r"\b(C\d{1,3})\b", block_text):
        refs.append(match)
    return refs


def check_required_sections(text: str) -> list[str]:
    sections = split_sections(text)
    problems: list[str] = []
    for number, (name, hints) in REQUIRED_SECTIONS.items():
        section = sections.get(number)
        if not section:
            problems.append(f"missing section {number} ({name})")
            continue
        title = section.get("title", "").lower()
        body = section.get("body", "").lower()
        if not any(hint.lower() in title for hint in hints) and not any(
            hint.lower() in body[:240] for hint in hints
        ):
            problems.append(f"section {number} title does not look like {name}: {section.get('title')!r}")
    return problems


def section_nonempty(text: str, number: int, minimum: int = 20) -> bool:
    body = re.sub(r"^#+\s*.*$", "", section_text(text, number), flags=re.M)
    return len(body.strip()) >= minimum


def load_reports(directory: Path) -> list[Path]:
    return sorted(Path(directory).glob("*.md"))


def dump_json(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True))


def render_report(
    *,
    title: str = "Sample research fixture",
    candidates: list[tuple[str, str]],
    spec: str = "| 후보 | 라이선스 |\n|---|---|\n| alpha-model | MIT |",
    cpu: str = "CPU latency measured on 8 cores; see reproduction.",
    memory: str = "Memory measured as RSS after load.",
    language: str = "Language evidence covers Korean and English.",
    failures: str = "Failure modes: truncation, miscalibration, OOD drift.",
    counter: str = "Counter evidence: one vendor benchmark does not reproduce.",
    repro: str = "",
    unverified: str = "Unverified: Korean quality, target CPU latency, runtime memory.",
    recommendation: str = "",
) -> str:
    """Render a complete 10-section fixture report."""
    lines = [f"# {title}", ""]
    lines += ["## 1. 후보", ""]
    for index, (name, body) in enumerate(candidates, 1):
        lines += [f"### 1.{index} {name}", "", body.strip(), ""]
    lines += ["## 2. 스펙", "", spec.strip(), ""]
    lines += ["## 3. CPU 지연", "", cpu.strip(), ""]
    lines += ["## 4. 메모리", "", memory.strip(), ""]
    lines += ["## 5. 언어 근거", "", language.strip(), ""]
    lines += ["## 6. 실패 모드", "", failures.strip(), ""]
    lines += ["## 7. 반대 증거", "", counter.strip(), ""]
    lines += ["## 8. 재현 명령", "", repro.strip(), ""]
    lines += ["## 9. 미검증", "", unverified.strip(), ""]
    lines += ["## 10. 권장", "", recommendation.strip(), ""]
    return "\n".join(lines)
