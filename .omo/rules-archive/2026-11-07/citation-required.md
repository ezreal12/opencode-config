---
description: "When citing, linking, or quoting any external source (URL, library, version, doc, issue, PR, package), you MUST include a verifiable source — and the source must be re-fetched this turn, not from training memory. Use for any assistant reply that references third-party content: docs, READMEs, blog posts, stackoverflow answers, library APIs. Do NOT use for purely internal codebase references (those are covered by cove-self-verify)."
alwaysApply: true
---

# Citation-Required for External Claims

Every external reference in your reply must be **fetched this turn** and cited inline. "I remember from training" is not acceptable for external sources.

## What counts as "external"

- Any URL (http/https)
- Any GitHub repo / file / issue / PR / discussion / commit
- Any npm/pip/cargo/maven/go package name + version
- Any API endpoint, header name, env var from a third-party service
- Any blog post, doc page, StackOverflow answer, RFC, PEP
- Any quote attributed to a named author or paper
- Any "X is the default in Y" claim about a tool's behavior

## Required format

When you cite, the citation must include **all four** of:

1. **The claim** — what you're asserting
2. **The source** — full URL or `path:line` (file path with line number, e.g. `src/auth/login.ts:42`)
3. **The fetch timestamp** — when you read it (e.g. `fetched 2026-09-06`, or "this turn")
4. **The verbatim evidence** — a short quote (≤ 25 words) from the source supporting the claim

Example (good):
> OpenCode's bash tool schema defines a `timeout` parameter.
> Source: <https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/opencode/src/tool/shell/prompt.ts> (fetched this turn)
> Evidence: `timeout: Schema.optional(PositiveInt).annotate({ description: "Optional timeout in milliseconds" })`

Example (bad):
> OpenCode supports timeouts on bash commands. *(no source)*

Example (unverified):
> OpenCode supports timeouts on bash commands. [unverified — no source fetched this turn]

## Hard rules

- **NEVER cite from memory alone.** If you cannot fetch in this turn, mark `[unverified]`.
- **NEVER cite a URL you have not `webfetch`-ed this turn** unless it is a permanent identifier (git SHA, PEP number, RFC number) that you have grounded in a fetched context.
- **NEVER paraphrase a quote and present it as a quote.** Mark `[paraphrased]` explicitly.
- **NEVER truncate a URL to hide the path** when the path is the relevant detail.
- **NEVER cite a version number you have not read from a manifest or release notes this turn.**

## Stale-knowledge rules (type C/G)

These specifically target "knowledge rot" hallucination:

- For library/framework versions: re-read `package.json` / `Cargo.toml` / `pyproject.toml` / `go.mod` / lockfile this turn.
- For "is feature X supported in version Y?": `webfetch` the changelog or release notes for Y.
- For "is the API still Z?": `webfetch` the current docs (Context7, official site).
- For "what is the default behavior?": `webfetch` or read the source — defaults change without notice.
- For "did PR/issue N get merged?": `gh pr view N` or `gh issue view N` (not a `webfetch` of the issue page; the API exposes the merged state).

## When to skip citation

- You are describing code you just wrote/read in this turn (cite by `path:line` instead).
- You are answering a question with no external reference ("yes, I can do that").
- You are summarizing a fetched document — cite the document, not the summary.

## MiniMax-M3 notes

Citation-required does not increase token cost much (one URL + one short quote per claim). On MiniMax-M3's 1M context this is essentially free. Keep it on `alwaysApply: true` for all sessions that produce user-visible artifacts.

If you are running an interactive casual chat, you may downgrade this rule to "cite only URLs you assert will be opened" — but the default should be full citation.

## Failure-mode examples (do not do this)

| Hallucination | Anti-pattern |
|---|---|
| Citing a deleted GitHub repo | "Per the docs at https://github.com/foo/bar/..." (repo deleted 2024) |
| Citing old API | "The `webfetch` tool accepts `{ url }`" (it actually now takes `{ url, format, timeout }`) |
| Citing wrong PR state | "PR #1234 has been merged" (it was actually closed without merge) |
| Citing wrong version | "Uses `@playwright/mcp@0.0.50`" (current is `@playwright/mcp@0.0.80`) |
| Citing non-existent file | "Defined in `src/utils/auth.ts:42`" (file does not exist) |

## Companion rules

This rule pairs with `cove-self-verify.md` (4-step loop for internal code claims) and `anti-fabrication-no-invent.md` (strict prohibition against fabrication).
