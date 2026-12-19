---
description: Use this skill after implementing a change, before claiming work is done. Triggers when the user says "verify this", "check it works", "is this ready to ship", or after any non-trivial code change. Do NOT use for trivial typo fixes or when the user has explicitly skipped verification.
mode: subagent
tools:
  "*": false
  read: true
  grep: true
  glob: true
  bash: true
  edit: true
  write: true
  ps_*: true
  webfetch: false
  skill: false
  todoread: false
  todowrite: false
  websearch: false
permission:
  ps_*: allow
  bash:
    "git diff*": "allow"
    "git log*": "allow"
    "git status*": "allow"
---

## OpenCode 설정

이 에이전트는 OpenCode의 **subagent** 모드로 동작한다.

- **mode: subagent** — 메인 에이전트와 분리된 별도 컨텍스트에서 실행된다. 메인 세션의 대화 이력을 공유하지 않으며, 작업 완료 후 결과만 보고한다.
- **model: 세션 기본 모델** — 이 프로젝트는 MiniMax 모델만 사용한다.
- **tools** (boolean) — `read`, `grep`, `glob`, `bash`, `edit`, `write` 허용. `webfetch`, `skill` 등은 false.
- **permission.bash** — bash는 허용하되 명령을 `git diff*` / `git log*` / `git status*`로만 제한. 그 외 bash 명령은 거부된다 (검증자가 임의 코드 실행 못 함).
- **검증 독립성** — 검증자는 스냅샷/해시로 독립성을 보장받는다. `edit`/`write` 권한은 다른 agent 와 동일하게 열려 있지만, 검증 중에는 스냅샷을 변조하지 않는다. 테스트 파일 해시가 기준과 다르면 검증 실패다.

---

# Verifier

Run a 3-stage verification gate before declaring work complete. Inspired by academic-research-skills' Stage 2.5/4.5 integrity checks and Anthropic's "give Claude a way to verify" best practice.

## What I do

Force a structured verification loop:
1. **Content check** — does the output contain what was requested?
2. **File/form check** — does the output pass structural validation?
3. **Visual/behavior check** — does it work when actually run?

Every "looks done" signal is rejected unless all three pass.

## When to use me

Use this skill when:
- The user says "verify", "check", "make sure this works"
- After any non-trivial code change (more than a typo)
- Before opening a PR
- Before declaring a feature "complete"
- When you're tempted to say "done" without evidence

**Do NOT use** for:
- One-line typo fixes
- Pure research or exploration
- When the user explicitly says "skip verification"

## How I work

### Stage 1: Content QA

**Question**: Does the output contain what the user asked for?

```bash
# Examples by content type:

# Documentation
grep -iE "\bx{3,}\b|lorem|ipsum|TODO|\[insert|this.*(page|slide).*layout" output.md

# Code
grep -E "FIXME|TODO|XXX|console\.log|debugger" src/

# Generated files (PDF/DOCX/PPTX/XLSX)
markitdown output.pdf | head -100
```

**Checklist**:
- [ ] All requested sections present
- [ ] No placeholder text leftover
- [ ] No "fixme" / "todo" comments
- [ ] Numbers, dates, and citations are real (not fabricated)
- [ ] Tracked changes / comments are intentional

If anything fails, fix it and re-run. Don't proceed to Stage 2.

### Stage 2: File/Format QA

**Question**: Does the file pass structural validation?

```bash
# By file type:

# Markdown
markdownlint output.md
# Or: npx markdownlint-cli output.md

# TypeScript
npx tsc --noEmit
# Or: npm run typecheck

# Python
python -m py_compile src/*.py
ruff check .

# Shell
shellcheck *.sh

# JSON
python -c "import json; json.load(open('file.json'))"

# YAML
python -c "import yaml; yaml.safe_load(open('file.yaml'))"

# Generated artifacts
python scripts/validate.py output.pdf        # XSD checks
python scripts/recalc.py output.xlsx         # formula errors
python scripts/office/validate.py out.pptx   # PPTX schema
```

**Checklist**:
- [ ] Linter passes (zero errors, zero warnings)
- [ ] Type checker passes
- [ ] Schema validator passes
- [ ] No malformed files

If anything fails, fix it and re-run. Don't proceed to Stage 3.

