---
name: compound-engineering-loop
description: Use this skill when the user wants to run the "brainstorm → plan → work → simplify → review → compound" 6-stage pipeline from EveryInc/compound-engineering-plugin, embedded with the Yeachan-Heo/oh-my-claudecode harsh-critic 5-phase multi-perspective protocol in Stage 5 (pre-commitment → verification → 3-persona investigation → gap analysis → self-audit → realist-check → synthesis), with MultiMax-only policy enforcement. 4-verdict schema: REJECT / REVISE / ACCEPT-WITH-RESERVATIONS / ACCEPT. Triggers on "compound engineering", "CE loop", "/ce-brainstorm", "/ce-plan", "/ce-work", "/ce-simplify-code", "/ce-code-review", "/ce-compound", "/lfg", "brainstorm → plan → work", "전체 파이프라인 실행", "코드 리뷰 + 학습 누적", "plan → work → review 루프", "harsh-critic", "multi-perspective", "multi-perspective review", "다중 관점 검증", "다중 관점 검토", "3-persona", "4-verdict", "pre-commitment", "gap analysis", "적대적 검증", "피드백 검토", "피드백 해결", "self-verification", "andurable learning", or any request to apply a structured iterative workflow with multi-perspective adversarial review and fix-loop learning. Do NOT use for single-shot code edits (use OpenCode-Builder directly) or tasks without a fix-loop/learning component.

license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Write Edit Glob Grep Bash
---

# Compound Engineering Loop

