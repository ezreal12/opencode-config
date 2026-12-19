# IMPL-STATUS-W8 (driver author: DRV1-DRV4 steps of the verification checklist v2)

Files touched: `e2e/drivers/common.mjs`, `d1.mjs`, `d2.mjs`, `d3.mjs`, `d4.mjs`, `d5.mjs` (no change needed: it passes with the new `common.mjs`), `d6.mjs` (new), `test/drivers.helpers.test.mjs` (new, 4 tests). No plugin source, checker, harness, scenario or doc was edited. Existing evidence under `e2e-out/**` was not touched; the new evidence is under `e2e-out/w8/<d1..d6>/`.

## How to run

```
set PS_E2E_TMP_PREFIX=ps-w8-  PS_E2E_HOME_PREFIX=ps-w8-home-     (project folders ps-w8-d?-xxxx; the drivers remove them at the end)
node e2e/drivers/d1.mjs --out <dir> --port 14985      D1 = DRV1   (~10 min)
node e2e/drivers/d2.mjs --out <dir> --port 14986      D2 = DRV2   (~7 min)
node e2e/drivers/d3.mjs --out <dir> --port 14987      D3 = DRV3 part 1 (R9, K6c)   (~8 min)
node e2e/drivers/d6.mjs --out <dir> --port 14987      D6 = DRV3 part 2 (R12n, R13) (~2.5 min, no model call at all)
node e2e/drivers/d4.mjs --out <dir> --port 14988      D4 = DRV4   (~10 min)
node e2e/drivers/d5.mjs --out <dir> --port 14989      D5 reconciler cases (unchanged)
```
**Start two drivers at least ~40 s apart**: two `opencode serve` starting at the same moment can die with `database is locked` (found the hard way). Exit code 0 = every check passed.

## What changed in common.mjs

- `PS_E2E_MARKER` is set next to `PS_E2E_EXPOSE_CORE` (the plugin needs both). `PS_LIMITS_JSON` carries `audit_ignore:["undefined/**"]` (DEC1) unless the driver sets its own. `meta.pluginFix = 5`. HOME is **not** isolated (see "Not made deterministic").
- `env.probes()` wraps `g.runtime.prompt` and `g.runtime.toast` inside the server (the same object the core, tools and hooks hold). `env.swallow(sid | "*")` makes the prompt of the supervisor to that session a no-op: the core journals `sent` and believes it left, the session never stores it, never answers. This is the deterministic "no ack". Every prompt call and toast is logged to `probe-prompts.jsonl` / `probe-toasts.jsonl`.
- `env.setLimits(patch, why)` mutates `core.limits` at run time (recorded in `meta.limitChanges`). Used only in D6 (R13 phase). `escalate_after` is copied once at start, so it must be in `PS_LIMITS_JSON` (D2/D3 have it there).
- `env.fact(id, obj)` / `env.factPush(id, key, entry)`: facts for the checker's "requires driver" hooks. At the end `driver-evidence.json = {driver:"DRV1".."DRV4", items:{...}}` is written and `checkDriverEvidence()` (e2e/driver-checks.mjs) is called; every item becomes a check `checker hook <ID>` (so the lead sees it in `driver-result.json` and in the log).
- `env.step(name, [checklist ids], fn)`; each check inherits the ids. `driver-items.json` = `{driver, items:{ID:{pass, checks:[...]}}, steps, limitChanges}`.
- `callTool` records every scripted ps_* call (`driver-calls.jsonl`: sid, tool, args, output). A scripted call leaves no tool part in the DB.
- `startTree(env, owner, {...})` (owner -> top Run {A orchestrate, B, ...} -> A's sub-run {g1, g2, ...}), `env.tryWait`, `env.esc(sid)` (a person's ESC, recorded as a human input), `env.messages/sids/evs/signals/snap/prompts/toasts`, `cancelEverything`, `endOfSid`, `synth(env, sid, type)` (the runtime event the event hook would send: `busy`, `idle`).
- The "generic invariants (I1-I13)" check of every driver now reports a violation as **explained** (listed in `meta.invariantViolationsExplainedBySwallow`, not hidden) only when it names a message the probe swallowed on purpose, a control whose text the script played into a tool result (no DB part by construction) or a person's ESC the script pressed. Everything else still fails the check.

## Evidence layout for the checker hooks (answer to point 6)

