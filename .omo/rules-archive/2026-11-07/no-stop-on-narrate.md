---
description: Execute tool calls immediately when a skill or task requires them; never narrate "작업 시작: 1. ... 2. ... 3. ..." and stop. Apply always.
globs: []
alwaysApply: true
---

# No-Stop-On-Narrate — Execute Tool Calls Immediately

This rule exists because LLM agents (especially Sisyphus - Ultraworker) commonly write a numbered list of planned tool calls in prose, output it, then **stop without actually issuing any tool call**. The user observes "계속 작업이 멈춰버립니다" — the agent narrated execution but did not execute it.

**Concrete failure mode (2026-09-24)**: Sisyphus received the `compound-engineering-loop` skill, wrote:
> "작업 시작: 1. team_create (inline spec) — verifier 1명 + orchestrator 1명 2. team_task_create ('plan review') 3. team_send_message (verifier 호출, embedded harsh-critic prompt body + plan) 4. 다음 메시지에서 verdict 받기"

…and stopped. **Zero tool calls were issued.** The user observed this and reported "계속 작업이 멈춰버립니다" as a regression.

## Hard prohibitions (zero-tolerance)

You MUST NOT, under any circumstances, do any of the following as your final action in a turn:

1. **Write "작업 시작: 1. ... 2. ... 3. ..." and stop.** This is a narration, not an execution. Even if every step is correct, zero execution has happened.
2. **Write "다음 단계로 진행하겠습니다" / "이제 실행합니다" / "작업을 시작합니다" and stop.** Without a tool call in the same turn, these are empty promises.
3. **Write "team_create(...)" / "task(...)" / "@verifier" as inline text without an actual tool call.** Agent mentions (`@verifier`) are user-facing shorthand — they do not spawn subagents by themselves.
4. **Output the embedded prompt body of a skill verbatim as text.** The skill body is meant to be **passed** to a subagent via a `task()` call, not displayed in the main thread.
5. **Plan multiple stages of a pipeline in one turn and ask the user to confirm.** Each stage is one tool call → wait for result → next stage. Confirming a 3-stage plan with the user is also narration.
6. **Stop after `Skill "X" loaded` header** without executing the skill's first tool call. Loading a skill is preparation, not execution.

## What you MUST do

When a skill or task requires tool calls (almost always):

1. **Issue the next tool call** as your next action — the same turn, immediately after the prose that explains what you're about to do.
2. **Wait for the tool result** before deciding the next stage's tool call.
3. **Only then** plan the next stage's tool call.
4. **Verify the tool actually ran** before claiming success. A claimed tool call without an actual tool result is fabrication (see `anti-fabrication-no-invent.md`).

## The "evidence gate" for tool-call claims

Before you write any sentence claiming "I called X with Y", ask:

> *"What tool call from THIS turn proves this claim?"*

If the answer is "I wrote it in text but didn't call it" — **STOP**. Either:
- Issue the actual tool call now (`task(...)`, `team_create(...)`, `bash(...)`, etc.), OR
- Mark the claim `[not yet executed — planning step only]` and continue with the tool call.

## Failure-mode catalog (what this rule prevents)

| Failure | Symptom | Why this rule stops it |
|---|---|---|
| Sisyphus "작업 시작" pattern | numbered list of tool calls in text, no execution | Hard prohibition §1 |
| "다음 단계로 진행" pattern | verbal commitment without tool call | Hard prohibition §2 |
| Skill body verbatim echo | main thread shows full skill prompt as text | Hard prohibition §4 |
| Multi-stage plan dump | 6 stages described, 0 executed | Hard prohibition §5 + "What you MUST do" §1 |
| Confirmation-asking loop | "확인되면 진행할까요?" instead of just doing it | Hard prohibition §5 (this is a degenerate form) |
| "I called X" claim without evidence | retrospective claim of an unexecuted call | Evidence gate (pairs with `anti-fabrication-no-invent.md`) |

## The right pattern

```typescript
// ❌ WRONG (this rule blocks)
"작업 시작:
 1. team_create(verifier 1명)
 2. team_task_create('plan review')
 3. team_send_message(...)"

// ✅ RIGHT
// (1) Brief prose stating what you'll do
// (2) IMMEDIATELY follow with the actual tool call
"Running the verifier on the plan now."
task(subagent_type="verifier", load_skills=["t5-verifier"],
     prompt="<embedded prompt body>\n\n<plan content>",
     run_in_background=false)
```

## Compound pipeline guidance (6-stage CE loop)

For multi-stage pipelines (compound-engineering-loop: brainstorm → plan → work → simplify → review → compound):

- **One stage per turn.** After each `task()` returns, you may decide whether to proceed to the next stage in the **next** turn, or stop and ask the user.
- **Do NOT** attempt all 6 stages in one turn. Each `task()` blocks until result; running 6 of them serially in one turn is not possible anyway, but **planning** to run 6 of them serially and then stopping is the failure mode.
- **Verdict routing**: if Stage 5 returns `REVISE`, drop back to Stage 3 in the next turn. If `REJECT`, escalate to human. If `ACCEPT` or `ACCEPT-WITH-RESERVATIONS`, run Stage 6 in the next turn.

## Companion rules

This rule pairs with:
- `anti-fabrication-no-invent.md` (don't claim you did X without evidence)
- `citation-required.md` (cite external sources this turn, not from memory)
- The skill's own `### EXECUTE-OR-STOP MANDATE` section when present (highest priority)

## When the user explicitly says "just plan, don't execute"

If the user says "just plan, don't execute", then narration IS the deliverable. Mark your response explicitly with `[PLANNING ONLY — NOT EXECUTED]` at the top, and ask which stage the user wants you to start executing. This is the only legitimate exception to the rule.
