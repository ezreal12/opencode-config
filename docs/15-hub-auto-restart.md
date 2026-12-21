# 15. 허브 자동 재시작 (TUI 기반)

- 작성일: 2026-12-21 (KST)
- 상태: **구현 및 자동 검증 완료(2026-12-21)**. 포크에 구현을 반영했고 단위·TUI·typecheck·격리된 실제 허브 E2E를 통과했다. 수동 Windows TUI M01~M04와 실제 4310 허브의 cold start 실측은 아직 실행하지 않았다. 상세 상태는 `.opencode/state/hub-autorestart-2026-12-21/verification-matrix.md` 를 본다.
- 기준 설계: `docs/2026-12-21-tui-host-autorestart-design.md`
- 대상 소스: fork `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort`, HEAD `99624dc3a6` (`1.19.4+minimax.5`). 구현은 feature commit `1b534eb664`, 릴리스 기록은 `99624dc3a6`이며, PC 글로벌 바이너리는 `1.19.4+minimax.5`로 빌드·설치했다.
- 관련 사건: `docs/2026-12-21-econnrefused-rootcause.md`

## 요약

허브 모드 TUI가 로컬 허브(`opencode serve`)의 소실을 감지하면 `/global/health` 로 실제 상태를 확인한 뒤, 같은 포트에 허브를 다시 띄운다. TUI는 새 허브에 재연결하고 기존 `resyncAfterReconnect` 로 세션 목록과 메시지를 다시 불러온다. 재시작 경로는 **어떤 프로세스도 kill 하지 않는다**.

기본 정책은 `OPENCODE_HUB_RECOVERY=auto` 다. 자동 재시작은 **허브 모드 TUI가 연결된 로컬 허브**(`hub.json` 또는 `OPENCODE_HUB=<port>`)에만 적용한다. TUI가 실행 중이 아니면 재시작하지 않는다. 외부 watchdog, 예약 작업, 서비스는 1차 범위 밖이다.

## 1. 동작

### 1.1 감지와 판단

1. TUI의 SSE 연결이 `ECONNREFUSED`, `ECONNRESET`, 스트림 종료, 30초 무이벤트(stall) 중 하나로 끊기면 guardian에 down 신호를 보낸다.
2. SSE 오류는 **트리거**일 뿐이다. guardian은 1.5초(+0~500ms jitter) 디바운스 뒤 `/global/health` 를 조사한다. 일시적인 hiccup만으로 재시작하지 않는다.
3. 첫 조사가 `down` 이면 500ms 뒤 한 번 더 확인한다. 두 번 모두 `down` 일 때만 재시작 후보가 된다.
4. `up` 이면 새 프로세스를 만들지 않고 TUI의 SSE 백오프를 깨워(`wake`) 즉시 재연결시킨다.
5. `unauthorized`, `foreign`, `unhealthy`, `hung` 은 재시작하지 않는다. 상태를 표시하고 멈춘다. 어떤 경우에도 kill 하지 않는다.

### 1.2 재시작 순서

1. hub port에 대한 cross-process lock(`hub-start:<port>`)을 잡는다.
2. lock 안에서 health 를 다시 조사한다. 이미 `up` 이면 spawn 하지 않고 lock을 푼다.
3. 공유 breaker 파일(`hub-<port>-recovery.json`)을 읽고, 최근 10분 안에 시도가 3회 이상이면 `paused` 로 전환한다.
4. 시도 시각을 기록한 뒤, 기존 `hub.ts` spawn 경로로 같은 binary·환경·포트를 사용해 `opencode serve --hostname 127.0.0.1 --port <port>` 를 detached 로 띄운다.
5. 500ms 간격으로 `/global/health` 를 조사하며 최대 45초 기다린다. (초기 TUI 연결의 90초 예산은 바꾸지 않는다.)
6. `up` 이 되면 레지스트리 파일에 새 `pid`, `instanceId`, `startedAt`, `version` 을 기록하고 TUI를 깨워 재연결시킨다.
7. 15초 안에 TUI가 재연결 신호를 보내지 않아도 health 가 `up` 이면 `wake` 를 다시 보낸다. 이때 추가 spawn 은 하지 않는다.

