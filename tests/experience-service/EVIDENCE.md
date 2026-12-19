# w06 service evidence — policy integration

- task: `w06` (wave 4, run `run_inst_bf5a6c9b032e417eab11_1`, after w04/w05)
- files: `scripts/experience-system/service.py`, `.opencode/plugins/experience-system/service.mjs`, `tests/experience-service/**`

## 1. What changed

`/retrieve` now has two modes.

| Mode | Trigger | Behavior |
|---|---|---|
| legacy (default) | no policy configured | Original behavior and original JSON shape: `ok, query, model, threshold, count, items`. Every active row at or above the threshold, no cap. |
| policy (opt-in) | `EXP_POLICY` / `--policy` / `policy=` query parameter | Gated vector+BM25 RRF ranking, optional cross-encoder rerank, injection budget, and policy metadata in the response. |

Policy flags: `EXP_POLICY`, `EXP_TOP_K`, `EXP_MAX_ROWS`, `EXP_MAX_CHARS`,
`EXP_RERANK` (`auto|on|off`), `EXP_RERANK_POOL`, `EXP_RETRIEVE_THRESHOLD`.
The same values are accepted as `--policy`, `--top-k`, `--max-rows`,
`--max-chars`, `--rerank`, `--rerank-pool`, `--threshold`, and as `/retrieve`
query parameters when a policy is active.

The policy is configuration, not code. A later run can change the policy name,
top-k, row/character budget, or rerank mode without editing the service.

## 2. Chosen policy and its known failure

w05 chose `rerank_crossencoder` on the validation split: nDCG@5 `0.8807` vs
baseline_budget `0.8348` (delta `+0.0459 >= 0.01`).
Source: `artifacts/experience-retrieval-holdout-2026-12-05/selection-decision.md`
§3 and §1 (read this turn).

The holdout (test split, evaluated once after the policy was frozen) is **not**
clean:

| metric | value |
|---|---:|
| nDCG@5 | 0.8123 |
| P@1 | 0.9167 |
| **critical_miss_rate** | **0.0833 (1 of 12 grade-2 queries)** |
| avg injected rows | 2.6154 |
| avg tokens | 114.6154 |

Source: `artifacts/experience-retrieval-holdout-2026-12-05/selection-decision.md`
§8.

**Known failure:** 1 of 12 holdout grade-2 queries injects no grade-2
experience under `rerank_crossencoder`. Rerank is therefore **not** presented
as a final proven policy. It is integrated only as an opt-in policy; the legacy
uncapped path remains the default when no policy is configured.

## 3. Reranker fallback

The cross-encoder (`cross-encoder/ms-marco-MiniLM-L-6-v2`) is optional.

- Present: rerank the top-10 gated RRF pool, then apply the row/character budget.
- Absent or disabled: keep the **gated RRF budget** (same gate, same budget) and
  return `degraded: true`, `reranker: null`. The service still returns ranked
  items instead of failing or silently emptying the response.
- `EXP_RERANK=off` / `rerank=off` maps `rerank_crossencoder` to the `rrf`
  ranker explicitly.
- If the SQLite build has no FTS5, the BM25 side is skipped and the vector-only
  RRF pool is used; the response sets `bm25: false` and `degraded: true`.

## 4. Verification (this turn)

Commands and results, run from the repo root. Full outputs are in the session
transcript; the last lines are reproduced here.

```text
python -m py_compile scripts/experience-system/service.py
py_compile OK

node --check .opencode/plugins/experience-system/service.mjs
node --check OK

python tests/experience-service/policy.test.py -v
Ran 13 tests in 4.471s
OK

python tests/experience-service/service.test.py -v
Ran 5 tests in 31.528s
OK

node --test tests/experience-service/service-client.test.mjs
tests 7 / pass 7 / fail 0
```

Real-model smoke, run inline over stdin (no temp file):

```text
legacy keys: count, items, model, ok, query, threshold; count=3
hybrid_rrf: policy=hybrid_rrf ranker=rrf threshold=0.3 max_rows=3 bm25=true count=3
rerank_crossencoder: reranker=cross-encoder/ms-marco-MiniLM-L-6-v2 degraded=false count=3
```

Note on `service.test.py`: the first run failed at `test_learn_stores_one_active_row`
with `TimeoutError` after 212 s. The client timeout is 180 s and the first
request was paying the cold sentence-transformers load. The identical command
re-run passed 5/5 (85.668 s on the first warm run, 31.528 s on the final run).
behavioral regression.

## 5. Not claimed

- No git commit, push, reset, or history change was made.
- No raw query text is written to tests or artifacts; the tests use synthetic
  strings only.
