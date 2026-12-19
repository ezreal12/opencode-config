# frankbria-ralph-minimax + make-no-mistakes 통합 상세 (2026-10-21 아카이브)

AGENTS.md §13 · §14 의 원문 전체(모든 bullet · 표 행 · 코드 블록 · 수치 · 경로 · 명령)를 그대로 보존한 상세 아카이브다. AGENTS.md 의 압축본이 링크하는 원본 문서다.

> **Handover 파일 미커밋** — §13 이 참조하는 `docs/2026-09-21-frankbria-minimax-integration.md` 는 이 repo 에 커밋된 적이 없다 (`git ls-files` / 파일시스템 확인 결과 부재). 따라서 본 문서가 그 handover 문서를 **대체(supercedes)**하는 유일한 상세 아카이브다. §13 안의 상호 참조 링크는 원문 그대로 유지한다.

---

## 13. frankbria-ralph-minimax 통합 (2026-09-21 추가)

[frankbria/ralph-claude-code](https://github.com/frankbria/ralph-claude-code)의 dual-gate (completion_indicators + EXIT_SIGNAL) + circuit-breaker + session-resume 알고리즘을 빌려와서 우리 환경에서 동작하도록 `claude` CLI 호출을 `opencode run`으로 전부 교체한 통합이다.

### 정책
- **`claude` CLI 직접 호출 금지**. patch는 `scripts/install-frankbria.ps1`이 bash array (`CLAUDE_CMD_ARGS+=`) 수준에서 수행. 결과: 모든 호출은 `opencode run --agent OpenCode-Builder --model MiniMax/MiniMax-M3.1-Flash --auto --format json` 패턴.
- **`anthropic/*` 모델 ID 금지** (위 §2와 동일).
- **`MINIMAX_API_KEY` env var만 사용** — frankbria의 `ANTHROPIC_API_KEY` 의존성은 OpenCode permission config로 대체 (OpenCode에는 `--allowedTools` 플래그 없음, 패치에서 해당 라인 no-op 처리).

### 설치 절차 (PowerShell 5.1)

```powershell
.\scripts\install-frankbria.ps1          # clone + patch + smoke test
.\scripts\install-frankbria.ps1 -VerboseOutput  # 상세 로그
```

- clone target: `C:\Users\<user>\.frankbria-ralph` (submodule 아님 — runtime artifact)
- 패치된 파일: `ralph_loop.sh`, `setup.sh`, `lib/enable_core.sh` (+ `templates/.ralphrc*` 발견 시)
- 패치 마커: shebang 직후 `# ## MINIMAX-M3 PATCH ##` — idempotency 가드 (재실행 시 SKIP)
- 백업 rotation: `*.bak` 최대 3개 (이전 backup 자동 삭제)

### 알고리즘 보존 (차용한 부분)

frankbria의 784-test 검증된 알고리즘을 그대로 빌려옴:
1. **Dual-gate exit**: `completion_indicators >= 2 AND EXIT_SIGNAL: true` 양쪽 모두 만족 시 graceful exit
2. **Circuit breaker**: 5 consecutive completion indicators → 강제 종료
3. **3-layer rate limit detection**: timeout guard → JSON parsing → filtered text
4. **`.ralphrc` + `.ralph/` 프로젝트 구조**: 그대로 유지
5. **tmux 3-pane UI** (`--monitor`): 그대로 유지 (Windows: `winget install arndawg.tmux-windows` 필수)
6. **Live streaming** (`--live`): 그대로 유지

### 알고리즘 무효화된 부분 (의도적)

OpenCode가 지원하지 않는 claude-CLI 전용 기능은 no-op 처리:
- `--allowedTools` (OpenCode는 permission config로 제어) → `: # Patched`로 치환
- `--output-format json` (OpenCode는 `--format json` 사용, build_claude_command에서 처리) → no-op
- `--resume <session_id>` (OpenCode session continuity 미지원) → no-op
- `--append-system-prompt <loop_context>` (OpenCode CLI 미지원) → no-op
- `--dangerously-skip-permissions` (OpenCode는 `--auto`) → frankbria 코드에 원래 없음, 영향 없음

### 사용 예시

```powershell
# 기본 — 자동 루프 (completion 시까지 반복)
bash $HOME\.frankbria-ralph\ralph_loop.sh --prompt .ralph\PROMPT.md

# tmux 3-pane UI 모니터링
bash $HOME\.frankbria-ralph\ralph_loop.sh --monitor

# 1-iteration dry-run (LLM 호출 없이 알고리즘 검증)
$env:DRY_RUN = "true"; bash $HOME\.frankbria-ralph\ralph_loop.sh --max-calls 1
```

### 검증

```powershell
# syntax check
bash -n "$HOME\.frankbria-ralph\ralph_loop.sh"
bash -n "$HOME\.frankbria-ralph\setup.sh"

# claude-CLI 호출 0개 확인
Select-String -Path "$HOME\.frankbria-ralph\ralph_loop.sh" -Pattern '\bclaude\s+-'
# (empty = good)

# anthropic/* 모델 ID 0개 확인
Select-String -Path "$HOME\.frankbria-ralph\ralph_loop.sh" -Pattern 'anthropic/'
# (empty = good)
```

### 알려진 한계

- **OpenCode session continuity 미지원** — frankbria의 `--resume`이 무력화되어 매 iteration이 새 세션. 향후 OpenCode의 `--session` 플래그가 안정되면 재활성화 (`.bak`에서 원본 라인 복원).
- **DRY_RUN smoke test는 exit 1 가능** — frankbria의 DRY_RUN은 `claude` 호출만 echo로 대체, OpenCode는 호출되지 않음. 알고리즘 검증 의미는 있으나 frankbria의 완전한 DRY_RUN semantics와 다름.
- **Sandbox (Docker/E2B)** 미테스트 — `lib/sandbox_docker.sh` + `lib/sandbox_e2b.sh`는 patch 대상이 아님 (기본 host 실행만 가정). 향후 sandbox 필요 시 별도 통합 작업.

상세 통합 결정 + ADR: `docs/2026-09-21-frankbria-minimax-integration.md` (handover).

### opencode-shim + .ralphrc 동기화 (재현성 핵심)

`scripts/install-frankbria.ps1`는 frankbria patch 외에 두 가지를 더 수행한다 — 다른 PC에서 동일 환경 재현을 위함:

1. **opencode-shim 설치 (canonical source -> 사용자 home)**
- canonical: `scripts/opencode-shim.sh` (이 repo, tracked)
- install target: `C:\Users\<user>\Scripts\opencode-shim.sh` (절대경로, PATH 변동 무관)
- idempotent: source mtime이 target보다 오래됐으면 SKIP
2. **사용자 home `~/.ralphrc` 갱신**
- 절대경로 `CLAUDE_CODE_CMD="C:\Users\<user>\Scripts\opencode-shim.sh"` 라인 삽입
- `CLAUDE_MODEL="MiniMax/MiniMax-M3.1-Flash"` 강제 (AGENTS.md §2 정책)
- idempotency: `## MINIMAX-M3 PATCH ## (ralphrc)` 마커 — 재실행 시 SKIP
- 없으면 새로 생성 (UTF-8 BOM), 있으면 idempotent 추가 (백업 후)

다른 PC에서는 `.\scripts\install-frankbria.ps1` 한 줄로 frankbria + shim + `.ralphrc`까지 한꺼번에 설정된다. `scripts/install-all.ps1` wrapper (omO + frankbria 통합)는 향후 사용자 후속 요청으로 작성.

---

## 14. make-no-mistakes 통합 (2026-10-01 결정, 2026-10-03 정직 재작성, **2026-10-04 L1 제거 + L4 bridge 확인**)

**2026-10-04 update** — L1 (mnm-force OpenCode plugin) was removed entirely (`.opencode/plugins/mnm-force/` 7 files + global `~/.config/opencode/plugins/mnm-force.{js,/}`). The "turn-level annotation + tool-level mutation" that L1 used to provide is now the responsibility of **L4 (omO's `claude_code.hooks` bridge)** reading `~/.claude/settings.json` and firing the **original** mnm `pretooluse-protect.sh` and `stop-loop.sh` at OpenCode's `PreToolUse` (-> `tool.execute.before`) and `Stop` (-> `session.idle`) lifecycle moments. The bridge was confirmed firing on this PC on 2026-10-04: TUI log at `~/.local/share/opencode/log/opencode.log` (114MB) contains **78 `pretooluse-protect` traces + 66 `stop-loop` traces + 50 `claudeCodeHooks` traces** (post-removal, +20/+16/+10 from the pre-removal baseline). mnm source at `~/.make-no-mistakes/` is **100% untouched** -- same `hooks.json` (sha256 `9405A06D...`), same `pretooluse-protect.sh` (sha256 `225A4E83...`), same `stop-loop.sh` (sha256 `6FF94C07...`). The structure of section 14 below is the **3-layer enforcement** that results:
- (가) `install-mnm.ps1` 가 사용자 PC 에서 실제로 실행되었는지 (실제 상태: `~/.make-no-mistakes/` 부재 → **한 번도 실행 안 됨**)
- (나) omO `claude_code.hooks=true` → mnm hook bridge 동작 (검증 안 됨. mnm 측 wiring 도 안 됨)
- (다) `~/.claude/settings.json` 의 mnm PreToolUse/Stop entry (실제 상태: `flow-probe-claude-code` 만 등록, mnm 항목 부재)
- (라) `.githooks/pre-commit` 의 git 호출 (실제 상태: 파일은 있으나 `core.hooksPath` 미설정 → git이 호출 안 함)
- (마) `mnm` 의 `mnm_start.sh` 자동 실행 (mnm 자체가 session lock 기반 명시 시작 시스템 → 사용자 매 작업 수동 실행 필요)

### 사용자 정의 force 기준 (2026-10-03 재정렬)

> "hook 등의 시스템적인 내용없이 md 파일로만 강제하는 구조는 강제로 부르지 않습니다." — 2026-10-01

2026-10-03 해석 확정: **사용자 "강제"의 실제 의미 = turn 단위 (모든 LLM 응답 후 자동 gate)**. 5가지 hook option 중:

- (A) 세션 단위 — ❌ 너무 약함 (1 회만 gate)
- (B) turn 단위 — ✅ **사용자 의도 일치**
- (C) tool 단위 — 부분 만족 (Write/Edit/Bash 만)
- (D) 전부 + commit — 가장 강하나 운영 부담 큼

→ **B + C + D = turn 단위 + tool 단위 + commit 단위** 셋 다 강제하는 구조로 가는 것이 Option E (OpenCode-native mnm-force plugin).

### 실제 enforcement 구조 (2026-10-04 정직 -- 3-layer)

| Layer | 메커니즘 | 활성 조건 | 한계 |
|---|---|---|---|
| **L2: mnm source** (`~/.make-no-mistakes/`) | `mnm_start.sh` (lock), `log_verdict.sh` (verdict 기록), `verdict_state.py` (verdict 읽기), `pretooluse-protect.sh` (hard deny), `stop-loop.sh` (verdict gate) 등 18+ script. | `scripts/install-mnm.ps1` 실행 필수. **현재 PC 설치 완료** (2026-10-04 C1 verified: 3 hook scripts + 18 shell scripts + 4 settings.json hook wirings). | 명시적 session 시작 필요 (lock 기반). mnm session 시작 안 한 상태에서는 pretooluse-protect.sh + stop-loop.sh 모두 `.mnm/lock` 부재로 자동 pass-through (의도된 self-gating). |
| **L3: OS git-hook** (`.githooks/pre-commit`) | commit 시점에 `.mnm/verdict.log` hash-chain 검증. `DONE` verdict + integrity OK 일 때만 commit 허용. MNM_OVERRIDE 로 우회 가능 (감사 로그 기록). | `git config core.hooksPath .githooks` 설정 필수. | OS-level 이라 commit 만 검증. turn/tool 단계는 L4 가 담당. |
| **L4: omO `claude_code.hooks` bridge -> mnm hook scripts** | omO 5.1.10 `dist/index.js:136426` (`claudeCodeHooks = isHookEnabled("claude-code-hooks") ? ...`) -> `createClaudeCodeHooksHook` (line 97805). 5 OpenCode lifecycle event (tool.execute.before -> PreToolUse, tool.execute.after -> PostToolUse, chat.message -> UserPromptSubmit, session.idle -> Stop, experimental.session.compacting -> PreCompact) 가 mnm `pretooluse-protect.sh` / `stop-loop.sh` 를 자동 spawn. `~/.claude/settings.json` 의 hook wiring (PreToolUse matcher `Write\|Edit\|MultiEdit\|Read\|Bash` + Stop) 이 canonical config. omO가 stdin 으로 Claude Code 호환 JSON + `hook_source: "opencode-plugin"` discriminator 전달, exit code protocol (0=allow, 2=deny, 1=ask, 124=timeout). | omO 5.1.10 (v4 stable) + `~/.claude/settings.json` 의 mnm PreToolUse/Stop wiring. **2026-10-04 verified**: 78+ pretooluse-protect traces, 66+ stop-loop traces, 50+ claudeCodeHooks traces in 114MB TUI log. | omO 5/12 events wired -- SessionStart/SessionEnd/Notification/PermissionRequest/PostToolUseFailure/SubagentStart/SubagentStop 는 declared but no-op. 우리 mnm 의 hooks.json 은 PreToolUse + Stop 만 정의하므로 100% 호환. |

### 강제 메커니즘 분담 (2026-10-04 정직)

| Force 메커니즘 | omO (advisory) | mnm source (L2) | omO bridge (L4) | OS git-hook (L3) |
|---|---|---|---|---|
| Turn-level text annotation | ❌ | ❌ | ✅ `chat.message` hook (UserPromptSubmit) 으로 mnm source 의 의도한 prompt-side gate 가 발동 (mnm source 가 정의하지 않으면 silent pass) | ❌ |
| Tool-level args mutation (Write/Edit/Bash) | ❌ | ❌ (pretooluse-protect.sh 는 L4 경유) | ✅ `tool.execute.before` hook (PreToolUse) 이 mnm `pretooluse-protect.sh` 자동 spawn, exit 2 = block | ❌ |
| Tool-level hard deny (Write/Edit/Bash) | ❌ | ✅ pretooluse-protect.sh 가 exit 2 + stderr message 로 hard-deny 가능 | (omO bridge 가 exit 2 를 그대로 통과시킴) | ❌ |
| Commit-time verdict gate | ❌ | ❌ | ❌ | ✅ `.githooks/pre-commit` |
| Cryptographic trust (ed25519 manifest) | ❌ | ✅ | ❌ | ✅ (verdict.log hash chain 검증) |
| Plan review / multi-agent deliberation | ✅ Momus/Oracle/Prometheus | ❌ | ❌ | ❌ |
| Cross-agent critique | ✅ 11 agents | ❌ | ❌ | ❌ |

→ **사용자 정의 force (turn 단위) = L4 (omO bridge) 가 primary**. L4 reads `~/.claude/settings.json` and fires the **original** mnm `pretooluse-protect.sh` / `stop-loop.sh` at the right lifecycle moment. mnm source is the source of truth; omO is the bridge; git-hook (L3) is the OS-level backstop. omO's own hooks (Momus etc.) remain advisory — L4 fires the mnm enforcement, not omO's.

### 운영 정책 (2026-10-04 정직)

1. **설치 순서** (다른 PC 재현 시):
   ```powershell
   .\scripts\install-omo.ps1          # omO + opencode.jsonc 복사
   .\scripts\install-frankbria.ps1    # frankbria + opencode-shim + .ralphrc
   .\scripts\install-mnm.ps1          # mnm source + 5 skills junction + settings.json merge + .githooks + core.hooksPath
   # L4 (omO bridge) 는 omO install + install-mnm.ps1 의 settings.json merge 만으로 자동 활성. 추가 install 불필요.
   ```
2. **OpenCode 재시작 필수** — config + bridge wiring 은 startup 시 1 회 load.
3. **bridge 실행 기록** — omO bridge 가 mnm hook 을 spawn 할 때마다 mnm source 의 `pretooluse-protect.sh` / `stop-loop.sh` 가 `~/.mnm/verdict.log` 에 verdict 기록. mnm source 의 self-gating (`.mnm/lock` 부재 시 silent pass) 으로 mnm session 시작 안 한 일반 작업은 의도된 pass-through.
4. **diagnose** — `scripts/diagnose-opencode-env.ps1` 가 mnm wiring + core.hooksPath 5개 check.
5. **Override (escape hatch)**: `MNM_OVERRIDE=reason git commit ...` 시 commit 강제 통과 (감사 로그 기록됨). **bridge 단계는 override 없음** (사용자 의도와 일치).

### Anti-patterns (2026-10-04 업데이트)

1. **omO 만 단독 사용 금지** — omO 의 advisory hook 만으로는 사용자 정의 force 기준 미충족. omO 의 `claude_code.hooks` bridge + `~/.claude/settings.json` 의 mnm hook wiring 이 L4 의 양쪽 다 필요.
2. **npm 패키지명 `@momomuchu/make-no-mistakes` 사용 금지** — 404. 직접 GitHub source clone 후 install.sh 사용.
3. **install-mnm.ps1 직접 settings.json 덮어쓰기 금지** — 기존 telemetry hooks 망가질 위험. `ConvertFrom-Json` merge 만 사용.
4. **Windows 에서 CRLF 그대로 install.sh 실행 금지** — bash parsing 실패. install-mnm.ps1 이 CRLF → LF 자동 변환.

### 통합 상태 (2026-10-04 정직)

- mnm source: `~/.make-no-mistakes/` (**설치 완료**, 2026-10-04 verified, sha256 unchanged from upstream v0.13.0)
- mnm 5 skills: `~/.claude/skills/{make-no-mistakes,mnm-planner,mnm-test-author,mnm-verify,mnm-integrator}/` junction (install-mnm.ps1)
- mnm settings.json wiring: `~/.claude/settings.json` (2922B) -- hooks.PreToolUse + hooks.Stop 의 absolute path wiring
- mnm 3 hook scripts at `~/.make-no-mistakes/skills/make-no-mistakes/hooks/`: `hooks.json` (421B), `pretooluse-protect.sh` (2770B), `stop-loop.sh` (1113B)
- mnm 18 scripts at `~/.make-no-mistakes/skills/make-no-mistakes/scripts/`: mnm_start.sh, log_verdict.sh, verdict_state.py 등
- omO 5.1.10 (npm dist-tags.latest = 5.1.10, 2026-10-03 결정) 가 L4 bridge 역할. `~/.config/opencode/node_modules/oh-my-openagent/dist/index.js` (6MB), `createClaudeCodeHooksHook` at line 97805
- omO bridge activation: TUI log 2026-10-04 has 78 `pretooluse-protect` + 66 `stop-loop` + 50 `claudeCodeHooks` traces (114MB log)
- **L1 (mnm-force OpenCode plugin) 제거 2026-10-04**: `.opencode/plugins/mnm-force/` (7 files) + `~/.config/opencode/plugins/mnm-force.{js,/}` 모두 제거. 4 sibling Behavior Constraints plugins (outlines-tools, instructor-tools, guardrails-validator, sycophancy-defense) 는 AGENTS.md §9 정책으로 유지
- OS backstop: 이 repo 의 `.githooks/pre-commit` (mnm verdict.log hash-chain 검증) -- `git config core.hooksPath .githooks` 설정 필수
- E2E 검증: `.opencode/research/omo-claude-hook-bridge/SYNTHESIS.md` (21.8KB, 480 lines, 2026-10-04)
- 이전 L1 self-test (15/15 PASS) + e2e-isolation (11/11 PASS) 는 L1 제거로 더 이상 relevant 하지 않음. 2026-10-04 시점의 L4 검증 = TUI log trace 78/66/50
