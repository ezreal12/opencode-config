# IMPL-STATUS-FIX12 (checker owner)

Scope: e2e/checks2.mjs (I17), e2e/checks5.mjs (Q4), e2e/scenarios.mjs (M4 C14), test/e2e-checks12.test.mjs (19 tests), CHECKER-CHANGES.md. No plugin or driver file touched, no commit, no E2E run.

- CK-1 I17: ps_ask ride excluded from the "message appears in the child session" bound (note / ask, strict harness). round 10 M3 now VALID.
- CK-2 Q4: `ps_view comm` with run_id is judged against that run's subtree. round 10 M4 Q4 passes, M2 still VALID.
- CK-3 C14: per session / attempt, `bestOpenMs >= escalate_after + 10 s` and no blocked/flow-caused subtree_unresolved. round 10 M4 C14 passes.

Verdicts (offline): 10/M1-M4 VALID, 10/drivers/d1-d6 VALID, 9/M1-M4 VALID. Unit suite: 1477 pass, 0 fail (1458 + 19).

Decisions: (1) C14 "per attempt" = the last blocked violation of each (run, attempt); an earlier violation of the same attempt is followed by that attempt's own activity, so only the last counts (keeps the fix-pass-10 test where one session probes at +20 s and +50 s and the Run ends at +70 s a MISS). (2) The ask exclusion uses the same interval merge and pause subtraction as askOpenMs. (3) Unknown run_id in Q4 keeps the wide view.
Uncertainties: C14 attempt key falls back to task / from when a signal has no attempt field; in round 10 the probe's window includes the later verify attempt's violations in the same Run (accepted by the task). Q4 does not check the plugin's own pruning of sub-run hops beyond the journal parent links.
