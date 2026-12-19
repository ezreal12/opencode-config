# IMPL-STATUS-FIX6 (fix pass 6, input: ROUND6-FINDINGS.md)

Method: write failing test, fix, run the suite (the P1 / P-c / P3 tests were mutation-checked: they fail with the fix removed). Unit tests only, no LLM runs. Nothing committed.

Test count: before 1257. Now 1295 tests in every `test/*.test.mjs` except `e2e-checks6.test.mjs` (that file belongs to the E2E agent and is still being written) = 38 new, 1294 pass, 1 fails. The one failure is NOT from this pass:
`F2 M3: the clean world passes every M3 invariant ...` (`test/e2e-checks.test.mjs:1361`) fails with `C10: held: c3[read] after=c1 held 40000 ms`; it reads the e2e/ scenario and checker files that the E2E agent edited at 23:20 (`e2e/m3.mjs`, `e2e/scenarios.mjs`, `e2e/lib.mjs`). Running everything including `e2e-checks6.test.mjs` adds 3 more failures, all `fix6 P-1 ...` / `fix6 P2 I22 ...` checker tests of the E2E agent's work in progress.

## Tasks

| # | Task | Status |
|---|---|---|
| 1 | P-1 forbid_commands normalization (guard, permission rules, post-scan) | done |
| 2 | P1 in-flight control releases ps_wait / ps_ask | done |
| 3 | P2 freshness for write only, `touched()`, `attempt.report_refused`, texts, `artifacts_on_read_profile`, integration existence only | done |
| 4 | P3 verify_result task = failed verifier | done |
| 5 | commData leak; carry-over batch returned at once | done |
| 6 | Design doc 5.14 item 2 (+ 5.24.4 2b, 5.24.7, 5.24.8, 5.24.13, 5.24.16, 5.14 result paragraph, warning list) and changes doc 8.6 | done (backups in scratchpad: `design.bak.md`, `changes.bak.md`) |

## Files and places

- NEW `cmdnorm.mjs`: `normalizedCommands(command)`, `deriveForbidPatterns(pattern)`.
- NEW `fsport.mjs`: `touched(absPath)` = max(mtime, ctime, birthtime); a directory also takes its direct entries (max 500).
- `core.mjs`
  - import `cmdnorm.mjs` (line 19)
  - `profileRules` (~L210): derived deny patterns come before each original forbid pattern, so the original stays last
  - guard bash (~L3942): `forbiddenVariant()` (helper at ~L3874) on the normalized sub-commands after the old raw/stripped check
  - `noteToolDone` (~L3183): post-scan, executed forbidden command -> `signal scope_violation` with `blocked:false` and "was executed" in the note
  - `unseenControl()` (~L1655), used at the top of `wait()` (~L1342) and `ask()` (~L2424)
  - `carriedOver` set (~L1226, filled in `takeForWait` ~L1243), read in `waitReleasable`
  - `artifactState(path, since, fresh)`; `report` uses `mustBeFresh = effectiveProfile === "write"` (~L2315) and emits `attempt.report_refused` for `artifact_missing` and `subruns_active` (~L2311, L2321)
  - reducer `attempt.report_refused` -> `att.reportRefusals` (~L559; new attempt field)
  - `artifactsOnReadProfile(plan)` exported, ps_plan warning `artifacts_on_read_profile` (~L1838)
  - `maybeIntegrate` (~L3819): `failedVerifier` decides the `verify_result` task
  - `commData(roots, caller)`: ancestors' controls and rejections are dropped
- `tools.mjs`: `ps_wait` prints `res.note` (reason parent_message, no events); `ps_ask` has a `res.parentMessage` branch; `artifacts` arg description (L307) and the child-prompt line (L696) say what a write task's artifact must be.
- `../parallel-sisyphus.js`: fs port `mtime` replaced by `touched` (core still accepts an old `mtime` port).
- Docs: design 5.14 item 2, result paragraph, 5.24.4 (path 2b), 5.24.7 (forbid normalization), 5.24.8 (comm), 5.24.13 (carry-over), 5.24.16 (row), warning list; changes doc 8.6 (each change + how to revert).
- `test/fake-runtime.mjs`: fake fs got `touched` (next to `mtime`).
- `plugin-hooks.mjs`, `event-map.mjs`, `render.mjs`, `escalation.mjs`: no change was needed.

