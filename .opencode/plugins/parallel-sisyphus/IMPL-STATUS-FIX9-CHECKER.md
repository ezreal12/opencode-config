# IMPL-STATUS-FIX9-CHECKER

Status: done. Files changed: `e2e/checks.mjs`, new `test/e2e-checks9.test.mjs`. No plugin file, driver, scenario, doc or checklist touched. Not committed.

## Changes (both in I1)

1. Rule (c) "caller text spread to descendants":
   - New `export CASCADE_PHRASES` / `stripCascadePhrases(text)`: read-only copies of the supervisor's fixed cascade sentences (`STOP_TEXT`, `RESUME_TEXT` Korean + English) from `core.mjs`.
   - A `control.queued` with `via: "cascade"` is skipped (its text is the supervisor's).
   - The caller text and every descendant message are compared after stripping the fixed phrases. A stop without caller text (journaled as the fixed stop sentence) therefore no longer counts as a caller text. Any other text (e.g. `SECRET-CALLER-TEXT`), alone or appended to the fixed sentence, in a grandchild or sibling is still flagged.
2. "resume message ... outside the subtree of any resume/retry/adopt target" (found on `e2e-out/fix8/d1`, the only INVALID verdict): a RESEND of an unconfirmed resume (delivering `retry` 2..5, 12 s apart) was judged against a `control.queued` window of only 1 s before the message. The matching queued control is now also found through the `delivering` record of that messageID (`cseqs`, same run). A resend that carries no resume cseq, or that goes outside the subtree, is still flagged.

## Verdicts (offline `node e2e/checks.mjs <dir> --no-write`)

| evidence | before | after |
|---|---|---|
| 8/M1..M4, 8/drivers/d1..d6 | VALID | VALID (unchanged; only existing MAJOR notes: M1-content x3, I7 SLOW_DELIVERY in d3/d6) |
| fix8/d1 | INVALID (I1: 4x resume resend, msgs 1bc342b84, 1bc3442fe, 1bc3471f5, 1bc34a0ed, session ses_e43cbfbe2 = run17 u1) | VALID |
| fix8/d2, d3 | VALID | VALID (d3: I7 SLOW_DELIVERY x2, informational) |
| fix8/d4 | VALID | VALID (I7 SLOW_DELIVERY x6, 8.5-9.2 s, bound 7 s; informational MAJOR) |
| fix8/d5 | VALID | VALID (I15 MAJOR note: done report body starts with FAIL, planted on purpose) |

Note: rule (c) did not fire on any of the existing evidence (the swallowed grandchild stop prompts never reach the DB), so the rule-(c) fix is proved by unit tests only; the actual INVALID in fix8/d1 was the resume-resend artifact above.

## Tests

`test/e2e-checks9.test.mjs`: 11 tests (clean + planted for both fixes, `SECRET-CALLER-TEXT` leak to grandchild / sibling / appended). The 3 clean cases fail on the old logic and pass on the new one (verified by temporarily reverting). Full suite: `node --test "test/*.test.mjs"` 1420 pass, 0 fail.
