# IMPL-STATUS-FIX7-CHECKERS (fix pass 7, checker / scenario fixer)

Scope: `e2e/checks.mjs`, `checks2.mjs`, `checks6.mjs`, `m3.mjs`, `scenarios.mjs`, `test/e2e-checks6.test.mjs` (3 assertions), `test/e2e-checks7.test.mjs` (new), `CHECKER-CHANGES.md`. Not touched: `docs/**` (checklist read only), `core.mjs`, `cmdnorm.mjs`, other `test/*.test.mjs`, `e2e-out/**` (every re-check used `--no-write`; `checks.json` mtimes unchanged). Nothing committed.

| Task | State | Where |
|---|---|---|
| T-M2 I17: note / ask during ps_ask rides with the answer (N3) | done | `checks2.mjs` |
| T-M3a endViolations: normal done after resume + own step is not an end by the pause | done | `m3.mjs` |
| T-M3b v2.1-only invariants (I21, I22, I23) as info; I22 accepts attempt.verify_refused | done | `checks.mjs`, `checks6.mjs` |
| T-M3c C5 / C10 coverage, drivers named, M3 prompt (no `about`) | done | `scenarios.mjs`, `checks.mjs` |
| T-M1a carried-over batch tail is not early | done | `checks2.mjs` |
| T-M1b M1 scenario staggered | done (not runnable offline) | `scenarios.mjs` |
| side finding: a scenarios.mjs that fails to load is CHECKER_ERROR | done | `checks.mjs` |

Tests: `node --test "test/*.test.mjs"` -> tests 1366, pass 1366, fail 0 (of which `test/e2e-checks7.test.mjs`: 29).
Details, decisions and the demotion table: `CHECKER-CHANGES.md` "fix pass 7".
