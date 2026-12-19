# IMPL-STATUS-FIX8-D3 (driver D3, round-8 audit gaps)

Only `e2e/drivers/d3.mjs` changed (helpers are local to it). No plugin file, no `common.mjs`, no checker, no doc was touched. Nothing committed.
Run: `node e2e/drivers/d3.mjs --out ...\e2e-out\fix8\d3` (port 14987). Result of the final run: 106/106 checks, exit 0 (before: 37). Unit tests: 1366 pass.
Evidence: `e2e-out/fix8/d3/` (`driver-items.json` lists every check per item; `meta.json` -> `fix8` holds the measured numbers; logs `e2e-out/fix8/d3-run*.log`).

## New steps (6, driver now has 17 steps)

| Step | Item | Evidence (measured) | Result |
|---|---|---|---|
| K6c: answer, redirect, stop, retry and cancel by the owner each resolve their own cause (one cause per action) ... | K6c | 5 causes (blocked/conflict/blocked/failed/blocked), each acted on 96-222 ms after the cause (escalate_after 4000). The control cause (only 2 x `ps_view`) climbed after 4379 ms; none of the 5 climbed, and the supervisor's journaled escalation snapshot marks them resolved with how = answer / redirect / stop / retry / ended (cancel: the attempt end settles it just before the cancel action is recorded, both are the owner's cancel) | PASS |
| K6e: a cause nobody handles climbs a second level ... | K6e (a), (c) | level 1 after 4218 ms in A's sub-run (task C), level 2 after another 4010 ms in the top Run (task A), exactly 2 signals for the cause; a cause C answered itself never climbed; no grandchild text in the sentences; idle top owner (not in ps_wait) got a real wake prompt (`noReply:false`) + toast "PS: unresolved problem reached the top" + "PS: 하위 트리 미해결 1건"; with core status busy (synthesized) the next level-2 wake was a `noReply:true` prompt and was resent as a real prompt when the owner rested | PASS |
| K6e: while the owner has a ps_ask about the cause open ... | K6e (b) | real `ps_ask` tool with `about` open for 12143 ms (> 2 x escalate_after): covered cause did not climb, the uncovered cause beside it climbed after 4016 ms, the supervisor holds a clock pause (reason ask, key = cause), cause still unresolved; after the owner's `answer` the covered cause climbed 3856 ms later (clock resumed) | PASS |
| K9: cancel of the failed conducting child's task by its owner cancels the frozen sub-run ... | K9 | A reported failed -> sub-run `frozen`, one `subtree_unresolved` (frozen: [sub]); `control cancel A` -> sub-run `cancelled`, both grandchildren `aborted/cancel`, 2 `abort_requested`, 0 prompts to A after the cancel, sub-run never left `cancelled` | PASS |
| K9: cancel of the whole top Run by the owner also cancels the frozen sub-run ... | K9 | same checks with `control cancel` without target; top Run cancelled too | PASS |
| X2: an owner session that rests for orphan_after with an unconfirmed immediate event is marked orphaned ... | X2 | O7 (wake prompts swallowed, session alive: GET 200) -> `run.state orphaned` 3201 ms after the unconfirmed blocked event (orphan_after 3000); contrast owner O8 that answered its wake: never orphaned, wake confirmed; new top-level session sees the orphan in `ps_view runs` (not the contrast Run), adopts with `orphan:true`, `adopted_orphan` journaled with previous/owner | PASS |

Existing 11 steps and their tags are unchanged and still pass (checker hooks R9, R12n, R13, K6c included).

## Findings while building (no plugin defect)

- Not a defect, but a driver trap: `event-map` forwards session events only for sessions that already own a Run (`isPsSession`). An owner that rests BEFORE its Run exists is treated as `busy` by the core for ever, so its wakes go out as `noReply` and X2 inactivity cannot happen. The new steps let the owner rest AFTER `ps_start`, as in real use (a turn contains `ps_start`).
- `cancelTask` on an already failed leaf task (no live sub-run) answers `attempt_not_active`, so for a failed leaf only `retry` (or A's `ps_report about`) resolves the cause; design 5.24.6 lists `retry`·`cancel` for failure kinds. In practice a failed leaf has nothing left to cancel, so I did not test it as a defect and used a working blocked child for the `cancel` case (core.mjs `cancelTask` L2970-2975). Mentioned only so the checker owner knows.
- K6c `cancel`: the cause is settled with how=`ended` (endAttempt runs before `recorded()`); accepted as the owner's cancel.

## Could not prove

- The noReply wake of a busy top owner needs core status `busy`; the real session is not generating, so `onRuntime(busy)` is synthesized (labelled in the step and evidence `K6e-top-wake-busy`). The prompt itself is a real server call.
- No `env.fact` was added (driver-checks.mjs has no judge for K6e/K9/X2, an unknown fact id would fail the checker hook).