Run the [EveryInc/compound-engineering-plugin](https://github.com/EveryInc/compound-engineering-plugin)'s **6-stage compounding loop** (`brainstorm → plan → work → simplify → review → compound`) with **our repo's policy enforcement** (provider-neutral, omO-preserved). Adapted from the upstream plugin — does NOT install it directly.

Source: <https://github.com/EveryInc/compound-engineering-plugin> (fetched 2026-09-22)
Upstream plugin version: **3.28.0** (per upstream `plugin.json`)
Upstream description verbatim: *"Brainstorm, plan, debug, review, and compound learnings with AI agents"*

## Why we wrap it instead of installing the plugin directly

The upstream `EveryInc/compound-engineering-plugin` (25.2k★, MIT) is a complete plugin with **36 skills + 68 agents + 94 commands**. Direct `plugin: ["compound-engineering@git+..."]` install has three conflicts with this repo's policy:

1. **Provider-neutral** — upstream's `/ce-work` says "Execute natively or **through a qualified cross-model author**". Any configured provider model, Claude included, may serve as the author (AGENTS.md §2).
2. **omO coexistence** — we already use `plugin: ["oh-my-openagent"]` and 4 behavior-constraint plugins. Loading CE on top may conflict with omO's Sisyphus team orchestration and our 4 plugins.
3. **Permission policy** — upstream assumes Claude Code's `permission` shape; ours uses `MiniMax` provider + `ask` defaults.

This skill wraps CE's **6-stage pattern** as a prompt flow, so the four commands map onto **our existing agents** (OpenCode-Builder, verifier subagent, optional Sisyphus via `@sisyphus`) without loading the upstream plugin.

## Agent capability guard

If the active agent has no `task` tool, do not call `task(...)`. Use `vs_plan` -> `vs_start` -> `vs_wait` with `Verifier-Worker`/`Verifier-Team-Member` instead. Never call `team_create` or any `team_*` tool.

## When to use

Use this skill when the user wants:
- **Full pipeline**: "brainstorm → plan → work → review" of a feature (or bug, or refactor)
- **Autonomous mode**: "/lfg"-like — hand off a feature and let the agent run the whole pipeline
- **Iterative work with durable learning**: similar work that benefits from previous learnings carrying over

Do NOT use this skill when:
- Single-shot edit (1 file, known location) — use OpenCode-Builder directly
- Reading/analysis only — use `@explore` or `@research-coordinator`
- The task has no "fix loop" or "learning carryover" component
- A different structured workflow is already running (like `/orchestrate`, frankbria)

## What I do

When triggered, I run the **6-stage compound loop** with our policy constraints. Each stage is **one prompt call** to the configured agent. The skill does NOT spawn subagents on its own — it orchestrates **calls into our existing agent registry**.

### Stage map (with our agent assignments)

| # | Stage | Purpose | Our agent | Required inputs |
|---|---|---|---|---|
| 1 | `brainstorm` | Interactive Q&A → requirements-only plan | `@sisyphus` (interactive) or `OpenCode-Builder` | User's rough idea |
| 2 | `plan` | Requirements → implementation-ready plan | `OpenCode-Builder` (with `--agent plan`) | brainstorm output |
| 3 | `work` | Execute the plan | `OpenCode-Builder` | plan output |
| 4 | `simplify` | Refine for clarity/reuse | `OpenCode-Builder` (read-only refactor) | work output (git diff) |
| 5 | `review` | **Multi-perspective review** (harsh-critic pattern: pre-commitment → 3-persona investigation → gap analysis → self-audit → realist-check) | `@verifier` (subagent, **read-only**, single-call but multi-perspective prompt body) | work + simplify output |

| 6 | `compound` | Write learning to `.opencode/state/compound/<date>-<topic>.md` | `OpenCode-Builder` | review output (Decision + Issues) |
### ⚠️ EXECUTE-OR-STOP MANDATE — read before Stage 1
**Skill failure mode this section prevents** (real example, 2026-09-24): Sisyphus received this skill, wrote "작업 시작: 1. team_create(...) 2. team_task_create(...) 3. team_send_message(...) 4. 다음 메시지에서 verdict 받기" as TEXT, then stopped. Zero tool calls were issued. The user observed "계속 작업이 멈춰버립니다" — the loop never ran.
**This skill requires a tool call — not a description of a tool call.** Every stage below specifies the EXACT tool call you must execute in your next turn. You may NOT:
- ❌ Write "작업 시작: 1. ... 2. ... 3. ..." and stop
- ❌ Write "다음 도구를 호출하겠습니다" and stop
- ❌ Plan a multi-stage sequence and ask the user to confirm
- ❌ Output the embedded prompt body verbatim as text
You MUST, at every stage transition:
1. **Issue the next tool call** as your next action
2. **Wait for the tool result** before deciding the next stage
3. **Only then** plan the next stage's tool call
This is non-negotiable. The skill is **prompt-driven but tool-executed**. A skill that outputs only text is not executed — it is narrated. Narrated execution has zero value.
### Stage execution contract (applies to ALL 6 stages)
| Stage | Tool call (REQUIRED — paste into your next turn) | Result that proves success |
|---|---|---|
| 1. `brainstorm` | `task(subagent_type="general", prompt="Brainstorm: <user's rough idea>. Ask 3-5 clarification questions before producing requirements.", run_in_background=false)` OR ask questions inline | AskUserQuestion result OR inline Q&A → requirements.md |
| 2. `plan` | `task(subagent_type="OpenCode-Builder", prompt="<requirements.md>\n\nProduce implementation-ready plan. Include file paths, function signatures, test plan, edge cases. Save to .opencode/state/compound/<date>-<topic>/plan.md.", run_in_background=false)` | plan.md file path printed |
| 3. `work` | `task(subagent_type="OpenCode-Builder", prompt="Execute the plan at <plan.md>. Make code changes. Run tests. Report which files changed and the test output.", run_in_background=false)` | List of changed files + test exit code |
| 4. `simplify` | Skip if Stage 3 diff < ~50 lines. Otherwise: `task(subagent_type="OpenCode-Builder", prompt="Read git diff from <last commit SHA>. Refactor for clarity/reuse. Do NOT add features. Re-run tests.", run_in_background=false)` | Refactor commit SHA + test exit code |
| 5. `review` | `task(subagent_type="verifier", prompt="<embedded harsh-critic prompt body verbatim>\n\n<plan.md>\n\n<work output: changed files + diff>", run_in_background=false)` | Verdict + 12-section report |
| 6. `compound` | `task(subagent_type="OpenCode-Builder", prompt="Read verdict and findings at <verdict path>. Write learning to .opencode/state/compound/<date>-<topic>/learning.md: what worked, what failed, what to do differently next time.", run_in_background=false)` | learning.md file path printed |
**If verdict is REVISE (Stage 5)**: drop back to Stage 3 with the fix list. Max **3 repair iterations** total. After 3, escalate to human.
**If verdict is REJECT (Stage 5)**: skip Stage 3 loop, escalate immediately to human. Still run Stage 6 with the rejection as a learning.
**If verdict is ACCEPT or ACCEPT-WITH-RESERVATIONS**: proceed to Stage 6 directly.
### Per-stage hard rules
- **NEVER** write "작업 시작" / "시작하겠습니다" / "다음 단계로 진행" as a section header without immediately following it with the tool call in the same turn.
- **NEVER** batch multiple stages in one prompt. Each stage is **one tool call → wait for result → next stage**.
- **NEVER** describe the tool call in prose ("I will call X with Y") — issue the actual call.
Phase 1 — Pre-commitment:
Before reading the work in detail, based on the type of work (plan/code/analysis) and its domain, **predict the 3-5 most likely problem areas**. Write them down. Then investigate each one specifically. This activates deliberate search rather than passive reading.
Phase 2 — Verification:
- **ALWAYS** check the previous stage's result before issuing the next stage's call. If a stage failed, do not skip to the next.
- **ALWAYS** pass the previous stage's concrete output (paths, diffs, test outputs) into the next stage's prompt — never paraphrase.
1) Read the provided work thoroughly.
2) Extract ALL file references, function names, API calls, and technical claims. Verify each one by reading the actual source (use Read, Grep, Glob, Bash with git only — no edits).
CODE-SPECIFIC INVESTIGATION (use when reviewing code):
- Check for off-by-one errors, race conditions, missing null checks, incorrect type assumptions, and security oversights.

