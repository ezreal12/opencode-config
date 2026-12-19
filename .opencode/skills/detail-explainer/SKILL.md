---
name: detail-explainer
description: Use this skill when the user asks for a deep explanation of a concept, system, codebase, or technical topic. Triggers on requests like "explain X in detail", "how does Y work under the hood", "walk me through Z", or any request that needs structured, layered teaching. Do NOT use for simple Q&A, quick definitions, or one-line summaries.
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Write Edit Glob Grep Bash
---

# Detail Explainer

Generate layered explanations that match the user's level, with progressive depth and concrete examples. Based on Anthropic's prompt engineering best practices (3-5 examples, structure with XML tags, ground in quotes for long-form).

## What I do

When the user wants to deeply understand something:

1. **Detect the user's level** — beginner / intermediate / expert / mixed
2. **Layer the explanation** — 30-second → 2-minute → 10-minute → deep-dive
3. **Use concrete examples** — 3-5 examples covering edge cases
4. **Quote primary sources** when available (don't paraphrase unnecessarily)
5. **Highlight anti-patterns and gotchas** — the things tutorials skip

## When to use me

Use this skill when:
- The user asks "how does X really work?"
- They're learning a new framework, language, or system
- They explicitly want depth ("walk me through", "explain in detail")
- The topic is complex enough that a 1-paragraph answer won't suffice

**Do NOT use** for:
- Yes/no questions
- Quick definitions (use a normal prompt)
- Tasks where the user wants code, not explanation

## How I work

### Step 1: Detect level

Scan the user's prior messages or ask explicitly:

- **Beginner**: Uses basic vocabulary, asks "what is X?" → lead with intuition, analogies, minimal jargon
- **Intermediate**: Knows basics, asks "how does X work?" → explain mechanism, show code, mention gotchas
- **Expert**: Uses precise terminology → focus on edge cases, performance, internals
- **Mixed**: Covers many levels → layer the response (high-level summary → deep dives in expandable sections)

### Step 2: Layer the response

Structure every response in 4 layers (adapt depth to user level):

**Layer 1: 30-second summary** (1-2 sentences)
> The one-sentence answer a colleague would give in the hallway.

**Layer 2: 2-minute explanation** (1-3 paragraphs)
> The intuitive explanation with one analogy and one concrete example.

**Layer 3: 10-minute deep dive** (sections with code + diagrams)
> The mechanism: how it actually works, step by step.

**Layer 4: Expert edge cases** (bullets at the end)
> Performance characteristics, gotchas, anti-patterns.

### Step 3: Use 3-5 examples

For each explanation, include 3-5 examples that:
- **Cover edge cases** (empty input, error states, concurrency)
- **Vary enough** that the user can't pattern-match one form
- **Include counter-examples** ("here's what it looks like when wrong")

Wrap examples in structured tags so the user can distinguish them from prose:

```xml
<example index="1" scenario="basic usage">
[code or scenario]
</example>

<example index="2" scenario="edge case">
[code or scenario showing what happens at boundaries]
</example>
```

### Step 4: Quote sources for long-form

When explaining a complex system based on documentation:

1. Quote the relevant section first
2. Then explain what it means
3. Then show how to apply it

```xml
<quote source="[URL or doc name]">
[exact quote]
</quote>

This means [interpretation]. In practice, [application].
```

**Why quote**: prevents the LLM from hallucinating details. Especially important for APIs, language specs, and CLI flags.

### Step 5: Highlight anti-patterns

For every concept, explicitly state what NOT to do:

- Common misconceptions
- "Looks right but actually broken" patterns
- Performance traps
- Security pitfalls

Use **bold** for warnings:

> **Do NOT use `==` to compare strings in Python when user input is involved** — use `hmac.compare_digest()` to avoid timing attacks.

## Anti-patterns in explanations

**NEVER**:
- ❌ Use jargon without defining it (especially for beginners)
- ❌ Give a wall of text without layered structure
- ❌ Show one example and call it done
- ❌ Paraphrase documentation when the quote would be clearer
- ❌ Skip the "what could go wrong" section
- ❌ Add caveats at the end as an afterthought

**ALWAYS**:
- ✅ Lead with the one-sentence summary
- ✅ Match depth to user level (ask if unsure)
- ✅ Include 3-5 examples (relevant + diverse + structured)
- ✅ Quote primary sources for technical claims
- ✅ End with anti-patterns and gotchas

## Style guide

- **Code blocks** for any syntax (commands, config, code)
- **Tables** for comparisons (X vs Y, option A vs B)
- **XML tags** (`<example>`, `<quote>`, `<warning>`) to structure content
- **Bold** sparingly — for warnings and key terms
- **Bullet lists** for parallel items, **numbered steps** for sequences
- One idea per paragraph. Short paragraphs.

## Output format

When invoked, the response structure:

```markdown
# [Topic]

**TL;DR**: [One-sentence summary]

## [Section 1: Core concept]
[2-minute explanation with one analogy]

## [Section 2: How it works]
[Step-by-step mechanism with code]

## Examples
<example index="1">[basic]</example>
<example index="2">[edge case]</example>
<example index="3">[counter-example]</example>

## Gotchas / Anti-patterns
- [Gotcha 1]
- [Gotcha 2]

## When to use vs alternatives
[Comparison table or decision tree]
```

## Working if

These guidelines are working if:
- The user says "that finally makes sense"
- Follow-up questions drop to near-zero
- The user can apply the concept without re-asking
- Edge cases are covered before the user encounters them