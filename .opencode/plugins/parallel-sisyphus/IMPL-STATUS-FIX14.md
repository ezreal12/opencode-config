# IMPL-STATUS-FIX14

Defect: checklist N2 + N3 (design 5.24.4 paths 2-3), e2e-out/11 M3 control #7. The note timer (note_busy_wait, 60 s) sent a noReply prompt without looking at the child. A child that entered ps_wait / ps_ask meanwhile was not released.

## Changes (core.mjs)
- `fireNote` (new, ~3554-3566): ps_wait open -> `deliverInline` (journal `delivering` path=tool, release with `parent_message`, full text); ps_ask open -> keep the message in the inbox and arm the check again (it rides the answer / timeout result; an ESC-cancelled ask falls to the old noReply on the next period); message already in flight on a tool result -> do nothing (no second copy); otherwise the old noReply prompt.
- `fireTimers` note branch (3597) calls `fireNote`.
- `ctlRetransmit` (1664): a resend is held while the child sits in ps_wait / ps_ask (defence).

## Audit of delayed / asynchronous send paths
| Path | Reachable with an open ps_wait / ps_ask? | Action | Test |
|---|---|---|---|
| note timer (`fireTimers` note) | YES (the defect) | fixed (`fireNote`) | N2, N3 x2, ESC, busy, idle, tool-result tests |
| `ctlRetransmit` resume resend | No in practice: wait() sets status busy, a resend needs idle and no assistant step; a turn only starts from the prompt and its first step acks it. Only a stale idle status reaches it | defensive guard added (hold the resend) | audit test (forces stale idle) |
| held-message flush on resume (`resumeNode`) | No: pause releases the waiter and the ask, `wait()` returns `paused` while paused, the session is aborted | none needed | paused/held test |
| `askto` timer | Not a send (only the `ask_unanswered` signal) | none | - |
| `retry` timer (RESEND) | Not a control message; sent after a provider error, no open tool call | none | - |
| `stop` timer | Abort, not a send | none | - |
| ask noReply at queue time (busy child) | Immediate path, checked by `deliverInline` first; later `wait()`/`ask()` use `unseenControl` (P1) | none | existing P1 tests |

## Answer to a blocked / conflict child (M3 shape) - fixed
core.mjs ~2862-2868: the `awaiting blocked|conflict|ask` branch of `answer` now calls `deliverInline` first (child in ps_wait -> released with parent_message and the framed text, path tool); otherwise the plain prompt as before. A child in ps_ask is handled by the earlier `asks.has` branch (tool_result).

## Audit at queue time (every action x child state)
| Action | child in ps_wait | child in ps_ask | busy / idle |
|---|---|---|---|
| note | deliverInline (ok) | queued, rides the answer (ok) | 60 s timer then noReply (fireNote) / prompt |
| ask | deliverInline (ok) | queued, rides the answer (ok) | noReply / prompt |
| redirect | deliverInline (ok) | ask ends with instruction (ok) | prompt |
| stop | deliverInline (ok) | ask ends with instruction (ok) | prompt |
| answer (awaiting blocked/conflict) | FIXED (was prompt) | tool_result (ok) | prompt |
| answer (nothing pending) | refused no_pending_question | - | - |
