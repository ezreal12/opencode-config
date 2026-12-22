---
name: frankbria-orchestrator
description: Use this skill when the user wants to execute frankbria (Ralph Wiggum autonomous agent loop) on a PRD, fix_plan, or autonomous task. Triggers on requests like "frankbria 실행해줘", "랄프 루프 시작", "PRD 따라서 알아서 구현해줘", "iterate until complete", "autonomous agent loop 돌려줘", "AI agent가 알아서 task 끝까지 처리하게 해줘", or any request that delegates a multi-step task to an autonomous loop with intelligent exit detection. Do NOT use for single-shot code edits, debugging, or quick questions — frankbria is for long-horizon autonomous work.
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Bash Glob Grep Write
---

# Frankbria Orchestrator

Run [frankbria/ralph-claude-code](https://github.com/frankbria/ralph-claude-code)'s autonomous agent loop on a PRD, fix_plan, or autonomous task. Backed by our `opencode-shim` so all work happens via OpenCode + MiniMax-M3 — never Anthropic Claude API.

## What I do

When the user wants an autonomous AI agent to work through a multi-step task until done:

1. **Verify installation** — check `~/.frankbria-ralph/` exists; if not, fall back to installation reference
2. **Parse options** from the user's request:
   - `--model <provider/model>` (optional, default: `세션 기본 모델`)
   - `--agent <name>` (optional, default: `build` = OpenCode-Builder. Other options: `plan`, `sisyphus`, `prometheus`)
   - `--max-calls N` (optional, default: 100/hour)
   - `--timeout N` (optional, default: 15 minutes per iteration)
3. **Ensure a Ralph project structure** exists at the target directory:
   - `.ralphrc` — Ralph configuration (CLAUDE_CODE_CMD, model, allowed tools)
   - `.ralph/PROMPT.md` — what the agent should do
   - `.ralph/fix_plan.md` — prioritized task list (the `passes: false` items get worked on)
   - `.ralph/AGENT.md` — build/test command hints
4. **Choose a safe launch pattern** — **2026-09-22 incident analysis (CLAIM with PROOF)**: `nohup ... &` + PowerShell `Start-Process -NoNewWindow` patterns create orphaned process groups and have caused OpenCode shell hangs (my-paper case). These patterns are **DEPRECATED**. Use only the recommended patterns below.

   **권장 패턴 A — Foreground 실행 (가장 안전, default for short tasks)**:
   ```bash
   # 가장 단순 — bash tool이 자식 종료까지 응답 안 함 (의도된 동작)
   # hang 방지 측면에서 가장 안전 (orphaned process group 안 만듦)
   cd <project-dir>
   bash ~/.frankbria-ralph/ralph_loop.sh -c 200 -t 30 -p .ralph/PROMPT.md
   ```
   - 단점: bash tool 응답이 자식 종료까지 block됨. 30분+ 작업은 사용자 경험 저하.
   - 적합: quick verification, --max-calls 5 이하, 단일 iteration.

   **권장 패턴 B — PowerShell Start-Job (long-running tasks, SIGTERM-safe)**:
   ```powershell
   # PowerShell background job — Start-Process -NoNewWindow 와 달리 job 객체가 PID 추적 + cleanup 자동
   # hang 시 Stop-Job + Remove-Job 으로 안전 종료 가능 (orphaned process group 안 만듦)
   cd <project-dir>
   $job = Start-Job -ScriptBlock {
       bash $HOME\.frankbria-ralph\ralph_loop.sh -c 200 -t 30 -p .ralph\PROMPT.md
   }
   echo $job.Id > .ralph/logs/job.id
   # 상태 확인 (짧은 호출, 즉시 응답)
   Get-Content .ralph/status.json -ErrorAction SilentlyContinue | Select-String -Pattern '"status"|"exit_reason"'
   # hang 시 종료 (PowerShell job 정리, SIGTERM-equivalent)
   # Stop-Job -Id (Get-Content .ralph/logs/job.id); Remove-Job -Id (Get-Content .ralph/logs/job.id) -Force
   ```
   - 적합: long-running tasks (--max-calls 30+), 자동 SIGTERM/Cleanup 필요 시.
   - PowerShell 5.1+ 필수. job 객체가 SIGTERM/SIGKILL 신호 전달 보장.

   **DEPRECATED — 사용 중단 (my-paper hang 사건 분석 결과)**:
   - **이전 "권장 패턴 A"** = `nohup ... &` + PowerShell `Start-Process -NoNewWindow` → orphaned process group 유발 → OpenCode 셸 hang (status.json completed 인데도 종료 신호 미수신). **절대 사용 금지**.
   - launch.sh 안에 `nohup ... &` 넣는 패턴 자체가 hang의 직접 원인 (dump-verified: orphan process group + SIGTERM-only timeout + SIGKILL escalation 부재).
   - 이 패턴을 써야 하는 경우엔 최소한 watchdog script 추가: `.ralph/logs/launch.heartbeat` 파일에 5초마다 timestamp 기록, 다른 cron job이 30분 이상 heartbeat 정지 시 `kill -9` 으로 process 강제 종료.

   **DEPRECATED — 이전 "권장 패턴 B" (foreground, short task)**:
   - 위의 새 "권장 패턴 A" 와 동일하지만 이름이 충돌함. 위 새 권장 패턴 A 사용 권장.
   **절대 금지 패턴** (2026-09-22 검증됨):
   ```bash
   # ❌ PowerShell에서 bash -c 안에 bash 메타문자 직접 사용
   bash -c 'nohup ... > run.out 2>&1 & echo $! > pid; sleep 3; ...'
   #    ^^^^^^^^         ^^^   ^^^^   ^ ^   ^
   #    PowerShell 파서가 >, &, $!, || 등을 해석함
   ```
   - 실제 증상: `ParserError: TerminatorExpectedAtEndOfString`, `cat: ...경로는 존재하지 않습니다` (Get-Content로 변환), `$pid` reserved variable 충돌
   - bash tool 응답이 '===' 같은 깨진 출력으로 끝남

   **상태 확인은 status.json polling (bash tool 호출 짧게 유지)**:
   ```bash
   # 종료 확인 — 짧은 호출, 즉시 응답
   cat .ralph/status.json | grep -E '"status"|"exit_reason"'
   ```

5. **Read and report results** to the user:
   - `.ralph/status.json` — completion state, total loops, exit reason
   - `.ralph/logs/ralph.log` — per-loop activity
   - `.ralph/progress.txt` — agent's recorded learnings
   - Git diff of the project directory for actual code changes

## When to use me

Use this skill when:
- The user wants **autonomous** task execution (not interactive)
- There's a clear PRD or fix_plan with discrete tasks
- The user mentions "iterate", "loop", "until done", "Ralph", "frankbria", "ralph loop", "autonomous agent"
- Multi-step work that would otherwise take many sessions

Do NOT use this skill when:
- The user wants a single-shot code edit
- The task is interactive (questions, clarifications)
- The user wants to read/analyze, not modify
- The task is small enough to do in one tool call

## How to invoke me

The user triggers this skill by saying one of:
- "frankbria로 이 PRD 실행해줘"
- "랄프 루프 시작해줘"
- "PRD 따라서 알아서 구현해줘"
- "iterate until complete"
- "autonomous agent loop 돌려줘"
- "AI가 알아서 task 끝까지 처리하게"

## What I do NOT do

- ❌ Never call the `claude` CLI directly (we use OpenCode + MiniMax-M3 via `opencode-shim`)
- ✅ Any configured provider model may be used (Claude included)
- ❌ Never modify `~/.frankbria-ralph/` source files (we maintain them via `scripts/install-frankbria.ps1`)
- ❌ Never run frankbria outside a Ralph project directory (it requires `.ralph/PROMPT.md` etc.)
- ❌ Never auto-trigger the installation reference — only read it when invoked
- ❌ **Never put bash metacharacters (`>`, `&`, `2>&1`, `$!`, `&&`, `||`) inside `bash -c "..."` from PowerShell bash tool** (Windows parsing trap, verified 2026-09-22)

## Architecture (so you understand what's happening)

```
User message
    └─ This skill triggers (description: matches)
        └─ Skill body executes:
            ├─ Verify ~/.frankbria-ralph/ exists
            │    └─ if missing → read references/installation.md, guide user
            ├─ Parse options from user prompt
            ├─ Ensure .ralph/ structure at <project-dir>
            ├─ Execute: bash ~/.frankbria-ralph/ralph_loop.sh ...
            │    └─ Internal: ralph_loop.sh → opencode-shim.sh → opencode → MiniMax-M3
            ├─ Wait for completion (poll .ralph/status.json)
            └─ Read .ralph/logs/ralph.log + git diff
                └─ Report to user: completion status, files changed, exit reason
```

## Files this skill touches

| Path | Purpose |
|---|---|
| `<project>/.ralphrc` | Ralph configuration — set by `scripts/install-frankbria.ps1` |
| `<project>/.ralph/PROMPT.md` | Task description for the agent |
| `<project>/.ralph/fix_plan.md` | Prioritized tasks (auto-populated if missing) |
| `<project>/.ralph/AGENT.md` | Build/test command hints |
| `<project>/.ralph/status.json` | Live status (read during execution) |
| `<project>/.ralph/logs/ralph.log` | Activity log |
| `<project>/.ralph/progress.txt` | Agent-recorded learnings |
| `<project>/.ralph/.last_output` | Most recent MiniMax-M3 response (raw) |
| `<project>/.ralph/.ralph_session` | Session ID for continuity |
| `<project>/.ralph/launch.sh` | Detach wrapper (Windows-safe pattern A) |
| `~/.frankbria-ralph/ralph_loop.sh` | The patched frankbria loop (managed by `install-frankbria.ps1`) |
| `%USERPROFILE%\Scripts\opencode-shim.sh` | Adapter translating claude-CLI args → opencode (managed by `install-frankbria.ps1`) |

## Optional parameters

| Parameter | Default | Effect |
|---|---|---|
| `--model` | `세션 기본 모델` | Override model (must be in our provider list) |
| `--agent` | `build` | Switch agent: `build`, `plan`, `sisyphus`, `prometheus`, `OpenCode-Builder` |
| `--max-calls` | 100 | Hourly call limit (lower for safety) |
| `--timeout` | 15 | Per-iteration timeout in minutes |
| `--dry-run` | false | Simulate loop without API calls (tests config) |
| `--reset-circuit` | false | Reset circuit breaker before starting |

Examples:

```
User: "frankbria로 login 기능 구현해줘"
    → Use default model (MiniMax-M3), default agent (build = OpenCode-Builder)

User: "sisyphus agent로 이 PRD autonomous 하게 끝내줘"
    → --agent sisyphus, default model

User: "MiniMax M3 모델로 최대 5번 호출 안에 끝내줘"
    → --max-calls 5
```

## Reporting back

After execution completes, report to the user:
- Exit reason (`project_complete` / `completion_signals` / `circuit_breaker_open` / `timeout`)
- Total loops and API calls used
- Files changed (via `git diff --stat`)
- Last 5 lines of `progress.txt` if non-empty
- Any notable errors from `ralph.log`

If a reference document needs to be read (e.g., user asks "what if frankbria isn't installed?"), read `references/installation.md` directly with the `Read` tool. Do NOT reference or include it automatically.
