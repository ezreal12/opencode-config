# IMPL-STATUS-W3 (core fixer B) - public changes for W4 (tools / render / prompts) and the checker agent

Files touched: `core.mjs`, `inherit.mjs`, `../parallel-sisyphus.js` (fs port), `test/core.fix5b.test.mjs` (new), `test/fake-runtime.mjs` (`createFakeFs`: `mtimes`, `mtime`, `touch`), tests of `core.fix2/3/4`, `core.slots`, `core.guard`, `inherit`.
Not touched: `tools.mjs`, `render.mjs`, `plugin-hooks.mjs`, prompts, `e2e/**`, docs.

## Journal record shapes
- `attempt.tool_done {run, attempt, name:"bash", command, exit?, not_started?:true, failed_exit?:true, marker?}`. `not_started` and `failed_exit` are exclusive. `marker` = first matched shell marker name (list order of `NOT_STARTED_MARKERS`, e.g. `ParserError`). Older records (exit only) are classified on replay: exit 0 ran, 126/127 not_started, other non-zero failed_exit.
- `attempt.verify_refused {missing, not_started?, failed_exit?}`.
- `signal verify_result` fields: `ran`, `missing` (every declared string not run: never issued + not_started + failed_exit), `ran_instead`, `denied_cmds`, and only when non-empty `not_started`, `failed_exit`. Note: `unverified: not run: <never issued + not started>. Could not start on this host ...: <not_started>. Exited with a non-zero code (a failed command is not a pass): <failed_exit>. The verifier ran instead: ... Guard refused other commands: ...` (parts absent when empty). The word "passed" appears only when the verdict is `passed`.
- Run end: `run.state done_unverified {verified:"unverified", missing}`; `run_done` note `done_unverified: verify commands not run: ...; verify commands exited with an error: ...`. The `verifier_reported_fail:<task>` problem and the FAIL-body parsing are gone (kind=failed alone decides).
- `run.state` over-states set `run.endedAt` in state (not in snapshots).
- `pause_leak` / `abort_requested{reason:'pause_leak'}`: shape unchanged, trigger changed (B6).
- `signal subtree_unresolved` note: `<sender>의 하위에서 미해결 1건: <task> <kind label> <N>분째 | #<seq>` (no child text).

## Core return values (tools layer must render these) - W4
- `report(done)` first refusal: `{ok:false, error:"verify_commands_missing", missing, not_started?, failed_exit?, reasons:[{command, why:"not_started"|"failed_exit"|"never_run", exit?, marker?}]}`. Tool text must name which declared strings were not run and why (exit code or marker) and say: run exactly the declared string, or report `kind=failed`. (`tools.mjs` currently reads only `missing` and `not_started`.)
- `report(done)` artifact refusal: `{ok:false, error:"artifact_missing", missing, stale?:[paths], detail?}`; `detail` is a ready Korean+English sentence (errorLine already prints `res.detail`).
- `plan()` warning `{code:"verify_command_shell_syntax", detail}`: render next to `verify_command_undeclared`.
- `plan()` errors: `write_scope_overlap` also for orchestrate tasks with a write_scope; "parent orchestrate task has no write_scope" is now `write_scope_outside_parent` (message contains "no write_scope"). The code `orchestrate_write_scope_missing` no longer exists: remove it from `tools.mjs` error tables (lines ~77 and ~184) and docs.

## Ports and options
- `fs.mtime(path) -> number|undefined` (ms), optional. No port or no known mtime = existence only. Entry: `fs.statSync(...).mtimeMs`. Rule: mtime < attempt start = stale (equal is fresh). Only the `done` check uses it; the final Run audit is existence only.
- `createSupervisor({..., platform = process.platform, env = process.env})` (for the `verify_command_shell_syntax` warning only).
- `DEFAULTS.audit_ignore` is `[]`. The E2E harness (not W3's file) must pass `PS_LIMITS_JSON={"audit_ignore":["undefined/**"]}` while the HOME-unset workaround is needed.
- New exports of `core.mjs`: `classifyCommand(exit, output)`, `notStartedMarker(output)`, `NOT_STARTED_MARKERS`, `shellSyntaxWarnings(plan, {platform, env})`.

## Behavior kept (documentation only)
- B7: only sub-runs go `paused_control` on a pause; the paused node's own Run stays `running` (doc agent corrects 5.24.12 / 5.5 wording to "하위 Run은").
- B13: a child plan raising `max_depth` / `max_tasks_total` is refused with `constraint_relaxed` (add a row to the 5.24.7 table).
- Blocked scope violations still do not fail a Run (DEC1).

## Tests
`node --test "test/*.test.mjs"`: 1166 pass, 0 fail at the last full run (before the final re-check; see the final report). `test/core.fix5b.test.mjs`: 24 tests, 20 of them failed on the old code.

## Not verified on a real server
The entry `fs.mtime` port has no test of its own; the B6 race and the B2 clock are unit-tested with the fake runtime only.
