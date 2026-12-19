---
name: persistent-agent
description: Use this skill for long-running tasks (multiple sessions, hours of work, or tasks that span context resets). Triggers when the user says "let's work on X over time", "pick this up tomorrow", "resume the task", "continue where we left off", or any workflow that needs to survive compaction and restart. Do NOT use for single-session tasks or quick fixes.
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Write Edit Glob Grep Bash
---

# Persistent Agent

Maintain context and progress across sessions, compaction, and context resets. Based on the multi-window workflow patterns from Claude Code best practices.

## What I do

Long-running tasks (database migrations, multi-week refactors, large feature builds) need three things:
1. **State on disk** that survives session boundaries
2. **Structured progress tracking** the agent can read from any fresh context
3. **Verification before claiming "done"**

## When to use me

Use this skill when:
- The task will take multiple sessions
- Context might compact during the work
- You're building/testing against a long-running process
- The user says "pick this up later" or "let's break this into chunks"

**Do NOT use** for:
- Single-shot tasks (one prompt, one response)
- Quick bug fixes
- Exploration/research where state doesn't matter

## How I work

### Initial setup (first session)

Before starting work, create **three files** in the project root:

```
dev/
  active/
    <task-name>/
      plan.md         # What we're building and why
      progress.md     # Free-form notes, decisions, blockers
      tests.json      # Structured test state (machine-readable)
      active.md       # Current focus + last action
```

#### plan.md template

```markdown
# [Task Name]

## Goal
[What success looks like in 1-2 sentences]

## Approach
[High-level strategy — 3-5 bullets]

## Steps
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]

## Known risks
- [Risk] → mitigation
```

#### tests.json template

```json
{
  "tests": [
    { "id": 1, "name": "authentication_flow", "status": "passing" },
    { "id": 2, "name": "user_management", "status": "failing" },
    { "id": 3, "name": "api_endpoints", "status": "not_started" }
  ],
  "total": 50,
  "passing": 12,
  "failing": 3,
  "not_started": 35
}
```

#### progress.md template

```markdown
# Progress notes

## Session 1 (date)
- Set up project structure
- Verified authentication_flow test passes
- Note: Do NOT remove tests when refactoring

## Session 2 (date)
- [updates here]
```

#### active.md template

```markdown
# Current focus

**Last action**: [what you just did]
**Next action**: [what to do next]
**Blocker**: [if any, or "none"]

## Quick resume command
```
pwd
cat dev/active/<task>/progress.md
cat dev/active/<task>/tests.json
git log --oneline -10
```
```

### During work (every turn)

After each meaningful action:
1. Update `progress.md` with a new "Session X" section
2. Update `tests.json` if any tests ran
3. Update `active.md` with last action + next action

**Why every turn**: When context compacts, the agent looks at these files to resume. If they're stale, work is lost.

### After context compaction

When you detect a context boundary (compaction, restart, /clear), run this resume sequence:

```bash
# 1. Where am I?
pwd

# 2. What's the plan?
cat dev/active/<task>/plan.md

# 3. What's done?
cat dev/active/<task>/progress.md

# 4. What's the structured state?
cat dev/active/<task>/tests.json

# 5. What just happened?
git log --oneline -10

# 6. What should I do next?
cat dev/active/<task>/active.md
```

Then run one fundamental integration test to verify state matches reality before continuing.

### Verification before "done"

Before claiming a step is complete:

1. Run the relevant test (or test command)
2. Update `tests.json`
3. Commit with a message that names what changed
4. Update `active.md` to point at the next step

If a step is "done" but tests fail, **the step is not done**. Loop back.

## Anti-patterns

**NEVER**:
- ❌ Rely on conversation history for state — it will compact
- ❌ Edit tests to make them pass
- ❌ Mark a step done without running its verification
- ❌ Skip updating `progress.md` for "small" changes
- ❌ Trust git log alone — it doesn't capture intent or failures

**ALWAYS**:
- ✅ Commit working code, not broken code
- ✅ Update all three state files each turn
- ✅ Run one integration test after compaction to verify state
- ✅ Write a fresh progress entry for every session

## Style guide

- **`progress.md`** is free-form — write naturally, like a journal
- **`tests.json`** is structured — every entry has id, name, status
- **`active.md`** is short — last action + next action + blocker
- **`plan.md`** is stable — only edit when scope changes

## Working if

These guidelines are working if:
- You can resume from any session in under 5 minutes
- The same compaction happens twice and yields the same continuation
- Tests.json never lies about reality (status matches actual run)
- No "what was I doing?" moments