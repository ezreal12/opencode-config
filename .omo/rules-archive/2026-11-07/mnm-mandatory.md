# MnM (make-no-mistakes) — Mandatory 3-Layer Enforcement Rule

> AGENTS.md §14 정책 강제. 모든 hook (turn-level / tool-level / commit-level) 발동 시 본 룰 적용.

## Triggers

- **pre-commit** (`.githooks/pre-commit` 발동 시)
- **`tool.execute.before`** (OpenCode lifecycle hook)
- **`session.idle`** (= `Stop` event, mnm `stop-loop.sh`)

## 3-Layer Enforcement (AGENTS.md §14 2026-10-04 정직)

| Layer | 메커니즘 | 활성 조건 | Hard deny? |
|---|---|---|---|
| **L2: mnm source** (`~/.make-no-mistakes/`) | `pretooluse-protect.sh`, `stop-loop.sh`, `verdict_state.py` | `install-mnm.ps1` 실행 완료 (현재 OK) | ✅ exit 2 |
| **L3: OS git-hook** (`.githooks/pre-commit`) | `verdict.log` hash-chain 검증, `MNM_OVERRIDE` escape hatch | `git config core.hooksPath .githooks` (현재 OK) | ✅ commit 거부 |
| **L4: omO `claude_code.hooks` bridge** | `~/.claude/settings.json` 의 mnm PreToolUse/Stop wiring → mnm hook scripts 자동 spawn | omO 5.1.10 + settings.json merge (현재 OK) | ✅ exit 2 propagate |

## Hard Rules

1. **모든 LLM 응답 후 자동 gate** — turn-level annotation. L4 bridge 가 `chat.message` → `UserPromptSubmit` 로 mnm source hook 발동.
2. **tool 실행 전 자동 검사** — `tool.execute.before` (PreToolUse) 에서 mnm `pretooluse-protect.sh` 자동 spawn. matcher: `Write|Edit|MultiEdit|Read|Bash`. exit code 2 = hard-deny, 0 = allow, 1 = ask, 124 = timeout.
3. **session idle 시 verdict gate** — `Stop` event 에서 mnm `stop-loop.sh` 자동 spawn. verdict `DONE` 아니면 session 유지.
4. **commit 시 verdict 정합성 검증** — `.githooks/pre-commit` 가 `verdict.log` hash-chain 검증. 무결성 OK + verdict DONE 일 때만 commit 허용.
5. **escape hatch** — `MNM_OVERRIDE=reason git commit ...` 시 commit 강제 통과 (감사 로그 기록됨). **bridge 단계 (L4) 는 override 없음** — 사용자 의도와 일치.

## Model Behavior (강제)

- **L2 source 의 self-gating 존중**: mnm session lock (`.mnm/lock`) 부재 시 mnm hook 들은 silent pass-through. 의도된 동작. **Lock 미시작 상태에서 hook 출력이 없다고 "통합 실패"로 진단하지 말 것.**
- **bridge (L4) 가 mnm hook 을 spawn 했는지 확인**: `~/.local/share/opencode/log/opencode.log` 에서 `pretooluse-protect` / `stop-loop` / `claudeCodeHooks` trace 카운트로 검증.
- **tool-level exit 2 는 즉시 honor**: stderr message 그대로 사용자에게 전달, retry 금지.

## Anti-patterns (금지)

1. omO advisory hook 만으로 "강제됨" 단정 금지 — L4 bridge + `~/.claude/settings.json` 의 mnm wiring 양쪽 다 필요.
2. mnm hook 출력 부재 = "통합 실패"로 오진 금지 — self-gating (lock 부재) 인지 실제 wiring 미스인지 구분.
3. `MNM_OVERRIDE` 를 bridge 단계에 적용 시도 금지 — escape hatch 는 commit 단계만.
4. `~/.claude/settings.json` 의 mnm wiring 수동 편집 시 기존 telemetry hooks 보존 필수 (`ConvertFrom-Json` merge 만 사용).

## 설치/재현 절차 (다른 PC)

```powershell
.\scripts\install-omo.ps1          # omO + opencode.jsonc
.\scripts\install-mnm.ps1          # mnm source + 5 skills junction + settings.json merge + .githooks
# L4 (omO bridge) 는 omO install + install-mnm.ps1 만으로 자동 활성. 추가 install 불필요.
```

## 검증

```powershell
# 1. mnm source hooks
Test-Path "$env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\pretooluse-protect.sh"
Test-Path "$env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\stop-loop.sh"
Test-Path "$env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\hooks.json"

# 2. 5 mnm skills
(Get-ChildItem "$env:USERPROFILE\.agents\skills" -Directory | Where-Object { $_.Name -like "*mnm*" -or $_.Name -eq "make-no-mistakes" }).Count
# expected: 5

# 3. settings.json hooks
Select-String -Path "$env:USERPROFILE\.claude\settings.json" -Pattern "pretooluse-protect|stop-loop"
# expected: 2 matches

# 4. core.hooksPath
git -C <repo> config core.hooksPath
# expected: .githooks

# 5. L4 bridge trace
Select-String -Path "$env:USERPROFILE\.local\share\opencode\log\opencode.log" -Pattern "pretooluse-protect|stop-loop|claudeCodeHooks" | Measure-Object
# expected: > 0 (실행 이력 있을 시)
```

## 참고

- AGENTS.md §14 (2026-10-04 정직 재작성)
- `.opencode/research/omo-claude-hook-bridge/SYNTHESIS.md` (E2E 검증, 21.8KB)
- mnm source 는 `~/.make-no-mistakes/` 에 canonical 그대로 보존 (sha256 unchanged)
