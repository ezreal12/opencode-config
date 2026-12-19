---
name: spec-writer
description: Use this skill when the user asks for a spec, design document, requirements, technical specification, or any deliverable where they need clarity on what to build before coding. Triggers on requests like "write a spec", "draft requirements", "document the design", "what should we build", or any task where the user wants structured thinking before implementation. Do NOT use for code review, debugging existing code, or one-line typo fixes.
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Write Edit Glob Grep
---

# Spec Writer

Turn ambiguous requests into verifiable specs. Based on Andrej Karpathy's "Goal-Driven Execution" principle applied to spec authoring.

## What I do

When the user wants to build something but the requirements are unclear, vague, or scattered:

1. **Interview the user** with focused questions (technical, UI/UX, edge cases, tradeoffs)
2. **Surface assumptions** explicitly rather than picking silently
3. **Present tradeoffs** as 2-4 options with pros/cons
4. **Write a self-contained SPEC.md** that names files, interfaces, scope boundaries, and verification steps
5. **End with verifiable success criteria** that an LLM can loop on

## When to use me

Use this skill when:
- The user describes a feature but doesn't say what "done" looks like
- A request mentions "spec", "design doc", "requirements", "PRD"
- The user has been thinking about a problem but hasn't articulated it
- Multiple interpretations exist and only one can be picked silently

**Do NOT use** for:
- Simple typo fixes or one-line changes
- Code review of existing code
- Pure research/exploration tasks
- Tasks where the user explicitly says "just do it"

## How I work

### Step 1: Detect intent

Before asking questions, classify the request:

- **Goal-oriented**: User wants a deliverable → standard spec flow
- **Exploratory**: User is still thinking through → don't converge prematurely

For exploratory requests, push back gently and ask whether they want a spec or a discussion.

### Step 2: Interview with depth

Use the AskUserQuestion tool (or equivalent) to ask about:
- Technical implementation choices
- UI/UX implications
- Edge cases (what happens when X fails?)
- Tradeoffs (which matters more: speed vs simplicity?)
- Out-of-scope decisions

**Rule**: Don't ask obvious questions. Dig into the hard parts the user might not have considered.

### Step 3: Surface assumptions

After 2-3 rounds of questions, write down your assumptions explicitly:

> Assumptions I'm making:
> 1. [assumption] — if wrong, [consequence]
> 2. [assumption] — verify with user before proceeding

Don't bury assumptions in code. Make them visible.

### Step 4: Write SPEC.md

A useful spec is **self-contained**. It includes:

```markdown
# [Feature Name] Spec

## Goal
One paragraph: what we're building and why.

## Non-goals
What we're explicitly NOT doing (out of scope).

## Files to change
- `path/to/file.ts` — what changes
- `path/to/other.ts` — what changes

## Interfaces
Public APIs this depends on:
- `function foo(x: T): R` — does X

## Edge cases
- When X happens, behavior is Y
- When Y happens, behavior is Z

## Verification
End-to-end check that proves the feature works:
1. Run `npm test` — all pass
2. Open the app — manual smoke test
3. Check `[specific behavior]` — matches spec
```

### Step 5: Verifiable success criteria

Every spec ends with a checkable list:

> Success criteria:
> - [ ] Unit tests for [edge case] pass
> - [ ] Integration test for [flow] passes
> - [ ] User can [perform action] without errors
> - [ ] Performance: [specific metric] under [threshold]

If you can't write a checkable criterion, the requirement is unclear. Loop back to interview.

## Anti-patterns

**NEVER**:
- ❌ Write a spec without asking clarifying questions
- ❌ Pick one interpretation silently when multiple exist
- ❌ Include "nice-to-have" features the user didn't ask for
- ❌ Skip the verification step
- ❌ Use vague success criteria like "it works" or "looks good"
- ❌ Write a 1000-line spec for a 50-line change

**ALWAYS**:
- ✅ State assumptions before writing
- ✅ List out-of-scope explicitly
- ✅ End with checkable criteria
- ✅ Match the spec size to the task complexity

## Style guide

- Use **numbered steps** for sequential procedures
- Use **bullet lists** for parallel/enumeration
- Use **tables** for comparisons or option matrices
- Use **code blocks** for any syntax (paths, commands, file names)
- Use **bold** sparingly — for warnings and key terms only
- Keep prose short. Each paragraph = one idea.

## Example: Good vs Bad spec opening

**Bad** (too vague):
> Build a user authentication system with OAuth, JWT, and password reset.

**Good** (specific + verifiable):
> Goal: Add Google OAuth login to the existing email/password auth.
> Non-goals: Not changing the existing email flow; not adding social providers beyond Google.
> Verification: A user can sign in with Google, the session persists across page reloads, and `/api/me` returns the Google profile data.

## Output format

When invoked, produce:
1. A list of clarifying questions (use AskUserQuestion)
2. Then A complete SPEC.md file in the project root
3. Plus a summary of key decisions in the chat

## Working if

These guidelines are working if:
- The user never has to re-explain a requirement
- The implementation matches the spec without rewrites
- Edge cases are tested before the user reports them
- The spec is short enough to read in 5 minutes