# IMPL-STATUS-FIX8-CHECKERS (fix pass 8, checker fixer for the E2E harness)

Scope: `e2e/checks.mjs`, `checks2.mjs`, `driver-checks.mjs`, `drivers/common.mjs`, `test/e2e-checks8.test.mjs` (new), `CHECKER-CHANGES.md` (section "fix pass 8"), `e2e-out/8/x6-grep.txt` (new). Not touched: `docs/**` (checklist read only), `e2e/scenarios.mjs`, `e2e/drivers/d1..d6.mjs`, `core.mjs` and every other plugin file, other tests, `e2e-out/8/**` evidence (every re-check used `--no-write`). Nothing committed. No LLM / E2E run.

| Task | State | Where |
|---|---|---|
| T-D1 I17: driver-played child, control in driver-calls.jsonl | done | `checks.mjs` (loader), `checks2.mjs` |
| T-D2 I17: prompt swallowed on purpose, proof in probe-prompts.jsonl | done | `checks2.mjs` |
| T-D4 I11: driver ESC (window + driver_esc + user_interrupt) | done | `checks.mjs` |
| T-D5 checks.json carries the explained result; explainedByEsc tightened | done | `driver-checks.mjs`, `drivers/common.mjs` |
| T-D6 meta.harness / hashes for drivers | evaluated: NOT recorded (strict V1 / V8 false violations); pinned by a test | CHECKER-CHANGES.md |
| X6 polling wording search | done, raw output saved | `e2e-out/8/x6-grep.txt` |
| V10 answers (M1-content, D3 I7, D6 I7) | written, claims verified against evidence (one correction for D3) | CHECKER-CHANGES.md |

Tests: `node --test "test/*.test.mjs"` -> tests 1396, pass 1396, fail 0 (of which `test/e2e-checks8.test.mjs`: 30).
Offline verdicts: D1, D2, D4 VALID (were INVALID); D3, D5, D6, M1-M4 VALID.
