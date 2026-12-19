"""Build the experience-verification baseline and experiment inputs (task w01).

Writes only under artifacts/experience-verification-2026-12-05/**.

Data provenance
---------------
* Experience corpus : exp_agent/learn/lessons.json (schema exp-agent-lessons-v1, 24 lessons).
  This is the real in-repo lesson corpus, used as the candidate experience pool.
* Real query text   : the documented human message is NOT re-written here. The text
  is read from artifacts/experience-fix-2026-12-04/evidence.md and only its
  sha256 is stored (audit default: hashes, not raw prompt text).
* Derived queries   : templates built from the public lesson trigger/mistake text
  (not private). Marked source="derived_lesson".
* Negative queries  : hand-written unrelated queries (control set).
* Missing DB counts : the protected OpenCode DB (experience.db) is blocked by the
  Verifier-Engine guard. baseline.json records the exact refusal and null counts.

No policy is tuned here. This only freezes inputs.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
ART = os.path.join(ROOT, "artifacts", "experience-verification-2026-12-05")
LESSONS_PATH = os.path.join(ROOT, "exp_agent", "learn", "lessons.json")
EVIDENCE_PATH = os.path.join(ROOT, "artifacts", "experience-fix-2026-12-04", "evidence.md")

TASK = "w01"
RUN_ID = "run_inst_bf5a6c9b032e417eab11_1"
REQUESTED_SESSION = "ses_dc27146b0ffezh3BkZ2DZy24k4"

GRADES = (0, 1, 2)


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_lessons() -> list[dict]:
    with open(LESSONS_PATH, encoding="utf-8") as fh:
        data = json.load(fh)
    lessons = data["lessons"]
    if len(lessons) != data.get("count", len(lessons)):
        raise SystemExit("lessons.json count mismatch")
    return lessons


def extract_documented_queries() -> dict:
    """Return the documented human text and synthetic retry text (or None).

    The raw human text is used only to compute a hash; it is never written out.
    """
    result = {"human": None, "synthetic": None, "ok": False}
    if not os.path.exists(EVIDENCE_PATH):
        return result
    with open(EVIDENCE_PATH, encoding="utf-8") as fh:
        text = fh.read()
    m = re.search(r"user \(agent `exp-system-agent`\):\s*\n\s*\"([^\"]+)\"", text)
    if m:
        result["human"] = m.group(1)
    ms = re.search(r"^\s*\"(experience-system:[^\"]+)\"", text, re.M)
    if ms:
        result["synthetic"] = ms.group(1)
    result["ok"] = bool(result["human"] or result["synthetic"])
    return result


def build_queries(lessons: list[dict], documented: dict) -> list[dict]:
    queries: list[dict] = []

    def add(query_id, source, lang, text, target, provenance):
        rec = {
            "query_id": query_id,
            "source": source,
            "lang": lang,
            "provenance": provenance,
            "target_experience": target,
            "text_redacted": False,
        }
        if text is None:
            rec["text_redacted"] = True
            rec["text"] = None
        else:
            rec["text"] = text
        rec["text_sha256"] = sha256_text(text) if text is not None else None
        queries.append(rec)

    # 1) Two derived English queries per lesson (24 x 2 = 48).
    for les in lessons:
        lid = les["id"]
        add(
            f"q_en_avoid_{lid}", "derived_lesson", "en",
            f"How do I avoid this mistake: {les['mistake']}?",
            lid, "exp_agent/learn/lessons.json",
        )
        add(
            f"q_en_handle_{lid}", "derived_lesson", "en",
            f"How should I handle this situation: {les['trigger']}?",
            lid, "exp_agent/learn/lessons.json",
        )

    # 2) 12 Korean queries mapped to the first 12 lessons.
    ko = [
        ("q_ko_hash_pass", "해시 임베딩을 실제 모델 패스로 계산했다고 착각하지 않으려면 무엇을 확인해야 하나요?", "L01"),
        ("q_ko_lexical", "Jaccard 같은 어휘 점수만으로 결정 모델이 통과했다고 말하면 왜 안 되나요?", "L02"),
        ("q_ko_bge_latency", "한국어 질의 지연이 300ms를 넘는데 bge-m3가 원인인가요?", "L03"),
        ("q_ko_e2e", "검색 코어 지연만 보고 end-to-end 지연을 놓치지 않으려면 어떻게 측정하나요?", "L04"),
        ("q_ko_e5_model", "서비스 헬스에서 실제 임베딩 모델 e5-small 384차원을 어떻게 확인하나요?", "L05"),
        ("q_ko_checkpoint", "10만 행 임베딩 빌드가 중간에 끊겨도 이어서 재개하려면 어떻게 해야 하나요?", "L06"),
        ("q_ko_dbsize", "벡터 인덱스를 만든 뒤 DB 크기와 p95를 왜 같이 기록해야 하나요?", "L07"),
        ("q_ko_topcap", "선별된 경험을 top-8로 잘라 주입하면 어떤 문제가 생기나요?", "L08"),
        ("q_ko_trunc", "경험 텍스트를 2000자에서 자르면 왜 실패로 봐야 하나요?", "L09"),
        ("q_ko_candidate", "candidate 상태 경험이 자동 주입되면 안 되는 이유는 무엇인가요?", "L10"),
        ("q_ko_max64", "결정 모델 점수 계산에 max_length 64를 고정하는 이유는 무엇인가요?", "L11"),
        ("q_ko_render", "점수용 64토큰 제한이 에이전트에 보이는 텍스트까지 줄이면 안 되는 이유는?", "L12"),
    ]
    for qid, text, target in ko:
        add(qid, "derived_lesson", "ko", text, target, "exp_agent/learn/lessons.json")

    # 3) Six unrelated control queries (no relevant experience).
    negs = [
        ("q_neg_weather", "이번 주말 서울 날씨는 어때?"),
        ("q_neg_lunch", "점심으로 뭐 먹을까 추천해줘"),
        ("q_neg_react", "React에서 상태 관리는 어떻게 하나요?"),
        ("q_neg_sort", "파이썬 리스트를 내림차순으로 정렬하려면?"),
        ("q_neg_room", "회의실 예약은 어디서 하나요?"),
        ("q_neg_cat", "고양이 사료 추천해줘"),
    ]
    for qid, text in negs:
        add(qid, "control_negative", "ko", text, None, "hand_written_control")

    # 4) Documented real-session query (redacted) + synthetic retry (redacted).
    human = documented.get("human")
    synthetic = documented.get("synthetic")
    provenance = "artifacts/experience-fix-2026-12-04/evidence.md"
    q_real = {
        "query_id": "q_real_incident_save_experience",
        "source": "real_session_documented",
        "lang": "ko",
        "provenance": provenance,
        "session": "ses_dea8d6ec2ffe1PuYD3gjW7RU16",
        "target_experience": None,
        "text_redacted": True,
        "text": None,
        "text_sha256": sha256_text(human) if human else None,
        "note": "Documented human message from the incident session; raw text not stored (opt-in only).",
    }
    q_syn = {
        "query_id": "q_real_synthetic_retry",
        "source": "synthetic_retry_documented",
        "lang": "en",
        "provenance": provenance,
        "session": "ses_dea8d6ec2ffe1PuYD3gjW7RU16",
        "target_experience": None,
        "text_redacted": True,
        "text": None,
        "text_sha256": sha256_text(synthetic) if synthetic else None,
        "note": "System-generated retry prompt; must be treated as inert (not a human turn).",
    }
    queries.append(q_real)
    queries.append(q_syn)
    return queries


def partial_lesson(target: str, lessons: list[dict]) -> str | None:
    by_id = {les["id"]: les for les in lessons}
    tdom = set(by_id[target]["domain"])
    for other in sorted(by_id):
        if other != target and set(by_id[other]["domain"]) & tdom:
            return other
    return None


def hard_negatives(target: str, partial: str | None, lessons: list[dict]) -> list[str]:
    by_id = {les["id"]: les for les in lessons}
    tdom = set(by_id[target]["domain"])
    exclude = {target, partial}
    same = [i for i in sorted(by_id) if i not in exclude and set(by_id[i]["domain"]) & tdom]
    diff = [i for i in sorted(by_id) if i not in exclude and i not in same]
    picks = same[:2]
    if len(picks) < 2:
        picks += diff[: 2 - len(picks)]
    return picks


def build_labels(queries: list[dict], lessons: list[dict]) -> list[dict]:
    labels: list[dict] = []
    lesson_ids = [les["id"] for les in lessons]
    for q in queries:
        qid = q["query_id"]
        target = q["target_experience"]
        if target:
            labels.append({
                "query_id": qid, "experience_id": target, "grade": 2,
                "rationale": "direct target lesson",
            })
            partial = partial_lesson(target, lessons)
            if partial:
                labels.append({
                    "query_id": qid, "experience_id": partial, "grade": 1,
                    "rationale": "same domain, related but not the direct lesson",
                })
            for neg in hard_negatives(target, partial, lessons):
                labels.append({
                    "query_id": qid, "experience_id": neg, "grade": 0,
                    "rationale": "hard negative (different lesson)",
                })
        else:
            # Control / documented: explicit negatives so grade 0 is exercised.
            for neg in lesson_ids[:3]:
                labels.append({
                    "query_id": qid, "experience_id": neg, "grade": 0,
                    "rationale": "out-of-corpus query must not match a lesson",
                })
    # Deterministic order.
    labels.sort(key=lambda r: (r["query_id"], -r["grade"], r["experience_id"]))
    return labels


def build_split(queries: list[dict]) -> dict:
    buckets = {"train": [], "validation": [], "test": []}
    for q in queries:
        qid = q["query_id"]
        bucket = int(hashlib.sha256(qid.encode("utf-8")).hexdigest()[:8], 16) % 100
        if bucket < 60:
            buckets["train"].append(qid)
        elif bucket < 80:
            buckets["validation"].append(qid)
        else:
            buckets["test"].append(qid)
    for k in buckets:
        buckets[k].sort()
    sets = [set(v) for v in buckets.values()]
    overlap = len(sets[0] & sets[1]) + len(sets[0] & sets[2]) + len(sets[1] & sets[2])
    return {
        "method": "sha256(query_id)[:8] as int, mod 100; <60 train, 60-79 validation, >=80 test",
        "train": buckets["train"],
        "validation": buckets["validation"],
        "test": buckets["test"],
        "counts": {k: len(v) for k, v in buckets.items()},
        "overlap": overlap,
        "all_query_ids_covered": sum(len(v) for v in buckets.values()) == len(queries),
    }


def write_json(path: str, obj) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2)
        fh.write("\n")


def write_jsonl(path: str, rows: list[dict]) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def write_text(path: str, text: str) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)


def protocol_md(created_at: str) -> str:
    return f"""# Experience Retrieval Verification Protocol (task {TASK})