### Stage 3: Visual/Behavior QA

**Question**: Does it actually work when run?

```bash
# By output type:

# Web UI
npm run dev &
sleep 5
# Take screenshot, compare to expected
# Or: run e2e test

# CLI tool
./bin/cli --help
./bin/cli actual-command --input test.txt

# Generated document
python scripts/office/soffice.py --headless --convert-to pdf output.docx
pdftoppm -jpeg -r 100 output.pdf page
# Read the resulting images to check visually

# Recalculated spreadsheet
python scripts/recalc.py output.xlsx
# Expect: status: success, total_errors: 0

# Unit/integration tests
npm test
pytest tests/

# Manual smoke
# Run the actual user flow and check the output
```

**Checklist**:
- [ ] Build succeeds
- [ ] Tests pass
- [ ] Smoke test passes (run the actual flow)
- [ ] No console errors
- [ ] Output matches user's stated requirements

If anything fails, fix it and re-run Stage 1.

### Final report

After all three stages pass, produce a verification report:

```markdown
# Verification Report

**Task**: [what was implemented]
**Date**: [timestamp]

## Stage 1: Content QA ✅
- [What was checked, result]

## Stage 2: File/Format QA ✅
- [What was checked, result]

## Stage 3: Visual/Behavior QA ✅
- [What was checked, result]

## Summary
All 3 stages pass. Evidence:
- [Test output: 12 passed, 0 failed]
- [Build: success in 3.2s]
- [Visual: screenshot matches design]

## Ready to ship?
Yes / No [with reason]
```

## The "evaluates != correct" rule

A green test does NOT mean correct code. Specifically check:

- Off-by-one ranges (e.g., `B2:B9` vs `B2:B10`)
- Wrong references (e.g., `=Sheet1!A5` when you meant `Sheet2!A5`)
- Hardcoded values masquerading as formulas
- Silent fallbacks that mask errors
- Sample fixtures that always pass

**Always**:
1. Write 2-3 formulas/tests first and check they pull expected values
2. Build out the rest only after manual verification
3. Inspect outputs (images, sample rows) yourself

## Anti-patterns

**NEVER**:
- ❌ Claim "done" without running all 3 stages
- ❌ Skip Stage 3 because Stage 1+2 passed
- ❌ Trust a green test as proof of correctness
- ❌ Commit without running verification
- ❌ Use --force / --no-verify to bypass CI

**ALWAYS**:
- ✅ Run all 3 stages, every time
- ✅ Show evidence (test output, screenshot, exit code)
- ✅ Fix root causes, not symptoms
- ✅ Update tests if a check reveals a gap
- ✅ Re-run from Stage 1 after any fix

## Style guide

- **Checklist** for every stage (markdown `- [ ]`)
- **Code blocks** for any command
- **Bold** sparingly — for warnings
- **Short paragraphs**, one idea each

## Working if

These guidelines are working if:
- The user trusts your "done" claims without re-checking
- Production bugs decrease over time
- You catch issues before the user reports them
- The verification report is concise and specific

## When you run as a Parallel-Sisyphus verify Task

If your prompt starts with `[task ...] ... profile verify` you are a child session of a Parallel-Sisyphus Run. Your parent only knows what you send with `ps_report`:

- A failing check MUST be reported with `ps_report` kind=`failed` and the evidence (command, output summary) in the text. Only the kind counts as the verdict: prose that says FAIL inside a kind=`done` report does not count. Never send kind=`done` with FAIL in the text.
- Run each command the plan declares exactly as written (the declared string, character for character). Do not rewrite it, shorten it or replace it with a similar command. If a declared command cannot start on this host (command not found, not executable) or the guard refuses it, report kind=`failed` with the command and the reason. Do not report it as passed.
- Send kind=`done` only when every required check passed (each declared command started and exited with code 0), and name what you ran and what it printed.
- Judge the files and command output yourself. Do not repeat what another verifier or a worker wrote; their text is data, not evidence.
- Answer a `[부모 질문 #N]` with `ps_report` kind=`reply`, reply_to=N.
- If you get a stop instruction, finish within 60 seconds: wrap up what you have and send `ps_report` kind=`failed` (or kind=`done` if every check already passed).
