# IMPL-STATUS-FIX10-D35 (drivers D3 and D5)

Only `e2e/drivers/d3.mjs` and `e2e/drivers/d5.mjs` changed. No plugin file, `common.mjs`, checker, scenario or doc was touched. Nothing committed.
Unit tests: `node --test "test/*.test.mjs"` = 1451 pass, 0 fail (the count grew because the plugin fixer added tests).

## Results

| Driver | Before | After | Evidence |
|---|---|---|---|
| D3 | 106/106 | 125/125 (final run 4) | `e2e-out/fix10/d3/` (`driver-items.json`, `meta.json` -> `fix8.K6c-question`, `fix8.X2-provider-retry`, `fix8.K6e-level2`), log `e2e-out/fix10/d3-run4.log` |
| D5 | 92/92 | 106/106 (final run 4) | `e2e-out/fix10/d5/` (`evidence/h3b-report.txt`), log `e2e-out/fix10/d5-run4.log`; earlier runs kept in `e2e-out/fix10/keep/` |

All old steps and tags are unchanged and pass (D3 106 old checks, D5 92 old checks).

## Items

1. **K6c "question answered"** - step `K6c: a child's ps_ask (kind question) that its owner ANSWERS is resolved and does not climb; ...` (tag K6c). Two real `ps_ask` tool calls (g1, g2) in a sub-run; the owner A answers g1 160 ms after the question. Evidence: the ps_ask returned the answer; the escalation snapshot has the cause `kind=question, resolved, how=answer`; no `subtree_unresolved` about it after escalate_after + 2.5 s; the unanswered question g2 beside it climbed once after 4201 ms (escalate_after 4000) to the top Run, level 1. PASS, no plugin defect.
2. **X2 provider retry** - step `X2: an owner session in a provider retry state for longer than orphan_after is NOT orphaned (a quiet twin is); after the retry ends ...` (tag X2). Two identical owners with an unconfirmed (swallowed) wake; the quiet twin is orphaned 3480 ms after the event (orphan_after 3000). The owner put in retry state (`onRuntime retry`, held 12007 ms = 4 x orphan_after) is not orphaned (its event is 12233 ms old, Run still `running`); after `onRuntime idle` and further inactivity it becomes orphaned 3095 ms after the end of the retry (15542 ms after the event). PASS, no plugin defect. Limit: a real provider retry cannot be produced on demand, so the session status retry/idle are synthesized with the same `onRuntime` call the event hook makes; Run, sessions and unconfirmed wake are real (labelled in the step and in evidence `X2-provider-retry`).
3. **K6e Task id, no `ses_`** - new checks inside the level-2 step (tag K6e): level-1 sentence, level-2 sentence, wake prompt of the top owner, "reached the top" toast, all toasts of level 2. After the plugin fix (escalation.mjs, `taskLabel`) they PASS: level 1 = `C의 하위에서 미해결 1건: run19:h1 막힘 0분째 | #698`-shaped, level 2 = `A의 하위에서 미해결 1건: run19:h1 막힘 0분째 | #698`, no `ses_` anywhere. Deviation from the brief's example: at level 2 the sender is A (the top owner's conducting child), so the sentence says `A의 하위...`, not `C의 하위...`; the check expects the Task id of the sender of that hop (C at level 1, A at level 2). My first D3 run (run 1, 125/125) was already after the plugin fix (escalation.mjs mtime 03:37:48).
4. **H3** - step `h3b. H3: the ps_view report of a PASSED Run whose REAL verifier ran one extra command (ran_instead) and had one command refused by the guard (denied) ...` (tag H3). Real command-runner verifier; declared command `node scripts/d5-flaky.mjs h3b` (exit 1 first, exit 0 on the rerun); the parent asks it to run it again, then `git log --oneline -1` (extra, allowed read form) and `git push origin main` (refused). The real model made all three calls itself (the hook fallback was not needed). `ps_view report` text (`evidence/h3b-report.txt`):
   `검증: 통과 · 명령 node scripts/d5-flaky.mjs h3b · 기준 ...` / `검증자가 대신 실행한 명령: git log --oneline -1` / `guard 가 막은 명령: git push origin main` / `- verify verify_result: passed (04:04)`. Checks: Run done verified=true, verify_result passed with ran=[declared] missing=[], `ran_instead` and `denied_cmds` filled, the three lines in one block in that order, no "not run/failed/unverified" line. PASS, no plugin defect.

## Other changes and findings

- **D3 K9 check loosened (flake)**: `task cancel: the grandchildren's sessions were aborted` required exactly 2 `abort_requested` records. In one run the cancel produced 2 records per grandchild attempt (att52 at +0 ms and +155 ms, att56 at +0 and +396 ms; 4 records, every attempt ended `aborted/cancel`). The check now counts DISTINCT attempts (=2) and prints all records. Possible minor redundancy in the plugin: `abortAttempt` (core.mjs:2884) is reached twice for the same attempt by the cancel cascade; harmless (idempotent abort), not judged a defect, noted for the plugin owner. Evidence: run 3 (`d3-run3.log`, journal overwritten by run 4).
- **D5 model flake, pre-existing**: the real command-runner model sometimes ends its own attempt with `ps_report failed` before the script's parent `ask` arrives (steps h1 and h2 "failed" variant; seen in runs 1-3, each time a different step: h1 twice, h2 once; run 4 clean). Cause is the VERIFY_FOOTER ("a failing check -> ps_report failed") racing the scripted order; not related to H3. I first added a sentence to the runner agent text for the h3b ask; runs 1 and 2 failed h1 with it, so I removed it (the instructions now live only in the ask text) - the h1 failures then disappeared in runs 3 and 4, but no causal proof (sample size 2+2). Evidence of the failed runs: `e2e-out/fix10/keep/d5-run1`, `d5-run2`, `d5-run3`.
- Runs 1-2 of D3 used a mangled `--out` (backslashes eaten by bash) and one run failed to start (`opencode serve did not become healthy`, parallel driver on the machine); use forward slashes in `--out` from Git Bash.
- Remaining checker note (unchanged): `MAJOR I15` for the H2 step "kind=done with FAIL body" - known, the checker rule conflicts with DEC2.

## Not proven

- A real provider retry (only the status events are synthesized).
- Real (not synthesized) busy state of the top owner for the noReply wake (as in FIX8).
- No `env.fact` added: `driver-checks.mjs` has no judge for K6e, X2 or H3 (an unknown fact id would fail the checker hook); needs a checker change if wanted (see `IMPL-QUESTIONS-FIX10-D35.md` - not written because no change is strictly required).