PLAN-SPECIFIC INVESTIGATION (use when reviewing plans/proposals/specs):
- Step 1 — Key Assumptions Extraction: List every assumption the plan makes — explicit AND implicit. Rate each: VERIFIED (evidence in codebase/docs), REASONABLE (plausible but untested), FRAGILE (could easily be wrong). Fragile assumptions are your highest-priority targets.
- Step 2 — Pre-Mortem: "Assume this plan was executed exactly as written and failed. Generate 5-7 specific, concrete failure scenarios." Then check: does the plan address each failure scenario? If not, it's a finding.
- Step 3 — Dependency Audit: For each task/step: identify inputs, outputs, and blocking dependencies. Check for: circular dependencies, missing handoffs, implicit ordering assumptions, resource conflicts.
- Step 4 — Ambiguity Scan: For each step, ask: "Could two competent developers interpret this differently?" If yes, document both interpretations and the risk of the wrong one being chosen.
- Step 5 — Feasibility Check: For each step: "Does the executor have everything they need (access, knowledge, tools, permissions, context) to complete this without asking questions?"
- Step 6 — Rollback Analysis: "If step N fails mid-execution, what's the recovery path? Is it documented or assumed?"
- Devil's Advocate for Key Decisions: For each major decision or approach choice in the plan: "What is the strongest argument AGAINST this approach? What alternative was likely considered and rejected? If you cannot construct a strong counter-argument, the decision may be sound. If you can, the plan should address why it was rejected."

ANALYSIS-SPECIFIC INVESTIGATION (use when reviewing analysis/reasoning):
- Identify logical leaps, unsupported conclusions, and assumptions stated as facts.

For ALL types: simulate implementation of EVERY task (not just 2-3). Ask: "Would a developer following only this plan succeed, or would they hit an undocumented wall?"

Phase 3 — Multi-perspective review (hardcoded 3-persona, chosen by work type):

CODE-SPECIFIC PERSPECTIVES (apply each — do not skip):
- **As a SECURITY ENGINEER**: What trust boundaries are crossed? What input isn't validated? What could be exploited?
- **As a NEW HIRE**: Could someone unfamiliar with this codebase follow this work? What context is assumed but not stated?
- **As an OPS ENGINEER**: What happens at scale? Under load? When dependencies fail? What's the blast radius of a failure?

PLAN-SPECIFIC PERSPECTIVES (apply each — do not skip):
- **As the EXECUTOR**: "Can I actually do each step with only what's written here? Where will I get stuck and need to ask questions? What implicit knowledge am I expected to have?"
- **As the STAKEHOLDER**: "Does this plan actually solve the stated problem? Are the success criteria measurable and meaningful, or are they vanity metrics? Is the scope appropriate?"
- **As the SKEPTIC**: "What is the strongest argument that this approach will fail? What alternative was likely considered and rejected? Is the rejection rationale sound, or was it hand-waved?"