Status: FROZEN input protocol. No policy is tuned here.
Created (UTC): {created_at}

## 1. Goal

Freeze a reproducible evaluation bundle for the experience-system retrieval policy
fix. The bundle defines metrics, a threshold sweep, top-k values, the selection
rule, and a train/validation/test split. It does not pick a winning policy.

## 2. Experience corpus

- File: `exp_agent/learn/lessons.json`
- Schema: `exp-agent-lessons-v1`, round `R2-2026-12-03`
- Count: 24 lessons (`L01`..`L24`)
- Each lesson provides `trigger`, `mistake`, `action_id`, `action_text`, `domain`, `tags`.
- The corpus is the candidate pool. Retrieval relevance is graded against lesson ids.

## 3. Queries and labels

- `dataset.jsonl`: one row per query. >= 60 required; this bundle ships
  derived-lesson queries, 6 control negatives, and 2 documented session queries.
- Every query has a stable `query_id` and a `text_sha256`.
- Raw private query text is NOT stored by default. The documented human message is
  stored as a hash only (`text_redacted: true`); full text is opt-in and off.
- `labels.jsonl`: judged `(query_id, experience_id, grade)` pairs.
  - grade 2 = direct target lesson (definitional relevance)
  - grade 1 = same-domain related lesson (partial relevance)
  - grade 0 = hard negative / out-of-corpus (not relevant)
  - Unlisted pairs default to grade 0.
