# IMPL-STATUS-W9 (fixer W9)

Files touched: `core.mjs`, `e2e/checks.mjs` (I8), `e2e/checks5.mjs` (R7), `test/core.fix9.test.mjs` (new, 8), `test/e2e-checks5.test.mjs` (+1), `test/e2e-checks.test.mjs` (+1), `INTEGRATION-LOG.md`, `CHECKER-CHANGES.md`. Nothing committed; existing evidence untouched. New evidence: `e2e-out/w9/{d2,d4,d5}` (+ console logs).

## Changes

1. DEF-1: `applyEvent` `control.queued` with `action:"stop"` sets `att.stopRequested`. `drainEnded()` therefore cancels the sub-runs for any end of a stopped attempt (own report, forced abort, error). Journaled, replay-safe; a retry is a new attempt without the flag. Side effect (intended): after a supervisor restart the 60 s stop clock is re-armed for a stopped attempt that still works.
2. DEF-2: `setTaskBudget` refuses (`budget_above_parent`, no number) above the Run's own plan cap OR above the nearest non-own cap (the cap on the task owning this Run, then upward).
3. R7 / merged events: the checker was wrong. Core journals `merged:[[..],..]` on `delivering`/`delivered` (flat `seqs` unchanged); R7 ranks a group by its first member (`rankedSeqs`, with a same-key fallback for evidence without `merged`).
4. I8 vs resend: `delivering` of a wake has `attempt` and `resend:true` (attempt > 1). I8 allows one full copy plus one per re-send of a not-yet-confirmed delivery; a re-send after `delivered` still fails.
5. Item 6 (not changed): resend intervals. Code: `ack_timeout` = 30 s for the first window, then `ack_backoff` 30, 60, 120 (last repeated), i.e. gaps 30, 30, 60, 120, 120 s. The checklist says 30, 60, 120.

## Results

Full suite `node --test "test/*.test.mjs"`: 1257 tests, 1257 pass, 0 fail (baseline ~1250).

Real server (`PS_E2E_TMP_PREFIX=ps-w9-`), evidence `e2e-out/w9/<driver>`:

| driver | port | checks | failed |
|---|---|---|---|
| D2 | 14986 | 103/103 | 0 (K5a, K5c incl. "A cannot give its child g1 a cap above the cap O set on A's task", checker hooks K5a and K5c pass) |
| D4 | 14988 | 112/112 | 0 (R7 and I8 PASS; the run contained a real merged group `merged:[[86,91]]` and a resend `attempt:2,resend:true`) |
| D5 | 14989 | 41/41 | 0 (R7, I8 PASS) |

Password scan of `e2e-out/w9` (value, base64 of `opencode:value` and `:value`): 0 hits in 134 files. No listener on ports 14985-14989 afterwards; no `ps-w9-*` folder left in TEMP.

## Not resolved / notes

- W8 observation 3 (owner idle unknown before it owns a Run) and 4 (abort before first token gives no `session.error`) were not in scope and are unchanged.
- The checker still reports INVALID for D1 because of explained `I17` lines (unchanged, W8 note).
