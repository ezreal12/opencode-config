# IMPL-STATUS-FIX10-SC (fix pass 10, M4 scenario + checker owner)

No plugin file, no `e2e/drivers/*`, no docs/checklist file was edited. No LLM/E2E run. Not committed.

## Files

- `e2e/scenarios.mjs` (M4 section: limits, `rev`, `seed`, `seedFor`, `prompt`, coverage C14/C15, invariant M4-siblingaudit, helpers `blockedViolationWindow`, `siblingChangesDuringSubrun`, `siblingAuditReports`)
- `e2e/harness.mjs` (`meta.scenarioRev`), `e2e/checks.mjs` (I6, I10, `seedFor` in `runChecks`), `e2e/checks2.mjs` (I17, `sessionGoneRecords`/`sessionReallyGone`, `BASH_WRITE` redirect)
- `test/e2e-checks10.test.mjs` (new, 26 tests), `CHECKER-CHANGES.md` (appended section), `e2e-out/10/x6-grep.txt` (new)

## Task 1 - K6d strength (C14)

- `escalate_after` of M4: 90 s -> 25 s (`M4_ESCALATE_AFTER`, passed through `scn.limits` -> `PS_LIMITS_JSON` like M3; it is the Run's own value, `core.mjs` reads `limits.escalate_after`).
- Seed: `scripts/pause.mjs` (waits N s, no file change). Prompt: the probe worker runs `node scripts/pause.mjs 40` after its three probes (bash timeout >= 120000). The verify wave follows, so the sub-run stays open well over the needed 35 s.
- C14: for each Run with guard-blocked `scope_violation`, open time from its LAST blocked violation to its own end state (else end of evidence) >= `escalate_after + 10 s`, and zero `subtree_unresolved` whose cause is a blocked violation or a flow/information signal. Real escalations (cause `blocked`, `question`, ...) do not fail it. Detail prints per-run open time and the `subtree_unresolved` totals.
- Round-9 shape fails it: blocked at last +69 s of open time, need 100 s with the old limit.

## Task 2 - Q9 strength (C15 + M4-siblingaudit)

- Prompt: css is a separate Task, NOT chained after `posts`, started at once but its worker first runs `node scripts/wait-for-posts.mjs` (polls `blog/posts/*.html` for the footer sign, max 540 s, no file change), then edits style.css. So the edit lands after the first post edit of the sub-run (inside the sub-run's lifetime).
- C15: completed edit/write/patch (or shell write naming the file) by a session outside the sub-run, on a file outside the owning task's `write_scope`, present in the final project diff, between the sub-run's creation and its first `integrating`.
- M4-siblingaudit (invariant): `scope_audit:` files in `run.state` problems / `run_done` signal / `ps_view report run_id=<sub-run>` outputs must lie inside the owning task's scope.
- C4 ('exactly the three posts and the stylesheet') is unchanged; the helper scripts are seed files nobody changes.

## Task 3 - checker fixes

- (a) `sessionReallyGone(m, sid)` = not in the DB AND a `control.unreachable{reason:session_gone,to:sid}` record. I6 skips such a session, I10 skips it, I17 accepts `control.queued` to it and skips DB-side rules for controls covered by the record's `cseqs`. A `session_gone` record for a session still in the DB is an I17 violation. Without the record: I6, I10, I17 still flag (tested).
- (b) bash_writes: redirects with a descriptor and to NUL are recorded; only `/dev/null` and `2>&1` are silent.
- (c) `e2e-out/10/x6-grep.txt`: same term list/files as round 8; counts identical; verdict line `X6 = PASS`.

## Round-9 offline re-check (`--no-write`)

| Evidence | Verdict | Notes |
|---|---|---|
| 9/M1 | VALID | |
| 9/M2 | VALID | |
| 9/M3 | VALID | |
| 9/M4 | VALID | C14 and C15 print `NOT TESTED by this evidence (scenario revision 0 < 10)`; M4-siblingaudit PASS. Forced to revision 10 the round-9 M4 evidence FAILS C14 and C15 (this is why the new run is needed) |
| 9/drivers d1, d2, d3, d4, d6 | VALID | |
| 9/drivers d5 | VALID | MAJOR I15 note (FAIL-bodied done), as before |

## Tests

`node --test "test/*.test.mjs"`: 1451 tests, 1451 pass, 0 fail (1420 before; 26 are in the new file, the rest of the growth is other agents' tests in the shared worktree).

## Decisions and uncertainties

1. **Gate by `meta.scenarioRev` (decision).** The frozen round 6/7/8 tests (not mine to edit) require M4 VALID on old evidence, and the task says round-9 M4 legitimately lacks the new items. So C14/C15 are required only for `scenarioRev >= 10`; older evidence passes them with a title `NOT TESTED ...` (a passed item prints only its title). If the lead prefers old evidence to be `NO_COVERAGE`, change `m4RevOf(m) >= M4_REV` branches to `ok: false`; that would break the frozen-evidence tests of round 7/8 (they would need updating by their owner).
2. **`seedFor(meta)`.** Adding seed files made round-1 M4 evidence (no manifest) show two 'deleted' files (I4 instead of I14 in the old tests). Fixed by `runChecks` calling `scenario.seedFor(meta)` before `scenario.seed()`.
3. **LLM relay risk.** The pause and wait scripts depend on the root/middle agent relaying the instruction to the right worker. If a worker skips them, C14/C15 fail as coverage (re-run), never as an invariant. The 25 s limit could also provoke a legitimate escalation of some other open cause in M4 (none is expected: M4 has no asks/blocks); C14 only fails on K6d-class causes, I19 judges the others.
4. **css wait budget.** `wait-for-posts.mjs` waits up to 540 s; the prompt asks for bash timeout >= 600000. If the worker keeps the 120 s default, the tool call is killed and the css edit may land early (C15 then fails, coverage re-run). Write profile `tool_running_max` is 1,200,000 ms, so the plugin does not treat it as stalled.
5. **I10 also accepts `session_gone`** (not requested): the same deleted session would otherwise fail 'child session is not in the DB'.
6. **C14 uses the LAST blocked violation** of the Run (conservative: every blocked violation then had at least that much open time) and ignores pauses (M4 has none).
7. Mixed finding: the first heredoc-based edits lost backslashes in this shell tool; all regexes were re-checked by running them (`bashWriteKind` table in the tests).