- The holdout miss is recorded above and is not hidden by the validation win.

## 6. w13 plugin wiring (run `run_inst_bf5a6c9b032e417eab11_2`)

- task: `w13` (after `w11`/`w12`). `core.mjs` was not edited.
- files: `.opencode/plugins/experience-system/service.mjs`,
  `tests/experience-service/service-client.test.mjs`,
  `tests/experience-plugin/plugin.test.mjs`,
  `tests/experience-service/policy.test.py`.

### 6.1 What changed

- Feature flag: `EXPERIENCE_POLICY_ENABLED` (alias `EXP_POLICY_ENABLED`),
  default **OFF**. With the flag unset and no policy name, retrieval stays on
  the legacy `query + top_k=0` path.
- Selected policy: `rerank_crossencoder` (w12). When the flag is ON and no
  policy name is configured, that policy is sent.
- Backward compatibility: a configured policy name (`EXPERIENCE_POLICY` /
  `EXP_POLICY`) still opts in while the flag is unset. An explicit `0`/`false`
  flag forces legacy even when a name is present.
- Tuning forwarded: `EXP_TOP_K`, `EXP_MAX_ROWS`, `EXP_MAX_CHARS`,
  `EXP_RERANK`, `EXP_RERANK_POOL`, `EXP_RETRIEVE_THRESHOLD`. Explicit options
  still win over env.
- Response meta: `retrieveDetailed().meta` / `rows.meta` carries `policy`,
  `ranker`, `reranker`, and `degraded` (plus model/threshold/count). This is
  the audit-ready retrieval meta. `core.mjs` is out of scope and unchanged, so
  the JSONL audit sink keeps its existing field set.

### 6.2 Tests added

- `tests/experience-service/service-client.test.mjs`: flag off forces legacy
  even with a policy name; flag on uses the selected policy; every tuning env
  key is forwarded; audit meta includes policy/ranker/reranker/degraded.
- `tests/experience-plugin/plugin.test.mjs`: default retrieval is legacy
  `query+top_k=0`; flag off keeps legacy with a policy name configured; flag
  on sends the selected policy and tuning and still injects rows.
- `tests/experience-service/policy.test.py`: `test_http_plugin_flag_on_url_contract`
  sends the exact flag-on URL the JS client builds and asserts the service
  returns policy/max_rows/max_chars/threshold/ranker/reranker/degraded.

### 6.3 Exact outputs (this turn)

```text
node --check .opencode/plugins/experience-system/service.mjs
node --check OK
```

```text
node --test tests/experience-service/service-client.test.mjs
feature flag off forces the legacy path even when a policy name is set
feature flag on uses the selected policy when no name is configured
feature flag on forwards every tuning env knob
audit meta includes policy/ranker/reranker/degraded
tests 11 / pass 11 / fail 0
```

```text
node --test tests/experience-plugin/plugin.test.mjs
retrieval policy stays off by default: legacy query + top_k=0
feature flag off keeps the legacy path even with a policy name
feature flag on retrieves with the selected policy and env tuning
tests 29 / pass 29 / fail 0
```

```text
python tests/experience-service/policy.test.py -v
Ran 14 tests in 5.126s
OK
```

URL smoke (same module, no network):

```text
legacy: http://127.0.0.1:18791/retrieve?query=do+the+task&top_k=0
on:     http://127.0.0.1:18791/retrieve?query=do+the+task&policy=rerank_crossencoder&top_k=0
off+name: http://127.0.0.1:18791/retrieve?query=do+the+task&top_k=0
```

### 6.4 Failures recorded

- None in the final runs above.
- PowerShell surfaces Python's stderr test-progress lines as
  `NativeCommandError`; the test process still exits 0 and the suite reports
  `OK`. No guard-denied path and no cold-start timeout occurred in these runs.
- Still open (not claimed fixed): DEF-1 (`q_ko_hash_pass` critical miss on the
  w05 test split) and the old holdout critical miss rate 0.0833 (1/12). w13
  only wires the already-selected policy; it does not change retrieval quality.
- No raw query text is written to tests or artifacts; the test strings are
  synthetic.

## 7. w32 default policy switch (run `run_inst_bf5a6c9b032e417eab11_4`)

- task: `w32` (wave 1, profile `write`).
- files: `.opencode/plugins/experience-system/service.mjs`,
  `tests/experience-service/service-client.test.mjs`,
  `tests/experience-service/policy.test.py`, `tests/experience-service/EVIDENCE.md`.
- `core.mjs`, the Python service, and every other test tree were not edited.

### 7.1 What changed

