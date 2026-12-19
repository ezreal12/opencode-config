# IMPL-QUESTIONS-FIX10-D12

Points found while extending d1.mjs / d2.mjs (fix pass 10). None needs a change in common.mjs.

1. Checker I6 / I17 and a really deleted session (D1 step "K8 gone session"). The step does `DELETE /session/<id>` on the real server (SSE has `session.deleted`
   for it). The checker owner must treat a session with a recorded `session.deleted` (`m.deletedSids`, checks.mjs:160) as explained in:
   - I6 (cost / DB row): the DB row is gone, cost is 0 while the plugin booked the cost it saw. Skip the session when `m.deletedSids.has(sid)`.
   - I17 (control text must show in the child's session): a control text for a deleted session can never show. Accept `control.unreachable` with
     `reason: "session_gone"` (same cseq) as the explanation, or skip when `deletedSids.has(to)`.
   - control.queued `to` in the DB (checks2.mjs:884) already allows `deletedSids`.
   The step sends nothing to the gone session; the one failed `runtime.prompt` call (path B, a note written after the deletion) is not logged as swallowed.
   Status: in the FIRST D1 run (e2e-out/fix10/d1-run1) the generic check failed with exactly this I6 message (gn1, gn2: journal cost vs DB 0). In the second run
   (e2e-out/fix10/d1) the checker passed it (the checker owner's change arrived in between), so nothing more is open here unless that change is reverted.
2. K14: the literal state "starting + pause mark + first prompt not sent" is not reachable through the public API (every command, including control, runs
   through the one serial queue, core.mjs:1056 / 2576; launch() holds it from attempt.started to the first prompt). The driver proves the two reachable
   halves instead (see IMPL-STATUS-FIX10-D12.md). If the lead wants the literal state, it needs a core hook, not a driver or checker change.