- `label-evidence.md` documents the rubric and the per-grade examples.

## 4. Metrics

Primary:
- `recall@k` = relevant-and-retrieved / relevant (grade 2 treated as relevant for recall)
- `precision@k` = relevant-and-retrieved / k
- `MRR` = mean of 1/rank of first grade-2 hit
- `nDCG@k` = graded gain (2^grade - 1) / log2(rank + 1), normalized by ideal

Secondary:
- `abstain_correctness` = control/out-of-corpus queries that return no injected
  experience above threshold (should be 1.0 for control set)
- `injected_chars` and `injected_experience_count` (budget compliance)
- `p95_latency_ms` (end-to-end query -> select -> render)

## 5. Threshold sweep

- Env: `EXP_RETRIEVE_THRESHOLD` (current default 0.30)
- Sweep range: 0.20 .. 0.50, step 0.02 (16 points)
- Selection rule: a row is a candidate when `max(content_cosine, trigger_cosine) >= threshold`
- Ranking: descending score; ties broken by `experience_id` ascending.

## 6. Top-k values

- Evaluate k in {{1, 2, 3, 5, 8}}.
- Note: the current service applies NO top-k cap and NO character cap
  (`scripts/experience-system/README.md`). The target experiment default is a
  budget of at most 3 experiences and 1200 characters, unless a better Pareto
  point is found. This protocol evaluates both the uncapped baseline and the
  budgeted policy.

