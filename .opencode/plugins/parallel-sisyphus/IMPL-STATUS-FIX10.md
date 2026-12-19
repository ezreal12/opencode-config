# IMPL-STATUS-FIX10 (checklist K6e, design 5.24.6)

Defect: for escalation level >= 2 the sentence, the wake note and the "reached the top" toast named the conducting child by a truncated SESSION id (`ses_e439e04c9ffeTbiJWgL…의 하위에서 미해결 1건: ...`) instead of its Task id.

## Change
- `escalation.mjs`: `createEscalation({ limits, parentOf, labelOf })` takes an optional `labelOf(sid)`. `summaryOf` uses `n === 1 ? (c.label ?? c.owner) : (labelOf(chain[n - 1]) ?? chain[n - 1])` (new helper `taskLabel`; empty/non-string results fall back to the id). Level-1 text is unchanged. The sentence still holds only: Task id label, kind, minutes (the `#seq` is added by the caller).
- `core.mjs:3386`: `labelOf: (sid) => attemptOfSession(sid)?.task ?? null` passed to `createEscalation`.

## Tests (`test/fix10.test.mjs`, 5 tests)
Level 2 names the Task id (no `ses_`); level 1 unchanged with/without resolver; unknown session falls back to the id; no grandchild text; core 3-level chain (event note, toast) names `a`, no session id, no grandchild text.
Suite: 1425 pass, 0 fail (was 1420).
