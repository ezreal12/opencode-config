#!/usr/bin/env bash
# scripts/create-self-audit-skills.sh
# ============================================================
# create-self-audit-skills.ps1 의 Ubuntu/Linux 포팅.
# self-audit 용 SKILL.md 3개를 ~/.claude/skills/<name>/SKILL.md 로 생성한다.
#   - cove-verify, icalm-abstain, harsh-critic
#
# 멱등: 대상 파일이 이미 있으면 SKIP (--force 로 덮어쓰기).
# 실행 전 ~/.omo 등 선행 설치는 필요 없다 (원본과 동일).
#
# 사용법:
#   ./scripts/create-self-audit-skills.sh [--force] [--dry-run] [--verbose]
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 sourced lib/common.sh 가 읽는다
SCRIPT_TAG="create-self-audit-skills"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

FORCE=false
SKILLS_DIR="$HOME/.claude/skills"

usage() {
    cat <<'EOF'
Usage: create-self-audit-skills.sh [--force] [--dry-run] [--verbose]

  --force     이미 있는 SKILL.md 를 덮어쓴다 (원본 -Force)
  --dry-run   파일을 쓰지 않고 수행할 명령만 출력한다
  --verbose   상세 로그를 출력한다
  -h, --help  이 도움말을 출력한다
EOF
}

# shellcheck disable=SC2034  # VERBOSE 은 sourced lib/common.sh 가 읽는다
while [[ $# -gt 0 ]]; do
    case "$1" in
        --force) FORCE=true ;;
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "알 수 없는 인자: $1"; usage >&2; exit 2 ;;
    esac
    shift
done

# install_skill <name>  — 표준입력의 내용을 SKILL.md 로 쓴다.
# 표준입력은 항상 소비한다 (건너뛰는 경우에도 heredoc 을 닫기 위해).
install_skill() {
    local name="$1"
    local file="$SKILLS_DIR/$name/SKILL.md"

    if [[ -e "$file" && "$FORCE" != true ]]; then
        cat >/dev/null
        log_info "  [SKIP] $name/SKILL.md (already exists, use --force to overwrite)"
        return 0
    fi

    if [[ "$DRY_RUN" == true ]]; then
        cat >/dev/null
        log_info "DRY-RUN: write $file"
        return 0
    fi

    mkdir -p "$(dirname "$file")"
    cat >"$file"
    log_info "  [OK] $name/SKILL.md ($(stat -c %s "$file") bytes)"
}

echo ""
log_info "=== Creating SKILL.md in $SKILLS_DIR ==="
run mkdir -p "$SKILLS_DIR"

install_skill cove-verify <<'EOF'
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
EOF

install_skill icalm-abstain <<'EOF'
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
EOF

install_skill harsh-critic <<'EOF'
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
EOF

echo ""
log_info "=== 3 SKILL.md created ==="
