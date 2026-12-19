# 05. Bash / Terminal · PowerShell 함정

> AGENTS.md §15 에서 분리했고, 문서 목록에 명시되지 않은 §10 (Bash / Terminal Hang Prevention) 도 함께 옮겼다 (2026-11-07). 섹션 번호를 유지했다.

## 10. Bash / Terminal Hang Prevention (2026-09-20 추가)

OpenCode의 bash tool은 **PTY 없이 subprocess로 spawn**되어 stdin이 닫혀있거나 IPC socket에 연결됨. `vim`, `less`, `top`, `ssh`(비밀번호), `mysql` REPL, `python` REPL, `fzf`, `sudo` password prompt 등 stdin 대기 명령이 **무한 hang** 유발. 이건 OpenCode만의 문제가 아니라 Claude Code / Gemini CLI / Cursor / Aider 등 **모든 AI agent의 공통 root cause**.

**자동 활성화되는 보호 장치** (다른 PC 재설치 시 자동 적용):

| 보호 | 위치 | 효과 |
|---|---|---|
| **`tmux: { enabled: true }`** | `.omo/omo.jsonc` | omO `interactive_bash` tool 등록. tmux pane polling으로 stdout 변화 없는 hang도 검출. |
| **`team_mode.tmux_visualization: true`** | `.omo/omo.jsonc` | (이중 안전망) tmux 활성화. interactive_bash 등록 보장. |
| **`background_task.staleTimeoutMs: 2700000`** | `.omo/omo.jsonc` | 활동 없는 background task 45분 후 interrupt. |
| **`.opencode/instructions/bash-hygiene.md`** | `opencode.jsonc` instructions | 매 prompt 자동 inject되는 hang 회피 룰. 모델이 자체적으로 `< /dev/null`, 비-대화형 flag, `interactive_bash` 사용 지시 받음. (2026-11-07 구 `bash-hang-prevention.md` + `bash-mandatory-timeout.md` 를 병합) |
| **`.opencode/skills/gradle-build/SKILL.md`** | skill (온디맨드) | Gradle 빌드가 끝난 뒤 살아남는 데몬이 stdout 파이프 핸들을 잡아 도구 호출이 EOF를 못 받는 문제 회피. 2026-10-25 실측 기반. 2026-11-07 부터 instructions 가 아니라 skill 로 로드된다. |
| **`OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS`** | OS 환경변수 | bash tool 기본 timeout을 2시간(7200000)으로 설정. 모델이 명시한 timeout은 override. `scripts/install-omo.ps1`이 신규 PC 설치 시 영구 설정. |

**모델 행동 규칙** (`.opencode/instructions/bash-hygiene.md`에서 매 prompt 강제):

1. **모든 bash 호출에 `< /dev/null` 추가** (대화형 명령이 stdin 읽는 것 차단)
2. **대화형 명령 호출 금지** (`vim`, `less`, `top`, `ssh` 비밀번호 등) — 사용자 터미널에서 실행하도록 안내
3. **비-대화형 flag 강제** (`apt -y`, `CI=1 npm install`, `GIT_TERMINAL_PROMPT=0`, `ssh -o BatchMode=yes`)
4. **background daemon은 모든 stdio 명시적 redirect** (`< /dev/null &> log.log &`)
5. **30분 이상 작업은 명시적 `timeout` 파라미터** (`bash({command, timeout: 3600000})`)
6. **hang 의심 시 `interactive_bash` tool 사용** (omO 제공, tmux 기반)
7. **Gradle 빌드는 PowerShell 파이프로 돌리지 않는다** — 데몬이 stdout 파이프 핸들을 상속받아 빌드 종료 후에도 도구 호출이 멈춘다. `Start-Process` + `-RedirectStandardOutput`/`-RedirectStandardError` 로 파일에 쓰고 `Wait-Process -Timeout` 으로 대기한다 (`.opencode/skills/gradle-build/SKILL.md`)

**상세 백업**: `.opencode/research/hang-issue/SYNTHESIS.md` (5 workstream 통합 보고서). 132+ URL 검증.

## 15. PowerShell BOM 보존 + bunx ANSI 회피 (2026-10-03 추가)

**문제 1 (BOM 손실)**: `.ps1` 스크립트 BOM 손실 → PowerShell 5.1 은 BOM 없는 UTF-8 + 한글 → `ParseException: Missing closing ')'` 즉시 실패. **영구 해결 (2026-10-03)**: `.gitattributes` line 9 `*.ps1 -text` → `*.ps1 -text working-tree-encoding=UTF-8` (BOM 보존), `deploy-t5-hooks.ps1` 에 BOM 추가.

**문제 2 (bunx ANSI)**: `bunx oh-my-openagent doctor` 가 ANSI escape code 를 stderr 로 내보내 `NativeCommandError: (Resolving dependencies:String)` → installer hang (3분 이상). **영구 해결 (2026-10-03)**: disk install 는 `npm install -g oh-my-openagent@5.1.10`, doctor 는 `Start-Process -FilePath bunx.cmd -ArgumentList oh-my-openagent doctor -RedirectStandardOutput/-Error`, 환경변수 `$env:FORCE_NO_COLOR = "1"; $env:NO_COLOR = "1"; $env:CI = "1"`.

| 증상 | 진단 | fix |
|---|---|---|
| `install-omo.ps1` 즉시 `Missing closing ')' in expression` | BOM 손실 | 위 §15 의 BOM 보존 + `npm install -g oh-my-openagent@5.1.10` 으로 disk install 후 `bunx.cmd install` 우회 |
| `install-omo.ps1` 3분+ hang, `NativeCommandError: Resolving dependencies` | bunx ANSI | `Start-Process -Wait -RedirectStandardOutput/-Error` 로 subprocess 분리 (이미 fix) |
| `oh-my-openagent doctor` 출력은 OK 인데 PowerShell 이 에러 던짐 | exit 0 + RemoteException 출력 | 위와 동일 (이미 fix) |

**재발 방지 체크리스트:**
- [ ] 새 `.ps1` 추가 시 BOM 포함 UTF-8 로 저장: `[System.IO.File]::WriteAllText($path, $content, [System.Text.UTF8Encoding]::new($true))`
- [ ] `bunx` 호출 시 `Start-Process ... -RedirectStandardOutput` / `cmd /c ... > log 2>&1` 둘 중 하나 사용
- [ ] `bunx @latest` 회피 → 명시 핀 (5.1.10) + npm dist-tag 이동 주기적 점검 (`npm view oh-my-openagent dist-tags`)

> 추가 이력: `docs/2026-10-21-powershell-and-pm-skills.md`
