# IMPL-STATUS-B (tools, renderer, journal, agent prompts)

Status: DONE for all four tasks. Nothing verified against a real server or the real new core yet (A1 was still rewriting `core.mjs`; I coded against CONTRACT-v2 section 4 and the core's `view()` shapes I could read in `core.mjs` at 00:48).

Test run (this folder):

    node --test "test/tools.test.mjs" "test/render.test.mjs" "test/journal.test.mjs"
    tests 196, pass 196, fail 0        (tools 100, render 68, journal 28)

`node --test "test/*.test.mjs"` as a whole: 636 tests, 9 fail. All 9 are in `core.*.test.mjs` (A1's file, mid-rewrite). None imports `render.mjs`, `tools.mjs` or `journal.mjs`.

Process note: journal and render were done test-first (red, then green). `tools.mjs` was drafted before its test file, then tested; a mutation spot check (removing the late-abort guard of `ps_wait`) makes exactly the "abort AFTER return is ignored" test fail.

## What changed

- `journal.mjs`: `append(runId, ev, { sync })`. `sync:true` = `openSync` + `writeSync` + `fsyncSync` + `closeSync`. Now **returns a boolean** (true = written; false = failed, see `lastError()`), so the core can refuse to confirm a report that did not reach the disk. `size(runId)` in bytes (0 if no file). `loadAll` still skips torn/malformed lines (byte-level torn Hangul tested) and never throws. Injectable `fs` kept. Cleanup unchanged.
- `render.mjs`: new `renderStatus(data,{now,tz})`, `renderComm(data,{now,tz})`, `DATA_NOTICE`. `renderEvents` and `fitEventCount` rewritten (see below). `renderRuns` takes `o.orphaned` (list of `{id, objective|plan.objective, state}`). Tree/node/report unchanged.
- `tools.mjs`: the seven tools with the 5.24.19 signatures. New exports `ERROR_CODES`, `REPORT_MAX_CHARS`, `STATUS_MAX_OUTPUT`. `CHILD_PROMPT_PREAMBLE` rewritten for 5.24 (`text=`, `reply`/`reply_to`, milestones, one-step communication).
- `test/fake-core.mjs`: rewritten to the new API (`view`, `isPsSession`, `psContext`, `control` with `results[]`, `start` with `token`).
- `.opencode/agents/Parallel-Sisyphus.md`, `Parallel-Worker.md`: rewritten (front matter unchanged). The old "on timeout call ps_view tree once" polling nudge is gone (review A13).

## For A1 (core) - what the tools send and expect

1. `core.wait(owner, { runId, timeoutMs, fit })`. **`fit(events) -> n`** says how many events fit in one tool output (it calls `render.fitEventCount` with a 1,340-char budget). Please return at most `n` events and keep the rest queued for the next call (that is how "남은 사건 N개" stays truthful). If the core ignores `fit`, the tool still prints a correct "남은 사건 N개" line but the extra events are lost to the parent.
2. Wait result: `{ reason, events }` with reason in `event|timeout|interrupted|parent_message|user_message|finished|paused`. The tool maps the old `events` to `event`. `{ ok:false, error:'out_of_scope' }` is rendered as `[out_of_scope] ...`. Return immediately when unconsumed already-notified events exist; set `alreadyNotified:true` on those events.
3. `core.start` -> `{ ok, runId, token, existing? }`. Output line 1 is `run_token: <token>` (also accepted: `runToken`).
4. `core.control(caller, runId, target, action, text, opts)` -> `{ ok:true, results:[{ task, ok, seq?, error?, detail? }] }` or `{ ok:false, error }`. A single `{ok:true, cseq|seq}` is still understood. For `ask` the result `seq` is shown to the parent as the question number (`reply_to`).
5. `core.report(sid, { kind, text, milestone?, reply_to?, about? })` and `core.ask(sid, { question, about?, timeoutMs })`. Absent optional fields are omitted from the object. `ps_ask` has no timeout argument (fixed 600 s). The tool pre-checks `text` > 1,000 code points and answers `[too_long]` without calling the core; `kind:'reply'` without `reply_to` is refused by the tool.
6. `core.isPsSession(sid)` is required: child tools answer `[not_a_ps_session]` and `focus` answers `[out_of_scope]` for PS sessions without calling the core. Without that function every session counts as top-level and child tools are refused.
7. `core.view(caller, { mode, runId?, node?, after? })` -> `{ ok, data }`. Data shapes the renderers accept (matches what `core.mjs` returned at 00:48):
   - `tree`: `{ runs, active, total, queued, cost }`; `status`: `{ header, nodes, rest, next? }`; `comm`: `{ entries }` or `{ events }` (items `{ seq, t, from, to, signal, task?, delivered? }`; `signal:'subtree_unresolved'` prints as `↑to signal(task)`); `node`: `{ run?, task, events }` (`task.sid` is needed for `focus`); `runs`: `{ runs, orphans|orphaned }`; `report`: `{ run, runs|subRuns, events }`.
   - status node: use `key` (`run:task`) when ids can repeat; the paging hint prints `after=<key>`. Finished nodes may be left out of `nodes` if `rest` carries them; the renderer also folds any `done|cancelled|done_unverified` node it finds in `nodes` into the one aggregate line.
8. Event fields the event renderer reads: `seq t signal task run from by note alreadyNotified`. Signals `done failed blocked conflict reply progress message question` are child text: wrapped in `<report from=task kind=signal seq=...>` and trigger the "child-written data" notice, **unless `by === 'supervisor'`**. Please set `by:'supervisor'` on supervisor-made events that reuse one of those names. `ask` (the parent's question to a child) is shown as a plain line, not wrapped.

## For C (entry point) and E2E

- The tool outputs start with a machine code when they refuse: `[not_owner]`, `[out_of_scope]`, `[write_scope_outside_parent]` etc. First line of a plan rejection is `[<first code>] 계획 거부 (N건)` and every error line is `- [code] task: detail`. Argument errors use `[invalid_args]` (not in the 5.24.19 list, added). Unexpected exceptions use `[error]`.
- `ps_wait` first line is `reason=<reason>`; `ps_start` first line is `run_token: ...`.
- `ps_view focus` calls `runtime.selectSession(task.sid)`; only for sessions where `core.isPsSession` is false.
- `journal.append(..., {sync:true})` is what the core should use for reports, control, `delivering`, `delivered`, `consumed`.

## Decisions where the contract is silent (conservative)

- The "child-written data" notice is printed only when the shown batch contains child text (wrapped or already-notified with a note). Batches made of supervisor facts have no notice.
- Report bodies keep their newlines but continuation lines are indented two spaces, and `<report` / `</report` inside a body are defused (`<\report`, `<\/report`) so a body cannot fake a second report or close the wrapper. Attribute values lose quotes and angle brackets.
- Already-notified events: `#seq 이미 알림 <task> <signal>: <note cut to 40> (HH:MM)`, no wrapper.
- An output always shows at least one whole event (hard-capped to the budget), so a caller advancing a cursor never skips an unseen event.
- `ps_view` mode defaults to `tree` (the table lists it as required; defaulting is harmless).
- `comm` over 1,500 chars keeps the newest lines and starts with `…(앞 N개 생략)`.
- `status` hint when the renderer folds: `…(N개 더) ps_view mode=status after=<last shown key|id>`; when core supplies `next`: `…(더 있음) ps_view mode=status after=<next>`.

## Not done / open

- No run against a real `opencode serve`. `ctx.abort` behavior (listener only while waiting; late signal ignored) is covered with fake signals, including a signal whose listener cannot be removed. The G23 timing (signal 0.7-1.4 s after return) needs the E2E.
- `renderStatus` state names: attention = `awaiting`, `stalled`, `paused*`, `blocked|conflict`, `failed|reported_failed|errored|timeout|frozen|unreachable|interrupted|aborted|ended_without_report`; queued = `queued|waiting`; everything else counts as running. If the new core uses other attempt-state names, adjust `attentionRank` in `render.mjs`.
- `core.test` files that fail today belong to A1; nothing in B depends on them.