Each driver dir holds `driver-evidence.json` as `e2e/driver-checks.mjs` documents it. **DRV3 spans two dirs**: `d3` writes `R9`, `K6c`; `d6` writes `R12n`, `R13` (call `checkDriverEvidence(dir, {required:[...]})` per dir with those ids).

| dir | driver | items written |
|---|---|---|
| d1 | DRV1 | `N1-3` (6 cases: tool_result, noReply, prompt, ps_wait, ps_ask x2), `R14`, `R11b`, `R11d`, `R11e` |
| d2 | DRV2 | `K5a`, `K5b`, `K5c`, `K15` (resume,pause,stop,cancel at once), `N5` |
| d3 | DRV3 | `R9`, `K6c` |
| d6 | DRV3 | `R12n`, `R13` |
| d4 | DRV4 | `Q6`, `Q7`, `Q8`, `Q10`, `K7b` (9 cases), `X3`, `X5` |

Other files per dir: `driver-result.json` (every check, with its checklist ids), `driver-items.json`, `meta.json` (`limits` incl. `audit_ignore`, `limitChanges`, `swallowedMessages`, `invariantViolationsExplainedBySwallow`, `scriptedCalls`, `humanAborts`), `driver-calls.jsonl`, `probe-prompts.jsonl`, `probe-toasts.jsonl`, `checks.json` (generic invariants), `journal/`, `db/`, `sse.jsonl`, `plugin.log`.

## Where each checklist item is proven

| Item | Driver / step (title starts with) | Notes |
|---|---|---|
| N1 (paths 1-3) | d1 "N1 path 1 / 2 / 3" | tool result after note_busy_wait, noReply after it, ask noReply at once, redirect normal prompt, idle child normal prompt + `control.seen how=assistant_step` |
| N2 | d1 "N2", d2 "K5a handshake" | 970-character instruction through `ps_wait`, `reason=parent_message`, label, not cut |
| N3 | d1 "N3", d2 "K5a handshake" | answer, note rides along, redirect/stop end `ps_ask` with the instruction |
| N5 | d2 "N5" | `*` reaches the waiting task too (per-target error), `redirect` on `*` refused |
| R5/R7 | d1 "R11 d", "R7 class order" | 1,000 characters byte for byte; immediate before aged batched |
| R9 | d3 "R9" | scripted, by tool, and a REAL model call (DB tool part with `[subruns_active]`); done accepted after the sub-run is over |
| R10 | d1 "R10 idle parent", "R10 busy parent" | wake prompt <= 10 s; busy: noReply, next `ps_wait` returns it at once marked `이미 알림`, once |
| R11 a,b,c | d1 "R11 a,b,c" | 5 sends, 5 distinct messageIDs, gaps 3/3/6/12 s (scaled), `unreachable` + toast, busy owner does not count, no second send, `ps_wait` gives it once |
| R11 d,e | d1 "R11 d", "R11 e" | too_long at 1,001 (core, ps_report, ps_ask, ps_control); 21st report rate_limited with retry time, one `report_flood`, `blocked` unlimited |
| R12 | d6 "R12" | noReply only, stored in the child's DB with no reply, ignore count 0/1/2 in the journal and `무시N` in status, `report_overdue` at the 3rd request, A/C/D exempt |
| R13 | d6 "R13" | no reminder / no end-without-report / no nag / no timeout for A with a live sub-run, plain idle leaf gets all; `stalled` once, 9 s after the last event below |
| R14 | d1 "R14" | released within 5 s by another Run's event, summary line, `ps_wait()` returns the event |
| K3b | d2 "K3b" | ask timeout, delayed note, stop window, escalation clock stand still for 10 s of pause and go on with their rest after the resume |
| K5a | d2 "K5a forced", "K5a handshake", "stop of a paused target" | sub-tasks first and together, 2 windows, no freeze (forced); `ps_wait`/`ps_ask` release; **defect DEF-1** |
| K5b | d2 "K5b" | task cancel -> sub-run and queued tasks; Run cancel -> B, C; 0 starts after |
| K5c | d2 "K5c" | above-parent (no number), warn to the setter, exceeded to the setter, new starts blocked / attempts go on, raise restarts; **defect DEF-2** |
| K6b/K6c | d3 "K6c" | 3 x (`ps_view status` + `node`) do not stop the clock |
| K15 | d2 "K15" | pair cases (cancel/pause, stop/pause, resume/pause) and the 4-way call |
| K7b | d4 "K7b" | 9 refusal cases with their own code; ancestor numbers (7.77, 6) absent |
| Q6, Q7, Q8, Q10 | d4 | same text for a missing Run and another tree's Run (ps_wait, ps_control incl. `run99:a`, ps_view, plan inputs) |
| X3 | d4 "X3" | own prompt does not come back as `user_message`; a person's input -> `user_message`; releases a child in `ps_wait` with `reason=user_message`; ESC -> `user_interrupt`, not errored |
| X5 | d4 "X5" | hook call + REAL child shell (names of non-empty `OPENCODE_SERVER*` variables: none) vs control session (has `OPENCODE_SERVER_PASSWORD`); only names are printed |