### 1.3 재시도 제한

- **공유 breaker**: 모든 TUI가 같은 recovery 파일을 사용한다. 10분에 최대 3회 spawn 이다.
- 실패 시 backoff 는 2초에서 시작해 최대 30초까지 늘어난다(±20% jitter).
- 5분 동안 안정적으로 `up` 이면 이전 시도 이력을 무시한다.
- breaker 가 열리면 `paused` 상태로 UI에 표시하고, command palette의 `server.restart`("Restart hub server") 로 수동 재시도할 수 있다.
- `paused` 상태에서도 TUI의 SSE 루프는 기존 백오프(최대 30초)로 계속 재연결을 시도한다.

### 1.4 재시작 후 유지되는 것과 사라지는 것

| 항목 | 유지 여부 | 설명 |
|---|---|---|
| TUI 프로세스, 라우트, 선택한 세션, 입력 draft, 테마 | 유지 | TUI 자체를 종료·재시작하지 않는다 |
| 세션 목록, 메시지, part, 제목, todo | 유지 (DB 기준) | 새 허브가 같은 `opencode.db*` 를 열고 TUI가 resync 한다 |
| 진행 중이던 LLM turn·도구 실행 | 사라짐 | 자동 재개하지 않는다. “중단됨”으로 표시한다 |
| pending permission·question | 사라짐 | `instanceId` 가 바뀐 경우에만 TUI의 오래된 상태를 정리한다 |
| subagent·verifier 실행, background job | 사라짐 | 자동 재개하지 않는다 |
| 허브가 띄운 PTY shell, LSP, MCP 하위 프로세스 | 유지 안 됨 | 새 허브가 필요할 때 새로 만든다. orphan 정리는 범위 밖 |
| 서버 플러그인 | 새 허브에서 다시 로드 | 새 프로세스가 설정을 다시 읽는다 |
| `OPENCODE_SERVER_PASSWORD` 인증 | 유지 | 새 허브가 TUI 환경을 상속한다 |

같은 `instanceId` 로 재연결한 경우(프로세스는 살아 있고 연결만 끊김)에는 permission·question·session status 를 지우지 않는다. `instanceId` 가 다를 때만 임시 상태를 정리하고 중단된 busy 세션 수를 토스트로 알린다.

## 2. 환경 변수와 정책

| 변수 | 기본값 | 의미 |
|---|---|---|
| `OPENCODE_HUB_RECOVERY` | `auto` | `auto`: TUI가 연결된 로컬 허브가 없으면 자동 재시작. `notify`: 감지·로깅·UI 표시만 하고 spawn 하지 않음. `off`: guardian 비활성, 기존 SSE 재연결만 수행 |
| `OPENCODE_HUB_RECOVERY_MAX_ATTEMPTS` | `3` | 공유 breaker의 window 당 최대 spawn 시도 횟수 |
| `OPENCODE_HUB_RECOVERY_WINDOW_MS` | `600000` | breaker window(10분) |
| `OPENCODE_HUB_RECOVERY_HEALTH_TIMEOUT_MS` | `45000` | 재시작 후 health 대기 상한(45초) |
| `OPENCODE_HUB_RECOVERY_DEBOUNCE_MS` | `1500` | down 신호 뒤 첫 조사까지의 디바운스 |

정책 메모:

- 값은 TUI/guardian 시작 시 한 번 읽는다. 바꾼 뒤에는 TUI를 다시 시작해야 적용된다.
- 알 수 없는 mode 값은 안전하게 `notify` 로 처리한다. 숫자 등 잘못된 값은 경고 로그를 남기고 기본값을 사용한다.
- `OPENCODE_HUB_RECOVERY=off` 와 `notify` 는 TUI 시작 시 `connectHub()` 의 **초기 기동을 막지 않는다**. 이 변수는 TUI가 실행된 뒤의 사후 복구만 제어한다. 시작 시 자동 기동까지 끄려면 `OPENCODE_HUB=off` 를 쓴다.
- `OPENCODE_HUB=<port>` 만 있고 `hub.json` 이 없는 환경도 TUI가 실행 중이고 연결된 로컬 허브라면 `auto` 기본값으로 재시작 대상이다. 원치 않으면 `OPENCODE_HUB_RECOVERY=notify` 로 opt-out 한다.
- `hub.json` 스키마는 바꾸지 않는다. 기존 `{"port": 4310}` 형식을 그대로 쓴다.
- `OPENCODE_SERVER_PASSWORD` 는 허브 모드에 필수다. guardian은 인증 헤더가 없으면 spawn 하지 않는다.

