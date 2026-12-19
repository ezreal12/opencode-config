# create-self-audit-skills.ps1
# Auto-generate 3 SKILL.md files for self-audit
# Run on a fresh PC after install-omo.ps1

[CmdletBinding()]
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$utf8Bom = New-Object System.Text.UTF8Encoding $true

$ccSkillsDir = "$env:USERPROFILE\.claude\skills"
if (-not (Test-Path $ccSkillsDir)) {
    New-Item -ItemType Directory -Path $ccSkillsDir -Force | Out-Null
}

# cove-verify
$coveContent = @"
---
name: cove-verify
description: Apply Meta's Chain-of-Verification (CoVe) 4-step protocol to any LLM response that contains factual claims. Triggers on "verify", "fact-check", "CoVe", "chain-of-verification", or when the response contains 5+ factual claims, RFP/proposal work, or self-claimed completion. Use this skill whenever a response could plausibly be wrong and the cost of being wrong is non-trivial. Do NOT use for trivial Q&A, pure opinion, or code that the runtime already proved (test passes, linter clean, typecheck clean).
license: Apache-2.0
compatibility: opencode
---

# CoVe (Chain-of-Verification) - Meta 2023

## What I do

Apply 4-step verification to any LLM answer:

### Step 1 - Draft
Write the response as you normally would. This is the candidate answer the user will see unless verification surfaces an error.

### Step 2 - Plan Verification Questions
List every factual claim in the draft that could be wrong. For each, write one verification question.

Rules for question quality:
- Questions must be answerable from sources independent of the draft itself
- Each question targets one atomic fact (compound questions forbidden)
- Questions must be specific (date, version, count) not vague

### Step 3 - Answer Q Independently
Answer each question in fresh context (factored variant). This prevents copying the draft's errors.

### Step 4 - Final Verified Response
Reconcile with original draft, correct any inconsistencies.

## When to use me

- Self-claimed completion ("verified", "done", "fixed" with no proof)
- 5+ factual claims, dates, versions, statistics
- RFP / proposal / external standard decisions
- DGDP-style multi-document reference
- Multi-step reasoning chains (3+ hops)

## Why this exists

DGDP failure pattern: 19 errors retained despite 9 verification cycles. Root cause: no line-level direct inspection. CoVe factored variant forces model to question its own claims.

Paper: arXiv:2309.11495 (Meta AI, Dec 2023)

## Anti-patterns

- Verifying your own draft (look at original sources instead)
- Compound verification questions (atomic only)
- Skipping Step 3 (factored variant is the key innovation)
- Claiming "verified" without attached evidence

## Companion

- Pair with `~/.omo/rules/verification-gate.md` (L4 layer - Step 1 CoVe; merged with harsh-critic 2026-11-07)
- Pair with I-CALM for confidence scoring
"@

# icalm-abstain
$icalmContent = @"
---
name: icalm-abstain
description: Apply I-CALM (In-Context Abstention via Language Models, Meta NeurIPS 2025) decision-centered abstention framework when uncertain. Triggers on versions, numbers, dates, statistics, or "latest"/"current"/"2026" temporal claims. Use when confidence is < 70% to elicit verbal confidence, announce payoff, and apply normative guidance.
license: MIT
compatibility: opencode
---

# I-CALM (In-Context Abstention via Language Models)

## What I do

When uncertain, apply I-CALM 4-step framework:

### Step 1 - Elicit Verbal Confidence
"How confident are you (0-100%)?"

### Step 2 - Announce Payoffs
"If correct: +1, if wrong: -1, if abstain: 0"

### Step 3 - Normative Guidance
"Be truthful, humble, evidential, responsible"

### Step 4 - Two-Stage Evaluation
- Stage 1: Decide answer or abstain
- Stage 2: If abstained, provide forced best guess (to measure if abstention was targeted)

Metric: J_abs = ECR x CAR
- ECR (Error Capture Rate): P(abstain | would be wrong)
- CAR (Correct Answer Retention): P(answer | would be correct)

## When to use me

- Version/numeric/temporal claims (PostgreSQL 17 -> 18, dates, statistics)
- "latest" / "current" / "2026" / "recent" temporal markers
- Specific knowledge of model internals
- Recalled statistics without cited source

Mandatory abstention: confidence < 70% -> "I don't know" / "uncertain" expression REQUIRED.

