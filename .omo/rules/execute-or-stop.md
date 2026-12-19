---
description: "Execute-or-stop: never end a turn on a narrated plan. After a skill loads, the next turn must contain a tool call. One pipeline stage per turn."
alwaysApply: true
---

# Execute-or-Stop

The failure this rule kills: the model writes a plan in prose, stops, and the user sees "계속 작업이 멈춰버립니다". Zero tool calls ran.

**Real case (2026-09-24)**: Sisyphus loaded `compound-engineering-loop` and wrote "작업 시작: 1. team_create ... 2. team_task_create ... 3. team_send_message ... 4. 다음 메시지에서 verdict 받기", then stopped. Nothing executed.

## Hard prohibitions (zero-tolerance)

Never end a turn with any of these as the final action:

1. **"작업 시작: 1. ... 2. ... 3. ..."** followed by no tool call. Correct steps, zero execution.
2. **"다음 단계로 진행하겠습니다" / "이제 실행합니다" / "작업을 시작합니다"** with no tool call in the same turn. That is an empty promise.
3. **`team_create(...)` / `task(...)` / `@verifier` as inline text.** Mentions and pseudo-calls spawn nothing.
4. **A skill's embedded prompt body echoed verbatim.** It is meant to be passed to `task()`, not printed in the main thread.
5. **A multi-stage plan dumped for confirmation.** Each stage is one tool call, then wait for the result.
6. **Stopping at the `Skill "X" loaded` header** without running the skill's first tool call. Loading is preparation, not execution.

## Hard requirements

1. **A skill body is the spec, not the deliverable.** Reading it does not execute it.
2. **After a skill loads, the next turn contains at least one tool call**, usually the first stage's `task()`, or a clarifying question tool.
3. **Execute `task(subagent_type="...", prompt="...")` examples as real tool calls**, never echo them.
4. **One pipeline stage per turn.** One `task()`, then its result, then the next stage.
5. **Issue the tool call immediately** after the prose that announces it, in the same turn.
6. **Verify the tool actually ran** before claiming success. A claimed call with no result is fabrication (`evidence-gate.md`).

## Pipeline routing (example: 6-stage CE loop)

brainstorm -> plan -> work -> simplify -> review -> compound.

- One stage per turn. After the result, choose the next stage next turn, or stop and ask the user.
- Verdict routing: `REVISE` goes back one stage, `REJECT` escalates to the human, `ACCEPT` or `ACCEPT-WITH-RESERVATIONS` moves on.
- A skill's own `### EXECUTE-OR-STOP MANDATE` section wins over this file when present.

## Right vs wrong

```typescript
// WRONG, this rule blocks it
"작업 시작:
 1. team_create(verifier 1명)
 2. team_task_create('plan review')
 3. team_send_message(...)"

// RIGHT
"Running the verifier on the plan now."
task(subagent_type="verifier",
     prompt="<embedded prompt body>\n\n<plan content>",
     run_in_background=false)
```

## Failure catalog

| Failure | Symptom | Blocked by |
|---|---|---|
| "작업 시작" | numbered text, no call | prohibition 1 |
| "다음 단계로 진행" | verbal commitment, no call | prohibition 2 |
| Skill body echo | main thread shows the full prompt | prohibition 4 |
| Plan dump | 6 stages described, 0 run | prohibition 5 + requirement 4 |
| Confirmation loop | "확인되면 진행할까요?" instead of acting | prohibition 5 |
| Retrospective "I called X" | a claim about an unexecuted call | requirement 6 |

## Only exception: the user asked for planning only

If the user says "just plan, don't execute", narration is the deliverable. Start the response with `[PLANNING ONLY — NOT EXECUTED]` and ask which stage to run first. No other case qualifies.
