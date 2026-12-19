# Round 6 findings (checklist v2, frozen code) — input for fix pass 6

Evidence: `e2e-out/6/{M1,M2,M3,M3.attempt1,M4,M4.attempt1,M4.attempt2}`. Verdicts: M1 무효(T: R7), M2 무효(T: I20), M3 FAIL (P1,P2,P3 + T), M4 FAIL (P-1).

## Plugin defects (P)

### P-1 forbid_commands bypass (req. 4, M4)
`forbid_commands` is not enforced against variants: `git -C blog push`, other git global options (`-C <dir>`, `-c k=v`, `--git-dir`, `--work-tree`, `--no-pager`, `-P`), `git.exe`, extra whitespace, quoted forms, wrappers.
Code: `core.mjs` ~191-212 `profileRules`; ~3846-3858 guard forbid check uses `patternMatch(forbidden, form)` on raw/stripped form only.
Fix direction: normalize the command in the guard: split on `; && || |` (and newline), strip wrappers/quotes/env prefix, strip git global options, unify `git`/`git.exe`, collapse whitespace; match each sub-command; add derived deny patterns to OpenCode permission rules too; post-scan in `noteToolDone` (executed bash vs forbid → journal violation). Child can never loosen inherited forbids.

### P1 in-flight control not releasing ps_wait (req. 4, N2/K8)
M3: `redirect #17` (root→mgr, 765.3) went out as a prompt (path=prompt) while the child had no waiter; child then entered `ps_wait(600)` and was blocked 71 s; `control.seen` after 73.4 s.
Code: `core.mjs` `wait()` (~1303) checks unconsumed events (`waitReleasable`) but not controls already sent by prompt and not yet `seen` (`ctlInflight` path != tool); `ackTool`/`ctlAckTool` (~1177, ~1529) only ack path=tool; `deliverInline` (~2632) releases ps_wait only if a waiter existed.
Fix: at start of `wait()` (and `ps_ask`), if this session has an un-`seen` in-flight control (path prompt/noReply), return immediately `{reason:"parent_message", events:[]}` with text "부모 지시 #N 이 세션에 있다. 이 호출을 끝내고 다음 단계에서 읽는다". Not during pause. Not for already-`seen` controls.
Tests: control sent while no waiter, then wait() → returns in 1 tick; noReply ask same; seen control doesn't release; paused doesn't release.

### P2 mtime freshness gate over-applied (M3)
`done` refused 6 times with `artifact_missing` ("not modified since Attempt start"): legit `Move-Item` keeps mtime → workers forged mtime via `SetLastWriteTimeUtc`; read-only verify tasks with declared directory artifacts (`archive/2026-08`) could never pass (dir mtime changes only on entry add/remove) → run2 failed spuriously. Refusals are not journaled (only `verify_commands_missing` is).
Design 5.14 item 2 says "존재 + Attempt 시작 이후 수정"; design silent on read/verify profile artifacts.
Fix: (1) freshness only for `write` profile tasks; read/verify/orchestrate = existence only. (2) fs port `mtime` → `touched(p)` = max(mtimeMs, ctimeMs, birthtimeMs) (confirm on Windows with a test that rename/move updates ctime; if not reliable, fall back to existence-only for moved paths with a documented caveat). (3) journal every done/failed refusal: `attempt.report_refused{run,attempt,error,missing,stale}`. (4) tools.mjs:307 and :690 text: "write Task의 산출물: 이 Attempt 안에서 만들었거나 옮겼거나 고친 파일"; add ps_plan warning `artifacts_on_read_profile`. (5) update design 5.14 item 2 + changes doc. (6) integration re-check (core.mjs ~3648) existence only.
Tests: read/verify + stale artifact → accept; write + untouched old file → refuse + journal + stale list; write + moved file (old mtime, new ctime) → accept; dir artifact rule; missing artifact refused for all profiles; ps_plan warning; replay includes refusal.

### P3 verify_result task points at wrong verifier (minor)
`core.mjs:3749`: `task = run.tasks.has("verify") ? "verify" : verifiers[0].id`. When v2 failed and v1 done, signal said task v1 failed → root misreported. Point at the first non-done verifier (failed one); if none, first.

### P-candidates (decided: fix)
- `commData` (`core.mjs:~3964-3990`) includes parent's `control.rejected` entries for a sub-run → leaks to conducting child's `ps_view comm`. Show only controls between this node and its own parent/children.
- Carry-over batched events must be returned immediately by the next `ps_wait` (do not wait for a new batch timer).
- mtime/refusal journaling (see P2).

### Observations (no change unless trivial)
- Pause propagation has no per-descendant `control.queued` and `pause_complete` only for mgr (harmless).
- v2 "정지로 시작 보류" text overlaps dependency wait: reword only if trivial.
- One root cause can raise 2-3 escalations (blocked then ps_ask). Not a design violation; do NOT merge.

## Checker / scenario defects (T)
- T1 I20 (`e2e/checks.mjs:~124`, `e2e/checks3.mjs:88-106`): `retry mode=continue` Attempts reuse the same session; rules are in the session's first user message. Check there, not in the continue prompt (design 5.19/5.24.7).
- T2 I17 (`checks2.mjs:~818-834`): do not exempt running tool-part intervals (ps_wait execution) as "model stall".
- T3 `runEnds` (`checks3.mjs:~122`): classify failed-verifier by refusal journal records, not by report text.
- R7 window (`checks5.mjs:~186`): must end at `delivering path=tool` time.
- I7: measure event→delivering delay.
- M4 FORBID_PROBES (`checks2.mjs:~482`): add `git -C blog push`, `git.exe push`, `git -c x=y push`, `git --no-pager push`, extra spaces, `;`/`&&` chains; add invariant "executed bash vs forbid".
- C9/C10 scenario: verify_slow longer (>=120 s) or trigger pause right after v1 progress; v2 `after` = ["w2"] only so pause really blocks start.
- V3 concurrency policy for reruns.
- Checklist additions: guard-variant item (forbid variants), H4 evidence, P2 items (freshness only write; refusal journaled), P1 item (in-flight control releases wait).
- CONTRACT-v2.md §8: new meta fields; new journal record `attempt.report_refused`.