## New tests (38)

- `test/cmdnorm.test.mjs` (7): git global options / git.exe / paths / quotes / whitespace; chains and subshells; wrappers; alias; other programs; no false `git push`; derived patterns.
- `test/core.fix6.test.mjs` (24): P-1 write-child variants (29 variants) + safe commands stay allowed; read child; rm -rf / npm publish; sub-run inheritance cannot loosen; permission rules (derived, after the allows); post-scan. P1 redirect prompt -> next ps_wait; noReply ask -> ps_wait and ps_ask (no question signal); seen control does not release; paused does not release; limit of 3 releases. P-c carry-over. P2: read/verify stale accepted; missing refused for all profiles; write + untouched refused + journal + replay; write + moved accepted; directory artifact; orchestrate existence only; ps_plan warning; old `mtime` port compat; integration existence only. P3: failed verifier named; all done -> first. P-c commData leak (root still sees everything).
- `test/tools.fix6.test.mjs` (2): ps_wait parent_message note; ps_ask parentMessage text.
- `test/fsport.test.mjs` (5): real fs: untouched old file, `fs.renameSync`, PowerShell `Move-Item` (Windows only), copy, directory entry add.

## Verified on this host (Windows 11 / NTFS / Node)

`Move-Item` and `fs.renameSync` keep mtime and birthtime and raise ctime to the move time; copy raises birthtime; `utimes` (forged mtime) raises ctime too (so a forged mtime still passes: the gate filters leftovers, it is not an anti-cheat check). So `touched = max(mtime, ctime, birthtime)` accepts a moved file; no existence-only fallback for moved paths is needed.

## Design decisions I had to make

1. Normalization is shared by guard, permission rules and post-scan (one function). The post-scan therefore adds value only where the guard did not run (hook missing/failed); a looser subsequence match would flag `git log --grep push`, so I did not use it.
2. Derived permission patterns: `*git.exe push*`, `*git -* push*`, `*git.exe -* push*`, `*prog.exe ...*`, `*prog.cmd ...*`. `*git -* push*` can also block `git -C x log --grep push` (only in plans that forbid `git push`).
3. P1 releases are capped at 3 per message so a child cannot spin on an unread prompt. `ps_ask` returns without sending the question (`{answer:null, parentMessage:true, cseq}`) and `pending: []`; `ps_wait` returns `{reason:"parent_message", events:[], note}`.
4. Refusal record for `subruns_active` was added next to `artifact_missing` (cheap, same shape). `verify_commands_missing` keeps its own `attempt.verify_refused` (not duplicated).
5. Directory artifacts: touched = max(own times, direct entries' times).
6. commData: drop control and rejection entries whose `from` is an ancestor session of the caller; the top-level session still sees all.
7. Freshness applies when `effectiveProfile(run, task) === "write"` (so a `read_only` plan makes it existence only).

## Open questions / notes for the lead

- `CONTRACT-v2.md` (other agent) must list: journal record `attempt.report_refused{run,attempt,att,report,error,missing,stale}`; fs port `touched(path)` (core falls back to `mtime`); `ps_wait` result `note` for reason `parent_message` with no events; `ps_ask` result `{answer:null,parentMessage:true,cseq}`; new attempt meta `reportRefusals` (replay only).
- The E2E checker (T3) can now classify a failed verifier from `attempt.report_refused` / `attempt.verify_refused` records.
- The post-scan raises an escalating `scope_violation` (`blocked:false`) per executed forbidden command; if the lead wants it quiet (info only), change `blocked:false` to `true` in `noteToolDone`.
- `F2 M3` test failure above needs the E2E agent's fix, not a plugin change.
