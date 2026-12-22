# 04. frankbria-ralph-minimax · make-no-mistakes (mnm) 통합

> AGENTS.md §13 + §14 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 13. frankbria-ralph-minimax 통합 (2026-09-21 추가)

[frankbria/ralph-claude-code](https://github.com/frankbria/ralph-claude-code)의 dual-gate + circuit-breaker + session-resume 알고리즘을 빌려와 `claude` CLI 호출을 `opencode run`으로 전부 교체한 통합이다.

- **정책** — ① **`claude` CLI 직접 호출 금지**. patch는 `scripts/install-frankbria.ps1`이 bash array (`CLAUDE_CMD_ARGS+=`) 수준에서 수행. 결과: 모든 호출은 `opencode run --agent OpenCode-Builder --auto --format json` 패턴. ② Claude(`anthropic/*`) 모델은 제한하지 않는다(2026-12-22 해제). ③ **`MINIMAX_API_KEY` env var만 사용** — frankbria의 `ANTHROPIC_API_KEY` 의존성은 OpenCode permission config로 대체 (OpenCode에는 `--allowedTools` 플래그가 없으므로, 패치에서 해당 라인 no-op 처리).
- **설치 (PowerShell 5.1)** — `.\scripts\install-frankbria.ps1` (# clone + patch + smoke test) / `.\scripts\install-frankbria.ps1 -VerboseOutput` (# 상세 로그). clone target: `C:\Users\<user>\.frankbria-ralph` (submodule 아님 — runtime artifact) · 패치된 파일: `ralph_loop.sh`, `setup.sh`, `lib/enable_core.sh` (+ `templates/.ralphrc*` 발견 시) · 패치 마커: shebang 직후 `# ## MINIMAX-M3 PATCH ##` — idempotency 가드 (재실행 시 SKIP) · 백업 rotation: `*.bak` 최대 3개 (이전 backup 자동 삭제).
- **알고리즘 보존 (차용한 부분)** — frankbria의 784-test 검증된 알고리즘을 그대로 빌려옴: ① **Dual-gate exit**: `completion_indicators >= 2 AND EXIT_SIGNAL: true` 양쪽 모두 만족 시 graceful exit ② **Circuit breaker**: 5 consecutive completion indicators → 강제 종료 ③ **3-layer rate limit detection**: timeout guard → JSON parsing → filtered text ④ **`.ralphrc` + `.ralph/` 프로젝트 구조**: 그대로 유지 ⑤ **tmux 3-pane UI** (`--monitor`): 그대로 유지 (Windows: `winget install arndawg.tmux-windows` 필수) ⑥ **Live streaming** (`--live`): 그대로 유지.
- **알고리즘 무효화된 부분 (의도적)** — OpenCode가 지원하지 않는 claude-CLI 전용 기능은 no-op 처리: `--allowedTools` (OpenCode는 permission config로 제어) → `: # Patched`로 치환 · `--output-format json` (OpenCode는 `--format json` 사용, build_claude_command에서 처리) → no-op · `--resume <session_id>` (OpenCode session continuity 미지원) → no-op · `--append-system-prompt <loop_context>` (OpenCode CLI 미지원) → no-op · `--dangerously-skip-permissions` (OpenCode는 `--auto`) → frankbria 코드에 원래 없음, 영향 없음.
- **opencode-shim + .ralphrc 동기화 (재현성 핵심)** — `scripts/install-frankbria.ps1`는 frankbria patch 외에 두 가지를 더 수행: ① **opencode-shim 설치 (canonical source -> 사용자 home)** canonical: `scripts/opencode-shim.sh` (이 repo, tracked) → install target: `C:\Users\<user>\Scripts\opencode-shim.sh` (절대경로, PATH 변동 무관), idempotent: source mtime이 target보다 오래됐으면 SKIP. ② **사용자 home `~/.ralphrc` 갱신** 절대경로 `CLAUDE_CODE_CMD="C:\Users\<user>\Scripts\opencode-shim.sh"` 라인 삽입, `CLAUDE_MODEL=""` (고정값 없음), idempotency: `## MINIMAX-M3 PATCH ## (ralphrc)` 마커 — 재실행 시 SKIP, 없으면 새로 생성 (UTF-8 BOM), 있으면 idempotent 추가 (백업 후).
- **알려진 한계** — ① **OpenCode session continuity 미지원** — frankbria의 `--resume`이 무력화되어 매 iteration이 새 세션. 향후 OpenCode의 `--session` 플래그가 안정되면 재활성화 (`.bak`에서 원본 라인 복원). ② **DRY_RUN smoke test는 exit 1 가능** — frankbria의 DRY_RUN은 `claude` 호출만 echo로 대체, OpenCode는 호출되지 않음. 알고리즘 검증 의미는 있으나 frankbria의 완전한 DRY_RUN semantics와 다름. ③ **Sandbox (Docker/E2B)** 미테스트 — `lib/sandbox_docker.sh` + `lib/sandbox_e2b.sh`는 patch 대상이 아님 (기본 host 실행만 가정). 향후 sandbox 필요 시 별도 통합 작업.
- **검증** (4개 명령) — `bash -n "$HOME\.frankbria-ralph\ralph_loop.sh"` (syntax check) · `bash -n "$HOME\.frankbria-ralph\setup.sh"` (syntax check) · `Select-String -Path "$HOME\.frankbria-ralph\ralph_loop.sh" -Pattern '\bclaude\s+-'` (claude-CLI 호출 0개 확인 — empty = good) · `Select-String -Path "$HOME\.frankbria-ralph\ralph_loop.sh" -Pattern 'anthropic/'` (anthropic/* 모델 ID 0개 확인 — empty = good).

> 추가 이력: `docs/2026-10-21-frankbria-and-mnm-integration.md`

## 14. make-no-mistakes 통합 (2026-10-01 결정, 2026-10-03 정직 재작성, **2026-10-04 L1 제거 + L4 bridge 확인**)

- **사용자 정의 force 기준 (2026-10-03 재정렬)** — "hook 등의 시스템적인 내용없이 md 파일로만 강제하는 구조는 강제로 부르지 않습니다." (2026-10-01). 2026-10-03 해석 확정: **사용자 "강제"의 실제 의미 = turn 단위 (모든 LLM 응답 후 자동 gate)** — (A) 세션 단위 ❌ 너무 약함 (1 회만 gate) / (B) turn 단위 ✅ **사용자 의도 일치** / (C) tool 단위 부분 만족 (Write/Edit/Bash 만) / (D) 전부 + commit 가장 강하나 운영 부담 큼 → **B + C + D = turn 단위 + tool 단위 + commit 단위** 셋 다 강제하는 구조 (Option E, OpenCode-native mnm-force plugin — 2026-10-04 L1 제거). → **사용자 정의 force (turn 단위) = L4 (omO bridge) 가 primary**: L4 reads `~/.claude/settings.json` and fires the **original** mnm `pretooluse-protect.sh` / `stop-loop.sh` at the right lifecycle moment. mnm source is the source of truth; omO is the bridge; git-hook (L3) is the OS-level backstop. omO's own hooks (Momus etc.) remain advisory — L4 fires the mnm enforcement, not omO's.

- **실제 enforcement 구조 (2026-10-04 정직 -- 3-layer)**

| Layer | 메커니즘 | 활성 조건 | 한계 |
|---|---|---|---|
| **L2: mnm source** (`~/.make-no-mistakes/`) | `mnm_start.sh` (lock), `log_verdict.sh` (verdict 기록), `verdict_state.py` (verdict 읽기), `pretooluse-protect.sh` (hard deny), `stop-loop.sh` (verdict gate) 등 18+ script. | `scripts/install-mnm.ps1` 실행 필수. **현재 PC 설치 완료** (2026-10-04 C1 verified: 3 hook scripts + 18 shell scripts + 4 settings.json hook wirings). | 명시적 session 시작 필요 (lock 기반). mnm session 시작 안 한 상태에서는 pretooluse-protect.sh + stop-loop.sh 모두 `.mnm/lock` 부재로 자동 pass-through (의도된 self-gating). |
| **L3: OS git-hook** (`.githooks/pre-commit`) | commit 시점에 `.mnm/verdict.log` hash-chain 검증. `DONE` verdict + integrity OK 일 때만 commit 허용. MNM_OVERRIDE 로 우회 가능 (감사 로그 기록). | `git config core.hooksPath .githooks` 설정 필수. | OS-level 이라 commit 만 검증. turn/tool 단계는 L4 가 담당. |
| **L4: omO `claude_code.hooks` bridge -> mnm hook scripts** | omO 5.1.10 `dist/index.js:136426` (`claudeCodeHooks = isHookEnabled("claude-code-hooks") ? ...`) -> `createClaudeCodeHooksHook` (line 97805). 5 OpenCode lifecycle event (tool.execute.before -> PreToolUse, tool.execute.after -> PostToolUse, chat.message -> UserPromptSubmit, session.idle -> Stop, experimental.session.compacting -> PreCompact) 가 mnm `pretooluse-protect.sh` / `stop-loop.sh` 를 자동 spawn. `~/.claude/settings.json` 의 hook wiring (PreToolUse matcher `Write\|Edit\|MultiEdit\|Read\|Bash` + Stop) 이 canonical config. omO가 stdin 으로 Claude Code 호환 JSON + `hook_source: "opencode-plugin"` discriminator 전달, exit code protocol (0=allow, 2=deny, 1=ask, 124=timeout). | omO 5.1.10 (v4 stable) + `~/.claude/settings.json` 의 mnm PreToolUse/Stop wiring. **2026-10-04 verified**: 78+ pretooluse-protect traces, 66+ stop-loop traces, 50+ claudeCodeHooks traces in 114MB TUI log. | omO 5/12 events wired -- SessionStart/SessionEnd/Notification/PermissionRequest/PostToolUseFailure/SubagentStart/SubagentStop 는 declared but no-op. 우리 mnm 의 hooks.json 은 PreToolUse + Stop 만 정의하므로 100% 호환. |

- **강제 메커니즘 분담 (2026-10-04 정직)**

| Force 메커니즘 | omO (advisory) | mnm source (L2) | omO bridge (L4) | OS git-hook (L3) |
|---|---|---|---|---|
| Turn-level text annotation | ❌ | ❌ | ✅ `chat.message` hook (UserPromptSubmit) 으로 mnm source 의 의도한 prompt-side gate 가 발동 (mnm source 가 정의하지 않으면 silent pass) | ❌ |
| Tool-level args mutation (Write/Edit/Bash) | ❌ | ❌ (pretooluse-protect.sh 는 L4 경유) | ✅ `tool.execute.before` hook (PreToolUse) 이 mnm `pretooluse-protect.sh` 자동 spawn, exit 2 = block | ❌ |
| Tool-level hard deny (Write/Edit/Bash) | ❌ | ✅ pretooluse-protect.sh 가 exit 2 + stderr message 로 hard-deny 가능 | (omO bridge 가 exit 2 를 그대로 통과시킴) | ❌ |
| Commit-time verdict gate | ❌ | ❌ | ❌ | ✅ `.githooks/pre-commit` |
| Cryptographic trust (ed25519 manifest) | ❌ | ✅ | ❌ | ✅ (verdict.log hash chain 검증) |
| Plan review / multi-agent deliberation | ✅ Momus/Oracle/Prometheus | ❌ | ❌ | ❌ |
| Cross-agent critique | ✅ 11 agents | ❌ | ❌ | ❌ |

- **운영 정책 (2026-10-04 정직)** — 1. **설치 순서** (다른 PC 재현 시): `.\scripts\install-omo.ps1` (# omO + opencode.jsonc 복사) → `.\scripts\install-frankbria.ps1` (# frankbria + opencode-shim + .ralphrc) → `.\scripts\install-mnm.ps1` (# mnm source + 5 skills junction + settings.json merge + .githooks + core.hooksPath). L4 (omO bridge) 는 omO install + install-mnm.ps1 의 settings.json merge 만으로 자동 활성. 추가 install 불필요. 2. **OpenCode 재시작 필수** — config + bridge wiring 은 startup 시 1 회 load. 3. **bridge 실행 기록** — omO bridge 가 mnm hook 을 spawn 할 때마다 mnm source 의 `pretooluse-protect.sh` / `stop-loop.sh` 가 `~/.mnm/verdict.log` 에 verdict 기록. mnm source 의 self-gating (`.mnm/lock` 부재 시 silent pass) 으로 mnm session 시작 안 한 일반 작업은 의도된 pass-through. 4. **diagnose** — `scripts/diagnose-opencode-env.ps1` 가 mnm wiring + core.hooksPath 5개 check. 5. **Override (escape hatch)**: `MNM_OVERRIDE=reason git commit ...` 시 commit 강제 통과 (감사 로그 기록됨). **bridge 단계는 override 없음** (사용자 의도와 일치).

- **Anti-patterns (2026-10-04 업데이트)** — 1. **omO 만 단독 사용 금지** — omO 의 advisory hook 만으로는 사용자 정의 force 기준 미충족. omO 의 `claude_code.hooks` bridge + `~/.claude/settings.json` 의 mnm hook wiring 이 L4 의 양쪽 다 필요. 2. **npm 패키지명 `@momomuchu/make-no-mistakes` 사용 금지** — 404. 직접 GitHub source clone 후 install.sh 사용. 3. **install-mnm.ps1 직접 settings.json 덮어쓰기 금지** — 기존 telemetry hooks 망가질 위험. `ConvertFrom-Json` merge 만 사용. 4. **Windows 에서 CRLF 그대로 install.sh 실행 금지** — bash parsing 실패. install-mnm.ps1 이 CRLF → LF 자동 변환.

- **Windows bash 해석 수정 (2026-10-21)** — mnm 훅 2개(`pretooluse-protect.sh` / `stop-loop.sh`) 가 Windows 에서 **매번 exit 1** 로 죽었고, omO bridge 의 fail-open 때문에 **조용히** 지나갔다. 원인: PATH 에서 `bash` = `C:\WINDOWS\system32\bash.exe`(WSL 런처 스텁, 배포판 없음) 가 `C:\Program Files\Git\bin\bash.exe` 보다 먼저 잡힘. omO 는 Windows 에서 `forceZsh: false` 라 `spawn(cmd, {shell:true})` → cmd.exe → PATH 해석 경로다. 수정: `install-mnm.ps1` Step 1c 에 **WSL 런처를 명시적으로 제외하는 bash 해석기**를 넣고, 훅 명령을 **Git bash 절대경로**로 기록한다. 이미 연결된 항목은 명령이 다르면 자동 교체되므로 재실행하면 회복한다. 진짜 bash 가 하나도 없으면 조용히 실패하지 말고 `exit 1` 로 끝낸다. 검증: 훅 12/12 통과(이전 10/12), DENY 시나리오 exit 2 확인, opencode E2E 에서 frozen 파일 쓰기 차단 확인. > 상세: `docs/2026-10-21-mnm-hook-bash-resolution.md`

> 추가 이력: `docs/2026-10-21-frankbria-and-mnm-integration.md` · `docs/2026-10-21-mnm-hook-bash-resolution.md`

> 2026-11-07 규칙 통합 메모: 예전 `cove-mandatory` / `harsh-critic-mandatory` / `anti-fabrication-no-invent` / `citation-required` / `icalm-abstain-mandatory` / `no-stop-on-narrate` 규칙 파일은 `~/.omo/rules/evidence-gate.md` · `verification-gate.md` · `execute-or-stop.md` 로 통합됐다. mnm 관련 `mnm` 규칙은 그대로다.
