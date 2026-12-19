---
name: verifier-team-loop
description: Use when a task must be done by parallel subagents and then adversarially verified by one verifier per user-given acceptance condition, looping until all conditions pass. Conditions are N=0..5, with zero only when the user explicitly authorizes it. The controller ledger is the source of state; progress lives only in OpenCode's internal todo list; the lead never creates or edits a file. Triggers "verifier team", "verifier-team-loop", "verify each condition", "병렬 검증 루프", "조건별 검증 에이전트", "검증 팀 루프". Requires the Verifier-Team-Lead and Verifier-Team-Member agents plus the verifier-loop-controller plugin.
---

# Verifier Team Loop

The lead plans and delegates. Workers do the file work. N adversarial verifiers check N conditions. The `verifier-loop-controller` ledger owns state; progress lives in `todowrite` only.

## Prerequisites (check before the first dispatch)

- Agent `Verifier-Team-Lead` (primary) and agent `Verifier-Team-Member` (subagent) are installed, globally or in this project.
- The `verifier-loop-controller` plugin is loaded, so the `verifier_loop_*` tools exist.
- The `task` tool exists and the lead can dispatch subagents.
- Preflight, once per session: read both agent files. If either is missing, stop and tell the user to install them.

## File ownership (single source of truth)

This repository owns the four verifier files. The upstream `ezreal12/verifier-team-loop` copy is a read-only baseline. It is older than v3 and has no overwrite authority.

| Path | Owner | Deployed by |
|---|---|---|
| `.opencode/plugins/verifier-loop-controller.js` | this repo | `scripts/sync-global-config.ps1` |
| `.opencode/agents/Verifier-Team-Lead.md` | this repo | `scripts/sync-global-config.ps1` |
| `.opencode/agents/Verifier-Team-Member.md` | this repo | `scripts/sync-global-config.ps1` |
| `.opencode/skills/verifier-team-loop/SKILL.md` | this repo | `scripts/sync-global-config.ps1` |

```text
OWNER=repo      .opencode/plugins/verifier-loop-controller.js
OWNER=repo      .opencode/agents/Verifier-Team-Lead.md
OWNER=repo      .opencode/agents/Verifier-Team-Member.md
OWNER=repo      .opencode/skills/verifier-team-loop/SKILL.md
OWNER=baseline  ezreal12/verifier-team-loop@8519da4c7513659478375024c5d22c99c5c15b59
```

- Edit the repo copy. Never edit the global copy directly.
- Deploy with `scripts/sync-global-config.ps1`, then check it with `-Verify`.
- `scripts/install-verifier-team-loop.ps1` deploys 0 repo-owned files by default. It needs `-IncludeRepoOwned` and, for a foreign or newer target, `-Force`. A missing manifest entry, a foreign hash, or a newer file blocks the copy (exit 3).
- If the installer and sync disagree, the repo copy wins. The order is install -> sync -> verify -> TUI restart.

## Input contract

The user supplies:

```text
TASK: <one sentence: what must be produced or done>
COND: <acceptance condition 1>
COND: <acceptance condition 2>
```

- `TASK` is required. If it is missing, ask one question and wait.
- Conditions are optional, `0..N`. **N = the number of verifier agents. N is at most 5.**
- **N = 0 only with explicit user authorization.** Ask with the question tool. Proceed only after an explicit yes. Record it in `verifier_loop_open` with `zero_authorized: true` and a `zero_reason`. Never infer zero from a missing condition.
- **One condition = one verifier. Never merge two conditions into one verifier.**

## Progress record

Progress is defined only by the companion skill `verifier-progress`. Both agents (Verifier-Team-Lead and Verifier-Sisyphus) must load it first, before planning or dispatching.

- Track A (Verifier-Team-Lead): 0..5 conditions, controlled with `verifier_loop_*`. The line "N is at most 5" applies to Track A only.
- Track B (Verifier-Sisyphus): uses the engine condition cap and `vs_*`.

## State directory

```text
.opencode/state/verifier-team-loop/<run_id>/
  ledger.json          # controller-owned
  verify-01.md         # verifier-owned checklist
  verify-02.md
```

