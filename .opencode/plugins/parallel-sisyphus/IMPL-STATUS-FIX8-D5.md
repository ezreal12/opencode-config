# IMPL-STATUS-FIX8-D5 (round-8 audit, driver D5)

Owned file: `e2e/drivers/d5.mjs` only. No plugin, common.mjs, checker, scenario or doc change.
Run: `node e2e/drivers/d5.mjs --out ...\e2e-out\fix8\d5` (PowerShell, SHELL unset), final result **92/92 checks**, 10 steps (41 before).
Evidence dir: `e2e-out/fix8/d5` (driver-items.json, journal/, evidence/h1-bash-parts.json, h2-reports.txt, h3-report.txt, w1b-leak-shell.txt); log `e2e-out/fix8/d5-run2.log`.
Unit tests: `node --test "test/*.test.mjs"` 1399 pass, 0 fail.

## Tags on existing steps
a -> K8 | d1 -> H1,H2 | b+d2 -> H1,H2,W3 | c -> W3

## New steps / items
Seeded project files (committed seed): `scripts/d5-fail.mjs` (exit 1), `scripts/d5-flaky.mjs [name]` (first run exit 1, later exit 0; marker in .git), `scripts/d5-leak.mjs` (shell write in and out of scope), agent `.opencode/agents/d5-runner.md` (runs listed commands, never reports itself; the script reports).

| Item | Step | Evidence | Result |
|---|---|---|---|
| H4 | `h4.` (6 checks) + 1 check in h1 | `ps_plan` on the real server host (precondition check: win32, SHELL unset): `a && b` and `a \|\| b` -> exactly one `verify_command_shell_syntax` warning naming the command, plan still accepted; plain commands -> no warning; the `ps_plan` tool text carries the code + hint | PASS |
| H1 | `h1.` (16 checks) | Real verifier session: `node scripts/d5-fail.mjs` -> tool_done `exit:1, failed_exit:true`; `git status --porcelain && git diff --stat` -> `exit:1, not_started:true, marker:"ParserError"`; flaky -> exit 1 then (after a control ask) exit 0. First `done` refused `[verify_commands_missing]` with missing=[fail,parse], failed_exit=[fail], not_started=[parse], reasons carry exit 1 / marker. Run `done_unverified`, verified `"unverified"`; verify_result ran=[flaky] only | PASS |
| H3 | `h3.` (5 checks) | `ps_view report` text: `실행 실패(종료 코드 1): node scripts/d5-fail.mjs`, `시작되지 않음 (ParserError): ...`, `검증: 미확인`, the `unverified: ... Could not start ...` note; no `통과` on those lines | PASS |
| H2 | `h2.` (9 checks) | (1) every command ran (OK cmd + flaky rerun to 0) but verifier reports `kind=failed` with body "PASS": verify_result `failed`, ran=2, missing=0, Run `failed`, verified false, problems `task_failed:verify`. (2) all ran, `kind=done` with body "FAIL: ...": verify_result `passed`, Run `done` verified true | PASS |
| W1b/W3 | `w1b.` (9 checks) | Real write child ran `node scripts/d5-leak.mjs` via bash: `leak-shell.txt` (outside `out/**`) exists on disk and in changedFiles, `out/shell-ok.txt` (inside) too; Run `failed`, problem exactly `scope_audit:leak-shell.txt` (in-scope file not listed); run_done `failed: ... scope_audit:leak-shell.txt`; no attempt.denied, no scope_violation (guard never saw it) | PASS |
| W3 counter | `w3b.` (6 checks) | Real `tool.execute.before` hook denies `write` and `edit` outside write_scope: 2 scope_violation `blocked:true`, no file left (`leak-blocked.txt` absent, README unchanged), Run not `failed`, run_done counts "blocked scope violation" | PASS |
| K8 | tag only on step `a` (control.unreachable is D1's) | 17 checks | PASS |

## Notes (not plugin defects)
- First attempt of H2 failed because a real model reports `done` by itself when every command passes (before the script could report `failed`): the attempt ended `reported_done`. Not a plugin defect (the footer asks for it). The step now declares an extra flaky command, so the runner waits for a parent rerun request, then the script reports. H1 does not have this problem (failed commands keep the runner waiting).
- The checker prints `MAJOR I15` for H2 case (2) ("passed" with a done body starting with FAIL). That is the intended DEC2 behavior being exercised on purpose (kind decides); it is a MAJOR note only, not a failed check. Driver exit is 0.
- Model dependence: H1/H2/W1b rely on the real model obeying "run exactly this command" instructions (d5-runner system prompt and an explicit prompt for the write child). Both runs obeyed. A disobedient model would show as failed checks, not as false passes.
- `changed` list in the W1b evidence includes `undefined/...` paths: the pre-existing `audit_ignore` workaround (DEC1), unrelated.

## Plugin defects found
None.

## Could not prove
Nothing from the assigned list. `control.unreachable` (K8) intentionally left to D1.
