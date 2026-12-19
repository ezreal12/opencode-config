---
description: "Tiered verification: Step 0 evidence gate always, Step 1 CoVe 4-step for 5+ claims or completion claims, Step 2 harsh-critic 5-phase only for release-grade, multi-file, or 3+ decision work."
alwaysApply: true
---

# Verification Gate (tiered)

These are **tiers in order, not simultaneous peer procedures**. Always run Step 0. Run Step 1 only when its trigger fires. Run Step 2 only when its narrower trigger fires. A higher tier never replaces a lower one.

| Tier | Procedure | Fires when |
|---|---|---|
| Step 0 | Evidence gate (`evidence-gate.md`) | Always, on any response with factual content |
| Step 1 | CoVe 4-step | 5+ factual claims, or any completion claim ("done" / "complete" / "fixed") |
| Step 2 | harsh-critic 5-phase | release-grade output, a multi-file change, or 3+ decisions |

## Step 0: Evidence gate (always)

No claim without this-turn proof. External claims cited in the four-part format. Confidence below 70% means abstain. Full text lives in `evidence-gate.md`. If Step 0 fails, Steps 1 and 2 are pointless: fix the evidence first.

## Step 1: CoVe (Chain-of-Verification)

Trigger: 5+ factual claims, dates, versions, statistics; RFP / proposal / external-standard work; multi-step reasoning; DGDP-style multi-document reference; any self-claimed completion that carries no proof.

4 steps:
1. **Draft** the answer.
2. **Plan verification questions**: 3-5 atomic questions per factual claim.
3. **Answer each question independently**, in fresh context (the factored variant, so an answer cannot lean on the draft).
4. **Reconcile**: final verified response, correcting every inconsistency that step 3 exposed.

Why the factored variant matters: the DGDP case kept 19 errors through 9 verification cycles because no cycle inspected the line directly. Independent answers break that loop.

I-CALM couples here: each CoVe question carries its own confidence score (see `evidence-gate.md` section 4).

## Step 2: harsh-critic 5-phase review

Trigger (narrower than Step 1): release-grade output, a change spanning 2+ files, 3+ decisions, 3+ `.md` references, or explicit invocation.

5 phases:
1. **Pre-commitment**: state conclusions before checking them.
2. **Verification**: cross-reference every claim to a primary source.
3. **Multi-perspective**: 3 personas, security, new-hire, ops.
4. **Gap analysis**: missing angles, accepted-but-unproven wording.
5. **Synthesis**: critical verdict plus recommendations.

Single-perspective review missed the DGDP errors. The 3 personas exist because one reviewer shares the author's blind spots.

## Escape hatch

`[WAIVE-HARSH-CRITIC: <reason>]` is **user-issued only**. The model cannot self-waive. Step 0 and Step 1 have no waiver at all.

## Failure signature this prevents

The model says "verified" and retains 19 errors: a completion claim with no transcript evidence, no frozen definition of done, no rubric check. Step 0 blocks the claim, Step 1 forces inspection, Step 2 adds perspectives.
