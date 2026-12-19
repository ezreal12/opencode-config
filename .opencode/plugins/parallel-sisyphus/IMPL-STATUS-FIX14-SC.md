# IMPL-STATUS-FIX14-SC (M3 C5/C10 scenario, Q2/Q1 matching, M2 note)

Files changed: `e2e/scenarios.mjs`, `e2e/checks5.mjs`, new `test/e2e-checks14.test.mjs` (19 tests), `CHECKER-CHANGES.md` (Fix pass 14 section), this file; one row of `test/e2e-checks5.test.mjs` (`4/M2`, see below). Nothing committed. No LLM / E2E run.

Unit tests: `node --test "test/*.test.mjs"` 1517 pass, 0 fail (includes the 19 new tests and plugin tests of other agents; a mid-edit run of the other agent showed 6 unrelated plugin-test failures that were gone on the next run).

Offline verdicts (`node e2e/checks.mjs <dir> --no-write`):
| Evidence | Verdict | Note |
|---|---|---|
| 11/M1, 11/M2, 11/M4 | VALID | |
| 11/M2.attempt1 | NO_COVERAGE (was INVALID: Q2) | C5 missing (run_token used); C11 now passes |
| 11/M3.attempt2 | NO_COVERAGE | C5, C10 missing: no scenarioRev, old rules, the run did not cover them |
| 11/M3 | INVALID | I17 only (unrelated) |
| 10/M1..M4 | VALID | |

See CHECKER-CHANGES.md "Fix pass 14" for the per-task changes.