- The controller creates the run directory and `run_id`; the lead does not.
- A verifier creates and edits only its own `verify-<kk>.md`.
- The lead never creates or edits any file.

## Control envelope

Every `task` prompt starts with exactly one VTL JSON line. The controller validates `run_id`, `phase`, `condition`, and `token`.

Worker:

```text
VTL: {"v":1,"run_id":"vtl-...","phase":"work","condition":null,"token":""}
```

Verifier:

```text
VTL: {"v":1,"run_id":"vtl-...","phase":"verify","condition":"C1","token":"<token>"}
```

Copy `run_id` from `verifier_loop_open` and each token from the controller. Never invent or reuse one.

- For a simple work unit, dispatch with `category: "quick"`, `load_skills: ["fable-method"]`, and `run_in_background: false`.
- After a FAIL round, include the failed condition's reason in the fix worker prompt. The controller embeds a `FIX: Cx previous verdict FAIL - <reason>. Correct that failure.` line; keep it and do not strip it.

## Procedure

1. **Collect input.** Parse `TASK` and the condition list. Count `N`. If no condition was given, ask the zero question.
2. **Open the run.** `verifier_loop_open({ task, conditions })` for 1..5, or `verifier_loop_open({ task, conditions: [], zero_authorized: true, zero_reason })` after an explicit yes.
3. **Dispatch workers.** Send **every** returned worker call in **ONE message**, each with its VTL work line. Then `verifier_loop_wait`. Every `task(...)` call MUST include `load_skills: ["fable-method"]`. The fable-method guard blocks a task call without it. Keep `run_in_background: false`.
4. **Work barrier.** Do not dispatch verifiers while work is running or pending. `verifier_loop_next` decides when verification may start.
5. **Fix the batch.** `verifier_loop_begin_dispatch({ run_id, condition_ids })` with **every** ready/retryable condition. A subset is rejected.
6. **Dispatch verifiers.** Send **one verifier per condition** in **ONE message**, each with its own VTL verify line and token.
7. **Read verdicts.** Verdicts come from `verifier_loop_record_verdict`, not from task prose, keywords, regex, or a checklist's content.
8. **Loop.** On `fail`/`retryable`, follow `verifier_loop_next` with a fresh, changed prompt. Never retry the same prompt. For a FAIL, dispatch the fix worker with the failed condition's reason intact (the `FIX:` line). Stop after 3 rounds and report unresolved conditions.
9. **Apply.** Apply only through the explicit apply tool/action, and only after every condition passes.
10. **Report gate.** Do not write a final report until `verifier_loop_report` returns `can_report: true`. `complete: true` only after all conditions pass **and** apply is done. Use the lead's structured `VTL_FINAL` hook: exactly one line, with keys copied from the report object.
11. **Close the run.** When `verifier_loop_report` returns `phase` `report` or `apply`, the run is still active. Call `verifier_loop_close({ run_id })` after the final answer. A `done` run is already inactive. If `verifier_loop_open` returns `run_needs_close`, close the old run first, or pass `close_previous: true`.

## Multi-run

After Run 1 passes, do **not** stop for a completion report. If Run 1 is still active, close it with `verifier_loop_close` first. Then open Run 2. Send the final report only after Run 2 passes.

## Hard rules

- The lead never creates, writes, edits, renames, moves, copies, or deletes any file.
- The verifier writes only its own `verify-<kk>.md`; it never changes project files or the lead's todo list.
- A verifier is adversarial: it runs its own checks and treats worker self-reports as unproven.
- One condition = one verifier; never merge conditions.
- No Parallel-Sisyphus. No `ps_*` tools. No background tasks.
- A finished run is closed with `verifier_loop_close`. `stop` (with the USER_STOP marker) is only for aborting unfinished work.
- On `dispatch_failure_limit` or a ledger phase of `aborted`, stop and report. Do not retry. Tell the user to restart the OpenCode TUI; the restart clears the live-descendant cap.
- Every round ends with all pass, new fix items plus dispatches, or a final report naming the unresolved conditions. Never stop silently.