- `SELECTED_POLICY` is now `baseline_budget` (was `rerank_crossencoder`).
- The policy path is now the **default** (`EXPERIENCE_POLICY_ENABLED` unset ->
  policy on). A configured `EXPERIENCE_POLICY` / `EXP_POLICY` name still wins.
- Explicit legacy-off is preserved exactly: `EXPERIENCE_POLICY_ENABLED` /
  `EXP_POLICY_ENABLED` set to `0`/`false`/`no`/`off`, or the
  `policyEnabled:false` option, still produces the original
  `query + top_k=0` URL with no policy or tuning fields.
- Unknown flag text still fails closed to legacy.

### 7.2 Why baseline_budget (actual HTTP + fresh holdout)

w18 measured the production HTTP path (`plugin URL -> service.py`), not an
offline estimate. Source:
`artifacts/experience-performance-2026-12-05/report.md` section 4 and
`measurements.json` (task `w18`, 125 timed requests per policy, validation split).

| policy | p50 ms | p95 ms | max ms | avg rows | max rows | avg tokens | avg chars | max chars | budget | verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---:|:---:|---|
| `rerank_crossencoder` | 220.461 | **379.503** | 450.530 | 2.68 | 3 | 115.04 | 662.44 | 816 | yes | **FAIL p95 > 300** |
| `baseline_budget` (new default) | 76.353 | **150.359** | 218.418 | 2.68 | 3 | 112.48 | 634.92 | 772 | yes | **PASS** |
| `baseline_current` | 84.323 | 128.622 | 235.779 | 9.68 | 17 | 416.36 | 2368.92 | 4224 | **no** | budget FAIL |

- `baseline_budget` is the only latency-safe policy with an actual HTTP p95
  measurement in w18 (150.359 ms <= 300 ms) that also obeys max 3 rows /
  1200 chars. `baseline_current` is faster but injects 9.68 rows / 2368.92
  chars on average, so it is not eligible.
- Fresh (pre-registered, independent) holdout, source
  `artifacts/experience-retrieval-latency-2026-12-05/fresh/holdout.json`:
  `baseline_budget` critical_misses = **0** (rate 0.0), budget compliant
  **true**, nDCG@5 0.7972, avg rows 2.8636, avg tokens 121.77. The fresh
  p95 there (29.389 ms) is an offline analysis number and is **not** used as
  the final p95; the final p95 is the w18 actual HTTP 150.359 ms.
- `q_ko_hash_pass` (DEF-1) is still a critical miss on the **exposed test**
  split for `baseline_budget` too: 1/12 = 0.0833 in
  `fresh/holdout.json` -> `exposed_test_holdout.baseline_budget_metrics`.
  This task selects on the fresh holdout and does not claim DEF-1 is fixed.

### 7.3 Exact URLs and response meta

```text
legacy off: http://127.0.0.1:18791/retrieve?query=do+the+task&top_k=0
default:    http://127.0.0.1:18791/retrieve?query=do+the+task&policy=baseline_budget&top_k=0
```

The default URL is byte-for-byte the w18 probe shape (`policy=<name>&top_k=0`).
The HTTP contract test (`policy.test.py`, fake embedder, real HTTP server)
returns `policy=baseline_budget`, `ranker=vector`, `reranker=null`,
`max_rows=3`, `max_chars=1200`, `count<=3`, and injected chars `<=1200`.

### 7.4 Test output (this turn)

```text
node --check .opencode/plugins/experience-system/service.mjs
node --check OK

node --test tests/experience-service/service-client.test.mjs
tests 14 / pass 14 / fail 0

python -m py_compile tests/experience-service/policy.test.py
py_compile OK

python tests/experience-service/policy.test.py -v
Ran 15 tests in 4.403s
OK

python tests/experience-service/service.test.py -v
Ran 5 tests in 24.566s
OK

python tests/experience-service/test_cold_start.py -v
Ran 2 tests in 40.879s
OK
```

### 7.5 Guard-denied paths, timeouts, and open conflicts

- Guard-denied paths: none in the scoped runs above.
- Timeouts: none in the scoped runs above. `test_cold_start.py` passed both
  the production startup-warm scenario and the `--no-warm-model` +
  `/warmup` scenario (first `/retrieve` <= 10,000 ms in both). The separate
  w18 diagnostic `--no-warm-model` run recorded 40,535.901 ms; that path was
  not re-run here and is not claimed fixed.
