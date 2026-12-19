# IMPL-STATUS-FIX9 (round 8 findings W7, K10, K8)

Tests: `test/fix9b.test.mjs` (10 tests; `core.fix9.test.mjs` already belongs to the W9 fixer). Suite: 1409 pass, 0 fail (was 1399). No existing test changed.

## W7 - path normalization at plan time (core.mjs)
- `validatePlan` now checks every task `write_scope` pattern (any profile, top-level plans and sub-run plans) with `normalizeRel` from `scope.mjs` (the function the guard uses). A `null` result adds `schema_invalid` (task id set) with a message that names the pattern: `write_scope pattern "<p>" is refused: it must be a path inside the project (no "..", no "~", no absolute path outside the project root)`.
- `ctx.projectRoot` (= `root()`) is passed from `plan()`; `normalizeRel` is added to the `./scope.mjs` import.
- A sub-run plan with such a pattern gets both `write_scope_outside_parent` (inheritPlan) and `schema_invalid`.
- Design ambiguity: design 5.24.17/5.24.19 define no error code for this, so the existing generic plan-field code `schema_invalid` is used.

## K10 - [still_paused] count (tools.mjs)
- `situationDetail` returns `남은 일시정지 항목 N개.` for `still_paused` when `res.remaining` is an integer. `errorLine` already appends `situationDetail`, so both the single-result and the `results[0]` paths show it. No holder is named; other error lines are unchanged.

## K8 - delivery to a gone session (core.mjs)
- New `ctlGone(d, att)`: journals `control.unreachable` with `reason: "session_gone"` (plus run/task/att/to/cseqs/tries/purpose as the ack_max path) and sends the owner the same info event as the existing unreachable path (`control_unseen`, class info; via `signalRun` if no attempt record). Marks the open ledger entry `noted` so the unseen sweep does not report it twice.
- `ctlRetransmit`: for every ledger entry (retx or not) whose session is in `deletedSessions` it calls `ctlGone` while the attempt is `working`/`starting` (before this change a held/unconfirmed resume was dropped silently); for an attempt that already ended the entry is just removed (control moot).
- `ctlPrompt`: a non-retx prompt that fails for a deleted session also calls `ctlGone` at once (the caller still gets `delivered: queued, warning: prompt_failed`). A failing prompt to a LIVE session is unchanged (no unreachable).
- Nothing is ever sent to the gone session.

## Not done / limits
- Messages held in `att.inbox` of a paused attempt whose session is deleted are not separately journaled (they never entered the ledger).
