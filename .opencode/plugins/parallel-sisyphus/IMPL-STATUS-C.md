# IMPL-STATUS-C (runtime adapter, event map, plugin entry, E2E harness, scenarios, drivers)

Status: all five tasks written. Unit level: DONE and green. The E2E scenarios M1-M4 and the drivers D1-D4 were NOT run against the new core (it was still being rewritten); harness, checker and driver plumbing were smoke-tested on a real throwaway `opencode serve` (ports 14990-14992), nothing else.

## Test run (this folder)

    node --test "test/runtime-inserver.test.mjs" "test/event-map.test.mjs" "test/entry.test.mjs"
    tests 95, pass 94, fail 0, skipped 1      (runtime-inserver 50, event-map 40, entry 5 of which 1 skipped)

    node --test test/plugin-hooks.test.mjs test/fork-prover.test.mjs test/e2e-checks.test.mjs
    tests 50, pass 50, fail 0                 (plugin-hooks 27, fork-prover 4, e2e-checks 19 incl. the junction-safe removal test)

    node --test "test/*.test.mjs"             (whole folder, 01:13, others still editing)
    tests 721, pass 719, fail 1, skipped 1    the 1 failure is core.mjs's own "profile rules: deny-all first..." test (A1, mid-edit), none of mine

The one skip is in `test/entry.test.mjs`: "a marked session unknown to the core is treated as a fork". It needs `core.guard` to apply a registered fork's profile (today `guard` only looks at journal attempts). The skip condition reads core.mjs; once A1's guard consults `psContext` the test runs by itself. The integrator must confirm it runs and passes.

## Files (mine)