- Out-of-scope tests still assert the old default and therefore fail. They
  were **not edited** because they are outside this task's write scope:
  - `tests/experience-plugin/plugin.test.mjs`: 27/29 pass. `:335` expects the
    default URL without `policy=`; `:367` expects literal
    `rerank_crossencoder`.
  - `tests/experience-audit/verify_policy_metadata.test.mjs`: 5/6 pass. `:323`
    expects default retrieval to carry no policy.
  - `tests/experience-integration/verify_audit.test.mjs`: 6/8 pass. `:380`
    expects default retrieval to stay legacy; `:404` expects literal
    `rerank_crossencoder`.
  A dedicated follow-up task will update those three sibling test files.
- No `git commit`, `push`, `reset`, `clean`, or history change was made.
- No raw query text was written to tests or artifacts; the test strings are
  synthetic.

## 8. w33 warmed-retrieve + q_ko probe (run `run_inst_bf5a6c9b032e417eab11_4`)

- task: `w33` (wave 2, profile `write`, after `w32`).
- files: `tests/experience-service/cold_start_probe.py`,
  `tests/experience-service/q_ko_probe.py`,
  `tests/experience-service/test_lexical_tag_boost.py`,
  `tests/experience-service/EVIDENCE.md`,
  `artifacts/experience-performance-2026-12-05/cold-start.txt`,
  `artifacts/experience-performance-2026-12-05/q_ko.txt` (+ `q_ko.json`).
- `scripts/experience-system/service.py` and `install.ps1` were **not** edited;
  the final policy (`baseline_budget`) already obeys the 10 s bound and the
  q_ko miss is not a service defect.

### 8.1 Warmed first /retrieve under the final policy (10 s bound)

The probe starts the real service (HTTP), waits for `/health` (model loaded
before the socket binds), seeds two synthetic rows, then times the first
`GET /retrieve` with `policy=baseline_budget&top_k=0`.

```text
policy: baseline_budget
startup_warm:    startup_to_health_ready 18105.389 ms, first_retrieve 33.200 ms  PASS
explicit_warmup: warmup_endpoint 15628.444 ms, first_retrieve 46.227 ms      PASS
plugin_fetch_timeout_ms: 10000
overall: PASS
```

Both first retrieves are far under the 10,000 ms plugin fetch timeout, so the
warmed service fits the plugin bound. Source:
`artifacts/experience-performance-2026-12-05/cold-start.txt`.

### 8.2 q_ko_hash_pass against the final policy (actual HTTP)

Command: `python tests/experience-service/q_ko_probe.py`. It seeds the frozen
corpus in order (row N = corpus lesson N), then sends the dedicated
`q_ko_hash_pass` query to the real service:
`GET /retrieve?query=...&policy=baseline_budget&top_k=0`.

```text
query_id: q_ko_hash_pass
text_sha256: 92d4fa696f202f3ffd02b2b2947ec3604d2e0646d9a82d326b90ebbe42743742
policy_echo: baseline_budget   ranker: vector   degraded: false
retrieve_ms: 57.024   count: 3   timeout_or_error: None
selected_lesson_ids: ['L11', 'L21', 'L19']
target_selected (L01): False
```

**L01 is not selected by the final policy.** This is recorded as an open
retrieval failure, not relabeled PASS. `q_ko.txt` ends `overall: FAIL (open)`.

### 8.3 Exact remaining failure (why a lexical/tag boost cannot fix it)

The probe also runs general, non-L01-specific lexical diagnostics on the same
row set and query:

```text
query_token_count: 11
query_ascii_token_count: 0
query_hangul_token_count: 11
bm25_top5_lessons: []
target_bm25_rank: null
target_tag_domain_overlap: 0
max_tag_domain_overlap: 0
```

The query is 100% Hangul (11 tokens, 0 ASCII). The target lesson `L01` is
English and its `tags`/`domain` (`hash`, `core-model`, `embedding`,
`verification`) share **zero** tokens with the query. FTS BM25 returns no
match and every lesson's tag/domain overlap is 0. So the miss is a
**cross-lingual semantic gap** (Korean query vs English lesson), not a missing
lexical or tag boost: adding one here would not select `L01` either. No
session/query id is special-cased.

### 8.4 General lexical/tag-boost tests (synthetic, no hardcoding)

`tests/experience-service/test_lexical_tag_boost.py` pins the general lexical
path with synthetic rows and no corpus lesson ids:

```text
test_trigger_token_match_surfaces_row ... ok
test_tag_token_match_surfaces_row ... ok
test_domain_token_match_surfaces_row ... ok
test_no_shared_token_yields_no_lexical_match ... ok
Ran 4 tests in 0.015s
OK
```

The last test makes the cross-lingual shape explicit: a Hangul query against
an English row shares no token, so the lexical path correctly returns
nothing. This documents the mechanism instead of hiding it.