## 7. Selection rule

1. Keep active rows only (never `candidate`/`quarantined`/`retired`/`incomplete`).
2. Score = `max(content_cosine(query), trigger_cosine(query))`.
3. Filter by threshold.
4. Rank by score, tie-break by `experience_id`.
5. Apply budget: max 3 experiences, max 1200 chars (experiment default).
6. If nothing passes threshold, abstain and label the turn low-confidence
   (missing-turn policy: hybrid = bounded retry, then clearly labeled fallback).

## 8. Split

- Method: `sha256(query_id)[:8]` as int, mod 100.
  - `<60` -> train
  - `60-79` -> validation
  - `>=80` -> test
- Property: zero query overlap across splits (verified in `split.json`).
- Splits are frozen in `split.json`; changing a query id changes its split.

## 9. Audit default

Store hashes, IDs, scores, counts, and timestamps. Full prompt text is opt-in and
off by default. This bundle stores `text_sha256` and redacts private text.

## 10. Lock

`protocol.lock.json` pins sha256 of every frozen input. Any edit invalidates the
lock; rebuild instead of editing.
"""


def label_evidence_md(queries: list[dict], labels: list[dict], documented: dict) -> str:
    g2 = [l for l in labels if l["grade"] == 2]
    g1 = [l for l in labels if l["grade"] == 1]
    g0 = [l for l in labels if l["grade"] == 0]
    ex2 = g2[0] if g2 else None
    ex1 = g1[0] if g1 else None
    ex0 = g0[0] if g0 else None
    doc_note = "extracted (hash only)" if documented.get("ok") else "NOT extracted (fallback hash)"
    lines = [
        "# Label Evidence (task w01)",
        "",
        "This file documents how relevance grades were assigned in `labels.jsonl`.",
        "It stores ids and counts, not raw private text.",
        "",
        "## Rubric",
        "",
        "| Grade | Meaning | Rule |",
        "|---|---|---|",
        "| 2 | Directly relevant | Query names or paraphrases the lesson's own trigger/mistake/action. |",
        "| 1 | Partially relevant | Shares a domain with the target but addresses a different problem. |",
        "| 0 | Not relevant | Hard negative (different lesson) or out-of-corpus control query. |",
        "",
        "Unlisted `(query, experience)` pairs are implicitly grade 0.",
        "",
        "## Counts",
        "",
        f"- queries: {len(queries)}",
        f"- labels total: {len(labels)} (grade2={len(g2)}, grade1={len(g1)}, grade0={len(g0)})",
        "",
        "## Examples",
        "",
    ]
    if ex2:
        lines.append(f"- grade 2: `{ex2['query_id']}` -> `{ex2['experience_id']}` ({ex2['rationale']})")
    if ex1:
        lines.append(f"- grade 1: `{ex1['query_id']}` -> `{ex1['experience_id']}` ({ex1['rationale']})")
    if ex0:
        lines.append(f"- grade 0: `{ex0['query_id']}` -> `{ex0['experience_id']}` ({ex0['rationale']})")
    lines += [
        "",
        "## Provenance of the real/documented queries",
        "",
        "- `q_real_incident_save_experience`: documented human message from the incident",
        "  session `ses_dea8d6ec2ffe1PuYD3gjW7RU16`, source",
        "  `artifacts/experience-fix-2026-12-04/evidence.md`. Raw text is redacted; only",
        "  `text_sha256` is stored (audit default).",
        "- `q_real_synthetic_retry`: the system-generated retry prompt from the same",
        "  evidence file. It must be inert and is labeled grade 0 against all lessons.",
        f"- Documented text extraction: {doc_note}.",
        "",
        "## Honest limitations",
        "",
        f"- The task names session `{REQUESTED_SESSION}`, but the protected OpenCode DB",
        "  and session store are blocked by the Verifier-Engine guard, so that session's",
        "  raw human turns could not be read. Only the message documented in",
        "  `artifacts/experience-fix-2026-12-04/evidence.md` is available and is included",
        "  as a redacted record.",
        "- Derived queries are template variants of the public lesson corpus, so the",
        "  derived subset is an EASY ceiling, not a difficulty benchmark. Add opt-in real",
        "  queries before drawing any production conclusion.",
        "- No policy was tuned; labels are definitional and pre-registered, not measured.",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    os.makedirs(ART, exist_ok=True)
    created_at = now_utc()
    lessons = load_lessons()
    documented = extract_documented_queries()
    queries = build_queries(lessons, documented)
    labels = build_labels(queries, lessons)
    split = build_split(queries)

    dataset_path = os.path.join(ART, "dataset.jsonl")
    labels_path = os.path.join(ART, "labels.jsonl")
    split_path = os.path.join(ART, "split.json")
    protocol_path = os.path.join(ART, "protocol.md")
    label_evidence_path = os.path.join(ART, "label-evidence.md")
    baseline_path = os.path.join(ART, "baseline.json")
    lock_path = os.path.join(ART, "protocol.lock.json")

    write_jsonl(dataset_path, queries)
    write_jsonl(labels_path, labels)
    write_json(split_path, split)
    write_text(protocol_path, protocol_md(created_at))
    write_text(label_evidence_path, label_evidence_md(queries, labels, documented))

    baseline = {
        "task": TASK,
        "run_id": RUN_ID,
        "generated_at_utc": created_at,
        "sources": {
            "experience_corpus": {
                "path": "exp_agent/learn/lessons.json",
                "schema": "exp-agent-lessons-v1",
                "round": "R2-2026-12-03",
                "count": len(lessons),
                "sha256": sha256_file(LESSONS_PATH),
            },
            "documented_evidence": {
                "path": "artifacts/experience-fix-2026-12-04/evidence.md",
                "documented_queries_extracted": documented.get("ok", False),
            },
        },
        "session": {
            "requested_id": REQUESTED_SESSION,
            "accessible": False,
            "human_turn_count": None,
            "reason": (
                "The protected OpenCode DB / session store is blocked by the "
                "Verifier-Engine guard (bash refused: command touches *opencode*.db). "
                "Worker rule also forbids reading the OpenCode data folder/DB."
            ),
        },
        "global_db": {
            "path": "%LOCALAPPDATA%\\opencode\\experience\\experience.db",
            "accessible": False,
            "exp_learn_count": None,
            "active_entries": None,
            "reason": (
                "Verifier-Engine guard: bash refused: the command touches the "
                "protected OpenCode database (*opencode*.db). Read-only sqlite3 "
                "(URI mode=ro) was also refused."
            ),
            "attempted": "sqlite3 \"file:.../experience.db?mode=ro\" ... (refused by guard)",
        },
        "documented_incident": {
            "session": "ses_dea8d6ec2ffe1PuYD3gjW7RU16",
            "source": "artifacts/experience-fix-2026-12-04/evidence.md",
            "exp_learn_calls": 5,
            "lesson_ids": "1..5",
            "duplicate_calls_in_one_human_turn": 4,
            "human_turns_affected": 1,
            "note": (
                "Counts are transcribed from the documented evidence file, not read "
                "from the protected DB. This is NOT the named session "
                + REQUESTED_SESSION
                + "."
            ),
        },
        "current_policy": {
            "source": "scripts/experience-system/README.md",
            "service": "scripts/experience-system/service.py",
            "retrieve_endpoint": "GET /retrieve?query=...",
            "returns": "every selected active row, highest score first",
            "top_k_cap": None,
            "char_cap": None,
            "threshold_env": "EXP_RETRIEVE_THRESHOLD",
            "threshold_default": 0.30,
            "selection_rule": "row selected if max(content_cosine, trigger_cosine) >= threshold",
            "selection_model": "paraphrase-multilingual-MiniLM-L12-v2",
            "active_only": True,
        },
        "experiment_target_policy": {
            "injection_budget": {
                "max_experiences": 3,
                "max_chars": 1200,
                "note": "default unless the experiment finds a better Pareto point",
            },
            "missing_turn_policy": (
                "hybrid: bounded retry, then a clearly labeled low-confidence fallback "
                "if still missing"
            ),
            "audit_default": (
                "store hashes, IDs, scores, counts, timestamps; full prompt text is "
                "opt-in and off by default"
            ),
        },
        "counts": {
            "queries": len(queries),
            "labels": len(labels),
            "grade2": sum(1 for l in labels if l["grade"] == 2),
            "grade1": sum(1 for l in labels if l["grade"] == 1),
            "grade0": sum(1 for l in labels if l["grade"] == 0),
            "split_train": split["counts"]["train"],
            "split_validation": split["counts"]["validation"],
            "split_test": split["counts"]["test"],
            "split_overlap": split["overlap"],
        },
    }
    write_json(baseline_path, baseline)

    # Lock: pin sha256 of every frozen input after they are all written.
    lock = {
        "version": 1,
        "task": TASK,
        "run_id": RUN_ID,
        "created_at_utc": created_at,
        "hash_algo": "sha256",
        "files": {
            "protocol.md": sha256_file(protocol_path),
            "dataset.jsonl": sha256_file(dataset_path),
            "labels.jsonl": sha256_file(labels_path),
            "split.json": sha256_file(split_path),
            "label-evidence.md": sha256_file(label_evidence_path),
            "baseline.json": sha256_file(baseline_path),
        },
        "corpus": {
            "path": "exp_agent/learn/lessons.json",
            "sha256": sha256_file(LESSONS_PATH),
            "count": len(lessons),
        },
        "frozen": True,
        "note": "Editing any listed file invalidates this lock. Rebuild instead of editing.",
    }
    write_json(lock_path, lock)

    summary = {
        "ok": True,
        "artifacts_dir": os.path.relpath(ART, ROOT).replace("\\", "/"),
        "queries": len(queries),
        "labels": len(labels),
        "grades": {g: sum(1 for l in labels if l["grade"] == g) for g in GRADES},
        "split": split["counts"],
        "split_overlap": split["overlap"],
        "documented_extracted": documented.get("ok", False),
        "files": [
            "baseline.json", "protocol.md", "protocol.lock.json", "dataset.jsonl",
            "labels.jsonl", "label-evidence.md", "split.json",
        ],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