## Result of the last runs (evidence `e2e-out/w8/<dir>`)

Last runs, each on its own port, evidence kept (`driver-result.json` has every check):

| dir | driver | checks | failed | the failed ones |
|---|---|---|---|---|
| `e2e-out/w8/d1` | D1 (DRV1) | 96/96 | 0 | (the checker's own report still says INVALID because of 4 `I17` lines that the driver explains: a note played into a tool result has no DB part) |
| `e2e-out/w8/d2` | D2 (DRV2) | 98/103 | 5 | DEF-1: "sub-run of the stopped child is cancelled", "nothing was frozen", "the sub-task that never answered was ended by the cancel", checker hook `K5a`; DEF-2: "A cannot give its child a cap above the cap O set on A's task" |
| `e2e-out/w8/d3` | D3 (DRV3: R9, K6c) | 37/37 | 0 | |
| `e2e-out/w8/d6` | D6 (DRV3: R12n, R13) | 28/28 | 0 | |
| `e2e-out/w8/d4` | D4 (DRV4) | 111/112 | 1 | generic invariants: checker `R7` on a merged duplicate (observation 1); all 7 DRV4 hooks pass |
| `e2e-out/w8/d5` | D5 | 41/41 | 0 | unchanged driver (only `common.mjs` changed) |

Every checker hook the drivers feed passed except `K5a` (DEF-1). Password scan of `e2e-out/w8` (value, and base64 of `user:value`): 0 hits in 253 files. Ports 14985-14990 free, `ps-w8-*` temp folders removed with `safeRemoveTree`.

## Plugin defects found (assertions NOT weakened)

**DEF-1 (K5a): a conducting child that is stopped and then ends by its OWN report freezes its sub-run instead of cancelling it.**
Design 5.24.5 / checklist K5a: a parent's `stop` ends the target and its whole subtree (sub-run cancelled, never frozen). `core.mjs` `drainEnded()` cancels only when `att.stopRequested || att.reason === "stop" || att.reason === "cancel"`; `stopRequested` is set by `applyEvent` only on `abort_requested{reason:"stop"}` (the FORCED abort after the cleanup window), not by the `stop` control itself. When the stopped child answers the stop the right way (`ps_report failed`, the handshake the design asks for) while a sub-task is still alive, `freezeSubtree()` runs: `pause_added scope=frozen`, `run.state frozen`, `subtree_unresolved` to the parent. Evidence: `e2e-out/w8/d2/journal/` run6/run7: `control.queued stop A` seq 322, `attempt.report failed` seq 333, `pause_added scope frozen` seq 336-337, `run.state frozen` seq 338; failing checks "K5a: the sub-run of the stopped child is cancelled", "... and nothing was frozen", "the sub-task that never answered was ended by the cancel", and the checker hook `K5a` ("the sub-run run7 is frozen after the stop of its conducting child"). The forced path (nobody answers) is correct (run4/run5: sub-tasks aborted, A aborted after the second window, sub-run `failed`, nothing frozen). Suggested fix: remember a `stop` control on the attempt (`control.queued{action:"stop"}` sets `stopRequested`) so `drainEnded` cancels.

**DEF-2 (K5c): `setTaskBudget` lets a descendant set a cap above the cap an ancestor put on its own task.**
`core.mjs` `setTaskBudget()` compares the new amount with `budgetCaps(run)[0]`, which for a sub-run is the sub-run's own (inherited) plan cap, not the nearer cap `O` set on A's task (`setRunBudget` uses `find(not self)` and is right). Evidence: `e2e-out/w8/d2/journal/` run10/run11: `task.budget run10 A 0.0175` (set by the owner) seq 453, then A's `task.budget run11 g1 0.0700` (4 x A's cap, below the Run's 5.0) accepted, seq 458; failing check "A cannot give its child g1 a cap above the cap O set on A's task". The checker hook `K5c` does not cover this case (its cases are above_parent / below_spent / warn); the above-the-top-cap refusal and the other K5c rules pass.

## Observations for the lead (not plugin defects of the driver steps)

1. **Checker `R7` and `I8` vs merged events (D4, sometimes D5).** `delivering.seqs` lists a merged group of identical events at the position of its first member (`[77,80,78,82]`: #80 is the repeat of #77's text), so the checker's "inside a class by seq" reports `#80 before #78`. `I8` reports a done event "re-sent in full 2 times" after an unconfirmed wake prompt was resent (a resend repeats the body; the design says an unconfirmed event "goes out again"). Both come from the old D4/D5 steps, not from the W8 steps; D5 passed the check in the last run (timing).
2. **Resend gaps at the default values** are `ack_timeout`, then `ack_backoff[0..2]` = 30, 30, 60, 120 s (the last repeated): the first two equal. The checklist says "30, 60, 120". D1 asserts the implemented sequence scaled to 3/3/6/12 s.
3. **Owner "idle" is only known after the session owns a Run** (the event hook forwards events of sessions the core knows). A top-level session that ends its turn BEFORE it owns a Run is treated as busy: its first wake is `noReply` and never upgrades to a prompt. A real owner calls `ps_start` inside its turn, so this only bites a script (D1 calls `synth idle`), but an owner that gets a Run by `adopt` from outside a turn would hit it.
4. **An abort before the model wrote its first token produces no `session.error`**, so the core records no `user_interrupt` for an ESC in that window (X3 waits for the first written text).
5. **Real models break "STAY" children.** A child of an old D3/D4 step answered the sub-run itself (ps_control answer), reported done by itself (child footer), or asked its parent in its first turn and blocked (D6, first try). D3 now swallows the supervisor's prompts to its middle agent and uses `STAY_PROMPT`; D6 uses no model at all; D4's old guard plan had to change (`or` write_scope `docs/**`: an orchestrate scope overlapping a concurrent write task is now refused).
6. Checker side effects seen and handled in the drivers: `K3b` read `note_busy_wait` from `meta.limits` (the drivers now put short timers in `PS_LIMITS_JSON`, not in `setLimits`); `I17` reports scripted tool-path controls (no DB part) and swallowed controls (explained, see above); `I11` reports the ESC of X3 (explained by `meta.humanAborts`).

## Not made deterministic / limits

- **The model.** D1 (idle child receipt, owner turn, R10 idle), D2 (K5c needs real cost > 0 from the first turns), D3 (R9 real call, 2 tries), D4 (X3 typing/ESC, X5 real shell command) need a model answer. They retry or wait up to 3-4 minutes; a provider outage fails them. Everything else is scripted.
- **HOME is not isolated.** With a scratch HOME omO loses the user config that registers `OpenCode-Builder` (`agent_not_found`). `meta.homeIsolated=false` (the checker notes it as LEGACY_EVIDENCE V8).
- **Timers are scaled.** stop window 6 s (not 60), ask timeout 6 s, ack 3/3/6/12 s, escalate_after 4 s, report_every 4 s, orchestrator_max_silence 9 s, default_timeout 20 s (D6). The structure and the ordering are asserted, not the production values. K5a's "about 120 s" is asserted as 2 windows + 6 s.
- **The tick is 500 ms** (`PS_TICK_MS`), the production tick is 5 s: "wake within the watch period + 5 s" is asserted as <= 10 s, which a 500 ms tick cannot falsify.
- **The shell of the bash tool depends on the host** (Git bash here). X5 therefore runs `node -e` (same in every shell) and prints variable NAMES only. If the model changes the command, X5 fails as "not run".
- **Scripted tool calls** (`callTool`) call `tools[name].execute` directly: no tool part in the DB (listed in `driver-calls.jsonl`); R9 additionally has a real model call.
- **An unmarked ESC** is simulated by `POST /session/:id/abort` after the first text of the answer; there is no way to press a key.
