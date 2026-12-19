# Experience Retrieval Experiment (task w04)

Offline harness that evaluates the current experience-selection policy and six
competing policies on the **frozen w01 bundle**. No production file is edited;
`scripts/experience-system/service.py` and the plugin files are untouched.

## Inputs (frozen)

| Input | Path |
|---|---|
| corpus | `exp_agent/learn/lessons.json` (24 lessons) |
| dataset | `artifacts/experience-verification-2026-12-05/dataset.jsonl` (68 queries) |
| labels | `artifacts/experience-verification-2026-12-05/labels.jsonl` (262 pairs) |
| split | `artifacts/experience-verification-2026-12-05/split.json` |

Hashes are pinned in `protocol.lock.json` and re-checked by
`tests/experience-retrieval/test_harness.py::test_generated_artifacts_match_frozen_inputs`.

Two documented queries are `text_redacted: true` and carry no text
(`q_real_incident_save_experience`, `q_real_synthetic_retry`). They are skipped
and logged by id; they are never embedded or written. The experiment therefore
evaluates 66 of 68 queries (60 with a grade-2 target, 6 control negatives).

## Run

```bash
python scripts/experience-system/evaluate.py \
  --embedder model \
  --out-dir artifacts/experience-retrieval-2026-12-05
```

- Embedder: `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`
  (the same model the service uses), loaded offline from the local cache.
- Reranker: `cross-encoder/ms-marco-MiniLM-L-6-v2`, local, offline.
- Score: `max(content_cosine, trigger_cosine)` over the active corpus.
- Runtime on this host: about 212 s (model load dominates).

A fast pipeline smoke test that loads no model:

```bash
python scripts/experience-system/evaluate.py --embedder hash --no-rerank \
  --out-dir "%TEMP%\exp-smoke"
```

Hash-embedder output is for plumbing checks only and is **not** the experiment
result.

## Policies

| results.csv policy | Definition |
|---|---|
| `baseline_current` | `max(content,trigger) >= 0.30`, no cap (current service) |
| `baseline_budget` | same ranking, 3 experiences / 1200 chars |
| `threshold_0.50_all` | threshold 0.50, no cap |
| `topk_3` | threshold 0.30 + top-3 |
| `hybrid_rrf` | vector + FTS5 BM25 fused with RRF (k=60), vector gate 0.30, 3 / 1200 |
| `rerank_crossencoder` | cross-encoder rescoring of top-10 RRF pool, 3 / 1200 |
| `dedup_0.95` | greedy near-duplicate suppression (cosine >= 0.95), 3 / 1200 |
| `mmr_0.70` | MMR (lambda 0.70, k=3), 3 / 1200 |

`threshold-sweep.csv` covers 0.20..0.70 step 0.02, both uncapped and 3x1200.
`topk.csv` covers k = 1/2/3/5/8/10. `hybrid.csv` compares vector / BM25 / RRF.
`rerank.csv` adds per-language precision@5. `dedup.csv` compares raw / dedup /
MMR. `budget.csv` sweeps row and character caps.

## Metric definitions

- **precision@k** = grade-2 hits in the first k injected rows / k.
- **recall@5** = grade-2 hits in the first 5 injected rows / all grade-2 targets.
- **nDCG@5** = graded gain `2^grade - 1` discounted by `log2(rank+1)`, divided
  by the ideal ordering of that query's labelled grades.
- **critical_miss_rate** = fraction of grade-2 queries where **no** grade-2
  experience is injected.
- **avg_injected_rows / avg_tokens** = mean over all 66 evaluable queries.
  Tokens are word/piece tokens from a deterministic Latin+Hangul regex, not a
  model tokenizer.
- **duplicate_rate** = injected rows that are a cosine >= 0.92 near-duplicate of
  an earlier injected row in the same query / total injected rows.
- **abstain_accuracy** = control negatives that inject nothing (6 queries).
- **p95_latency_ms** = 95th percentile of per-query encode + select latency.

Quality metrics are averaged over the 60 grade-2 queries; controls are scored
separately by `abstain_accuracy`.

## Result snapshot (split=all, 66 queries)

| policy | p@1 | p@5 | r@5 | nDCG@5 | miss | rows | p95 ms |
|---|---|---|---|---|---|---|---|
| baseline_current | 0.917 | 0.200 | 1.000 | 0.825 | 0.000 | 11.15 | 33 |
| baseline_budget | 0.917 | 0.197 | 0.983 | 0.808 | 0.017 | 2.76 | 38 |
| threshold_0.50_all | 0.883 | 0.190 | 0.950 | 0.780 | 0.050 | 1.73 | 43 |
| topk_3 | 0.917 | 0.197 | 0.983 | 0.808 | 0.017 | 2.76 | 37 |
| hybrid_rrf | 0.950 | 0.197 | 0.983 | 0.830 | 0.017 | 2.76 | 39 |
| rerank_crossencoder | 0.967 | 0.197 | 0.983 | 0.848 | 0.017 | 2.76 | 206 |
| dedup_0.95 | 0.950 | 0.197 | 0.983 | 0.830 | 0.017 | 2.76 | 50 |
| mmr_0.70 | 0.933 | 0.200 | 1.000 | 0.823 | 0.000 | 2.76 | 96 |

Read this as: capping to 3 rows trades a little recall (1.000 -> 0.983) for
~10x fewer injected rows and tokens; MMR recovers recall 1.0 and critical-miss
0 while keeping 3 rows; the cross-encoder raises nDCG@5 but adds ~170 ms p95.
Duplicate rate is 0.0 for every policy on this 24-lesson corpus.

## Limitations

- MS MARCO cross-encoders are English-trained. Korean query reranking is not
  expected to improve and `rerank.csv` reports `precision@5_en` / `_ko` so the
  gap is visible rather than hidden.
- `duplicate_rate` is 0.0 at cosine 0.92 because the 24 lessons are already
  distinct; the dedup/MMR paths are still exercised and unit-tested on
  synthetic near-duplicates.
- The two redacted documented queries are not scored. Their raw text is opt-in
  and off by default per the w01 protocol.

## Tests

```bash
python -m pytest tests/experience-retrieval -v
```

32 tests: metric math, selection/budget/abstain, RRF/MMR/dedup, frozen-hash
match, CSV schema and baseline+6 variant coverage, and a no-raw-text check.