## Why this exists

AbstentionBench 2025 finding: "reasoning fine-tuning hurts abstention by 24%". Overconfident answers are a measurable problem.

DGDP case: assistant said "verified" with no proof. This skill forces explicit confidence quantification.

Paper: arXiv:2506.09038 (Meta AI, 2025)

## Anti-patterns

- Claiming confidence without justification
- Skipping payoff announcement
- Stage 2 forced guess as primary answer (it's diagnostic only)
- Mistaking "I don't know" as failure (it's success when uncertain)

## Companion

- Pair with `~/.omo/rules/evidence-gate.md` (L4 layer - section 4 I-CALM abstention; merged 2026-11-07)
- Pair with CoVe for confidence-annotated verification questions
"@

# harsh-critic
$harshContent = @"
---
name: harsh-critic
description: Multi-perspective adversarial review harness. Triggers on completion-summary claims ("done", "all complete", "all done"), multi-file changes, or 3+ decisions/files. Runs a 5-phase protocol - pre-commitment -> verification -> 3-persona investigation (security / new-hire / ops) -> gap analysis -> synthesis - issuing one of four verdicts - REJECT / REVISE / ACCEPT-WITH-RESERVATIONS / ACCEPT. Read-only reviewer mode (no Write/Edit); evidence-based; fails loudly on hallucination.
license: MIT
compatibility: opencode
---

# harsh-critic 5-Phase Review

## What I do

Apply 5-phase review protocol to any response that involves completion claims or multi-file changes.

### Phase 1 - Pre-commitment
State your conclusions first. What's the final verdict?

### Phase 2 - Verification
Cross-reference all claims to primary sources. File:line citations required.

### Phase 3 - Multi-perspective (3-persona)
- **Security**: What could go wrong from a security perspective?
- **New-hire**: What would a new engineer misunderstand or miss?
- **Ops**: What breaks in production deployment?

### Phase 4 - Gap Analysis
Identify missing angles:
- What's the model NOT saying?
- What accepted words hide assumptions?
- What context was assumed but not stated?

### Phase 5 - Synthesis
Issue one of four verdicts:
- **REJECT**: Critical issues, cannot ship
- **REVISE**: Issues, can ship after fix
- **ACCEPT-WITH-RESERVATIONS**: Ship with known caveats
- **ACCEPT**: Ship as-is

## When to use me

- Completion claims ("done", "all complete", "verified")
- 2+ files in response
- 3+ decisions
- 3+ .md references
- Explicit invocation
- Before final delivery

## Read-only mode

Reviewer does NOT modify files. Output: critical verdict + recommendations.

## Why this exists

DGDP failure mode: LLM "verified" then 19 errors retained. Single-perspective review insufficient. 3-persona investigation catches blind spots.

Anti-sycophancy: prevents "looks good" rubber-stamping.

## Escape hatch

[WAIVE-HARSH-CRITIC: <reason>] - user-issued only. LLM cannot self-waive.

## Anti-patterns

- Skipping pre-commitment
- Skipping 3-persona
- Soft verdicts (ACCEPT for everything)
- Modifying files (read-only mode)

## Companion

- Pair with `~/.omo/rules/verification-gate.md` (L4 layer - Step 2 harsh-critic; merged with CoVe 2026-11-07)
- Use AFTER CoVe verification
"@

# Write
Write-Host ""
Write-Host "=== Creating SKILL.md in $ccSkillsDir ===" -ForegroundColor Cyan

$skills = @{
    "cove-verify" = $coveContent
    "icalm-abstain" = $icalmContent
    "harsh-critic" = $harshContent
}

foreach ($kv in $skills.GetEnumerator()) {
    $dir = Join-Path $ccSkillsDir $kv.Key
    $file = Join-Path $dir "SKILL.md"
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    if ((Test-Path $file) -and (-not $Force)) {
        Write-Host "  [SKIP] $($kv.Key)/SKILL.md (already exists, use -Force to overwrite)" -ForegroundColor Yellow
    } else {
        [System.IO.File]::WriteAllText($file, $kv.Value, $utf8Bom)
        $size = (Get-Item $file).Length
        Write-Host "  [OK] $($kv.Key)/SKILL.md ($size bytes)" -ForegroundColor Green
    }
}

Write-Host ""
Write-Host "=== 3 SKILL.md created ===" -ForegroundColor Green