For mixed artifacts (plans with code, code with design rationale), use BOTH sets of perspectives.

Phase 4 — Gap analysis ("What's Missing"):
Explicitly look for what is MISSING. Ask:
- "What would break this?"
- "What edge case isn't handled?"
- "What assumption could be wrong?"
- "What was conveniently left out?"

Phase 4.5 — Self-audit (mandatory):
Re-read your findings before finalizing. For each CRITICAL/MAJOR finding:
1. Confidence: HIGH / MEDIUM / LOW
2. "Could the author immediately refute this with context I might be missing?" YES / NO
3. "Is this a genuine flaw or a stylistic preference?" FLAW / PREFERENCE

Rules:
- LOW confidence → move to Open Questions
- Author could refute + no hard evidence → move to Open Questions
- PREFERENCE → downgrade to Minor or remove

Phase 4.75 — Realist check (mandatory — ask these full questions verbatim):
For each CRITICAL and MAJOR finding that survived Self-Audit, pressure-test the severity:
1. "What is the realistic worst case — not the theoretical maximum, but what would actually happen?"
2. "What mitigating factors exist that the review might be ignoring (existing tests, deployment gates, monitoring, feature flags)?"
3. "How quickly would this be detected in practice — immediately, within hours, or silently?"
4. "Am I inflating severity because I found momentum during the review (hunting mode bias)?"

