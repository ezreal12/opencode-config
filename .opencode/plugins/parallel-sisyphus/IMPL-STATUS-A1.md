# IMPL-STATUS-A1 (core.mjs, in progress)

Updated while working. Final status is at the bottom once written.

## state names (for render.mjs, B)
- Run.state: `running | paused_budget | paused_control | integrating | done | done_unverified | failed | cancelled` (+ `frozen`, `orphaned` once slices 6/7 land). The old `paused` is gone.
- Attempt state (`attemptState` in snapshots): unchanged (`starting working reported_done reported_failed ended_without_report aborted interrupted errored`).
- `view status` node `state`: `paused` when the task has pause entries, otherwise the attempt state (or `queued`/`waiting`/`done`/`failed`/`cancelled` for tasks without an attempt). Extra node fields: `key`, `stalled`, `awaiting` (`ask|blocked|conflict|permission|null`).

## Contract deviations / decisions
- `wait()` result: `{ reason, events, remaining? }`; reason `event` (never `events`). An unknown or hidden `run_id` returns `{ reason:'error', error:'out_of_scope', events:[] }`.
- Wait events carry `{ seq, t, run, signal, task, from, to, note, wake, cls, by, count, seqs, alreadyNotified? }`. `by` is `child` for ps_report/ps_ask text and `supervisor` for everything the supervisor made. Merged events (5 s window / duplicates) have `count > 1` and `seqs`.
- `wait` accepts `fit(events)->n` and keeps the rest queued.
- Parent control messages that release a child's `ps_wait` come back as `{ reason:'parent_message', events:[{ signal:'parent_message', action, cseq, note:'[부모 지시 #n] ...', by:'parent' }] }`.
- A child's `ps_ask` can end with `{ answer:null, instruction:{action,text,cseq}, pending:[] }` (redirect), `{ answer:null, paused:true }` (pause) or `{ answer:null, timedOut:true }`.
- `control()` single-target success returns `{ ok:true, cseq?, delivered }` (the tool may map `cseq` to `seq`); `target:'*'` returns `{ ok:true, results:[{task, ok, seq?, error?}] }`. `cancel` with no target = whole run; with a target = that task and its sub-runs. `budget` with no target sets the run's own cap (`opts.amount`).
- `start()` returns `{ ok, runId, token, existing? }`; a stranger gets `not_owner` (old `not_plan_owner` is gone).
- `view(caller, {mode:'runs'})` data = `{ runs:[snapshot], orphans:[{id,objective,state}] }`; `tree` = `{runs, active,total,queued,cost}`; `node` = `{run, task, events}`; `report` = `{run, runs, events}`; `comm` = `{ entries:[{seq,t,run,from,to,signal,by,delivered}] }`; `status` = see CONTRACT-v2.
- `events(caller, runId)`; the old one-argument form `events(runId)` still works.
- `isPsSession(sid)` is true for PS children AND for any session that owns a run (so the event map forwards `busy/idle/message_stored` of owner sessions; the core needs them to choose prompt vs noReply and to confirm receipt).
- Owner sessions start as `busy` after `ps_start`; an `idle` runtime event is what turns a noReply wake into a normal prompt.
- Journal kinds written but never shown to a parent: `sent delivering delivered consumed unreachable abort_requested abort_consumed pause_requested pause_added pause_removed pause_complete pause_leak`.
- Ack sends: `ack_max` counts total sends (initial + retransmits = 5), windows 30/30/60/120/120 s.
- `report_flood`, `budget_parent`, `pause_leak`, `user_interrupt` are info signals.

- `start(owner, planId, { callID })`: the third argument is optional; without a callID nothing can be proven for a token adopt (the `adopt_token` record then has `callID:null`). B must pass `ctx.callID`.
- `createSupervisor({ ..., forkProver })`: `forkProver(callerSid, {callID, token}) -> boolean|Promise<boolean>`.
- `psContext(sid)` / `registerFork(sid, meta)` / `resolveContext(sid)` (async: sessionInfo metadata `ps`, then parentID chain; registers the fork). The journal always wins over a mark. Marks are dropped on `session_updated` / `session_deleted`.
- Top-level `budget.max_depth` above 3 is clamped to 3 silently; sub-plan depth rules are `inheritPlan`'s (an orchestrate task whose own children would exceed the cap is refused).
- `profileRules(task, constraints, verify, dirs)` follows 5.24.16 (metacharacter denies, `verify.commands` exact strings, journal/data dir and `*opencode*.db*` denied for bash). Session metadata `{ps:{run,task,attempt}}` is set on every child session.
- Run states `frozen` and `orphaned` exist. `orphaned` runs keep scheduling.
- Wake prompts for an owner use `noReply` while the owner is busy; the entry must forward `busy`/`idle`/`retry`/`message_stored`/`assistant`/`error` of OWNER sessions (isPsSession is true for them).

# Final status (this folder)

Command: `node --test "test/*.test.mjs"`  ->  tests 744, pass 744, fail 0, skipped 0 (all agents' files together).
Core files only: `node --test "test/core.*.test.mjs"` (owner, report, deliver, pause, escalate, slots, adopt, guard, recover plus the reworked plan/run/control/integrate/monitor files).

## Slices
1. Ownership: DONE. owns/canView, uniform out_of_scope, view(tree/status/comm/node/runs/report), start idempotency + token, `target:'*'` partial results. (core.owner.test)
2. Reports and asks: DONE. 7 kinds, reply_to/no_pending_ask, milestones, subruns_active, too_long, about, fsync before success (and `journal_failed` when append returns false), parent_message release, rate_limited + report_flood, report_every nag by noReply only with report_overdue and the exemptions. (core.report, core.slots)
3. Delivery: DONE. classes and wake table, delivering/delivered/consumed/sent journal records, ack per path, in-flight rule, retransmit with new messageID 30/30/60/120/120 then unreachable, #seq in bodies, class-then-seq order with the 1,500 cap and `fit`, 5 s merge/dedupe, busy parent noReply + alreadyNotified, filtered wait released by other runs' immediate events, ledger-based user_message classification (both omO prefixes). (core.deliver)
4. Control effects: DONE. abort_requested before every abort, pause (subtree marks first, permission reject, parallel abort, sweep until two empty looks, pause_complete after 1.5 s), pause sets with already_paused/not_paused/still_paused, clocks stop (timeout, stall, idle, nag, timers shifted, escalation clocks), held messages + resume text naming the tool, pause_leak, stop (paused = immediate; orchestrator = sub-runs first, own 60 s afterwards, <= ~120 s), cancel task/run cascade, budget (`budget_above_parent` without numbers, lowering = paused_budget only, raising lifts it), cancel > stop > pause > resume ordering for same-tick controls, paused survives replay, unmarked MessageAbortedError = user_interrupt. (core.pause)
5. Escalation: DONE via escalation.mjs. Track on immediate signals, resolution table through control actions / recovered / ended / question_timeout / owner reports with about, `ps_ask about` stops the clock, one level at a time, top toast, snapshots in the journal. (core.escalate)
6. Orchestrate/slots/freeze: DONE. Leaf-only slot counting, session_limit, orchestrator_max_silence stalled, exemptions, freeze of sub-runs when an orchestrator ends unintentionally + subtree_unresolved, retry adopts and continues (continuation prompt), cancel cancels, never prompting ended sessions, wave progress to the parent. (core.slots)
7. Adopt: DONE. Sub-run: next attempt only. Top-level: token proof through `forkProver` (first wins, PS children/forks refused), orphan:true with adopted_orphan, orphan marking (deleted/unreachable/idle+old unconfirmed+no retry for orphan_after). (core.adopt)
8. Inheritance + guard: DONE. inheritPlan wired at plan(), inputs out_of_scope, guard enforces the full profile (default deny, allow list, metacharacters, verify.commands exact, forbid_commands, write_scope via scope.mjs, secret paths, paused deny), forks/parentID chain via registerFork/resolveContext. (core.guard)
9. Recover: DONE. Everything above replays; supervisor_resumed + downtime on escalation clocks; escalation snapshot; ask/stop timers rebuilt; torn/garbage journal tolerated; activity coalescing (10 s) and activity_summary over journal_cap_bytes. (core.recover)

## Known gaps / not verified against a real server
- Parent-to-child control messages are not ack-tracked (only the supervisor -> owner wakes are).
- The `paused complete` marker is a journal event (`pause_complete`), `control(pause)` itself returns when the aborts returned (not after the 1.5 s settle).
- Escalation clocks across a restart only matter for chains whose owner survived (paused); every other attempt is interrupted (and its sub-runs frozen) at recover.
- An `ask` from the parent to a paused child is held; the child's old `ps_ask` returned `{paused:true}` and the model must ask again after resume.
- Wake prompts for an owner whose status is unknown are noReply until the first `idle` event arrives.
- Not exercised: real `ctx.abort` timing (G23), real chat.message hook for `message_stored`.
- `state names` for B: see the top of this file.