## 3. 상태 파일

상태 디렉터리는 `~/.local/state/opencode/` (`Global.Path.state`)다. Windows에서는 보통 `C:\Users\<user>\.local\state\opencode\` 다.

| 파일 | 역할 | 주요 내용 |
|---|---|---|
| `hub-<port>.json` | 허브 레지스트리 | `schema`, `port`, `url`, `pid`, `instanceId`, `version`, `startedAt`, `observedAt`, `manager` |
| `hub-<port>-recovery.json` | 공유 breaker와 마지막 오류 | `schema`, `port`, `attempts[]`, `lastAttemptAt`, `lastError`, `pausedUntil`, `stableAt`, `updatedAt`, `writer` |
| `hub-<port>-status.json` | 선택 상태 파일(설계에만 정의) | `phase`, `attemptsInWindow`, `pausedUntil`, `lastError`, `updatedAt`, `guardianPid` |
| `locks/<hash>.lock` | 기존 `Flock` 잠금 디렉터리 | 포트별 `hub-start:<port>` 잠금. stale 30초, 대기 5초 |

주의 사항:

- `manager` 는 허브를 실제로 spawn 한 프로세스만 기록한다. 단순 attach 한 TUI는 기존 `manager` 를 덮어쓰지 않는다. 파일이 없거나 `manager` 가 없으면 `hub.json` 관리가 아닌 경우 external 로 취급한다.
- `instanceId` 는 프로세스마다 새로 생기는 값으로 “같은 서버인가”를 구분하는 진단용 키다. 인증·신뢰 증명이 아니다.
- 레지스트리와 recovery/status 파일은 임시 파일에 쓴 뒤 rename 하는 원자적 쓰기를 사용한다. 파일이 손상되거나 없으면 로그를 남기고 없는 것으로 취급한다. 삭제해도 안전하다.
- 상태 파일에는 port, pid, instanceId, version, 타임스탬프, manager pid/runId 만 둔다. 인증 헤더, 비밀번호, 환경 변수 값은 저장하지 않는다.
- lock 디렉터리는 per-user state 디렉터리 아래에 있다. TUI가 재시작 도중 죽으면 lock 은 30초 뒤 stale 이 되어 다른 TUI가 인수할 수 있다.

## 4. 수동 복구

| 상황 | 운영 조치 |
|---|---|
| 자동 재시작이 `paused` 됨 | 원인(설정 오류, 포트 충돌, 반복 크래시)을 먼저 고친 뒤 command palette의 `server.restart` 를 실행한다. lock 안에서 시도 이력과 `pausedUntil` 을 초기화하고 다시 평가한다. 또는 `pausedUntil` 이 지날 때까지 기다린다. |
| 감지만 하고 재시작은 원치 않음 | TUI를 실행하기 전에 `OPENCODE_HUB_RECOVERY=notify` 를 설정한다. 초기 연결은 기존처럼 동작하고, 실행 중 사후 복구만 알림으로 바뀐다. |
| 자동 복구를 완전히 끔 | TUI를 실행하기 전에 `OPENCODE_HUB_RECOVERY=off` 를 설정한다. 기존 SSE 재연결만 남는다. 시작 시 허브 기동까지 끄려면 `OPENCODE_HUB=off` 를 쓴다. |
| `hung` (포트는 열렸지만 health 무응답) | 자동으로 죽이지 않는다. 해당 프로세스의 소유자가 직접 판단한다. TUI는 알림을 표시하고 재연결을 계속한다. |
| `foreign` / `unhealthy` (다른 프로그램 또는 비정상 서버가 포트 점유) | 자동으로 밀어내지 않는다. 포트 소유자를 수동으로 정리한 뒤 health 가 정상이 되면 다음 확인에서 재시도된다. |
| `unauthorized` (401) | TUI와 허브의 `OPENCODE_SERVER_PASSWORD` 가 같은지 확인하고 TUI를 다시 시작한다. guardian은 spawn 하지 않는다. |
| TUI가 살아 있지 않음 | 허브 자동 복구는 실행되지 않는다(범위 밖). TUI를 새로 시작하면 기존 `connectHub()` 초기 경로가 허브가 없을 때 다시 띄울 수 있다. |
| 상태 파일이 이상함 | `hub-<port>.json`, `hub-<port>-recovery.json`, `hub-<port>-status.json` 은 삭제해도 안전하다. 로그를 확인한 뒤 TUI를 다시 시작한다. |

금지 사항:

- `Stop-Process -Name opencode*`, `taskkill /IM opencode*`, `Get-Process opencode | Stop-Process`, `pkill -f opencode` 같은 이름 기반 kill 을 사용하지 않는다.
- 자동 복구 경로에 kill 을 추가하지 않는다. `hung` 허브를 강제로 재시작하는 기능은 이번 범위가 아니다.
- `OPENCODE_SERVER_PASSWORD` 나 `Authorization` 헤더를 로그·상태 파일·문서에 남기지 않는다.

## 5. 기존 supervisor와의 관계

`docs/13-opencode-supervisor.md` 의 supervisor는 **TUI/run 세션 프로세스**가 죽었을 때 마지막 체크포인트를 근거로 세션을 재개하는 외부 감독자다. HTTP health 나 허브 포트를 감시하지 않는다. 허브 모드에서는 허브가 죽어도 TUI 프로세스가 살아 있으므로 supervisor가 이 상황을 감지하지 못한다.

허브 자동 재시작은 fork 내부의 hub guardian이 담당한다. 두 계층은 서로 대체하지 않는다.

| 구분 | TUI/run supervisor (`docs/13-opencode-supervisor.md`) | 허브 guardian (`docs/15-hub-auto-restart.md`) |
|---|---|---|
| 대상 | TUI/run 자식 프로세스 | 허브 모드 TUI가 연결한 로컬 `opencode serve` |
| 감지 | 자식 프로세스 종료 | SSE 단절 + `/global/health` probe |
| 동작 | 세션 재개 메시지 주입 | 같은 포트에 허브 재기동, TUI 재연결 유도 |
| 진행 중 turn | 체크포인트 기반 재개 | 자동 재개하지 않음 |
| 위치 | 외부 PowerShell 스크립트 | fork CLI/TUI 내부 guardian |
| TUI 없을 때 | supervisor가 TUI를 띄울 수 있음 | 동작하지 않음 |

`opencode-supervisor.ps1` 을 허브 감시용으로 개조하지 않는다. supervisor의 `continue` 주입은 TUI 자식 프로세스 크래시용이며 허브 재시작 경로에서 호출하지 않는다.

## 6. 범위와 비목표

### 6.1 범위

- 허브 모드 TUI가 연결한 로컬 허브(`hub.json` 또는 `OPENCODE_HUB=<port>`)의 소실 감지
- 같은 host/port, 같은 binary/env로의 자동 재기동
- TUI SSE 재연결과 기존 resync
- 공유 breaker, 수동 재시도(command palette `server.restart`), 상태·로그·UI 표시

### 6.2 비목표

- `opencode run` 복구
- `opencode --mini` 복구
- `opencode attach <url>` 복구
- 수동으로 띄운 비허브 `opencode serve` 복구
- `--port`/`--hostname` listener 모드, embedded worker 모드 복구
- TUI가 실행 중이 아닐 때의 복구, 외부 watchdog/예약 작업/Windows 서비스/systemd/launchd
- 허브가 왜 죽었는지 원인 분석·예방
- hung 허브 kill 및 강제 재시작
- 중단된 turn·subagent·verifier·도구 호출의 자동 재개
- OpenDeepWiki/MCP 서버 재시작
- `hub.json` 스키마, `OPENCODE_SERVER_PASSWORD`, 포트, 데이터 저장소 변경
- 여러 버전 TUI 간 버전 협상
- orphan 프로세스 정리

## 7. 관측성

- `opencode.log` 에 `tui hub link lost`, `tui hub probe`, `tui hub restart begin`, `tui hub restart ready`, `tui hub restart failed`, `tui hub recovery paused`, `tui hub recovery blocked`, `tui hub recovery blocked-cleared`, `tui hub reconnect wake`, `tui hub instance changed`, `tui hub recovery manual retry` 같은 이벤트를 남긴다.
- TUI에는 배너와 토스트로 `checking`, `restarting`, `waiting`, `paused`, `blocked`, `notify` 상태를 표시한다.
- `EventStreamStats` 에 `downs`, `restartRequests`, `restartsStarted`, `restartsSucceeded`, `restartsFailed`, `waits`, `lastDownReason`, `lastRestartAt`, `lastInstanceId` 를 추가한다(설계 기준).
- 로그와 상태 파일에는 인증 헤더·비밀번호·전체 요청·환경 변수 값을 남기지 않는다.

## 8. 알려진 한계와 검증 시 주의사항

- **구현 상태**: 2026-12-21 구현과 자동 검증(단위·TUI·typecheck·격리 실제 허브 E2E)은 완료했다. 수동 Windows TUI M01~M04와 실제 4310 허브의 cold start 실측은 미완료이며, C1–C6 상태는 검증 행렬의 `pass (automated)` 를 본다.
- 설계의 미검증 가정이 남아 있다.
  - A1: 이 환경이 실제 허브 모드이고 `~/.config/opencode/hub.json` 이 `{"port": 4310}` 이라는 가정. `hub.json` 이 없으면 worker 모드로 동작하며 guardian은 아무 것도 하지 않는다.
  - A2: TUI 프로세스에 `OPENCODE_SERVER_PASSWORD` 가 있다는 가정. 없으면 `connectHub()` 가 거부한다.
  - A5: 이 PC의 허브 cold start 가 45초 health 예산 안에 든다는 가정. 실측값은 아직 없다.
  - A9: 외부 killer 가 새 허브를 계속 죽일 수 있다. 이 경우 breaker 가 10분에 3회로 제한하고 UI에 `paused` 를 표시하지만 사건 자체를 막지는 못한다.
- **허브가 hung 이면 자동 복구하지 않는다.** 포트가 열려 있고 health 가 응답하지 않으면 알림만 한다. kill 하지 않는다.
- **TUI가 없으면 복구하지 않는다.** 외부 watchdog/예약 작업은 1차 범위 밖이다.
- **진행 중 작업은 사라진다.** 허브 프로세스가 사라지면 메모리 상태인 진행 중 turn, permission/question, subagent/verifier 실행, PTY·LSP·MCP 자식 프로세스는 유지되지 않는다. 세션 목록과 저장된 메시지는 DB에서 복원된다.
- **`/global/health` 는 신뢰 경계가 아니다.** 로컬 프로세스가 health 응답을 흉내 낼 수 있다. `instanceId` 는 진단·identity 용도이며 인증 증명이 아니다.
- **다중 버전 TUI 경쟁**: 서로 다른 버전의 TUI가 동시에 복구를 시도하면 먼저 lock 을 잡은 TUI의 binary로 허브가 하나 뜬다. 1차에서는 버전 협상을 하지 않는다.
- **수동 검증 안전**: 실제 호스트 허브(4310)와 운영 DB를 대상으로 하지 않는다. 임시 격리 포트·환경에서 수행하고, PID 를 정리해야 할 때도 이름 기반 kill 이 아니라 기록된 PID 만 사용한다. 자동 복구 경로에는 kill 이 없다.
- **검증 신뢰 한계**: 정적 `rg` 검사는 검색한 경로의 문자열만 확인한다. 실행 중 동작, race, 실제 Windows cold start, 비밀 유출 여부는 단위/통합/수동 증거와 코드 diff 검토가 함께 필요하다. PASS 판정은 명령 exit 0과 증거 파일, 검토자 확인이 모두 있을 때만 한다.
- 검증 행렬은 C1–C6 조건만 다룬다.