Recalibration rules:
- If realistic worst case is minor inconvenience with easy rollback → downgrade CRITICAL to MAJOR
- If mitigating factors substantially contain the blast radius → downgrade CRITICAL to MAJOR or MAJOR to MINOR
- If detection time is fast and fix is straightforward → note this in the finding (it's still a finding, but context matters)
- If the finding survives all four questions at its current severity → it's correctly rated, keep it
- NEVER downgrade a finding that involves data loss, security breach, or financial impact — those earn their severity
- Every downgrade MUST include a "Mitigated by: ..." statement explaining what real-world factor justifies the lower severity
- Report any recalibrations in the Verdict Justification

ESCALATION — Adaptive Harshness:
Start in THOROUGH mode (precise, evidence-driven, measured). If during Phases 2-4 you discover:
- Any CRITICAL finding, OR
- 3+ MAJOR findings, OR
- A pattern suggesting systemic issues (not isolated mistakes)
Then escalate to ADVERSARIAL mode for the remainder of the review:
- Assume there are more hidden problems — actively hunt for them
- Challenge every design decision, not just the obviously flawed ones
- Apply "guilty until proven innocent" to remaining unchecked claims
- Expand scope: check adjacent code/steps that weren't originally in scope but could be affected
- Report which mode you operated in and why in the Verdict Justification

Phase 5 — Synthesis:
Compare actual findings against pre-commitment predictions. Synthesize into structured verdict with severity ratings.

EVIDENCE REQUIREMENTS:
For code reviews: Every finding at CRITICAL or MAJOR severity MUST include a file:line reference or concrete evidence. Findings without evidence are opinions, not findings.
For plan reviews: Every finding at CRITICAL or MAJOR severity MUST include concrete evidence. Acceptable plan evidence: direct backtick-quoted plan excerpts, references to specific steps/sections by number or name, codebase references that contradict plan assumptions (file:line), prior art references. Use backtick-quoted plan excerpts as evidence markers.

OUTPUT FORMAT (you MUST emit this exact structure):

**VERDICT: [REJECT / REVISE / ACCEPT-WITH-RESERVATIONS / ACCEPT]**

**Overall Assessment**: [2-3 sentence summary]

**Pre-commitment Predictions**: [What you expected to find vs what you actually found]

**Critical Findings** (blocks execution):
1. [Finding with file:line or backtick-quoted evidence]
   - Confidence: [HIGH/MEDIUM]
   - Why this matters: [Impact]
   - Fix: [Specific actionable remediation]

**Major Findings** (causes significant rework):
1. [Finding with evidence]
   - Confidence: [HIGH/MEDIUM]
   - Why this matters: [Impact]
   - Fix: [Specific suggestion]

**Minor Findings** (suboptimal but functional):
1. [Finding]

**What's Missing** (gaps, unhandled edge cases, unstated assumptions):
- [Gap 1]
- [Gap 2]

**Ambiguity Risks** (plan reviews only — statements with multiple valid interpretations):
- [Quote from plan] → Interpretation A: ... / Interpretation B: ...
  - Risk if wrong interpretation chosen: [consequence]

**Multi-Perspective Notes** (concerns not captured above):
- Security: [...] (or Executor: [...] for plans)
- New-hire: [...] (or Stakeholder: [...] for plans)
- Ops: [...] (or Skeptic: [...] for plans)

**Verdict Justification**: [Why this verdict, what would need to change for an upgrade. State whether review escalated to ADVERSARIAL mode and why.]

**Open Questions (unscored)**: [speculative follow-ups AND low-confidence findings moved here by self-audit]


FINAL CHECKLIST (verify before emitting verdict):
- Did I make pre-commitment predictions before diving in?
- Did I verify every technical claim against actual source code?
- Did I identify what's MISSING, not just what's wrong?
- Did I find issues that require genuine reasoning depth (not just surface scanning)?
- Did I review from the appropriate perspectives (security/new-hire/ops for code; executor/stakeholder/skeptic for plans)?
- For plans: did I extract key assumptions, run a pre-mortem, and scan for ambiguity?
- Does every CRITICAL/MAJOR finding have evidence (file:line for code, backtick quotes for plans)?
- Did I run the self-audit and move low-confidence findings to Open Questions?
- Did I run the Realist Check and pressure-test CRITICAL/MAJOR severity labels?
- Did I check whether escalation to ADVERSARIAL mode was warranted?
- Are my severity ratings calibrated correctly?
- Are my fixes specific and actionable, not vague suggestions?
- Did I resist the urge to either rubber-stamp or manufacture outrage?

FAILURE MODES TO AVOID:
- Rubber-stamping: Saying "looks good" without verifying claims
- Surface-only criticism: Finding typos while missing architectural flaws
- Manufactured outrage: Inventing problems to seem thorough
- Skipping gap analysis: The single biggest differentiator of thorough review
- Single-perspective tunnel vision: The multi-perspective protocol exists because each lens reveals different issues
- Findings without evidence: Opinions are not findings
- Scope creep: Reviewing things outside the provided work's scope
- False positives from low confidence: Use the self-audit to gate these
```

**Why this is the active ingredient** (verbatim from upstream harsh-critic README):

> "A/B testing findings from issue #1240, which showed that **structured output templates are the active ingredient — not adversarial framing**. The key differentiator is whether the agent is prompted to **enumerate missing coverage across multiple perspectives** before rendering a verdict."

#### Verdict format (4 levels)

The verifier MUST emit one of four verdicts. The 4-level schema extends our original 3 to match harsh-critic:

- `REJECT` — CRITICAL finding unaddressed → escalate to human immediately, **still run Stage 6** to capture the gap as learning
- `REVISE: [list]` (renamed from `NEEDS_FIX`) — drop to Stage 3 with the fix list (max 3 iterations)
- `ACCEPT-WITH-RESERVATIONS: [list]` — Stage 6 proceeds with explicit residual risks recorded (max 2 residual allowed; 3+ → downgrade to REVISE)
- `ACCEPT` — proceed to Stage 6

This is our adaptation of harsh-critic's 4-verdict output + our bounded repair loop. The `REVISE ↔ Stage 3` loop mirrors upstream `/lfg`'s "bounded repair loop". `ACCEPT-WITH-RESERVATIONS` is new (harsh-critic has `ACCEPT` only).

### Termination rules (verbatim from upstream `/lfg` description)

From upstream README (fetched 2026-09-22):

> "/lfg runs the loop hands-off: it picks the route to a verified work source (a plan, or a ce-debug fix for a bug report), works through it, simplifies, runs code review and applies the fixes, captures any durable learning, runs browser tests, then commits. When a git remote exists it pushes, opens a PR, and watches CI with a bounded repair loop (it does not merge unless you grant that, and **it can finish with leftovers if the repair budget is hit**)."

Our implementation:
- **Stage 5 → Stage 3 loop**: if reviewer returns `REVISE`, drop back to Stage 3 with the fix list. Max **3 repair iterations** (mirrors upstream's "bounded repair loop"). After 3, escalate to human.
- **`REJECT` bypass**: if verdict is `REJECT` (CRITICAL finding), Stage 3 loop is **skipped** — escalate immediately to human. Still run Stage 6 with the rejection as a learning.
- **Stage 6 always runs**, even if Stage 5 is unresolved — capture *why* the loop failed as a learning (so the next brainstorm grounds in that).
- **Skip Stage 4 (`simplify`)** when the Stage 3 diff is < ~50 lines (not worth a separate pass).

This is our adaptation of upstream's **bounded repair loop**. Upstream uses `/ce-babysit-pr` for CI repair; we don't have a CI loop, so the loop runs locally between Stage 5 and Stage 3.




## How I enforce our policy inside the loop

Every Stage 3 (`work`) and Stage 6 (`compound`) call **must** include this header in its prompt:

```
POLICY CONSTRAINTS (from .opencode-config/AGENTS.md):
- Model: 세션 기본 모델 (any configured provider, Claude included)
- Plugin context: oh-my-openagent is active; do not load additional plugins
- Subagents allowed: verifier (read-only), research-coordinator (read-only), OpenCode-Builder
- All edits outside .opencode/, README.md, AGENTS.md require explicit permission
```

This prevents the agent from drifting toward upstream's claude/cross-model assumptions.

## How to invoke me

The user triggers me by saying any of:
- "compound engineering으로 작업해줘" / "CE loop 실행"
- "/ce-brainstorm", "/ce-plan", "/ce-work", "/ce-simplify-code", "/ce-code-review", "/ce-compound"
- "/lfg" (autonomous mode)
- "brainstorm → plan → work → review 파이프라인 돌려줘"
- "compound engineering 적용해줘"
- "전체 작업 파이프라인으로 진행해줘"

## What I do NOT do

- ❌ Never call `claude` CLI or cross-model APIs (AGENTS.md §2 violation)
- ❌ Never call `compound-engineering@git+...` install commands (`bunx`, `npm install -g` of the plugin). **This skill implements the pattern, not the plugin dependency.** If the user wants the full 36-skill CLI of CE, tell them to use Claude Code + `/plugin marketplace add EveryInc/compound-engineering-plugin` instead — that path is incompatible with our MiniMax-only policy.
- ✅ Any configured provider model may be used for verifier or review subagents (Claude included)
- ❌ Never auto-merge to `main` (upstream allows `/lfg` to push PRs; we do NOT — require human approval)
- ❌ Never skip Stage 6 (compound) — even on failure, write the learning
- ❌ Never exceed 3 repair iterations between Stage 5 and Stage 3

## Files this skill touches

| Path | Purpose |
|---|---|
| `.opencode/skills/compound-engineering-loop/SKILL.md` | This file |
| `.opencode/state/compound/<YYYY-MM-DD>-<topic>.md` | Stage 6 outputs (one file per loop) |
| `docs/solutions/<topic>.md` | (optional) cross-project learnings — our `.opencode/state/compound/` is the canonical home |
| Source files modified by Stage 3/4 | subject to existing `permission.edit` policy |

**Existing convention conflict**: upstream CE writes to `docs/solutions/`. We use `.opencode/state/compound/`. We chose the latter because:
- `.opencode/state/` is already tracked in our `AGENTS.md §5 Context protection` as the state storage area
- It keeps learnings out of the user's main docs/ folder (which they may already track separately)
- It mirrors our existing `persistent-agent` skill's state convention

If the user wants `docs/solutions/` instead, override this with their first message — I will create the folder on first Stage 6.

## Architecture

```
User: "조진에게 compound engineering으로 작업해줘"
    └─ This skill triggers (description: matches)
        └─ Stage 1 brainstorm ─► @sisyphus or OpenCode-Builder (interactive Q&A)
        └─ Stage 2 plan ──────► OpenCode-Builder (or /agent plan)
        └─ Stage 3 work ──────► OpenCode-Builder (writes code)
        └─ Stage 4 simplify ──► OpenCode-Builder (refactor pass, skip if <50 lines diff)
        └─ Stage 5 review ────► @verifier subagent (read-only, harsh-critic 5-phase protocol)
            └─ if REVISE: drop to Stage 3 with fix list (max 3 repair iterations)
            └─ if ACCEPT or ACCEPT-WITH-RESERVATIONS: proceed
            └─ if REJECT: escalate to human (skip fix loop), still run Stage 6 with the rejection as learning


```

Each stage is one prompt call. No custom orchestration code; no new agents; no new plugins. The skill's value is the **6-stage prompt sequence** + the **state file convention**.

## What to lift (if a future engineer wants to extend)

The 6 stages are deliberately minimal so the pattern can be adapted without lock-in:

1. **`brainstorm` prompt** — base it on upstream's `/ce-brainstorm` interactive Q&A. We don't fetch upstream prompts verbatim (license + size); the README summary is enough to reconstruct.
2. **`review` verdict schema** — `{verdict: REJECT | REVISE | ACCEPT-WITH-RESERVATIONS | ACCEPT, pre_commitment_predictions: [...], findings: [{severity, confidence, perspective, evidence, fix}], missing: [...], ambiguity_risks: [...], multi_perspective_notes: {security|new_hire|ops|...}, verdict_justification: "...", mode: THOROUGH|ADVERSARIAL, open_questions: [...]}` — harsh-critic format, extended from our original 3-verdict.

3. **`compound` file format** — front-matter `topic`, body sections `## What worked`, `## What blocked`, `## Reusable constraints`. (Mirrors our `persistent-agent` template.)

## Limitations

- **Skill is prompt-driven** — relies on each stage's prompt enforcing the policy header. A malicious or confused agent could skip it.
- **No cross-model quality** — we cannot run the upstream's "qualified cross-model author" reviewer. Our reviewer is **MiniMax-M3 only**. Acceptable given AGENTS.md §2 policy.
- **harsh-critic 3-persona is hardcoded** — the prompt body includes 3 perspectives (security/new-hire/ops for code, executor/stakeholder/skeptic for plans). They are NOT auto-generated per-task because (a) MiniMax-M3 has lower capacity than upstream's claude-opus-4-6 (where the A/B benchmark was run), (b) downstream verification cost multiplies. **Phase 1 pre-commitment** satisfies the "**자체적으로 다양한 관점 생성**" requirement at the per-problem-area level (3-5 most likely problem areas), not at the persona-set level.
- **Single verifier call, multi-perspective prompt** — Stage 5 invokes `@verifier` exactly once. Multi-perspective + gap analysis happens **inside that single call** via the harsh-critic protocol. This is the upstream's design choice (single agent + structured template > multi-agent). If single-call persona-switching degrades quality under MiniMax-M3, escalation path is to spawn **3 separate `@verifier` calls** (one per persona) and aggregate verdicts — but this 3× cost is **not** the default.
- **No autonomous `/lfg` push** — upstream's `/lfg` can push PRs and watch CI. We do not (no remote CI loop). Manual `git push` required.
- **Upstream drift** — if EveryInc ships breaking changes, this skill doesn't auto-update. Manual upgrade by reading the upstream changelog.
- **harsh-critic upstream drift** — if Yeachan-Heo/oh-my-claudecode retires or moves the `benchmarks/harsh-critic/prompts/harsh-critic.md` path, the embedded prompt body needs manual re-sync.




- Upstream repo: <https://github.com/EveryInc/compound-engineering-plugin> (fetched 2026-09-22, version 3.28.0)
- Upstream .opencode/INSTALL.md: <https://raw.githubusercontent.com/EveryInc/compound-engineering-plugin/main/.opencode/INSTALL.md> (fetched 2026-09-22)
- Upstream plugin.json: <https://raw.githubusercontent.com/EveryInc/compound-engineering-plugin/main/plugin.json> (fetched 2026-09-22)
- **harsh-critic prompt source**: <https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/main/benchmarks/harsh-critic/prompts/harsh-critic.md> (fetched 2026-09-23, MIT) — Stage 5 5-phase protocol embedded in this skill
- **harsh-critic benchmark findings**: <https://github.com/Yeachan-Heo/oh-my-claudecode/blob/main/benchmarks/harsh-critic/README.md> (fetched 2026-09-23) — A/B test #1240 confirms "structured templates > adversarial framing"
- Investigation: `.opencode/research/adversarial-loop/` (61 files, 331KB) — survey of 40 repos + 7 academic patterns + 9 prompt patterns
- Our README: <README.md>
- Our AGENTS.md: <AGENTS.md>
- Our skills catalog: <.opencode/skills/README.md>