### 8.5 Guard-denied paths, timeouts, and scope

- Guard-denied paths: none. An earlier attempt to write a helper script under
  `%TEMP%` was denied by the write-scope guard; the helper was placed under
  `tests/experience-service/` instead. `cold_start_probe.py` now keeps its
  runtime DB under `artifacts/experience-performance-2026-12-05/`, so no
  `AppData`/`Temp` write happens.
- Timeouts: none in the two probes. The only non-under-10 s wait is the
  one-time model load before `/health` (startup, not the `/retrieve` bound).
- `service.py` / `install.ps1`: unchanged (not needed).
- No `git commit`, `push`, `reset`, `clean`, or history change.
- No raw query text is written to tests or artifacts; only `query_id`,
  `text_sha256`, selected ids, scores and timings are stored.


## 9. w39 bilingual query expansion fixes DEF-1 (run `run_inst_bf5a6c9b032e417eab11_5`)

- task: `w39` (wave 1, profile `write`).
- files: `scripts/experience-system/service.py`,
  `tests/experience-service/q_ko.test.py`,
  `artifacts/experience-performance-2026-12-05/q_ko.txt` (+ `q_ko.json`).
- No `git commit`, `push`, `reset`, `clean`, or history change was made.

### 9.1 What changed

`service.py` now has a general bilingual term map
`BILINGUAL_TERM_MAP` (Korean technical term -> English retrieval terms) and
`expand_query(text)`. It is applied on the retrieval path only:
`_retrieve_legacy` embeds the expanded text, and `_retrieve_policy` embeds
the expanded text and also sends it to the BM25 ranker and the reranker.
The response `query` field still returns the original text. The map covers
hash / embedding / embedder / model / pass-path / actual / compute / check /
verify / vector / serving / lexical / latency / selection / injection / auto /
truncate and more. It is not keyed by query id, session, or lesson id; any
query containing these terms is expanded the same way.

`_FtsBm25.rank` is intentionally unchanged, so the lexical unit tests keep
their meaning and the expansion cannot hide a lexical gap.

### 9.2 q_ko_hash_pass over the production HTTP path

Command: `python tests/experience-service/q_ko_probe.py`. Real service, real
model, `GET /retrieve?query=...&policy=baseline_budget&top_k=0`.

```text
query_id: q_ko_hash_pass
text_sha256: 92d4fa696f202f3ffd02b2b2947ec3604d2e0646d9a82d326b90ebbe42743742
policy_echo: baseline_budget   ranker: vector   degraded: false
retrieve_ms: 65.438   count: 3   timeout_or_error: None
selected_lesson_ids: ['L01', 'L02', 'L03']
L01 score 0.591082 (rank 1)
target_selected (L01): True
overall: PASS
```

### 9.3 New test: q_ko.test.py

`tests/experience-service/q_ko.test.py` pins both contracts. The expansion
tests assert hash/embedding/model/pass are mapped, an English query is
unchanged, and two different Korean phrases get the same additions. The
retrieval tests read the exact frozen q_ko query and its declared target from
the dataset at runtime, seed the corpus through `service.learn`, and call
`service.retrieve(..., policy=baseline_budget)`. One test asserts the target
is selected; a second asserts the raw (unexpanded) query does **not** select
it while the expanded query does, so the selection is attributable to the
term map, not a query-id or lesson special case. Raw query text is never
written to the test.

Exact output (this turn):

```text
python tests/experience-service/q_ko.test.py -v
test_english_query_is_unchanged ... ok
test_expansion_is_general_across_phrases ... ok
test_required_terms_are_mapped ... ok
test_exact_q_ko_query_selects_target_through_expansion ... ok
test_unexpanded_query_does_not_select_target ... ok
Ran 5 tests in 27.958s
OK
```

Regression suites (this turn):

```text
python tests/experience-service/policy.test.py -v      -> Ran 15 tests, OK
python tests/experience-service/test_lexical_tag_boost.py -v -> Ran 4 tests, OK
python tests/experience-service/service.test.py -v     -> Ran 5 tests, OK
python -m py_compile scripts/experience-system/service.py -> OK
```

### 9.4 Not claimed

- The other Korean dataset queries (q_ko_lexical, q_ko_bge_latency,
  q_ko_e2e, q_ko_e5_model, q_ko_checkpoint, q_ko_dbsize, q_ko_topcap,
  q_ko_trunc, q_ko_candidate, q_ko_max64, q_ko_render) were not re-measured
  in this task; only q_ko_hash_pass is claimed.
- The expansion is a lexical term map. It does not prove general cross-lingual
  semantic retrieval quality beyond the mapped terms.
