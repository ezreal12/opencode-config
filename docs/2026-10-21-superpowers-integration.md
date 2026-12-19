# obra/superpowers 통합 (2026-10-21)

[obra/superpowers](https://github.com/obra/superpowers) (MIT, v7.0.0) 를 우리 OpenCode 환경에 plugin 으로 등록한 결정 기록이다.

AGENTS.md §18 이 참조하는 상세 문서다. 스킬 등록 방식, 설치 절차, 도구 매핑 오버라이드, 충돌 규칙, 알려진 한계를 모두 담는다.

---

## 1. 무엇을 추가했나

- **15개 스킬** — TDD (`test-driven-development`), 디버깅 (`systematic-debugging`, `verification-before-completion`, `diagnosing-superpowers`), 계획 (`brainstorming`, `writing-plans`, `executing-plans`), subagent 실행 (`subagent-driven-development`, `dispatching-parallel-agents`), 리뷰 (`requesting-code-review`, `receiving-code-review`), 격리 (`using-git-worktrees`), 마무리 (`finishing-a-development-branch`), 메타 (`writing-skills`, `using-superpowers`).
- **부트스트랩** — `using-superpowers` 스킬 내용 + 도구 매핑이 세션 첫 메시지에 자동 주입된다. 응답 전에 스킬을 확인하는 순서가 강제된다.

## 2. 정책

| 항목 | 값 | 근거 |
|---|---|---|
| 버전 핀 | `superpowers@git+https://github.com/obra/superpowers.git#v7.0.0` | AGENTS.md §2 의 "버전 핀 필수" 와 동일. `@latest` 금지 |
| 등록 위치 | `opencode.jsonc` 의 `plugin` 배열 (V1) | 절대경로가 없어 PC마다 동일하게 동작. `sync-global-config.ps1` 이 전역으로 복사 |
| 설치 | `scripts/install-superpowers.ps1` (Windows) / `scripts/install-superpowers.sh` (Linux/macOS) | 멱등. 기존 installer 패턴과 동일 |
| Telemetry | `SUPERPOWERS_DISABLE_TELEMETRY=1` (User scope) | omO PostHog 차단과 같은 정책 |
| 모델 | `MiniMax/MiniMax-M3.1-Flash` | superpowers 는 provider 를 지정하지 않는다. `anthropic/*` 추가 금지 (AGENTS.md §2) |
| 도구 매핑 | `.opencode/instructions/superpowers-tool-mapping.md` | plugin 주입 매핑을 우리 환경 기준으로 덮어씀 |

## 3. 등록 방식

`opencode.jsonc` 의 `plugin` 배열에 git spec 으로 등록한다.

```jsonc
"plugin": [
  "oh-my-openagent@5.1.10",
  "superpowers@git+https://github.com/obra/superpowers.git#v7.0.0"
]
```

- **V1 vs V2** — OpenCode V1 (1.x) 은 `plugin` 키, V2 (2.0.4+) 는 `plugins` 키를 쓴다. installer 가 버전으로 판별한다.
- **이식성** — 절대경로가 없으므로 PC마다 같은 항목이 그대로 동작한다.
- **전역 반영** — `scripts/sync-global-config.ps1` 이 프로젝트 config 를 전역으로 복사하므로 등록은 한 곳에서만 하면 된다.

## 4. 설치 절차 (다른 PC 재현)

```powershell
# 1. 전역 config 에 plugin 항목 반영
.\scripts\sync-global-config.ps1

# 2. package 설치 + telemetry 차단 + 검증
.\scripts\install-superpowers.ps1
```

```bash
# Linux/macOS
./scripts/install-superpowers.sh
```

**스크립트가 하는 일**:

1. **prereq 검증** — Git / Node / npm / OpenCode
2. **V1/V2 판별** — OpenCode 버전으로 config key 결정
3. **package 설치** — `npm install superpowers@git+... --prefix ~/.config/opencode`
4. **telemetry 차단** — `SUPERPOWERS_DISABLE_TELEMETRY=1` 을 User scope 환경변수로 영구 설정
5. **검증** — `opencode debug skill` 로 superpowers 스킬 15개 등록 확인

### 왜 npm 으로 먼저 설치하는가

upstream 은 Windows 에서 OpenCode 내부의 bun 이 `git+https` cache path 를 못 잡는 문제를 documented 하고, 그 우회로 system npm 설치 + 절대경로 지정 을 안내한다. 우리는 이식성을 유지하려고 config 에는 git spec 을 남기고, 디스크 사본만 npm 으로 준비한다. 두 방식의 차이는 1번 항목의 "Windows 문제 회피" 다.

## 5. 도구 매핑 오버라이드 (필수)

superpowers plugin 이 주입하는 V1 매핑은 파일 수정을 `apply_patch` 로 지시한다. 우리 환경에는 `apply_patch` 도구가 없다 (omO `hashline_edit` 조합). `.opencode/instructions/superpowers-tool-mapping.md` 가 이 매핑을 덮어쓴다.

| superpowers 가 말하는 행동 | 우리 환경 도구 |
|---|---|
| Create a file | `write` |
| Edit a file | `edit` (LINE#ID 앵커) |
| Delete a file | `bash` (`Remove-Item` / `rm`) |
| Run shell commands | `bash` (timeout 규칙은 `.opencode/instructions/bash-mandatory-timeout.md` 따름) |

skill 이름에도 접두어가 없다. `superpowers:brainstorming` 이 아니라 `brainstorming` 이다.

## 6. 우리 repo 스킬과의 충돌 규칙

| superpowers | 우리 repo | 선택 기준 |
|---|---|---|
| `brainstorming` | `spec-writer` | 대화로 결정 → `brainstorming`. 문서 산출물 → `spec-writer` |
| `writing-plans` | `compound-engineering-loop` (`/ce-plan`) | 단일 작업 계획 → `writing-plans`. 6단계 파이프라인 → `/ce-plan` |
| `verification-before-completion` | `@verifier` (subagent) / `t5-verifier` (skill) | 완료 주장 검증 → superpowers. 변경 후 3단계 검증 → `@verifier`. T5 DoD gate → `t5-verifier` |

## 7. 검증

```powershell
# 1. package 설치 확인
Test-Path "$env:USERPROFILE\.config\opencode\node_modules\superpowers\package.json"
# expected: True

# 2. telemetry 차단 확인
[Environment]::GetEnvironmentVariable("SUPERPOWERS_DISABLE_TELEMETRY", "User")
# expected: 1

# 3. 스킬 15개 등록 확인 (installer 와 동일한 location 기반 카운트)
$raw = opencode debug skill 2>$null | Out-String
([regex]::Matches($raw, '"location"\s*:\s*"[^"]*superpowers[^"]*"')).Count
opencode debug skill | Select-String -Pattern "superpowers" | Measure-Object | Select-Object -ExpandProperty Count
# expected: 15

# 4. plugin 로드 확인 (로그)
opencode run --print-logs "hello" 2>&1 | Select-String -Pattern "superpowers"

# 5. 부트스트랩 동작 확인
opencode run --auto "Tell me about your superpowers"
```

2026-10-21 실측: 1–5 항목 모두 통과. 스킬 15개가 `~/.config/opencode/node_modules/superpowers/skills/` 에서 감지되었고, 부트스트랩이 세션 첫 메시지에 주입되었다.

## 8. 알려진 한계

- **Windows 콘솔 한글 깨짐** — `install-superpowers.ps1` 출력의 한글이 CP949 콘솔에서 깨진다. `chcp 65001` 로 해결 (repo 공통 문제 — README "Windows-specific notes" 참조).
- **Plugin 은 startup 시 1회 로드** — config 변경 후 OpenCode TUI 재시작 필요.
- **Git spec 캐시** — OpenCode/Bun 이 git 의존성을 lock/cache 할 수 있어 갱신이 안 보일 때 `install-superpowers.ps1` 재실행.
- **부트스트랩이 모든 세션에 적용** — `using-superpowers` 는 질문에도 스킬 확인을 요구한다. AGENTS.md §3 의 "매칭이 애매하면 발동하지 말고 확인" 규칙을 우선한다.
- **MiniMax 미검증** — superpowers 스킬은 안정적인 지시 따르기를 가정한다. `MiniMax-M3.1-Flash` 에서 `verification-before-completion` 가 실제로 검증 명령을 실행하는지 확인이 필요하다.

## 9. 글로벌 룰로의 반영

superpowers 는 plugin 이 스킬을 등록만 한다. "스킬을 *****************************************************************용하라*" 는 명령은 룰 파일에 들어가야 한다.

### 두 벌의 AGENTS.md

| 경로 | 역할 | 갱신 방식 |
|---|---|---|
| 저장소 루트 `AGENTS.md` | source-of-truth (CLAUDE.md 와 같은 역할) | 직접 편집 |
| `~/.config/opencode/AGENTS.md` | 글로벌 룰 — 모든 프로젝트에 주입 | `scripts/sync-global-config.ps1` 이 자동 동기화 |

`opencode.jsonc` 의 `instructions` 배열이 `"AGENTS.md"` 를 상대경로로 참조한다. 상대경로는 config 이 있는 디렉토리 기준이므로, 글로벌 config 를 쓰는 프로젝트에서는 `~/.config/opencode/AGENTS.md` 가 읽힌다. 그래서 이 사본이 없으면 프로젝트 바깥에서는 룰이 조용히 사라진다 (silent failure).

2026-10-21 이전에는 이 동기화 메커니즘이 없었다. 글로벌 사본은 2026-09-27 시점의 구버전(498줄) 그대로 남아 있었고, superpowers 관련 내용도 없었다. `sync-global-config.ps1` 이 이제 `AGENTS.md` 와 `.opencode/instructions/*.md` 를 함께 동기화한다.

### 추가된 룰 (AGENTS.md §3 "superpowers 우선 사용 규칙")

작업 시작 전에 superpowers 스킬을 먼저 확인하고, 해당하면 반드시 불러서 그 절차대로 진행한다. 상황별 매핑표 (TDD · systematic debugging · brainstorming · writing-plans · subagent 실행 · 리뷰 · worktree · 마무리 · verification) 와 5개 Hard rule (접두어 없음 · 도구 매핑 · verification 스킵 금지 · 환경 불일치 시 우리 스킬 사용 · 충돌 시 선택 기준) 을 담는다.

### 다른 PC 재현에 필요한 순서

```powershell
.\scripts\sync-global-config.ps1    # opencode.jsonc + AGENTS.md + instruction 파일을 글로벌로
.\scripts\install-superpowers.ps1    # plugin package 설치 + telemetry 차단
```

순서를 바꾸면 글로벌 `AGENTS.md` 에 superpowers 규칙이 반영되지 않은 채 plugin 만 설치된다.
