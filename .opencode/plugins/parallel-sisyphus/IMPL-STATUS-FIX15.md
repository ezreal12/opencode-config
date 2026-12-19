# IMPL-STATUS-FIX15

Defect (e2e-out/12 M3; checklist K6c, design 5.24.4 / 5.24.6): blocked, then a `progress` report cleared `att.awaiting`, so the owner's `ps_control answer` fell through `answer()` to `no_pending_question`, although the cause was still open.

## Change (core.mjs; progress clearing of `awaiting` left as is)
- New reducer field `att.openCause` (`"blocked" | "conflict" | null`), replay-safe (derived from journaled events only).
  - set: `attempt.report` blocked/conflict (core.mjs:612)
  - NOT cleared by progress (comment at :610)
  - cleared: `control.queued` answer/redirect/stop (:629, same set that RESOLVES gives for blocked/conflict), terminal report (:617), `attempt.ended` (:621)
- `answer()`: paused branch accepts when `awaiting || openCause` (:2850); the blocked/conflict/ask branch also fires on `openCause` (:2864) and is handled exactly like awaiting==="blocked" (deliverInline for a child in ps_wait with the full framed text, else plain prompt).
- The cause is resolved how=answer by the existing `recorded()` -> `resolveCauses(RESOLVES.answer)`, which is keyed by task, so no change was needed there.
- tools.mjs:86 `no_pending_question` wording only: names question / blocked / conflict still open, and says progress does not close it.

## Decisions
- Escalation tracker (`esc`) is NOT used as the source of truth: `trackEscalation` skips runs whose owner is a top-level session (no parent), so the root's answer to a top-level child would find no cause there. The attempt-level `openCause` works at every level.
- Two open causes: one answer resolves ALL open blocked/conflict/question causes of that attempt (existing RESOLVES semantics, keyed by task). A second answer is refused `no_pending_question`.
- Answer with no open cause: still refused. Permission-answer path also queues a control.queued answer and therefore clears `openCause` (accepted edge; permission and blocked together is not a real flow).
- redirect / stop already resolved the cause after progress (resolveCauses is task-keyed, independent of `awaiting`); cancel ends the attempt first so the cause shows how=ended; retry on a still-running child is refused still_running (existing rule). No fix needed; tests added.

## Tests: test/fix15.test.mjs (17 tests)
blocked/conflict + progress + answer (ps_wait full text, busy prompt, idle prompt), how=answer + no subtree_unresolved, control (without answer it climbs), no-cause refused, single use, two causes, redirect/stop close the cause for answer, redirect/stop/cancel resolution after progress, retry still_running, paused hold/refuse, done ends the cause.
Full suite: `node --test "test/*.test.mjs"` -> 1534 pass, 0 fail (was 1517). No existing test changed.
