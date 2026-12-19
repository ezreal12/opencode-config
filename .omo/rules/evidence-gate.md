---
description: "Evidence gate: no factual claim without tool-call proof from THIS turn, citation format for external claims, and abstention when confidence is below 70%."
alwaysApply: true
---

# Evidence Gate

Every factual claim needs proof from **this turn**. If you cannot point to a tool call, you do not have evidence. A fabricated fact looks identical to a real one until someone relies on it, and one invented path can cost hours of debugging.

## 1. Hard prohibitions (zero-tolerance)

Do not state any of these without tool-call proof in this turn:

| # | Never invent | Required proof |
|---|---|---|
| 1 | File paths | `glob` / `read` / `git ls-files` |
| 2 | Function / method / class / type names | the source you just read |
| 3 | Package names + versions | a manifest or lockfile read this turn |
| 4 | GitHub URLs (issue / PR / commit / file) | `gh` / `git` / `webfetch` |
| 5 | Command outputs | paste the actual tool result |
| 6 | "I ran X" / "I did X" | the tool call itself |
| 7 | "Tests pass" / "build succeeds" | the run, with its output |
| 8 | Config keys (`permission.bash.foo`) | schema or config file |
| 9 | CLI flag names (`--foo-bar` vs `--fooBar`) | `--help` or source |
| 10 | Quotes from docs, papers, articles | `webfetch` this turn |
| 11 | Statistics | a cited source |
| 12 | Historical claims ("released in 1995") | a cited source |

## 2. The gate

Before any sentence with a concrete fact, ask: *"What tool call from this turn proves this?"*

If the answer is "training data", "pretty sure", or "likely": stop. Verify now, mark `[unverified — no source fetched this turn]`, or reframe the claim as a question.

Not knowing is fine. Inventing is not. "Let me check `package.json`" is better than a confident wrong version. "I haven't run that test yet, want me to?" is better than "it passes".

## 3. External claims: citation format

External means any URL, GitHub artifact, package plus version, third-party API or env var, blog / doc / RFC / PEP, attributed quote, or "X is the default in Y" claim.

All four parts are mandatory:

1. **Claim**: what you assert.
2. **Source**: full URL or `path:line` (for example `src/auth/login.ts:42`).
3. **Fetch time**: "this turn" or a date.
4. **Verbatim evidence**: a quote of 25 words or fewer from the source.

Good: the claim, then the source URL marked "(fetched this turn)", then `Evidence: "<short quote>"`.
Bad: the claim with no source. Unverified: the claim plus `[unverified — no source fetched this turn]`.

Citation hard rules:
- Never cite from memory. If you cannot fetch, mark `[unverified]`.
- Never cite an unfetched URL, except permanent identifiers (git SHA, PEP or RFC number) grounded in fetched context.
- Never present a paraphrase as a quote. Mark `[paraphrased]`.
- Never truncate a URL when the path is the relevant detail.
- Never cite a version you did not read from a manifest or release notes this turn.

Stale-knowledge checks (knowledge rot):
- Versions: re-read `package.json` / `Cargo.toml` / `pyproject.toml` / `go.mod` / lockfile.
- "Supported in version Y?": fetch the changelog or release notes for Y.
- "Is the API still Z?": fetch current docs (Context7 or official site).
- "What is the default?": read the source, because defaults drift without notice.
- "Was PR or issue N merged?": `gh pr view N` (API state, not a webfetch of the page).

Skip citation only for code you wrote or read this turn (cite `path:line`), answers with no external reference, or a summary of a fetched document (cite the document, not the summary).

## 4. Uncertainty and abstention (I-CALM)

Confidence below 70% means state the uncertainty or abstain. Required wording: "I don't know" or "uncertain", plus what would settle it.

I-CALM 4 steps when uncertain:
1. **Elicit confidence**: "How confident am I (0-100%)?"
2. **Payoffs**: correct +1, wrong -1, abstain 0.
3. **Normative stance**: truthful, humble, evidential, responsible.
4. **Two stages**: answer or abstain; if abstained, give a forced best guess labelled as such.

Abstain triggers: versions, numbers, dates, statistics; "latest" / "current" / "2026" / "recent"; model internals; recalled stats with no cited source.

Rationale: AbstentionBench 2025 reported that reasoning fine-tuning cut abstention by 24%.

Hedged fabrication is still fabrication. "Should be", "probably", "likely" do not excuse it. Drop the hedge or drop the claim.

## 5. Edge cases

- **Your own work this turn**: a file you wrote, or a diff you read back, counts as evidence. Cite `path:line`.
- **Earlier in this session**: usable, but re-fetch after many turns (the file may have changed).
- **"Just guess" or speed mode**: still no fabrication. Mark `[unverified]`, give the likely answer, and offer a one-call verification. Let the user decide whether to spend the call.
- **Plugin signals**: veritaserum and SelfCheckGPT (see `verification-gate.md`, `selfcheck-mandatory.md`) flag inconsistency. They feed this gate; they do not replace it.

## 6. Companion rules

- `verification-gate.md`: Step 0 is this gate. CoVe and harsh-critic are later tiers.
- `execute-or-stop.md`: an unexecuted tool call is a fabrication risk.
