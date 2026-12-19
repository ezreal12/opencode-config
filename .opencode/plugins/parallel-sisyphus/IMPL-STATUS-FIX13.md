# IMPL-STATUS-FIX13 (D1 R11a retry, D4 H5)

Files changed: `e2e/drivers/d1.mjs`, `e2e/drivers/d4.mjs` only. Nothing committed.

## Results
| Driver | Before | After | Exit | Evidence |
|---|---|---|---|---|
| D1 (port 14985) | 170/170 | 177/177 | 0 | `e2e-out/fix13/d1` (log `e2e-out/fix13/d1.log`) |
| D4 (port 14988) | 277/277 | 373/373 | 0 | `e2e-out/fix13/d4` (log `e2e-out/fix13/d4.log`) |

Unit tests: `node --test "test/*.test.mjs"` 1477 pass, 0 fail.

`e2e-out/fix13/d1-run1-factfail` is a first D1 run that failed only because I used `env.fact("R11a_retry")` (driver-checks.mjs has no judge for a new fact name; I do not own that file). The step itself passed there. I replaced the fact with an evidence check and re-ran; the clean run is `d1`.

## Item 1 - D1 R11a retry (tag R11)
Step: `R11a retry: an unconfirmed wake is not resent while the owner is in the provider retry state ...` (7 checks).
Method: owner with swallowed prompts, a blocked report makes one wake send; `synth(env, OW3, "retry")` (the same `onRuntime` helper as the busy step); hold 12 s (> 3x ack_timeout 3 s), then 6 s more; then `synth(..., "idle")`.
Evidence line: `retry held 18230 ms, 1 send during it, the resend 2612 ms after idle (ack_timeout 3000 ms)`. Also no `unreachable`, a NEW messageID with the same #seq on the resend.
Verdict: PASS (core.mjs:1497 `processing = busy || retry || assistantOpen` behaves as designed). No plugin defect.

## Item 2 - D4 H5 (tag H5)
Step: `H5: a verify session's read allow list ...` (96 checks), on the `vf` verify child of the guard Run (before the abort/W8 part).
- Persisted rules (GET /session, verify child): allow entries for all 17 `READ_ONLY_BASH` patterns (grep *, head *, tail *, wc *, git status*, log*, diff*, show*, ls-files*, remote -v*, branch --show-current*, branch --list*, rev-parse*, config --get*, rg *, ls*, cat *) and the verify runners (node --test*, npm test*, pytest*, go test*, cargo test*); read session has the read set but not `node --test*`; all read allows precede the `*;*`/`*|*`/`*>*`/`--output`/`--pre` denies (index 16 < 36); no allow for edit/write/bare bash `*`; first rule is deny `*`.
- Guard, 19 read forms (grep/head/tail/wc, `git --no-pager status|log|diff|show|ls-files|remote -v|branch --show-current|branch --list|rev-parse|config --get`, plain git forms): all allowed; each `--no-pager` form is written back as the plain `git ...` form; a local last-match evaluation of the persisted rules also allows the written form.
- Guard, 20 write forms (git commit/add/checkout/reset --hard/branch -D/config set/remote add/diff --output/push, with and without `--no-pager`, redirects, pipes to tee, `;`/`&&` chains, `--pre`, rm -rf, sed -i, tee): all refused, all denied by the persisted rules too, and at least 20 `attempt.denied` records.
Evidence line: `read forms allowed 19/19, write forms refused 20/20, missing persisted allow rules 0, last read allow at index 16 before the first meta deny at 36`.
Verdict: PASS. No plugin defect.

## Unproven / notes
- The "real permission layer" part of H5 is shown through the persisted session rules (read back from the server) plus a local re-implementation of the last-match wildcard rule in the driver, not by OpenCode's own matcher executing a bash tool call; a real tool call through OpenCode's matcher is covered by the existing M4-verifyallow / false_denials invariants, not by this step.
- D1 timing check uses the probe's `t` against the driver's `Date.now()` (same host clock); it held (resend 2612 ms after idle).
- Both runs show the usual I12 WARN (root ends turn while its Run runs) as before.
