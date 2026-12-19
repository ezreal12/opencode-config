"""w12 fresh-holdout tests.

These tests cover the investigation of the w05 rerank_crossencoder critical miss:

* the label audit records facts (target ids, selected ids, target lesson text)
  without deciding the label is defective;
* the fresh holdout construction is pre-registered and uses only split
  membership and labels (never retrieval scores);
* the fresh holdout is not used to select the winner (mutating fresh labels does
  not move the validation winner);
* if no validation-eligible policy reaches zero critical miss on the fresh
  holdout, no policy is chosen and the failure is retained.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import analyze
import evaluate
from analyze import (
    choose_on_fresh_holdout,
    exposed_target_lessons,
    fresh_holdout_ids,
    label_audit_rows,
)

MARKER = "FRESHMARKERXYZ"


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _lesson(lid: str, trigger: str) -> dict:
    return {
        "id": lid,
        "signal": "s",
        "trigger": trigger,
        "mistake": "mistake " + lid,
        "action_id": "a" + lid,
        "action_text": "action " + lid,
        "evidence": "e",
        "domain": ["d"],
        "tags": ["t"],
        "confidence": 0.9,
    }


def _row(qid: str, text: str, source: str = "derived_lesson", redacted: bool = False) -> dict:
    return {
        "query_id": qid,
        "source": source,
        "lang": "en",
        "provenance": "synthetic",
        "text_redacted": redacted,
        "text": text,
        "text_sha256": _sha256_text(text),
    }


def _write_bundle(base: Path, *, fresh_targets: dict[str, str] | None = None) -> dict:
    """Tiny synthetic bundle with a validation, exposed-test, and train split.

    ``fresh_targets`` overrides the grade-2 target of the fresh train queries so
    the caller can force a fresh critical miss independently of validation.
    """
    fresh_targets = fresh_targets or {"r1": "L02", "r2": "L03"}
    corpus = {
        "schema": "exp-agent-lessons-v1",
        "round": "test",
        "count": 3,
        "signals": [],
        "lessons": [
            _lesson("L01", "alpha beta gamma"),
            _lesson("L02", "theta iota kappa"),
            _lesson("L03", "omicron pi rho"),
        ],
    }

    rows = [
        # validation (selection split)
        _row("v1", "alpha beta gamma " + MARKER),
        _row("v2", "theta iota kappa"),
        # exposed test split: target L01 but the text matches no lesson, so the
        # exposed split has a real critical miss (no target injected).
        _row("t1", "completely unrelated zzz"),
        # fresh source: train split
        _row("r1", "theta iota kappa"),
        _row("r2", "omicron pi rho"),
        _row("r_shared", "alpha beta gamma"),  # target L01 -> excluded (exposed)
        _row("r_control", "completely unrelated zzz", source="control_negative"),
        _row("r_redacted", "hidden private text", source="control_negative", redacted=True),
    ]

    labels = {
        # validation
        "v1": {"L01": 2},
        "v2": {"L02": 2},
        # exposed test
        "t1": {"L01": 2},
        # fresh
        "r1": {fresh_targets["r1"]: 2},
        "r2": {fresh_targets["r2"]: 2},
        "r_shared": {"L01": 2},
        # controls: no grade-2 target
    }

    split = {
        "method": "synthetic",
        "train": ["r1", "r2", "r_shared", "r_control", "r_redacted"],
        "validation": ["v1", "v2"],
        "test": ["t1"],
        "counts": {"train": 5, "validation": 2, "test": 1},
        "overlap": 0,
        "all_query_ids_covered": True,
    }

    corpus_path = base / "lessons.json"
    dataset_path = base / "dataset.jsonl"
    labels_path = base / "labels.jsonl"
    split_path = base / "split.json"

    corpus_path.write_text(json.dumps(corpus, ensure_ascii=False), encoding="utf-8")
    dataset_path.write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n",
        encoding="utf-8",
    )
    labels_path.write_text(
        "\n".join(
            json.dumps(
                {"query_id": qid, "experience_id": eid, "grade": grade, "rationale": "synthetic"}
            )
            for qid, pairs in labels.items()
            for eid, grade in pairs.items()
        )
        + "\n",
        encoding="utf-8",
    )
    split_path.write_text(json.dumps(split, ensure_ascii=False), encoding="utf-8")
    return {
        "corpus": corpus_path,
        "dataset": dataset_path,
        "labels": labels_path,
        "split": split_path,
        "out": base / "out",
        "fresh": base / "fresh",
    }


def _run(paths: dict) -> int:
    return analyze.main(
        [
            "--corpus", str(paths["corpus"]),
            "--dataset", str(paths["dataset"]),
            "--labels", str(paths["labels"]),
            "--split-file", str(paths["split"]),
            "--out-dir", str(paths["out"]),
            "--fresh-out-dir", str(paths["fresh"]),
            "--fresh-holdout",
            "--embedder", "hash",
            "--no-rerank",
            "--quiet",
        ]
    )


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


def test_exposed_target_lessons_reads_grade2_only():
    split = {"test": ["t1"], "train": ["r1"]}
    labels = {"t1": {"L01": 2, "L02": 1}, "r1": {"L02": 2}}
    assert exposed_target_lessons(split, labels, exposed_split="test") == {"L01"}


def test_fresh_holdout_ids_uses_split_and_labels_only():
    rows = [
        _row("r1", "theta iota kappa"),
        _row("r2", "omicron pi rho"),
        _row("r_shared", "alpha beta gamma"),
        _row("r_control", "unrelated", source="control_negative"),
        _row("r_redacted", "hidden", source="control_negative", redacted=True),
        _row("not_train", "alpha beta gamma"),
    ]
    split = {"train": ["r1", "r2", "r_shared", "r_control", "r_redacted"], "test": ["t1"]}
    labels = {
        "r1": {"L02": 2},
        "r2": {"L03": 2},
        "r_shared": {"L01": 2},
        "t1": {"L01": 2},
    }
    ids, meta = fresh_holdout_ids(rows, split, labels, fresh_split="train", exposed_split="test")
    assert ids == ["r1", "r2", "r_control"]
    assert meta["exposed_target_lessons"] == ["L01"]
    assert meta["excluded_shared_target"] == ["r_shared"]
    assert meta["skipped_redacted"] == ["r_redacted"]


def test_label_audit_records_facts_not_verdict():
    per_query = [
        {
            "query_id": "q_ko_hash_pass",
            "lang": "ko",
            "text_sha256": "abc",
            "selected_ids": ["L19", "L15", "L24"],
            "critical_miss": True,
        },
        {"query_id": "hit", "selected_ids": ["L01"], "critical_miss": False},
    ]
    labels = {"q_ko_hash_pass": {"L01": 2}, "hit": {"L01": 2}}
    corpus = {
        "L01": {"trigger": "hash embedder", "mistake": "hash counted as model PASS", "action_text": "require used_hash=false"}
    }
    audit = label_audit_rows(per_query, labels, corpus)
    assert len(audit) == 1
    entry = audit[0]
    assert entry["target_ids"] == ["L01"]
    assert entry["any_target_selected"] is False
    assert entry["target_lessons"][0]["trigger"] == "hash embedder"
    # The audit is factual; it must not carry a verdict field.
    assert "verdict" not in entry
    assert "label_defect" not in entry


def test_choose_on_fresh_holdout_gate_never_reorders():
    summaries = {
        "a": {"critical_miss_rate": 0.0},
        "b": {"critical_miss_rate": 0.0},
        "c": {"critical_miss_rate": 0.1},
    }
    chosen, zero = choose_on_fresh_holdout(["a", "b", "c"], "a", summaries)
    assert chosen == "a"
    assert zero == ["a", "b"]
    # Validation winner misses -> fall through to the next validation-ranked survivor.
    chosen, zero = choose_on_fresh_holdout(["a", "b", "c"], "a", {"a": {"critical_miss_rate": 0.1}, "b": {"critical_miss_rate": 0.0}, "c": {"critical_miss_rate": 1.0}})
    assert chosen == "b"
    # No survivor -> no policy.
    chosen, zero = choose_on_fresh_holdout(["a", "b"], "a", {"a": {"critical_miss_rate": 1.0}, "b": {"critical_miss_rate": 1.0}})
    assert chosen is None
    assert zero == []


# ---------------------------------------------------------------------------
# End-to-end
# ---------------------------------------------------------------------------


def test_e2e_fresh_holdout_writes_artifacts(tmp_path):
    paths = _write_bundle(tmp_path)
    assert _run(paths) == 0

    # Main holdout artifacts are updated.
    holdout = json.loads((paths["out"] / "holdout.json").read_text(encoding="utf-8"))
    assert holdout["label_audit"]
    assert holdout["fresh_holdout"]["chosen_policy"] is not None
    assert holdout["fresh_holdout"]["used_for_tuning"] is False
    assert holdout["fresh_holdout"]["queries"] == 3
    assert holdout["fresh_holdout"]["quality_queries"] == 2
    assert holdout["fresh_holdout"]["control_queries"] == 1

    # Fresh artifacts exist.
    for name in ("holdout.json", "sensitivity.md", "pre-registration.md"):
        assert (paths["fresh"] / name).exists(), f"missing fresh artifact {name}"
    fresh = json.loads((paths["fresh"] / "holdout.json").read_text(encoding="utf-8"))
    assert fresh["fresh_holdout"]["fresh_query_ids"] == ["r1", "r2", "r_control"]
    assert fresh["label_audit"][0]["query_id"] == "t1"

    selection_md = (paths["out"] / "selection-decision.md").read_text(encoding="utf-8")
    assert "Label audit" in selection_md
    assert "Fresh independent holdout (w12)" in selection_md
    assert "failure is retained" in selection_md

    # No raw query text leaks.
    for path in list(paths["out"].glob("*")) + list(paths["fresh"].glob("*")):
        assert MARKER not in path.read_text(encoding="utf-8"), f"raw marker leaked into {path.name}"


def test_fresh_labels_do_not_change_validation_winner(tmp_path):
    paths = _write_bundle(tmp_path)
    assert _run(paths) == 0
    winner1 = json.loads((paths["out"] / "holdout.json").read_text(encoding="utf-8"))["selection"]["winner"]
    assert winner1 is not None

    # Mutate only a fresh-holdout label: r2 moves from L03 (retrievable) to L01
    # (shared with the exposed split, so it is dropped from the fresh set).
    # Validation labels are untouched, so the winner must not move.
    with open(paths["labels"], "r", encoding="utf-8") as handle:
        lines = [json.loads(line) for line in handle if line.strip()]
    lines = [
        row for row in lines
        if not (row["query_id"] == "r2" and row["experience_id"] == "L03")
    ]
    lines.append({"query_id": "r2", "experience_id": "L01", "grade": 2, "rationale": "synthetic"})
    paths["labels"].write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in lines) + "\n",
        encoding="utf-8",
    )
    out2 = tmp_path / "out2"
    fresh2 = tmp_path / "fresh2"
    assert analyze.main(
        [
            "--corpus", str(paths["corpus"]),
            "--dataset", str(paths["dataset"]),
            "--labels", str(paths["labels"]),
            "--split-file", str(paths["split"]),
            "--out-dir", str(out2),
            "--fresh-out-dir", str(fresh2),
            "--fresh-holdout",
            "--embedder", "hash",
            "--no-rerank",
            "--quiet",
        ]
    ) == 0
    winner2 = json.loads((out2 / "holdout.json").read_text(encoding="utf-8"))["selection"]["winner"]
    assert winner2 == winner1


def test_no_zero_miss_policy_is_retained(tmp_path):
    # Force a fresh critical miss for every policy: r1 is labeled L02 but the
    # text matches L03. Validation still has zero miss, so a winner exists.
    paths = _write_bundle(tmp_path, fresh_targets={"r1": "L02", "r2": "L02"})
    with open(paths["dataset"], "r", encoding="utf-8") as handle:
        dataset = [json.loads(line) for line in handle if line.strip()]
    for row in dataset:
        if row["query_id"] == "r1":
            row["text"] = "omicron pi rho"
            row["text_sha256"] = _sha256_text(row["text"])
        if row["query_id"] == "r2":
            row["text"] = "omicron pi rho"
            row["text_sha256"] = _sha256_text(row["text"])
    paths["dataset"].write_text(
        "\n".join(json.dumps(row, ensure_ascii=False) for row in dataset) + "\n",
        encoding="utf-8",
    )
    assert _run(paths) == 0
    fresh = json.loads((paths["fresh"] / "holdout.json").read_text(encoding="utf-8"))["fresh_holdout"]
    assert fresh["chosen_policy"] is None
    assert fresh["zero_miss_policies"] == []
    assert all(
        m["critical_miss_rate"] > 0.0 for m in fresh["per_policy_metrics"].values()
    )
    selection_md = (paths["out"] / "selection-decision.md").read_text(encoding="utf-8")
    assert "failure is retained" in selection_md


def test_real_bundle_fresh_holdout_excludes_exposed_miss():
    """The pre-registered fresh holdout cannot contain the exposed test targets.

    This is the structural guarantee behind keeping DEF-1 open: the fresh
    holdout excludes `L01`, so it cannot be used to claim the `q_ko_hash_pass`
    miss is fixed.
    """
    root = Path(__file__).resolve().parents[2]
    bundle = root / "artifacts" / "experience-verification-2026-12-05"
    rows = evaluate.load_dataset(bundle / "dataset.jsonl")
    labels = evaluate.load_labels(bundle / "labels.jsonl")
    split = evaluate.load_split(bundle / "split.json")
    ids, meta = fresh_holdout_ids(
        rows, split, labels, fresh_split="train", exposed_split="test"
    )
    exposed = set(meta["exposed_target_lessons"])
    assert "q_ko_hash_pass" not in ids
    assert exposed == {
        "L01", "L03", "L09", "L10", "L16", "L17", "L20", "L22", "L23", "L24"
    }
    for qid in ids:
        targets = {eid for eid, grade in labels.get(qid, {}).items() if grade == 2}
        assert not (targets & exposed), f"{qid} reuses an exposed target lesson"
    assert len(ids) == 22
