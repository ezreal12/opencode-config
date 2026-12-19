# IMPL-STATUS-FIX7 (fix pass 7, two latent defects from round-7 verifiers)

Method: failing test first (9 of 10 new core tests were red, the cmdnorm/guard ones for the right reason), fix, full suite. Unit tests only, no LLM/E2E runs. Nothing committed. Design doc, checklist and e2e/* were not touched.

Test count: before 1326 pass / 0 fail. Now 1337 tests = 11 new, 1333 pass, 4 fail. The 4 failures are NOT from this pass: `T-10a M1-batch`, `T-10a M1 coverage`, `REAL 2/M1`, `REAL 6 (frozen round-6 evidence)` are e2e checker tests (`test/e2e-checks*.test.mjs`); they read only `e2e/*.mjs`, which the E2E agent is editing right now (uncommitted changes in e2e/checks.mjs, checks2.mjs, checks6.mjs, m3.mjs appeared during this pass). No e2e file imports core/cmdnorm/render/tools.

## Task 1 - rm flag variants bypassed forbid_commands: done

Cause: the guard matched `*rm -rf*` against the raw command and the normalized sub-commands, and normalization only removed quotes/paths/spaces, so `rm -fr x`, `rm -r -f x`, `rm -Rf x`, `rm --recursive --force x` never contained the text `rm -rf`. (`rm   -rf x`, `/bin/rm -rf x`, `rm.exe -rf x` were already caught by the round-6 normalizer; the new tests keep them covered.)

Fix (`cmdnorm.mjs`):
- new `rmCanonical(tokens)` (L101): scans all tokens after `rm` (GNU rm takes flags after operands too, `--` ends the flags), recursive = `-r`/`-R` inside any short cluster or `--recursive`, force = `f` inside any short cluster or `--force`. Returns the operands only when BOTH are present.
- `collect()` (L141): for program `rm`, when both are present, also adds `rm -rf <operands>` and `rm -fr <operands>` (the second so that a user pattern `*rm -fr*` catches `rm -rf x` as well). Other flags (`-v`, `-i`, `--no-preserve-root` ...) are dropped from the canonical form only; the plain form is still added as before.
- Nothing changed in `core.mjs` for this: `forbiddenVariant()` (guard, ~L3893) and the post-scan in `noteToolDone` (~L3197) already feed every normalized form through `patternMatch`, so the guard (write and read children), the not-blocked `scope_violation` post-scan and the inheritance rule (union of patterns, a child can never loosen) pick it up automatically.
- Harmless commands stay allowed: `rm -r x`, `rm -f x`, `rm -R x`, `rm --force x`, `rm -i x`, `rm file.txt`, `rm -- -rf`, `echo rm -rf` (the last one is still caught by the raw text match as before, that is existing behaviour for a pattern `*rm -rf*`).

## Task 2 - an aborted verification command was recorded as `ran`: done

Real shape (e2e-out/7/M3 db/part.jsonl line 371): tool part `status: completed`, `metadata.exit: null`, output `(no output)\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>`. `classifyCommand` returned `ran` for an unknown exit without a not-started marker.

Fix:
- `core.mjs` `abortedOutput()` (L464, exported): true only when the words sit inside a `<shell_metadata>` block (the same words in a command's own output do not count).
- `classifyCommand()` (L476): exit 0 is still always `ran` (a rerun that exits 0 wins); otherwise aborted marker -> new status `aborted` (checked before the not-started markers). `recordedStatus()` (L490) maps `ev.aborted === true` -> `aborted`.
- `recordCommand()` (L426): new per-attempt list `att.aborted` (init in `newAttempt`, L358, plus `??=` for old state); the "last result wins" removal now covers all four lists, so run -> abort leaves it aborted and abort -> run (exit 0) leaves it ran.
- `noteToolDone()` (L3194): journals `attempt.tool_done {aborted: true}` (replayable).
- `verifyEvidence()` (L3768) / `commandReasons()` (L3753): `aborted` list and `reasons[].why = "aborted"`; an aborted command stays in `missing`, never in `ran`, so the verdict can never be `passed`. `notRunNote()` says "Aborted before it finished (an aborted command is not a pass): ...". `maybeIntegrate` puts `aborted` into the journaled `verify_result`.
- First `done` refusal (`ps_report`, ~L2352): `attempt.verify_refused` and the `verify_commands_missing` result carry `aborted: [...]` and `reasons`; `tools.mjs` (~L127-138) writes the hint "끝나기 전에 중단(abort)되었다. 통과가 아니다." and the usual closing advice (rerun the same string or report failed).
- `render.mjs` (`evidenceLines`, ~L706): `aborted` list and `why: "aborted"` render as `중단됨(끝나기 전에 abort 됨, 실행한 것으로 치지 않음)`; the word 통과 never appears next to it, also on a run marked verified.
- `plugin-hooks.mjs` (`tool.execute.after`): the output was cut with `slice(0, 2000)`, which would have dropped the `<shell_metadata>` block at the END of a long output. Now a long output is passed as first 1500 + `\n...\n` + last 500 chars.

## New tests (11)

`test/core.fix7.test.mjs` (10):
- `F7-1 cmdnorm: every recursive+force combination of rm also yields the canonical rm -rf <operands>`
- `F7-1 cmdnorm: rm with only one of recursive/force (or none) gets no canonical rm -rf form`
- `F7-1 guard: forbid_commands [rm -rf] stops every flag variant for write and read children; harmless rm stays allowed`
- `F7-1 inheritance: a sub-run cannot loosen the rm -rf ban, the flag variants stay denied`
- `F7-1 post-scan: an executed rm -fr that the guard did not see is journaled as a not-blocked scope_violation`
- `F7-2 classifyCommand: unknown exit + aborted marker is aborted; exit 0 is still ran; ...`
- `F7-2: an aborted verify command is not a run: the first done is refused with verify_commands_missing and says it was aborted` (also: second done accepted but verdict `unverified`, never `passed`; journal has `aborted`)
- `F7-2: later result wins - an aborted run followed by a rerun that exits 0 counts as run; a run followed by an abort does not`
- `F7-2: an aborted command next to a good one - only the aborted one is missing`
- `F7-2 render: an aborted command is listed as aborted, never as passed`

`test/plugin-hooks.test.mjs` (1): `F7-2: tool.execute.after keeps the tail of a long output, so the aborted marker still reaches noteToolDone`.

## Decisions / not done / open questions

- NOT done (on purpose): OpenCode permission-rule derivation for rm flag variants. `deriveForbidPatterns("*rm -rf*")` is pinned by an existing test (`*rm.exe -rf*`, `*rm.cmd -rf*` only) and the guard is the primary enforcement; adding deny rules for `*rm -fr*`, `*rm -r -f*` ... would be cheap but changes that pinned list and OpenCode's matcher cannot cover all orderings anyway. Say so if you want it.
- `rm` inside other programs (`find . -exec rm -fr {} \;`, `xargs rm -fr` is covered by the wrapper rule, `find -exec` is not) is not normalized; the raw text match still catches the exact `rm -rf` spelling. Same documented limit as before (not a sandbox).
- The canonical form is added for both orders (`-rf`, `-fr`) so a user pattern written either way catches both. Side effect: a pattern `*rm -fr*` now also stops `rm -rf x`. That only ever makes a forbid list stricter.
- A command counts as `aborted` only when the exit is not 0. An aborted command with a numeric non-zero exit (e.g. 130) plus the marker is also `aborted`, not `failed_exit`.
- The tool part status (`error`/`aborted`) is not used: the plugin only sees `tool.execute.after` (output + metadata), and the real evidence shows `completed` with the marker. If OpenCode later reports an aborted bash as `status: error` without calling the after hook, the command is simply never recorded, which is also "not run".
- Aborted state of a command is per attempt like the other lists; across several verifier attempts the existing union rule applies (a successful run in any attempt counts).