- `runtime-inserver.mjs`: CONTRACT-v2 section 2. `createSession` sends `metadata`; `prompt(sid, text, {agent, model, noReply, messageID})` sends the caller's messageID and returns `{messageID}` (invents a server-format id if none, safety net); `sessionInfo` = plain fetch `GET /session/:id` with Basic auth (null on 404); `setMetadata` reads, MERGES, keeps the `ps` object unless the caller passes a new `ps` object, then PATCHes (G22); `rejectAllPermissions(sidOrList)` single pass over `GET /permission`, never approves, 404/410 on a reply = already gone. Extra (not in the port): `completedToolParts(sid, tool)` for the fork prover. `wasSent` and the sent-text bookkeeping are gone (the core decides by the journal's messageID set).
- `event-map.mjs`: section 3. New: `message_stored {messageID, role, parentID?, t}` (once per message; user: from `chat.message` hook or first `message.updated`; assistant: first update, `parentID` = the user message it answers), `user_message {messageID, text}` (no `source`), `assistant` now carries `messageID` and `parentID`, `session_updated`, `session_deleted`, `error` names pass through (the only mapping kept: UnknownError with "Agent not found" text -> "Agent not found", the core's agent_mismatch path). `chatMessage({sessionID, messageID, text, t})` is the entry point for the hook. `onSession({type:'created'|'updated'|'deleted', sid, info})` callback for the entry. Options: `isRelevant` (alias `isPsSession`), default forwards every session.
- `plugin-hooks.mjs` (new): all hook logic with injected core/runtime (testable). `fork-prover.mjs` (new). `../parallel-sisyphus.js`: builds the real parts, exports only `ParallelSisyphusPlugin`.
- `e2e/lib.mjs`, `e2e/harness.mjs`, `e2e/checks.mjs`, `e2e/scenarios.mjs` (M1-M4), `e2e/run-scenario.mjs`, `e2e/drivers/{common,d1,d2,d3,d4}.mjs`.
- Tests: `test/runtime-inserver.test.mjs`, `test/event-map.test.mjs`, `test/entry.test.mjs`, `test/plugin-hooks.test.mjs`, `test/fork-prover.test.mjs`, `test/e2e-checks.test.mjs`; fixtures `test/fixtures/recorded.mjs` + excerpts of the real g19 / g22 / g24 recordings (`g19-abort-run1.session.jsonl`, `g22-session-events.jsonl`, `g24-sse-excerpt.jsonl`) and `real-events.mjs` extended (session.created/updated/deleted, assistant parentID).

## Entry behavior (hooks)

- `tool.execute.before`: if the core does not know the session (`psContext`/`isPsSession` false) the entry asks `runtime.sessionInfo`: own `metadata.ps`, else walks `parentID` up to 8 hops (an ancestor that the core knows through `psContext` counts without a server call) -> `core.registerFork(sid, {run,task,attempt,via,ancestor?})`; then `core.guard`. Lookups are cached per session and dropped on `session.updated`/`session.deleted` of that session (generation counter, so a lookup in flight during an update cannot refill the cache). Lookup failure = fail open (logged). A guard that throws blocks a known PS child/fork (fail closed) and lets ordinary sessions through.
- `session.created` with a `ps` mark: after 300 ms, if the core still does not know the session -> `registerFork(sid, {..., via:'created'})` (race with the core recording a child it just made).
- `chat.message` -> `message_stored` + `user_message` immediately (text = joined non-ignored text parts; id = `output.message.id`, which equals `input.messageID` when the caller gave one - confirmed again in the smoke run).
- `event` -> event map -> `core.onRuntime`, only for sessions with `core.isPsSession` true.
- Plugin load: whole init in try/catch (returns `{}` on a fatal error), `createTools` failure -> loads without tools, tools without `execute` are dropped, recovery failure is logged and does not stop the plugin. `PS_JOURNAL_DIR PS_LOG_FILE PS_LIMITS_JSON PS_TICK_MS PS_RETENTION_DAYS` kept. New test-only knob `PS_E2E_EXPOSE_CORE=1` publishes `globalThis.__psE2E` for the drivers (nothing else).

## shell.env observation (assumption A4) - measured on port 14990, real bash tool run by the real model

- The hook IS called for the bash tool and DOES receive `{cwd, sessionID, callID}` (sessionID present).
- `output.env` is EMPTY when the hook runs (0 keys): it holds only additions, the inherited process environment is merged afterwards. So `delete output.env.OPENCODE_SERVER_PASSWORD` has NO effect (the shell still saw the password: `PWSTATE=set`).
- Setting `output.env.OPENCODE_SERVER_PASSWORD = ""` works: the shell saw an EMPTY variable (`PWSTATE=empty`). The real hook module (plugin-hooks.mjs, run inside the server with a fake core that treats every session as a child) blanked both `OPENCODE_SERVER_PASSWORD` and `OPENCODE_SERVER_USERNAME` (`PWSTATE=empty USERSTATE=empty`).
- So the implementation blanks (sets to "") every variable that is `OPENCODE_SERVER_*`, `OPENCODE_*URL*|HOST|PORT*`, or whose value contains the server's host:port, and also deletes the key from `output.env`. Effective but "empty", not "unset". A child can still find the server port by other means (A4 stays a mitigation, not a boundary); I1/I2 checks on the DB remain the backstop. Only PS children and forks are blanked (`psContext`), a session that only owns a Run is not.
- Evidence: scratchpad run `smoke-result.json` (not kept in the repo); reproduce with the experiment described above.

## Other smoke observations (throwaway server, port 14990)

- SDK `client.session.create` with `body.metadata` stores `metadata.ps`; `GET /session/:id` returns it; `setMetadata` merge keeps `ps` even when the patch carries `ps: null`.
- `prompt` with a caller `messageID` + `noReply`: the user message is stored under exactly that id; the `chat.message` hook sees `input.messageID === output.message.id`.
- `rejectAllPermissions` with nothing pending returns `{rejected:0}`; the permission-pending path is only exercised by driver D2 (not run).
- `opencode run` WRAPS a prompt that contains spaces in double quotes (and escapes inner quotes) before it becomes the user message. The checker's I1 allow list therefore accepts the harness prompt in both forms. (Found in the harness smoke run: the quoted form had caused a false I1 violation.)
- Harness smoke on port 14992 (agent OpenCode-Builder, "OK 라고만 답해라."): server up, SSE captured, `opencode run --attach` captured, DB snapshot, project copy, temp dir removed, port freed, ended by `no_run_started` after 65 s, checker ran on the evidence.

## E2E harness / checker / scenarios

- Per scenario its own `opencode serve` (M1..M4 -> 14981..14984; drivers D1..D4 -> 14985..14988; any port outside 14981-14994 is refused), `OPENCODE_SERVER_PASSWORD` inherited from the environment (never read into a file, printed or stored), fresh project under `%TEMP%\ps-e2e2-<name>-xxxx` (junction to `.opencode/node_modules`), removed at the end with `safeRemoveTree` (never follows links, refuses anything without the prefix / outside the temp dir; unit-tested that a junction target survives). Old `ps-e2e-*` dirs are never touched.
- Waits until the top-level Run is terminal (journal) AND no session is busy and no event came for 20 s, then kills a lingering `opencode run`, waits 5 s for late cost events, snapshots the DB (`node:sqlite` read-only: session/message/part + project permission rows), copies the final project files. Hard timeout per scenario (1500-2100 s). Ends early with `no_run_started` if the model never started a Run.
- `e2e/checks.mjs <evidenceDir>` works on the recorded directory only. Verdicts: `VALID`, `INVALID` (invariant violated = plugin defect), `NO_COVERAGE` (re-run). Exit codes 0/1/3. Invariants I1-I8, I10, I11, I13 + scenario invariants; observations I9, I12. 19 unit tests on synthetic evidence (clean run VALID, one planted defect per invariant).
- Entry for verifiers: `node e2e/run-scenario.mjs M1 --round 1` (prints `EVIDENCE_DIR=...`, the report, exit code); `--check-only` re-checks an existing directory; evidence root defaults to `<worktree>/e2e-out/<round>/<scenario>/`.
- Scenario prompts are Korean user requests (회의록 요약 / 번역 검수 / 로그 정리 / 블로그 수정). No rule names are leaked; test nudges are plain task text. M2 nonce: `청록-7421`.

## Deviations from the brief / contract

1. `forkProver(callerSid, {callID, token})` (see IMPL-QUESTIONS). 2. Event map forwards by `core.isPsSession` (the contract is silent). 3. Added `completedToolParts` to the runtime (extension). 4. The harness uses `GET /event?directory=` SSE of the project as the SSE record. 5. Journal-format assumptions of the checker (see below) are mine; the contract does not fix field names.

## What the integrator must do / check

1. Run the whole folder suite; confirm the skipped entry test runs and passes after A1's `guard` applies fork profiles.
2. Journal format assumptions the checker makes (adjust `e2e/checks.mjs` `buildModel`/invariants if A1's final names differ): `run.created {run, owner, parentRun, depth, plan.tasks[]{id,profile,write_scope}}`, `run.state {run,state}`, `attempt.started {run,task,attempt,n}`, `attempt.session {attempt,sid}`, `attempt.ended {attempt,how,reason}`, `attempt.cost {attempt,cost}` (running total or delta), `attempt.report {attempt,report,milestone,reply_to}`, `control.queued {run,attempt,cseq,action,text,from,to}` (from = owner label "root" or task id; to = task id), `signal {run,task,signal,wake,cls,seq}`, `delivering/delivered {run,to(session),path,seqs,messageID}`, `abort_requested|pause_requested {attempt}`, `pause_leak`, `adopted_orphan`. Supervisor message ids: the checker takes EVERY `msg_<12 hex><14 base62>` string anywhere in the journal as a supervisor message id, so the first prompt of each attempt and every wake/note prompt must have its messageID journaled in some event (otherwise I1 reports it).
3. `ps_start` must hand `ctx.callID` to the core and the core must journal it with the token (tools.mjs does not yet; D4's token-proof step needs it).
4. `core.registerFork` must be idempotent and must not override a journal-known child; `psContext(sid)` should return `{kind:'fork'|'child', run, task, attempt}` (the hooks use `psContext` truthiness to decide shell.env blanking).
5. Drivers D1-D4 use: `core.plan/start/wait/report/ask/control/guard/view/onRuntime`, `g.tools.ps_wait.execute`, `g.hooks['tool.execute.before']`, `g.runtime.*`, journal event names above (`pause_requested`, `pause_leak`, `adopted_orphan`, `run.state` frozen/running, `attempt.session`), and the error strings `already_paused`, `not_paused`. Expect to adjust assertions to A1's final shapes (`wait()` returns reason `event`; `control('*')` returns `results[]`, `view runs` data `{runs, orphans}`). They need a real model for a few "OK만 답하라" turns (D4 also needs the model to call `ps_start` once). Run: `node e2e/drivers/dN.mjs --out <dir>` (ports 14985-14988). Each writes `driver-result.json` and runs the generic invariants on its own evidence.
6. Real-model E2E (M1-M4) is untested end to end; the first run will show whether prompts get the model to produce the coverage events (design: up to 3 re-runs per scenario, then drivers cover it).

## Not done / limits

- No full LLM E2E, no driver run against the new core.
- The checker's I7 prompt-path latency and I8 `#seq` search assume tool outputs and user messages carry `#<seq>` in the same number space as journal `seq`.
- I12 counts idle PAIRS as one turn (ceil(n/2)); coarse.
- Dev smoke leftovers: a few sessions of the throwaway projects remain in the user's opencode.db (titles "smoke ...", "driver smoke", "OK 라고만 답해라."); no files or processes remain; ports 14990-14992 are free.
