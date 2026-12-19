# IMPL-STATUS-W2 (core fixer A: delivery / wait / stop routing / ask cancel)

Files touched: `core.mjs` (only the functions named below), `test/core.fix5a.test.mjs` (new, 23 tests), `test/core.deliver.test.mjs`, `test/core.control.test.mjs`, `test/core.fix4.test.mjs` (tests that encoded the withdrawn F4-4 behaviour), `INTEGRATION-LOG.md` (rows F5-A*, F5-C*).
Rows and root causes: `INTEGRATION-LOG.md`, section "Fix pass 5, worker W2".

## Public API changes (for the tools agent W4)

### NEW `core.cancelAsk(sid) -> { ok: true, held: boolean } | { ok: false, error: "not_a_ps_session" }` (synchronous)
Call it when the child's `ps_ask` returns because `ctx.abort` fired and the cause is NOT a pause (a pause already settles the ask with `{answer:null, paused:true}`; calling `cancelAsk` after that returns `{ok:true, held:false}`, harmless).
- `held:true`: the question stays journaled, `awaiting` is cleared, the 600 s timer is off. The parent's `ps_control ... answer` is accepted (`delivered: "held"`) and the text is delivered in the `pending` array of the child's next `ps_report` result, as `{cseq, action:"answer", text}`, or as the `answer` of the next `ps_ask` when it repeats the SAME question text (no `ask_pending`, no second question for the parent). A different question replaces the held one; its stored answers then ride along in that ask's `pending`.
- The abandoned promise of the first `core.ask` resolves with `{answer:null, cancelled:true, pending:[]}`; the tool must not render it.

### Changed return shapes
- `core.control(...)` for `stop`: `delivered` may now be `"ps_wait"` (child released with `parent_message`) or `"ps_ask"` (child's ask settled with the instruction), besides `"prompt"`, `"abort"`, `"queued"`. Same `{ok, cseq, delivered}` shape as before.
- `core.control(...)`: new error `too_long` (`{ok:false, error:"too_long", max:1000}`) for text over 1,000 characters (every action). `ps_control target="runN:task"`: unknown Run -> `out_of_scope` (same as a forbidden Run); existing viewable Run + missing task -> `task_not_found`.
- `core.ask(...)` result for `stop`/`redirect` while waiting: `{answer:null, instruction:{action:'stop'|'redirect', text:'[부모 지시 #n] ...', cseq}, pending:[]}` (redirect existed; stop is new). Other shapes unchanged (`paused:true`, `ended:true`, `timedOut:true`).
- `core.wait(...)`: `reason:"parent_message"` events now also come from `stop`: `{signal:"parent_message", action:"stop"|"redirect"|"note"|"ask", cseq, note:"[부모 지시 #n] <full text, up to 1,000 chars>", cls:"immediate", by:"parent"}`. The tool must render `note` in full (not clipped to 120 chars).
- `core.wait(...)` ordering/release: events are ordered class (immediate > batched > info) then seq. Every queued immediate event and every aged batched event releases the wait, also when a wake prompt already announced it (then the entry has `alreadyNotified:true` and its `seq`/`seqs`; returned once, journaled `consumed`). Info-only never releases. The event that released the wait is always in the first return.
- `pending` lists (`report`/`ask` results, `deliverPending`): unchanged shape `[{cseq, action, text}]`; `text` is the full control text (up to 1,000 chars). W4 renders it.
- TUI toast on the ps_wait release path: `PS: 막힘 1건 · 질문 1건 - 확인 필요` (same text builder as the wake prompt path).

## Assumptions / notes
- `core.mjs` is edited by W3 at the same time. While testing a mutation I copied `core.mjs` to a temp file and copied it back (about 15 s window): if W3 saved an edit in exactly that window it could have been overwritten. W3 should re-check that their last edit is present. All my own edits were re-verified present afterwards.
- Docs still saying "`ps_wait` is released by NEW events only" (CONTRACT-v2.md fix pass 4) are now wrong; the design text 5.24.13 is what the code follows. The lead owns that edit.
- Not exercised on a real server (unit tests only): the stop release paths, `cancelAsk` with a real `ctx.abort`.
- A held ask lives in memory only (a supervisor restart forgets the held question; a stored answer is an ordinary inbox message and survives replay).

## Tests
`node --test "test/*.test.mjs"` at the end of this work (W3 and W4 changes included): tests 1166, pass 1166, fail 0 (baseline 1069). `test/core.fix5a.test.mjs`: 23 tests, all green; 17 of them failed before the code changes (the rest cover behaviour that already existed or were fixed together).
