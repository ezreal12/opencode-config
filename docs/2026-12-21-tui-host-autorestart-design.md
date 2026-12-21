# 2026-12-21 TUI 기반 호스트 OpenCode 서버 자동 재시작 설계

- 작성일: 2026-12-21 (KST)
- 상태: **설계 문서**. 아직 코드 변경·구현 없음. 사용자 확인 후 구현 단계로 진행.
- 대상: 허브 모드(`hub.json` 또는 `OPENCODE_HUB`)에서 TUI가 호스트 OpenCode 서버(`opencode serve`)의 소실/사망을 감지했을 때 자동으로 같은 서버를 재기동하는 구조.
- 기준 소스: fork `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort`, HEAD `3a68c865b9` (v1.19.4+minimax.4).
- 사건 원인: `docs/2026-12-21-econnrefused-rootcause.md` — w09의 `Stop-Process -Id 17320 -Force` 오살. TUI는 SSE 재연결만 했고 허브 watchdog이 없었다.
- 상세 조사: `.opencode/state/econnrefused-2026-12-21/03-server-lifecycle.md`, `05-supervisor-gap.md`.

---

## 0. 요약 (결론 먼저)

**권장안: TUI를 감지기로 두고, fork CLI 안에 UI 없는 “허브 복구 코어”를 추가해 기존 SSE 재연결 루프에서 호출한다.**

- TUI는 지금처럼 SSE로 허브에 붙는다. 연결이 끊기면(ECONNRESET/ECONNREFUSED/stream end/30초 stall) 즉시 재시작하지 않고, `/global/health` probe로 실제 상태를 확인한다.
- “connection refused”로 확인되면 cross-process lock(`Flock`)을 잡고, 같은 `opencode serve --hostname 127.0.0.1 --port <hub port>`를 기존 `hub.ts` spawn 경로로 다시 띄운다.
- 새 허브가 `/global/health`에 `healthy:true`로 응답하면 TUI의 SSE 백오프를 깨워 즉시 재연결시키고, 기존 `resyncAfterReconnect`가 세션 목록·메시지를 복원한다.
- 재시작 시도는 전역 공유 breaker로 **10분에 3회**로 제한한다. 재시작 경로는 **어떤 프로세스도 kill하지 않는다.** `unauthorized`/`foreign`/`hung`/`unhealthy`는 알림만 하고 재기동하지 않는다.
- 기본 정책: TUI가 허브 모드로 연결된 로컬 허브(`hub.json` 또는 `OPENCODE_HUB=<port>`)가 사라지면 자동 재시작 허용. `OPENCODE_HUB_RECOVERY=off|notify|auto`(기본 `auto`; `notify`는 감지/알림만). TUI가 실행 중이 아니면 재시작하지 않는다.
- 1차 구현은 TUI 내부 복구만 한다. 외부 watchdog/예약 작업/CLI `opencode hub ensure`는 같은 코어를 재사용하는 2차 선택 사항이다.

이 설계는 기존 기능·로직·아키텍처를 훼손하지 않는다: 플러그인/MCP 비활성 없음, `--pure` 없음, subagent 수 제한 없음, Verifier-Sisyphus 변경 없음, TUI 프로세스 종료/재시작 없음.

---

## 1. 요구사항과 비목표

### 1.1 요구사항

| ID | 요구사항 | 검증 아이디어 |
|---|---|---|
| R1 | 허브 모드에서 TUI가 허브 소실(connection refused, connection reset, stream end, 30초 heartbeat stall)을 사용자 개입 없이 감지한다. | 로그 이벤트 + 디바운스 창 안의 상태 전이 확인. |
| R2 | 허브가 “없음”으로 확인되면 같은 설정의 허브를 같은 host/port, 같은 binary/env로 detached 기동하고 `/global/health`를 기다린다. | 새 허브 health 응답, TUI 재연결. |
| R3 | N개 TUI가 동시에 감지하거나 TUI 시작 `connectHub()`와 경쟁해도 허브를 중복 생성하지 않는다. | lock + re-probe 테스트에서 spawn 1회. |
| R4 | 무관한 프로세스, hung/foreign 프로세스, 권한 없는 서버를 kill/signal하지 않는다. 재시작 경로에는 kill 호출 자체가 없다. | 재시작 경로에 kill API 부재; foreign/hung 테스트. |
| R5 | TUI 상태·세션 목록·메시지·입력 중인 draft는 유지된다. 진행 중이던 턴은 조용히 재시도하지 않고 “중단됨”으로 표시한다. | 재연결 후 resync; busy 세션 수 토스트; 세션 열림 확인. |
| R6 | 재시도는 유한하다. per-attempt 백오프 + 모든 TUI가 공유하는 sliding-window breaker + kill switch. | breaker 테스트; `OPENCODE_HUB_RECOVERY=off/notify`. |
| R7 | TUI가 연결된 로컬 허브(`hub.json`/`OPENCODE_HUB`)는 재시작 대상으로 하고, `--attach`/`--port`/`--hostname`/worker 모드, `foreign`/`unauthorized`/`hung`/`unhealthy`는 재시작하지 않는다. | 정책 매트릭스 테스트. |
| R8 | 모든 결정·전이가 `opencode.log`와 최소 하나의 TUI 표면(banner/toast)에 보인다. | 로그 필드 검증; UI 상태 스냅샷. |
| R9 | 플러그인·MCP·에이전트·subagent 동시성·`--pure`·기존 명령을 바꾸지 않는다. 새 런타임 의존성 없음. | diff 범위 검토. |
| R10 | Windows 우선 동작, POSIX 기존 동작 유지. | 플랫폼 단위 테스트 + Windows 수동 시나리오. |

### 1.2 비목표

- 서버가 왜 죽었는지 예방하거나 원인을 자동 판별하지 않는다.
- 중단된 턴·subagent·verifier 실행·도구 호출을 자동 재개하지 않는다. (기존 supervisor의 continue 주입은 TUI child 크래시용이며 여기서 호출하지 않는다.)
- `opencode run`, `opencode --mini`, `opencode attach <url>`, 수동으로 띄운 비허브 `opencode serve`, `--port`/`--hostname`/embedded worker 모드 복구는 1차 범위 밖이다.
- hung 허브를 강제 kill해 복구하지 않는다. 알림만 한다.
- TUI가 없을 때 허브를 자동 복구(재시작)하지 않는다(요구 범위 밖; 외부 watchdog/예약 작업 구현 안 함). 기존 `connectHub()`의 초기 기동 동작은 바꾸지 않는다.
- OpenDeepWiki/MCP 서버 재시작은 범위 밖이다(각자 설치/autostart 경로가 있음).
- `hub.json` 스키마, `OPENCODE_SERVER_PASSWORD`, 포트, 데이터 저장소를 바꾸지 않는다.
- 1차에서 Windows 서비스/systemd/launchd 유닛을 도입하지 않는다.

---

## 2. 가정과 확인이 필요한 결정

### 2.1 가정 (검증 가능하지만 현재 미검증)

- A1: 이 환경은 허브 모드다. `C:\Users\SiuSiu\.config\opencode\hub.json` = `{ "port": 4310 }`. `hub.json`이 없으면 TUI는 worker 모드이며 이 설계는 아무 것도 하지 않는다.
- A2: TUI 프로세스에 `OPENCODE_SERVER_PASSWORD`가 있다. 없으면 `connectHub()`가 거부한다(`hub.ts:154-159`). TUI가 spawn한 허브는 TUI env를 상속하므로 인증 헤더가 유지된다(`hub.ts:120`).
- A3: detached `opencode serve`는 TUI 종료 후에도 생존한다(기존 동작). 허브가 죽으면 MCP/PTY/LSP 자식은 종료되거나 고아가 될 수 있다.
- A4: 세션/메시지는 `~/.local/share/opencode/opencode.db*`에 저장되고 새 허브가 읽을 수 있다. TUI는 `resyncAfterReconnect()`로 다시 가져온다(`sync.tsx:178-192`).
- A5: 이 PC에서 허브 cold start는 health wait 예산(기본 45초; 초기 connect는 90초 허용) 안에 든다. 실측값은 아직 없음.
- A6: 여러 TUI가 동시에 붙을 수 있다(사건에서 2개). 서로 다른 프로젝트/runId일 수 있다.
- A7: `/global/health`는 loopback HTTP로 접근 가능하다.
- A8: TUI 프로세스 자체는 살아 있다(관측됨). TUI 자체 재시작은 필요 없다.
- A9: 외부 killer가 새 `opencode serve`를 이름으로 계속 죽일 수 있다. 이 경우 breaker가 피해를 제한하고 UI가 알린다. 이는 가정이 아니라 위험으로 다룬다.

### 2.2 사용자 확인이 필요한 결정 (권장 기본값)

| # | 질문 | 권장 기본값 |
|---|---|---|
| Q1 | `hub.json` 관리 허브는 사용자가 의도적으로 멈춘 경우에도 자동 재시작할까? | **예**. `OPENCODE_HUB_RECOVERY=notify`로 opt-out. |
| Q2 | `OPENCODE_HUB=<port>` env-only 로컬 허브도 재시작할까? | **예** — TUI가 실행 중이고 연결된 로컬 허브면 자동 재시작. `OPENCODE_HUB_RECOVERY=notify`로 opt-out. |
| Q3 | breaker/health 예산 | 3회/10분 공유, 백오프 2s→30s, health wait 45s, 안정 시 5분 후 reset. |
| Q4 | 수동 재시도 UI | command palette `server.restart` 추가. lock 안에서 시도 이력 초기화 후 재평가. |
| Q5 | hung 허브(포트 열림, health 타임아웃) | 알림만. 자동 kill 없음. |
| Q6 | TUI 없을 때도 복구할까? | **아니오** — 요구 범위 밖. TUI가 실행 중일 때만 복구하며 외부 watchdog/예약 작업은 구현하지 않는다. |
| Q7 | `/global/health`에 `pid`, `instanceId`, `startedAt` 추가 허용? | 예(선택 필드, 하위 호환). |
| Q8 | registry/status 파일 위치 | `~/.local/state/opencode/` (`Global.Path.state`) 사용. |

---

## 3. 아키텍처 옵션과 권장안

### Option A — TUI 내부 복구 (reactive)

fork CLI에 `ServerControl` 구현을 추가한다. TUI SSE 루프가 끊김을 보고하면 제어기가 디바운스→health probe→`Flock`→기존 `hub.ts` spawn→health 대기→registry 기록→SSE wake를 수행한다.

- 장점: 새 프로세스/의존성 없음. 끊김 시각과 이유를 정확히 안다. `probe`/`start`/`connectHub` 의미를 재사용. 사용자가 이미 실행 중인 binary 안에 구현. `HubConnectDeps`처럼 의존성 주입 테스트 패턴이 이미 있음(`packages/opencode/test/cli/tui/hub.test.ts:12-46`).
- 단점: TUI가 살아 있을 때만 복구(요구가 “TUI가 감지”이므로 충분). fork 재빌드/설치 필요. 다중 TUI 조정을 위한 lock/registry 필요.

### Option B — 외부 watchdog/launcher

detached PowerShell/sh/Node watchdog 또는 `opencode hub supervise` 명령이 주기적으로 `/global/health`를 보고 실패 시 재기동.

- 장점: TUI 없이도 복구. 허브를 자식으로 두고 exit code 관찰 가능. config repo/manifest에 넣기 쉬움.
- 단점: 상시 프로세스 추가. TUI `connectHub()`/idle-upgrade와 lock/registry를 공유해야 경쟁 방지. `OPENCODE_SERVER_PASSWORD` env가 로그인 작업에 없을 수 있음. PATH/env drift. “복구 두뇌”가 둘이 되어 동기화 필요.

### Option C — OS 서비스/예약 작업이 허브 소유

Windows Scheduled Task / systemd user unit / launchd agent가 `opencode serve`를 소유하고 실패 시 재시작.

- 장점: OS가 수명주기 관리. 모든 TUI 종료 후에도 생존. 소유자 하나.
- 단점: env 불일치(비밀번호, provider key, PATH) 위험. 기존 `/global/hub/restart`는 `process.exit(0)`이라 서비스 관리자가 “정상 종료”로 보고 재시작하지 않거나, 항상 재시작하면 TUI 주도 idle upgrade와 충돌. 업그레이드/바이너리 교체 조정 필요. 설치 부담 최대.

### Option D — 하이브리드(공유 복구 코어)

결정/재시작 로직을 UI 없는 하나의 모듈에 두고, 지금은 TUI가 in-process로 사용하고 나중에 CLI `opencode hub ensure|status|retry` 또는 외부 watchdog이 같은 코어를 호출.

- 장점: lock/registry/정책/분류의 단일 출처. 나중에 TUI 없는 복구를 재작성 없이 추가. 테스트 용이.
- 단점: 코어를 UI-free/DI로 유지하는 규율 필요. 초기 구조가 약간 더 큼.

### 권장: **Option D를 Option A 형태로 먼저 제공**

- 지금 요구는 “TUI가 감지 → 자동 재시작”이므로 외부 데몬/서비스를 1차에 넣지 않는다.
- 허브는 원래 `connectHub()`가 필요 시 띄우는 detached 로컬 서비스이고, TUI는 이미 이벤트 스트림과 resync를 소유한다. 이 구조를 그대로 확장한다.
- 외부 watchdog은 나중에 같은 코어를 호출하는 얇은 루프로 추가한다.

### 구성 요소 (제안)

```
TUI 프로세스 (packages/tui)                 CLI/guardian (packages/opencode)
┌───────────────────────────────┐           ┌───────────────────────────────────────────┐
│ sdk.tsx startSSE loop         │ reportDown│ hub-recovery.ts  (ServerControl 구현)     │
│  - 30s stall watchdog         ├──────────▶│  - debounce, probeDetailed (2회)          │
│  - 정책 (auto/notify/off)                │
│  - 첫 이벤트에서 reportUp     │◀──────────┤  - Flock("hub-start:<port>")              │
│                               │ wake()    │  - registry hub-<port>.json 읽기/쓰기     │
│ Banner / Toast / Palette      │           │  - recovery hub-<port>-recovery.json      │
│ (server-status context)       │           │  - spawnHub(port) = hub.ts start()        │
└───────────────────────────────┘           │  - /global/health 500ms poll, 최대 45s    │
                                            └───────────────┬───────────────────────────┘
                                                            │ detached spawn (기존 경로)
                                                            ▼
                                            opencode serve --hostname 127.0.0.1 --port 4310
                                            (hub role, health에 pid/instanceId/startedAt)
```

**TUI ↔ CLI 경계(제안 인터페이스)**

```ts
type RecoveryPhase = "idle" | "checking" | "restarting" | "waiting" | "paused" | "blocked";
type RecoveryState = {
  phase: RecoveryPhase;
  attemptsInWindow: number;
  pausedUntil?: string;
  lastError?: { kind: string; message?: string };
};
type LinkDownInfo = {
  reason: "error" | "ended" | "stalled";
  code?: string;
  message?: string;
  attempt: number;
  receivedEvents: number;
  lastEventAgeMs?: number;
  wake: () => void;   // TUI가 backoff sleep을 깨우는 함수
};
interface ServerControl {
  reportDown(info: LinkDownInfo): void;
  reportUp(): void;
  retry(): void;
  state(): RecoveryState;
  subscribe(listener: (state: RecoveryState) => void): () => void;
}
```

**구현 메모**: `LinkDownInfo.code`는 `sdk.tsx`의 `onSseError`에서 `error.code ?? error.cause?.code ?? error.message.match(/ECONNREFUSED|ECONNRESET|ETIMEDOUT/)?.[0]`로 추출한다. 현재 `errorFields`(`util/log.ts:31-34`)는 message/name/stack만 반환하므로 `code`/`causeCode`를 추가하거나 message regex를 쓴다. 한 연결 시도당 `reportDown`은 1회만 호출한다(onSseError와 catch 중복 금지). `ServerControl` 타입은 `packages/tui/src/context/sdk.tsx`에서 export하고 `@opencode-ai/tui/context/sdk`로 import한다.

---

## 4. 감지 신호와 오류 분류

### 4.1 진실의 원천

SSE 실패는 **트리거**일 뿐이다. 재시작 결정은 반드시 `/global/health` probe 결과로만 한다. TUI 쪽 일시적 hiccup이나 문자열만으로 재시작하지 않는다.

### 4.2 신호와 분류

| 신호 | 읽는 위치 | 분류 | 가디언 동작 |
|---|---|---|---|
| SSE `ECONNREFUSED` (관측 메시지: `"ECONNREFUSED: Unable to connect..."`) | `sdk.tsx:204-206`, `onSseError` `:179-183` | `connection_refused` | down 보고 → 디바운스 → probe |
| SSE `ECONNRESET` (관측: `"ECONNRESET: The socket connection was closed unexpectedly..."`) | 동일, `opencode.log:17975` | `connection_reset` | down 보고 → probe가 결정(재시작 중일 수 있음) |
| 오류 없이 스트림 종료 (`reason="ended"`) | `sdk.tsx:155`, `:192-203` | `stream_ended` | down 보고 → probe |
| 30초 무이벤트(heartbeat 10초) | watchdog `sdk.tsx:158-172`, `:22-24` | `stalled` | 연결 drop → down 보고 → probe |
| HTTP 401/403 | SDK SSE 오류; health probe `hub.ts:76` | `unauthorized` | 차단, spawn/kill 금지; 비밀번호 안내 |
| health 200 + JSON `healthy:true` | `hub.ts:71-84` | `up` | wake 재연결; spawn 없음 |
| health 연결됐지만 `healthy:true` 아님/비JSON/예상 밖 status | `hub.ts:77-78` | `foreign`/`unhealthy` | 차단; spawn 없음(다른 프로그램/병든 서버) |
| health 3초 타임아웃(`AbortSignal.timeout(3000)`) 또는 연결은 됐는데 무응답 | 새 `probeDetailed` | `hung` | 차단; kill 없음; “응답 없음” 표시 |
| health fetch `ECONNREFUSED` | 새 `probeDetailed` | `down` (`refused`) | 2차 probe 후 재시작 후보 |
| health 기타 fetch 오류(`ECONNRESET`, DNS) | 새 `probeDetailed` | `error` | 1회 재probe; 연결 계열이면 `down`, 아니면 차단 |
| worker transport(`props.events` 존재) | `sdk.tsx:251-260`; `tui.ts:302-306` | not hub | 1차에서 가디언 없음 |
| 재연결 후 `server.connected` | `sync.tsx:196-199` | reconnected | 기존 resync + `instanceId` 비교 |

`probeDetailed()`는 현재 4상태 `HubProbe`(`hub.ts:24-28`)보다 풍부한 discriminated union을 반환한다.

```ts
type ProbeState =
  | { state: "up"; version?: string; newerVersion?: string; pid?: number; instanceId?: string; startedAt?: string }
  | { state: "down"; cause: "refused" | "error"; code?: string }
  | { state: "hung" }
  | { state: "unauthorized" }
  | { state: "foreign" }
  | { state: "unhealthy"; status?: number }
```

Bun fetch 오류는 `error.code`, `error.cause?.code`, 또는 `error.message`에만 있을 수 있으므로 세 곳을 모두 본다. 관측된 메시지 prefix(`/ECONNREFUSED|ECONNRESET|ETIMEDOUT/`)도 사용한다.

### 4.3 소유권과 행동 결정

| 조건 | 근거 | 동작 |
|---|---|---|
| `hub.json`으로 허브 설정됨(`settingsSource="file"`) | `hub.json` 존재; `hub.ts:55-69` | 관리 허브 → 자동 재시작 허용(`auto`) |
| registry에 TUI가 기동했다고 기록(`manager.kind` = `tui-start`/`tui-recovery`) | `hub-<port>.json` | 자동 재시작 허용 |
| `OPENCODE_HUB=<port>` env만 있고 registry 없음/manager 없음 | env source | 자동 재시작 허용(`auto`, 기본) |
| probe `unauthorized` | 401 | spawn 금지; “비밀번호 불일치” 알림 |
| probe `foreign`/`unhealthy` | 응답 불일치 | spawn 금지; “포트 사용 중/서버 비정상” 알림 |
| probe `hung` | 포트는 받지만 무응답 | kill 금지; 알림; 계속 재연결 |
| `OPENCODE_HUB_RECOVERY=off` | env | 가디언 비활성; 기존 재연결만 |
| `OPENCODE_HUB_RECOVERY=notify` | env | 감지/probe/로그/UI만; spawn 없음 |
| breaker open(10분에 3회 spawn) | 공유 recovery 파일 | `pausedUntil`까지 중지; 수동 재시도로 해제 |
| TUI가 worker(`props.events`) 또는 `--port/--hostname` listener 모드 | `tui.ts:253`, `:302-306` | 가디언 없음(1차) |

**env-only 허브 정책**: `OPENCODE_HUB`는 host가 아니라 loopback port만 지정한다(`hub.ts:55-69`). TUI가 실행 중이고 인증 헤더가 있으며 health가 down으로 확인되면 `hub.json`과 동일하게 자동 재시작한다. 소유자 의도가 다르면 `OPENCODE_HUB_RECOVERY=notify`로 opt-out. `--attach`/`--port`/`--hostname`/worker 모드는 여전히 가디언 대상이 아니다.

`OPENCODE_HUB_RECOVERY=off/notify`는 TUI 시작 시 `connectHub()`의 기존 초기 기동을 막지 않는다(허브가 없으면 TUI 시작이 실패하므로). 이 플래그는 TUI가 실행된 뒤의 사후 복구만 제어한다. 시작 시 자동 기동까지 끄려면 `OPENCODE_HUB=off`를 쓴다.

---

## 5. 상태 머신, 타이머, 백오프, crash-loop 보호

### 5.1 복구 상태 머신 (guardian)

단계: `idle`, `checking`, `restarting`, `waiting`, `paused`, `blocked`. TUI 링크 상태(SSE connected)는 별개이며 기존 루프 그대로다.

| From | 이벤트 | 조건 | To | 동작 |
|---|---|---|---|---|
| `idle` | `reportDown` | hub mode, recovery≠off | `checking` | 실패 정보+wake 저장; 디바운스 타이머(1500ms + 0~500ms jitter) |
| `checking` | `reportUp` / probe `up` | — | `idle` | 타이머 취소; `wake()`; 재시작 중이었다면 up 기록 |
| `checking` | 타이머 만료 | probe #1 `up` | `idle` | `wake()` (스스로 돌아왔거나 다른 TUI가 재시작) |
| `checking` | 타이머 만료 | probe #1 `unauthorized`/`foreign`/`hung`/`unhealthy` | `blocked` | 이유 로그; 배너; spawn 없음 |
| `checking` | 타이머 만료 | probe #1 `down` | (500ms 대기) | probe #2; `up`→`idle`+wake; 비-down→`blocked`; down→정책+breaker 확인 |
| `checking` | probe down | hub mode(`auto`, 기본) 또는 registry TUI | `restarting` | `Flock` 획득; lock 안에서 재probe; up이면 release+`idle`+wake; down이면 attempt 기록 후 spawn, health poll |
| `checking` | probe down | `OPENCODE_HUB_RECOVERY=notify` | `blocked` | 코드 `notify`; 재연결 계속; 배너 |
| `checking` | probe down | breaker window 가득 | `paused` | `pausedUntil` = 가장 오래된 attempt + window; 로그; UI |
| `checking` | lock busy(`Flock` 5s timeout) | — | `waiting` | health를 500ms poll, `HEALTH_WAIT_MS + LOCK_WAIT_MS`까지; up→`idle`+wake; 아니면 backoff 후 `checking`(attempt 미계산) |
| `restarting` | spawn 반환; 45s 안 health `up` | — | `waiting` | health identity 읽기; registry 기록(`tui-recovery`); `stableTimer`; `wake()`; ready 로그 |
| `restarting` | health timeout 또는 spawn error | breaker open | `paused` | 실패 종류 기록; lock release; UI |
| `restarting` | health timeout 또는 spawn error | breaker closed | `checking`(backoff 후) | `min(2000 * 2^(consecutiveFailures-1), 30000)` ±20% jitter |
| `restarting` | lock 안 재probe `up` | — | `idle` | release; `wake()`; attempt 미계산(`already-up` 로그) |
| `waiting` | `reportUp` | — | `idle` | recovered 로그; 토스트; stable timer(5분) 시작 |
| `waiting` | `reportDown` | — | `checking` | 새 outage; 같은 실패 재시작일 수 있음(attempt 이미 계산됨) |
| `waiting` | 15s 안 `reportUp` 없음 | health는 up | `waiting` | `wake()` 재호출; spawn/계산 없음; `sse-not-ready` 로그 |
| `blocked` | `reportUp` / 이후 check에서 health `up` | — | `idle` | block 해제; wake |
| `paused` | `now >= pausedUntil` | — | `checking` | half-open: window 후 새 attempt 허용 |
| `paused` | `retry()` (palette) | — | `checking` | lock 안에서 attempts+`pausedUntil` 초기화; `manual` 로그 |
| any | `reportUp` 5분 유지 | — | `idle` | `stableAt` 기록; 그 이전 attempts 무시 |

`blocked`/`paused` 중에도 SSE 루프는 자체 백오프(≤30s)로 계속 재연결한다. 가디언은 매 reportDown마다 재평가하지 않고 `pausedUntil` 또는 수동 retry에서만 다시 확인해 probe 폭주를 막는다. `restarting` 중 도착한 `reportUp`/`reportDown`은 상태를 덮어쓰지 않는다(in-flight 재시작이 lock 안 re-probe와 health poll로 종료를 결정).

### 5.2 상수 (기본값, 테스트에서 override; 일부 env)

| 상수 | 기본값 | 근거 |
|---|---|---|
| `HEARTBEAT_TIMEOUT_MS` | 30000 | 기존 `sdk.tsx:22-24` |
| `HEALTH_LOG_INTERVAL` | 300000 | 기존 `sdk.tsx:24` |
| `DETECT_DEBOUNCE_MS` | 1500 (+0~500 jitter) | 짧은 재시작/idle upgrade와 경쟁 방지 |
| `PROBE_TIMEOUT_MS` | 3000 | 기존 `hub.ts:72` |
| `CONFIRM_INTERVAL_MS` | 500 | 기존 poll 주기 `hub.ts:217` |
| `HEALTH_POLL_MS` | 500 | 동일 |
| `HEALTH_WAIT_MS` | 45000 (env) | 선택값; 초기 connect는 90000 허용(`hub.ts:14`) |
| `LOCK_STALE_MS` | 30000 | `Flock.acquire`에 전달; 기본 60000(`flock.ts:31`) |
| `LOCK_WAIT_MS` | 5000 | busy 시 health poll로 대체 |
| `BACKOFF_BASE_MS` / `CAP` | 2000 / 30000 | supervisor backoff(`opencode-supervisor.ps1:619`)와 유사; ±20% |
| `MAX_ATTEMPTS` / `WINDOW_MS` | 3 / 600000 | 모든 TUI 공유; env |
| `STABLE_MS` | 300000 | 안정 후 breaker reset |
| `SSE_READY_WAIT_MS` | 15000 | re-wake만; 이중 spawn 없음 |
| 허브 재연결 backoff(기존) | 1s→30s | `sdk.tsx:103-104`, `:225`; wake로 interruptible |

환경 플래그(TUI/가디언 시작 시 읽음):
- `OPENCODE_HUB_RECOVERY=auto|notify|off` (기본 `auto` = TUI가 연결된 로컬 허브; `notify` = 감지/알림만; `off` = 비활성)
- `OPENCODE_HUB_RECOVERY_MAX_ATTEMPTS`(기본 3), `OPENCODE_HUB_RECOVERY_WINDOW_MS`(600000), `OPENCODE_HUB_RECOVERY_HEALTH_TIMEOUT_MS`(45000), `OPENCODE_HUB_RECOVERY_DEBOUNCE_MS`(1500)
- 잘못된 값: 경고 로그 후 기본값 사용. 알 수 없는 mode는 안전하게 `notify`로 처리.
- `hub.json` 스키마 변경 없음: `{"port": 4310}` 유지.

### 5.3 공유 crash-loop 보호

attempt는 TUI마다 따로 세면 N개 TUI가 N배 시도하게 된다. 같은 `Flock` 안에서 `hub-<port>-recovery.json`에 attempt 타임스탬프를 공유한다.

```jsonc
{
  "schema": "opencode/hub-recovery@1",
  "port": 4310,
  "attempts": [1766300000000, 1766300042000],
  "lastAttemptAt": 1766300042000,
  "lastError": { "kind": "health-timeout", "message": "…", "at": 1766300042000 },
  "pausedUntil": null,
  "stableAt": null,
  "updatedAt": "2026-12-21T07:52:00.000Z",
  "writer": { "pid": 20952, "runId": "68285507" }
}
```

lock 안에서 re-probe가 `down`일 때:
1. 파일을 읽고 `now - WINDOW_MS` 이전 또는 `stableAt` 이전 attempt 제거.
2. `attempts.length >= MAX_ATTEMPTS`이면 `pausedUntil = min(attempts) + WINDOW_MS` 저장, lock release, `paused`.
3. 아니면 `now` 추가, `lastAttemptAt` 저장, spawn.

이로써 “허브가 떴다가 바로 죽는” crash loop도 전역적으로 10분에 3회 spawn으로 제한된다. 시도 간 로컬 백오프(`consecutiveFailures`)는 별도지만 전역 상한을 넘을 수 없다.

### 5.4 가디언 코어 pseudocode

```
onDown(info):
  if !enabled: return
  remember(info)                       // url, code, attempt, receivedEvents, wake
  linkUp = false; cancelStableTimer()
  if phase in {restarting, checking, paused, blocked}: return
  phase = checking
  schedule(evaluate, DETECT_DEBOUNCE_MS + rand(0..500))

onUp(evt):
  linkUp = true; cancelPendingEvaluate()
  if phase == restarting: return       // in-flight restart decides; do not override
  if phase in {checking, waiting, paused, blocked}: phase = idle
  attempts.consecutiveFailures = 0 (after stable timer)
  startStableTimer()

wakeAndIdle():
  phase = idle
  wake()
  if linkUp:
    attempts.consecutiveFailures = 0
    startStableTimer()

evaluate():
  if linkUp: return wakeAndIdle()
  p1 = probeDetailed(url, headers)
  if p1.state == up: return wakeAndIdle()
  if p1.state in {unauthorized, foreign, hung, unhealthy}: return block(p1.state)
  await sleep(CONFIRM_INTERVAL_MS); if linkUp: return wakeAndIdle()
  p2 = probeDetailed(url, headers)
  if p2.state == up: return wakeAndIdle()
  if p2.state != down: return block(p2.state)
  if recoveryMode == "notify": return block("notify")
  await restartUnderLock()

restartUnderLock():
  phase = restarting
  try lock = Flock.acquire("hub-start:"+port, {staleMs: LOCK_STALE_MS, timeoutMs: LOCK_WAIT_MS})
  catch LockTimeout: phase = waiting; return waitForPeer()      // health poll; attempt 미계산
  try:
    p = probeDetailed(url, headers)
    if p.state == up: return wakeAndIdle()
    if p.state != down: return block(p.state)
    rec = readRecovery(port); prune(rec, now)
    if rec.attempts.length >= MAX_ATTEMPTS:
      rec.pausedUntil = min(rec.attempts) + WINDOW_MS; write(rec); return pause(rec)
    rec.attempts.push(now); write(rec)
    log("tui hub restart begin", {attempt: rec.attempts.length, ...})
    try spawnHub(port) catch e: return failRestart("spawn-error", e)
    deadline = now + HEALTH_WAIT_MS
    while now < deadline:
      await sleep(HEALTH_POLL_MS)
      q = probeDetailed(url, headers)
      if q.state == up:
        writeRegistry(port, q, manager={kind:"tui-recovery", pid:process.pid, runId})
        log("tui hub restart ready", {pid:q.pid, instanceId:q.instanceId, version:q.version, startupMs})
        if linkUp:
          phase = idle
          attempts.consecutiveFailures = 0
          startStableTimer()
          log("tui hub recovered", {pid:q.pid, instanceId:q.instanceId})
        else:
          wake(); phase = waiting
          schedule(readyTimeout, SSE_READY_WAIT_MS)
        return
      if q.state in {unauthorized, foreign, unhealthy}: return block(q.state)
    return failRestart("health-timeout")
  finally: await lock.release()

failRestart(kind, error):
  recordFailure(kind, error)
  if attemptsInWindow >= MAX_ATTEMPTS:
    pausedUntil = min(attempts) + WINDOW_MS; writeRecovery(); phase = paused; return
  phase = checking
  schedule(evaluate, backoff(consecutiveFailures))
```

---

## 6. 서버 소유권, PID, 포트, lock 규칙

### 6.1 identity와 registry

`/global/health`에 선택 필드 3개를 추가한다(스키마 `groups/global.ts:12-16`, 핸들러 `handlers/global.ts:80-87`, 값은 `hub-state.ts`).

- `pid: process.pid`
- `instanceId: runID` (프로세스마다 새로 생성되는 8자 랜덤; `packages/core/src/observability/shared.ts:1`; 이미 `opencode.log`의 `run=`로 보임)
- `startedAt`: hub-state 모듈 로드 시각 ISO 문자열

이 값들은 identity/로그용이며 명령 인자나 권한 증명으로 절대 사용하지 않는다. 구 허브는 이 필드를 생략할 수 있으므로 클라이언트는 optional로 다룬다.

registry 파일: `path.join(Global.Path.state, "hub-<port>.json")` (`~/.local/state/opencode/`, `global.ts:9,25`), lock 안에서 atomic(tmp+rename) 쓰기.

```jsonc
{
  "schema": "opencode/hub-registry@1",
  "port": 4310,
  "url": "http://127.0.0.1:4310",
  "pid": 20952,
  "instanceId": "f27b91aa",
  "version": "1.19.4+minimax.4",
  "startedAt": "2026-12-21T07:52:02.400Z",
  "observedAt": "2026-12-21T07:52:02.900Z",
  "manager": { "kind": "tui-start", "pid": 20952, "runId": "68285507" }
}
```

- `manager`는 허브를 spawn한 프로세스만 기록한다(`connectHub`가 `startFn`을 호출했을 때, 또는 recovery core). 단순 attach TUI는 기존 `manager`를 덮어쓰지 않는다. 파일이 없으면 관측 필드와 함께 `manager: null`을 쓸 수 있으며, 이는 `hub.json` 관리가 아니면 external로 취급한다.
- `instanceId`가 “같은 서버인가?”의 주 키다. PID 재사용 모호성이 없고 프로세스마다 새로 생성된다.
- registry는 정책/로깅용 참고이며 liveness는 health probe가 권위다.

### 6.2 Locking

- 허브 포트당 하나의 lock: `Flock.acquire("hub-start:" + port, { staleMs: 30_000, timeoutMs: 5_000 })` (`@opencode-ai/core/util/flock`; `Global.Path.state`는 `@opencode-ai/core/global` import 시 설정, `global.ts:35`).
- **모든 spawn 지점이 lock을 사용한다**: `connectHub()`의 초기 `start()`와 idle-upgrade restart start, recovery의 spawn. 이는 두 TUI가 동시에 시작해 둘 다 `down`을 보고 둘 다 `start()`하는 기존 경쟁(`hub.ts:213-216`의 프로세스 로컬 `started` 플래그뿐)을 고친다. lock 안에서 항상 재probe 후 spawn. 기존 `started` 플래그는 spawn된 허브가 health up 전에 죽으면 90초를 기다리다 실패하므로, `connectHub()`도 `startHubExclusive()`를 통해 lock 안 re-probe + bounded retry(최대 3회, 90초 예산)하도록 바꾼다.
- **중첩 lock 금지**: `startHubExclusive(port)`가 lock 획득 → re-probe → raw `start(port)` → health wait를 담당한다. recovery core의 `restartUnderLock()`은 이미 lock을 보유하므로 `spawnHub(port)`는 raw `start(port)`만 호출한다(`startHubExclusive`를 다시 부르지 않는다). `connectHub()` 초기 재시도는 90초 예산 내 최대 3회의 로컬 재시도이며 복구 breaker와 별도로 관리한다.
- `Flock` 속성: token-checked release, heartbeat refresh, stale takeover + breaker dir, jittered wait, 700-mode dir (`flock.ts:127-272`, `:310-346`).
- `finally`에서 `await lock.release()`. release 오류는 로그만 남기고 복구 상태 전이를 막지 않는다(token mismatch/compromised는 별도 경고). TUI가 재시작 도중 죽으면 30초 후 stale이 되어 다음 TUI가 인수. lock dir는 `<state>/locks/<hash>.lock`.

### 6.3 포트 규칙

- `hub.json`/`OPENCODE_HUB`에서 해석한 설정 포트만 사용(정수 1..65535 검증, `hub.ts:67`). 포트 스캔/추측 금지.
- bind host는 `127.0.0.1` 고정(`hub.ts:114`). 복구 경로는 bind 주소를 새로 설정하지 않는다.
- `unauthorized`, `foreign`, `unhealthy`, `hung`이면 절대 spawn하지 않는다. 점유된/비-OpenCode 리스너를 밀어내지 않는다.
- `foreign`은 나중에 그 프로세스가 사라지면 다음 check에서 재시도 가능하다.

### 6.4 중복 방지 시나리오

1. **두 TUI 동시 감지**: 둘 다 probe down → 둘 다 lock 시도 → 하나가 이겨 spawn+registry → 다른 하나는 lock timeout 후 health poll → up이면 wake 후 idle. spawn 정확히 1회.
2. **새 TUI 시작이 guardian 재시작과 겹침**: `connectHub()`도 lock을 잡고 시작. lock을 못 잡으면 기다리며 poll, 허브가 up이면 attach. 두 번째 spawn 없음.
3. **Idle-upgrade restart**: TUI A가 `/global/hub/restart` POST(허브 exit 0) 후 lock 안에서 `start()`. TUI B guardian은 ECONNRESET/ECONNREFUSED를 보고 probe down → lock 시도. 먼저 lock을 잡은 쪽이 probe해서 이미 up이면 skip, 아니면 spawn. 정확히 1회.
4. **probe와 spawn 사이에 포트를 다른 프로그램이 선점**: spawner가 health wait 중 `foreign`/`unhealthy`를 받으면 `blocked` 로그. kill/무한 재시도 없음. 외부 소유자가 포트를 유지.
5. **죽은 TUI의 stale lock**: Flock heartbeat 중단 → 30초 후 stale → 경쟁자가 takeover(token+breaker).

### 6.5 프로세스 소유권과 kill 정책

- **재시작 경로에는 kill 호출이 전혀 없다.** 관측된 실패(`ECONNREFUSED`)는 “듣는 프로세스가 없다”는 뜻이므로 kill이 필요 없다.
- health/registry의 PID는 로그/표시용이다. PID 재사용이 있어도 자동 경로는 PID를 대상으로 아무 것도 하지 않으므로 피해가 없다.
- 나중에 “hung 허브 재시작” 기능을 요청받을 때만, `Stop-Process -Id`/`kill` 전 최소 증명: registry `pid`가 살아 있는 프로세스와 일치, 프로세스 생성 시각이 registry `startedAt`과 ±2초 일치, command line에 `serve`와 `--port <port>` 포함, health instance/ownership 일치. 증명 불가면 거부.
- 금지: `Stop-Process -Name …`, `taskkill /IM …`, `Get-Process opencode | Stop-Process`, `pkill -f opencode`, `wmic process … delete`, 이름 `bun`/`opencode` 매칭. 이번 사건의 원인이 정확히 잘못된 PID kill이었으므로 이름 기반 kill을 추가하는 것은 이중 위험이다.

---

## 7. 재시작 절차와 세션/대화 보존

### 7.1 재시작 절차 (hub mode, down 확인)

1. **트리거**: `sdk.tsx`의 `reportDown`(연결 실패/스트림 종료/stall).
2. **디바운스**: 1.5초 + jitter; `reportUp` 오면 취소.
3. **Probe #1**: `probeDetailed`(3초 타임아웃). up → wake만; unauthorized/foreign/hung/unhealthy → block.
4. **Probe #2**: 500ms 후; 다시 `down`이어야 함.
5. **정책+breaker**: hub mode(`auto`, 기본) 확인 후 `Flock("hub-start:<port>")`(stale 30s, wait 5s).
6. **lock 안**: 재probe. up → release+wake. 아니면 `hub-<port>-recovery.json` 읽기/정리; 10분에 3회 이상이면 pause; 아니면 attempt 타임스탬프 추가·저장.
7. **Spawn**: 기존 `hub.ts` `start(port)` 경로 그대로 호출: `opencode serve --hostname 127.0.0.1 --port <port>`, argv는 `process.execPath`(bun이면 script path prepend), cwd home, env 상속 + `OPENCODE_HUB_SERVER=1`, stdio ignore; Windows는 hidden `Start-Process`; POSIX는 detached `spawn` + `unref`. 현재 코드에 없는 `.on("error")` 리스너를 추가하고 spawn 오류를 로그로 남긴다.
8. **대기**: 500ms마다 `/global/health` poll, 최대 45초. `unauthorized`/`foreign`/`unhealthy` → block+release. `up` → identity(`pid`,`instanceId`,`startedAt`,`version`) 읽기, registry에 `manager={kind:"tui-recovery", pid, runId}` 기록, ready 로그, release.
9. **Wake**: 저장한 `wake()` 호출로 SSE 루프의 남은 backoff(최대 30초, `sdk.tsx:225-233`)를 건너뛰고 즉시 재연결.
10. **재연결**: SSE가 `server.connected` 수신; `sync.tsx:196-199`가 `streamConnections` 증가 후 `resyncAfterReconnect()` 호출(`sync.tsx:181-192`): `bootstrap({fatal:false})` + 로드된 세션 `session.sync`.
11. **instance 변경 처리**: health `instanceId`를 마지막 값과 비교. 다르면(새 서버) resync 전/중에 서버 파생 임시 상태를 정리하고 중단된 세션 수를 알린다. 같으면(같은 프로세스에 네트워크만 끊김) pending permission/question을 유지.
12. **15초 안 `reportUp` 없음**: health는 up이면 `wake()` 재호출 + `sse-not-ready` 로그; 추가 spawn 없음.
13. **실패**: spawn error/health timeout → `lastError` 기록, `consecutiveFailures` 증가, backoff 후 다음 `evaluate` 예약; lock release; UI에 restarting/failed 표시.

### 7.2 무엇이 살아남고 무엇이 사라지나

| 항목 | 허브 재시작 후 생존? | 메커니즘 |
|---|---|---|
| TUI 프로세스, route, 선택 세션, 입력 draft, 테마, TUI 플러그인 | 예 | TUI는 건드리지 않음. 초기 fatal bootstrap 때만 exit(`sync.tsx:576-580`). |
| 세션 목록, 메시지, part, 제목, todo | 예(디스크의 `opencode.db*`; `resyncAfterReconnect`로 로드) | `sync.tsx:178-192`, `:477-582` |
| 진행 중 LLM 턴/도구 실행 | **아니오**, 중단 | 서버 메모리/프로세스 소멸; 자동 재개 비목표 |
| pending permission/question | **아니오**; instance 변경 시 TUI의 오래된 프롬프트 정리 | 서버 측 상태는 메모리; `instanceId` 바뀔 때만 TUI map 정리 |
| subagent/verifier 실행, background job | **아니오**; 실패/interrupted (사건 저널과 동일) | 자동 재개 안 함; 저널은 디스크에 남음 |
| 허브가 호스팅한 PTY shell, LSP, MCP subprocess | **아니오**; 새 허브가 필요 시 새로 생성; orphan 가능 | 새 허브가 새 자식 생성; orphan 정리는 범위 밖 |
| 서버 플러그인(verifier-engine, parallel-sisyphus, omO, autostart) | 새 허브에서 재로드 | 새 프로세스가 config/plugins 로드 |
| `OPENCODE_SERVER_PASSWORD` 인증 | 예 | 새 허브가 TUI env 상속(`hub.ts:120`) |
| SQLite DB 무결성 | 가정상 유지(WAL 존재) | 새 허브가 같은 DB를 엶. hung 시 spawn하지 않으므로 old process와 동시 open 위험 회피 |

### 7.3 TUI resync와 임시 상태 정리 (구체)

`sync.tsx`의 `server.connected` 핸들러에서 **health 확인 → instance 비교/정리 → resync** 순서를 고정한다:

1. `const id = await fetchHubHealth().then((x) => x?.instanceId).catch(() => undefined)` (공용 helper; 짧은 timeout; 실패 시 undefined).
2. `lastInstanceId && id && id !== lastInstanceId`이면:
   - `const interrupted = Object.values(store.session_status).filter((s) => s.type === "busy" || s.type === "retry").length`;
   - `permission`, `question`, `session_status` store를 비운다(죽은 서버를 가리키는 상태);
   - 토스트: `Server restarted — ${interrupted} running session(s) were interrupted` (0이면 “Hub server restarted — reconnected”);
   - 로그 `tui hub instance changed`에 두 id와 `interrupted` 기록.
3. `lastInstanceId = id ?? lastInstanceId`.
4. `if (streamConnections > 1) resyncAfterReconnect()`.

같은 instance에 단순 재연결할 때는 이 store들을 비우지 않는다(서버 생존, 연결만 끊김). busy 세션 수 계산이 그 시점에 어려우면 `reportDown` 시점에 미리 세어 두고, 최악의 경우 일반 토스트만 보여준다.

`HubStatusProvider`는 이미 `server.connected`에서 `sdk.client.global.health()`를 호출한다(`hub-status.tsx:46-61`). `sync.tsx`가 별도로 health를 다시 호출하지 않도록, `HubStatusProvider`가 `pid`/`instanceId`/`startedAt`을 노출하고 `SyncProvider`가 그 값을 구독하게 하거나, 공용 `fetchHubHealth()` helper를 한 번만 호출하고 resync 전에 기다리게 한다. 생성 SDK를 쓰는 경우 `packages/sdk/js/src/v2/gen/types.gen.ts`의 `GlobalHealthResponses`(`:7262-7270`)에는 현재 `healthy`/`version`만 있으므로 `pid`/`instanceId`/`startedAt`(및 누락된 `newerVersion`)를 반영해 재생성하거나, `hub-status.tsx`의 `parseHubHealth`처럼 `unknown`으로 파싱한다.

---

## 8. TUI UX와 관측성

### 8.1 사용자에게 보이는 상태

| 복구 단계 | 배너(세션+홈) | 토스트/기타 |
|---|---|---|
| `idle` | 없음 | 없음 |
| `checking` | 선택: “Hub connection lost — checking…” (3초 지연) | 없음 |
| `restarting` | “Hub server not responding — restarting (attempt N/3)…” | 없음 |
| `waiting` | “Hub server started — reconnecting…” | `reportUp` 시 “Hub server restarted — reconnected.” |
| `paused` | “Hub auto-restart paused until HH:MM (3 attempts in 10 min). Last error: …” | palette hint: “Restart hub server” |
| `blocked` | 이유별: `unauthorized` “Hub rejected this terminal’s password”; `foreign` “Port 4310 is used by another program”; `hung` “Hub is not responding (not killed)”; `unhealthy` “Hub is unhealthy”; `notify` “Hub auto-restart is notify-only”; `disabled` “Auto-restart disabled” | 없음 |
| `off` | 없음 | 없음 |

구현 지점:
- 새 `packages/tui/src/context/server-status.tsx`(`hub-status.tsx:38-81` 패턴)가 `ServerControl`을 구독하고 `state()`를 노출. provider는 `app.tsx`의 `HubStatusProvider` 근처(`app.tsx:303-310`)에 wrap.
- 새 `packages/tui/src/component/server-status-banner.tsx`(`hub-version-banner.tsx` 모델). `<HubVersionBanner />` 옆(`routes/session/index.tsx:1136`)과 홈 라우트에 렌더.
- 토스트는 기존 `useToast().show({ variant, message })` 패턴(`app.tsx:499`, `:433`; API `ui/toast.tsx:44-66`).
- 수동 재시도: command palette에 `server.restart`(“Restart hub server”, category “System”) 추가(`app.tsx:110-144` command list, `:968-976` command object 패턴); `run: () => control?.retry()`. 기본 keybind 불필요. hub mode가 아니면 no-op.
- 서버 소실 시 TUI를 종료하지 않는다. 초기 mount의 `bootstrap` fatal만 유지.

### 8.2 로그 (`opencode.log`, `TuiLog`, `util/log.ts:13-41`)

| 이벤트 메시지 | 레벨 | 필드 |
|---|---|---|
| `tui hub link lost` | warn | `url, reason, code, message?, attempt, consecutiveFailures, receivedEvents, lastEventAgeMs` |
| `tui hub probe` | info/warn | `state, probeMs, instanceId?, pid?, version?, status?` |
| `tui hub restart begin` | info | `port, attempt, attemptsInWindow, consecutiveFailures, settingsSource, managerKind, oldInstanceId, oldPid` |
| `tui hub restart ready` | info | `port, attempt, pid, instanceId, version, startupMs` |
| `tui hub restart failed` | warn | `port, attempt, kind ("spawn-error"|"health-timeout"), message, elapsedMs` |
| `tui hub recovery paused` | warn | `attemptsInWindow, windowMs, pausedUntil, lastError` |
| `tui hub recovery blocked` | warn | `code, url, status?, instanceId?` |
| `tui hub recovery blocked-cleared` | info | `code` |
| `tui hub reconnect wake` | info | `attempt, waitedMs` |
| `tui hub instance changed` | info | `previousInstanceId, instanceId, interrupted` |
| `tui hub recovery manual retry` | info | `pid, runId` |

헤더·비밀번호·전체 요청 객체·환경변수는 절대 로그에 남기지 않는다. 기존 5분 주기 `tui event stream health` 로그(`sdk.tsx:241-247`)에 새 stats 필드를 추가한다.

### 8.3 지표 (stats 카운터)

`EventStreamStats`(`sdk.tsx:13-20`) 확장: `downs`, `restartRequests`, `restartsStarted`, `restartsSucceeded`, `restartsFailed`, `waits`, `lastDownReason`, `lastRestartAt`, `lastInstanceId`. 주기 health 로그와 `sdk.stats`로 노출. 외부 metrics backend는 도입하지 않는다.

### 8.4 진단용 상태 파일

- `~/.local/state/opencode/hub-<port>.json` — registry/identity/manager (§6.1)
- `~/.local/state/opencode/hub-<port>-recovery.json` — breaker/attempt/last error (§5.3)
- `~/.local/state/opencode/locks/<hash>.lock` — `Flock` (기존)
- 선택: 상태 전이 때 `~/.local/state/opencode/hub-<port>-status.json`에 `{phase, attemptsInWindow, pausedUntil, lastError, updatedAt, guardianPid}` 기록(향후 `scripts/diagnose-opencode-env.ps1`가 읽을 수 있음). 모두 atomic write; 실패는 로그만 남기고 복구를 막지 않는다(lock 자체 제외).

---

## 9. Windows 특이 사항

- **현재 spawn 형태**(`hub.ts:113-145`): Windows에서 TUI는 `powershell.exe -NoProfile -NonInteractive -Command "Start-Process -FilePath <execPath> -ArgumentList 'serve','--hostname','127.0.0.1','--port','4310' -WorkingDirectory <home> -WindowStyle Hidden"`을 `stdio:"ignore"`, `windowsHide:true`로 실행. 경로 따옴표는 `hub.ts:129-140`에서 doubling. POSIX는 `spawn(execPath, args, {detached:true, stdio:"ignore", env})` 후 `.unref()`. **이 코드를 그대로 재사용**하고 두 번째 spawn 구현을 만들지 않는다. spawn child에 `error` 리스너를 추가하고, PowerShell child가 비정상 종료하면 exit code를 로그로 남긴다.
- **프로세스 트리**: PowerShell이 허브를 띄우고 즉시 종료하므로 허브의 부모는 쓸모없다. 허브가 죽으면 MCP stdio 서버, PTY shell, LSP, 플러그인 자식이 orphan될 수 있다. 기존 정리는 `Win32_Process.ParentProcessId` BFS로 명시적 ID를 죽인다(`opencode-crash-cleanup.ps1:84-115`, `:128-145`). 이 설계는 재시작 시 orphan 정리를 호출하지 않는다(부모 종료 후 `ParentProcessId`는 재사용 PID를 가리킬 수 있고 이름 기반 sweep은 금지). 필요하면 기존 명시적 PID crash-cleanup 경로에만 맡긴다.
- **Job object**: kill-on-close Job Object에 허브를 넣지 않는다(허브는 TUI보다 오래 살아야 함). TUI가 outer terminal/IDE job에 들어 있으면 detached `Start-Process` child가 job을 상속할 수 있으나 기존 동작을 바꾸지 않는다. 조정은 health + Flock + registry로 한다.
- **PID 재사용**: 자동 복구는 PID를 kill에 쓰지 않는다. identity는 `/global/health`의 `instanceId`(8자 `runID`). `pid`는 표시/로그용. 미래 kill 단계가 승인되면 `pid` + process creation time vs health `startedAt` + command line(`Win32_Process.CommandLine`에 `serve`, `--port <port>`) 확인 후 `Stop-Process -Id`; 아니면 거부(§6.5).
- **콘솔/시작 가시성**: 허브 stdout/stderr는 `stdio:"ignore"`와 숨김 콘솔로 버려진다. `serve.ts:35`의 `console.log("opencode server listening...")`은 보이지 않는다. 시작 실패는 health timeout으로만 드러난다. 완화: `serve.ts`와 새 허브 경로에 구조화 로그 `Effect.logInfo("hub server listening", {port, pid, instanceId, version})` 추가 + 가디언의 `spawn-error`/`health-timeout` 로그. stdout pipe에 의존하지 않는다(pipe buffer deadlock 위험; 기존 supervisor는 파일 복사로 회피).
- **시작 지연/Defender**: PowerShell + Bun/OpenCode boot + plugin/MCP init + Windows Defender/EDR로 수 초 걸릴 수 있다. health 예산 45초(초기 connect는 90초 예산 존재, `hub.ts:14`); 500ms poll.
- **방화벽/포트**: 허브는 loopback `127.0.0.1`만 bind하므로 inbound 방화벽 규칙 무관. 감지는 TCP connect가 아니라 HTTP health. 비HTTP 리스너는 연결은 되고 hang → `hung`으로 분류해 알림만. 누군가 non-loopback hub hostname을 설정해도 probe는 `hub.url`로 하고 spawn은 기존처럼 127.0.0.1.
- **PowerShell BOM**: 1차에서는 `.ps1`을 추가하지 않는다. 나중에 추가하면 UTF-8 BOM(저장소 규칙).
- **Windows lock**: `Flock`은 디렉터리 `mkdir` 원자성 + heartbeat mtime + token 파일을 쓰므로 NTFS에서 동작(`flock.ts:148-272`).
- **PATH/binary**: `process.execPath`(+ bun이면 `process.argv[1]`)로 spawn해 PATH 조회를 피하고 TUI가 실행 중인 정확한 binary를 쓴다(`hub.ts:114-116`).

---

## 10. 실패 모드와 복구

| # | 실패 | 감지 | 시스템 동작 | 사용자/운영자 복구 |
|---|---|---|---|---|
| F1 | 허브 프로세스 사망(관측 사례) | SSE ECONNRESET→ECONNREFUSED; health refused ×2 | hub mode(`auto`)면 자동 재시작; 재연결+resync | 성공 시 없음; 토스트에 중단 수 |
| F2 | 허브 hung(포트 열림, 무응답) | 30초 stall; health timeout | `blocked/hung`; kill/spawn 없음 | 수동 재시작 또는 대기; 건강해지면 TUI 재연결 |
| F3 | 허브 crash loop(잘못된 config/plugin) | spawn→health up→down 반복 | 10분에 3회 공유; backoff; 후 `paused` | config 수정; palette “Restart hub server” |
| F4 | 포트에 다른 프로그램 | health `foreign`/`unhealthy` | `blocked`; spawn/kill 없음 | 해당 프로그램 소유자 수동 처리; 포트 비면 다음 check에서 복구 |
| F5 | 인증 불일치(401) | health 401 | `blocked/unauthorized`; spawn 없음 | 일치하는 `OPENCODE_SERVER_PASSWORD` 설정, TUI 재시작 |
| F6 | 두 TUI 경쟁 | 동시 down 보고 | Flock + 재probe → spawn 1회 | 없음 |
| F7 | spawn 조용히 실패(PowerShell 없음, exe 경로 오류) | child `error` 이벤트 또는 health timeout | attempt 계산; backoff; 결국 `paused` | `tui hub restart failed` 로그 확인; 수정 후 수동 retry |
| F8 | 허브는 up, SSE 재연결 안 됨 | health up; 15초 내 reportUp 없음 | re-wake; 추가 spawn 없음 | 지속되면 network/proxy/host 확인; SSE 루프 계속 |
| F9 | 복구 중 TUI 종료 | 프로세스 사망 | Flock 30초 후 stale; detached 허브 생존 | 다음 TUI attach; 다음 check 진행 |
| F10 | registry/recovery JSON 손상/누락 | parse error | 로그 후 없는 것으로 취급; hub mode(`auto`)면 계속; `notify`/`off`는 정책대로 | 파일은 재생성 가능; 삭제 안전 |
| F11 | outage 중 idle-upgrade restart | 둘 다 lock 사용 | spawn 1회; 둘 다 연결 | 없음 |
| F12 | DB write 중 허브 사망 | SQLite WAL rollback on open | 새 허브가 DB open; 부분 turn 가능 | 마지막 prompt 재전송; 로그 확인 |
| F13 | 외부 killer가 새 허브를 계속 죽임 | health up→down 반복 | breaker 3/10분; UI paused; 사건 재발 가능 | killer 수정(범위 밖); TUI는 생존·보고 |
| F14 | 디스크 가득/로그 쓰기 실패 | guardian fs error | 로그 유실 가능; lock/health 로직은 계속; guardian은 throw하지 않음 | 디스크 확보 |
| F15 | health up 후 나중에 unauthorized(다른 env로 재시작) | 다음 probe 401 / SSE 실패 | `blocked`; 싸우지 않음 | 비밀번호 맞춤 |
| F16 | 서로 다른 버전의 TUI가 동시에 복구 경쟁 | 둘 다 down 감지, 한쪽만 lock 획득 | 먼저 lock을 잡은 TUI의 binary로 허브 1개 재기동. 1차에서는 버전 협상을 하지 않음; 새 TUI가 시작될 때 기존 idle-upgrade 경로가 구 허브를 교체 | 혼재 버전을 쓰지 않거나, 필요하면 2차에서 버전 협상 추가 |

가디언의 모든 async 진입점은 try/catch → 로그+상태 전이로 감싼다. 복구 실패가 TUI 프로세스를 crash시켜서는 안 된다.

---

## 11. 보안 고려사항

- **로그/상태에 비밀 없음**: `headers`(Basic auth, `OPENCODE_SERVER_PASSWORD`에서 파생, `server/auth.ts`)는 메모리에만. registry/recovery/status JSON에는 port, pid, instanceId, version, 타임스탬프, manager pid/runId만. 로그 필드에 헤더/env 값 금지.
- **허브 모드는 비밀번호 필수**(`hub.ts:155-159`). 가디언도 startup auth headers가 없으면 spawn을 거부한다.
- **Loopback 전용**: spawn 명령은 `--hostname 127.0.0.1` 고정(`hub.ts:114`), 포트는 검증된 정수(`hub.ts:67`). PowerShell 명령에 들어가는 사용자 제어 문자열은 검증된 포트와 이미 쓰는 binary path뿐. 기존 quoting 재사용; 새 shell interpolation 금지.
- **재시작 경로에 프로세스 종료 없음** → PID 재사용/권한 상승/타 사용자 kill 위험 없음. `Stop-Process -Name`, `taskkill /IM`, `pkill -f` 금지.
- **로컬 spoof**: `/global/health`는 인증된 identity 증명이 아니다(로컬 프로세스가 흉내 가능). 설정 포트를 이미 점유한 로컬 프로세스는 우리가 kill하지 않는다. spoof는 attach 또는 재시작 skip 정도만 가능. `instanceId`는 identity/진단용이지 trust용이 아니다.
- **로컬 DoS/crash loop**: 공유 3회/10분 breaker + lock + debounce로 제한. 악성 로컬 프로세스가 허브를 죽여도 10분에 최대 3회 spawn; TUI가 paused 상태를 표시.
- **Lock 무결성**: `Flock` token-checked release로 재획득 lock 삭제 방지; lock dir 700; state dir per-user(`global.ts:25`). Registry는 atomic temp+rename; 손상돼도 ownership hint만 영향, spawn 명령에는 영향 없음.
- **새 네트워크 접근 없음**: probe/health는 loopback HTTP. 401 응답 body는 로그하지 않고 status만.

---

## 12. 테스트 계획

새 로직은 모두 의존성 주입(`HubConnectDeps` `hub.ts:35-49`, `hub.test.ts:12-46` 스타일). 단위 테스트는 실제 OpenCode 프로세스를 시작/kill하지 않는다. 어떤 테스트도 `Stop-Process -Name`/`taskkill`을 쓰지 않는다.

### 12.1 단위 테스트 — 복구 코어 (`packages/opencode/test/cli/tui/hub-recovery.test.ts`, 신규)

| ID | 설정 | 기대 |
|---|---|---|
| U01 | down → probe refused, refused → hub mode(`auto`) → fake spawn이 health up 표시 | spawn 1회; `checking→restarting→waiting`; `wake()` 1회; registry에 새 instanceId/pid |
| U02 | probe refused 후 confirm에서 up | spawn 0; `wake()`; idle 복귀 |
| U03 | probe 401 | spawn 0; `blocked unauthorized` |
| U04 | probe `foreign`, `unhealthy` | spawn 0; blocked 코드 |
| U05 | probe timeout(`hung`) | spawn 0; blocked `hung`; kill 호출 없음(kill API 자체가 없음) |
| U06 | env-only + registry 없음 | auto 기본이면 spawn 1; `OPENCODE_HUB_RECOVERY=notify`면 spawn 0, `blocked notify` |
| U07 | breaker: spawn 3회, health timeout | 4번째 evaluate → `paused`, `pausedUntil` = oldest+window; window 후 half-open 1회 |
| U08 | paused 중 `retry()` | lock 안에서 attempt 이력 초기화; 다음 evaluate에서 spawn |
| U09 | 5분 stable up | `stableAt` 기록; 그 이전 attempts 무시 |
| U10 | lock을 다른 소유자가 보유(acquire timeout) | spawn 없음; health poll; up이면 `wake()`; 끝까지 아니면 backoff, attempt 미계산 |
| U11 | spawn throw / health never up | attempt 기록; `lastError`; backoff 2s/4s/8s… cap 30s(±jitter); max에서 paused |
| U12 | registry/recovery JSON 손상 | 로그; hub mode면 계속 허용; crash 없음 |
| U13 | `OPENCODE_HUB_RECOVERY=off`/`notify` | off: check 없음; notify: probe/log/UI만, spawn 0 |
| U14 | `hubSettings()` | file/env/invalid(`hub.ts:55-69`); 기존 `hubPort()` 테스트 통과 |
| U15 | `connectHub` 이중 start | 동시 `connectHub()` 2개 + 실제 temp `Flock`: `start` 1회; 둘 다 `up` |
| U16 | `connectHub` 첫 spawn이 health up 전에 죽고 두 번째 spawn은 up | 90초 예산 안 bounded retry; 최종 spawn 1회 성공; 3회 초과 시 실패 |
| U17 | `OPENCODE_HUB_RECOVERY=notify`에서 TUI 시작 시 허브가 down | `connectHub()` 초기 기동은 기존대로 수행; TUI 실행 후 사후 복구만 spawn 0 |

### 12.2 단위 테스트 — TUI SSE/복구 연결 (`sdk-sse.test.tsx` 확장, `server-recovery.test.tsx` 신규)

| ID | 설정 | 기대 |
|---|---|---|
| T01 | fake SSE가 관측과 같은 `ECONNREFUSED` TypeError 반환 | `reportDown`에 `code="ECONNREFUSED"`; 기존 재연결 계속; stats `downs` 증가 |
| T02 | 스트림 종료(`reason ended`) | `reportDown` `code="ended"` |
| T03 | heartbeatTimeout 초과 무음 | drop; `reportDown` `code="stalled"`(기존 stall 테스트 확장) |
| T04 | 30초 backoff 중 `wake()` 호출(작은 retry 상수/fake timer) | 다음 연결 시도가 즉시 시작 |
| T05 | 재연결 후 첫 이벤트 | `reportUp` 1회; `streamConnections > 1`이면 `resyncAfterReconnect` 실행(기존 `sync-reconnect.test.tsx`) |
| T06 | instance 변경: health 전 `abc`, 후 `def`, busy 2개 | `permission/question/session_status` clear; 토스트 2 interrupted; resync |
| T07 | 같은 instance 재연결 | store clear 없음 |
| T08 | 주기 health 로그에 stats 필드 존재 | 필드 존재 |
| T09 | `serverControl` prop 없음(worker/`--port`/구 wiring) | 오늘과 동일 동작 |
| T10 | `restarting` 중 `reportUp` 도착 후 health poll이 `up`을 봄 | 상태가 `waiting`에 머물지 않고 `idle`로 전환; stable timer 시작; 추가 spawn 없음 |

### 12.3 통합 테스트 (실제 로컬 `opencode` binary, 임시 포트; 기록된 PID만 kill)

| ID | 시나리오 | 기대 |
|---|---|---|
| I01 | 임시 포트에 허브 시작, `ServerControl` 연결 TUI/SSE 클라이언트 시작, registry pid만 kill 후 재생성 | 예산 내 같은 포트 새 허브; health up, 새 pid/새 instanceId; 포트당 허브 프로세스 1개(health pid와 command line로 확인, kill 아님) |
| I02 | `ServerControl` 2개(두 프로세스 또는 두 코어) 동시 트리거 | spawn 1회/새 pid 1개; 둘 다 복구 |
| I03 | 포트에 foreign HTTP 서버(`200 ok` on `/global/health`) | spawn 0; `blocked foreign`; 포트 소유자 무손상 |
| I04 | 허브가 TUI 헤더와 다른 `OPENCODE_SERVER_PASSWORD` | 401; `blocked unauthorized`; spawn 0 |
| I05 | 즉시 종료하는 spawn stub 반복 | attempt 기록; 3회 후 breaker pause; window 전까지 spawn 없음 |
| I06 | 세션 지속성: kill 전 완료 메시지가 있는 세션 생성; 재시작 후 목록/sync | 같은 세션/메시지 id; 대화 열림; resync 로그에 세션 수 |
| I07 | 허브 down 상태에서 TUI 시작 + guardian 활성 | 허브 1개; 둘 다 attach |

예상 명령(현재 통과 주장 아님): `packages/opencode`에서 `bun test test/cli/tui/hub.test.ts test/cli/tui/hub-recovery.test.ts`; `packages/tui`에서 `bun test --timeout 30000 test/context/sdk-sse.test.tsx test/context/server-recovery.test.tsx`; 양쪽 typecheck.

### 12.4 수동 Windows 시나리오와 acceptance criteria

| ID | 수동 단계 | 통과 조건 |
|---|---|---|
| M01 | 허브 + TUI 2개 실행; registry에서 허브 pid 확인 후 `Stop-Process -Id <기록된 pid>` 1회(이름 아님) | 두 TUI가 restarting 후 재연결; 새 허브 health pid 다름, instanceId 새 값; 로그에 begin/ready; 포트당 허브 프로세스 1개 |
| M02 | 같은 상황에서 2분 안에 4회 kill | 3회 후 paused 배너; window 안 4번째 spawn 없음; palette retry 동작 |
| M03 | 활성 turn 1개 중 허브 kill | 세션 목록/메시지 유지; 오래된 permission prompt 제거; 토스트 1 interrupted; 자동 재개 없음 |
| M04 | 무관한 리스너가 포트 점유; 허브 kill | blocked/foreign 배너; 리스너 무손상; spawn 없음 |
| M05 | 허브 실행 중 TUI 둘 다 닫고 다음 날 TUI 열기 | 허브 생존; TUI attach(기존 동작) |
| M06 | `OPENCODE_HUB_RECOVERY=off`; 허브 kill | TUI는 기존처럼 SSE 재연결만 |
| M07 | 이 PC에서 시작/재시작 시간 측정 | cold start 기록; 45초 예산 내인지 확인(일관되게 느리면 기본값 조정) |

Acceptance criteria:
1. hub mode(`auto`) + 기본 env에서 허브 1회 사망 시 같은 포트에 새 허브 정확히 1개, spawn 시작 후 45초 내; 정상 재연결(wake 포함)이 30초 SSE 백오프를 기다리지 않음.
2. 복구 코드 경로에 프로세스 kill 호출 0; 코드/테스트/문서에 이름 기반 kill 없음.
3. 전역 10분에 3회 spawn; paused 상태 UI 표면과 수동 retry 존재.
4. `unauthorized`, `foreign`, `unhealthy`, `hung`에서는 재시작 없음.
5. 동시 TUI/시작 경쟁에서 중복 허브 없음.
6. 재시작 후 선택 세션과 저장된 메시지가 렌더됨; 중단 수 표시; 오래된 permission/question prompt는 instance 변경 시에만 정리.
7. `tui hub *` 로그와 stats가 모든 전이를 노출; 로그/상태에 비밀 없음.
8. 기존 hub/TUI 테스트·typecheck green; 플러그인/MCP/에이전트/정책 변경 없음.

---

## 13. 변경 예상 파일/모듈

### 13.1 fork (`opencode-bun144-thinking-effort`)

| 경로 | 변경 | 앵커/비고 |
|---|---|---|
| `packages/opencode/src/cli/tui/hub.ts` | `hubPort()`가 settings source(`file`/`env`) 노출; `probeDetailed()` 추가; `start()`에 누락된 `error` 리스너; `Flock`을 쓰는 `startHubExclusive()`; `connectHub()` start/upgrade-restart start를 공유 lock 경유로; `Hub`/`connectHub` 반환에 `port`/`settingsSource` 포함; health up 후 registry 기록; 타입 export. | `hub.ts:55-69`, `:71-84`, `:113-145`, `:148-220`; `HubConnectDeps`(`:35-49`) 유지 + `lock`/`registry`/`now` deps 주입. |
| `packages/opencode/src/cli/tui/hub-recovery.ts` (신규) | `ServerControl` 구현: debounce, 2회 probe, 정책, lock, attempt window, spawn, health wait, registry/recovery/status 파일, wake, retry, 상태 구독. | `hub.ts` 의존; 주입 가능 deps; log callback. |
| `packages/opencode/src/cli/cmd/tui.ts` | `hub` 존재 시 `connectHub()`가 돌려준 `port`/`settingsSource`로 `createHubServerControl({port, url, headers, settingsSource, runId})` 생성; `run()`에 `serverControl` 전달; worker/external 모드는 그대로. | `tui.ts:252-262`, `:291-306`, `:330-356`. |
| `packages/opencode/src/server/hub-state.ts` | `instanceId`(`runID`), `startedAt`, `pid`를 `versionInfo()`/snapshot에 추가. | `hub-state.ts:9-13`, `:48-50`; `runID` import(`core/observability/shared.ts:1`). |
| `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts` | health 응답에 `pid`, `instanceId`, `startedAt` 반환. | `handlers/global.ts:80-87`. |
| `packages/opencode/src/server/routes/instance/httpapi/groups/global.ts` | `GlobalHealth`에 선택 필드 추가. | `groups/global.ts:12-16`. |
| `packages/opencode/src/cli/cmd/serve.ts` | 구조화 로그 `hub server listening`(`port`, `pid`, `instanceId`, `version`); 기존 동작 유지. | `serve.ts:20-35`. |
| `packages/sdk/js/src/v2/gen/types.gen.ts` (generated) | `GlobalHealthResponses`에 `pid`/`instanceId`/`startedAt`/`newerVersion` 반영(재생성). | 현재 `types.gen.ts:7262-7270`에는 `healthy`/`version`만 있음. |
| `packages/tui/src/context/sdk.tsx` | `ServerControl`/`LinkDownInfo`/`RecoveryState` 타입 export; 실패 후 down 보고, 첫 이벤트에서 up 보고; sleep을 interruptible로 만들고 `wake` 노출; stats 확장; `serverControl` prop; stall/error/ended에서 wake 보고. | `sdk.tsx:9-24`, `:53-60`, `:140-238`, `:241-263`. |
| `packages/tui/src/context/server-status.tsx` (신규) | `ServerControl` 상태 구독 context/provider(`hub-status.tsx:38-81` 패턴). | `app.tsx` provider wiring. |
| `packages/tui/src/component/server-status-banner.tsx` (신규) | 단계/메시지 배너(`hub-version-banner.tsx` 스타일). | `routes/session/index.tsx:1136` 및 홈. |
| `packages/tui/src/app.tsx` | `TuiInput`에 `serverControl?: ServerControl`; `ServerStatusProvider` wrap; `server.restart` command list/command 정의 추가. | `app.tsx:147-159`, `:303-310`, `:110-144`, `:968-976`. |
| `packages/tui/src/context/sync.tsx` | `server.connected`에서 `instanceId` 비교; 변경 시 임시 store 정리 + 토스트; 기존 `resyncAfterReconnect` 유지. `HubStatusProvider`와 health 요청이 중복되지 않도록 공용 helper/노출 값 사용. | `sync.tsx:178-199`, `:477-582`; `hub-status.tsx:46-61`. |
| `packages/tui/src/context/hub-status.tsx` | `parseHubHealth`에 `pid`/`instanceId`/`startedAt` 추가; `server.connected` health 결과를 공유/노출해 `sync.tsx`가 중복 요청하지 않게 함. | `hub-status.tsx:22-28`, `:46-61`. |
| `packages/tui/package.json` | 선택: CLI 코어가 `TuiLog`를 직접 쓰려면 `./util/log` export; 아니면 log callback 전달. | exports 목록. |
| 테스트 | 신규 `packages/opencode/test/cli/tui/hub-recovery.test.ts`; `hub.test.ts` 확장; `packages/tui/test/context/sdk-sse.test.tsx` 확장; 신규 `server-recovery.test.tsx`; `sync-reconnect.test.tsx` 확장; health 필드 assertion `packages/opencode/test/server/httpapi-global.test.ts`. | 기존 패턴; 단위 테스트에서 실제 프로세스 kill 없음. |
| `docs/PROJECT.md` | hub recovery 상태 머신, env 플래그, registry 파일, health 필드 문서화. | hub 섹션 15~17. |

### 13.2 config repo (`opencode-config`)

| 경로 | 변경 |
|---|---|
| 새 운영 문서(예: `docs/15-hub-auto-restart.md` 또는 본 문서) | 요구사항, env 플래그, 상태 파일, 수동 복구, supervisor와의 관계. |
| `docs/13-opencode-supervisor.md` / `docs/01-model-and-versions.md` | 한 문단 cross-reference: supervisor는 TUI 세션 복구, hub guardian은 허브 복구; 혼동 금지. 릴리스 후 fork commit/version 기록 갱신. |
| `README.md` | env 플래그/동작이 사용자 노출이면 “Hub auto-restart” 짧은 절 추가(저장소 규칙: 새 동작 문서화). |
| `scripts/deploy/manifest.json` | in-fork 변경은 새 entry 불필요(`opencode-fork`가 binary 설치, `manifest.json:226-241`). 2차에서 외부 watchdog script/task를 추가할 때만 optional `service` entry 필요(`opencode-supervisor` 패턴, `manifest.json:443`). |
| `scripts/opencode-supervisor*.ps1`, `scripts/opencode-crash-cleanup.ps1`, `scripts/install-opencode-supervisor.ps1` | **1차에서 변경하지 않음.** 참고만(launcher/pid/backoff/descendant 패턴). |
| `.opencode/plugins/*` | 변경 없음. `opendeepwiki-agent-autostart.js` 무변경. `crash-checkpoint.js`는 부재 상태이며 이 설계에서 새로 도입하지 않음. |

---

## 14. 롤아웃, 롤백, 하지 말아야 할 것

### 14.1 롤아웃

1. **Stage 0 — 서버 identity(하위 호환)**: `/global/health`에 `pid`/`instanceId`/`startedAt` 추가 + listening 로그; 기존 `scripts/install-opencode.ps1`(`opencode-fork` manifest entry)로 fork 재빌드/설치. 구 TUI는 추가 필드를 무시; 새 TUI는 구 허브 필드 부재를 허용.
2. **Stage 1 — observe-only**: 감지, probe 분류, registry/recovery 파일, UI 배너, 로그, wake를 배포하되 첫 빌드에서는 env `OPENCODE_HUB_RECOVERY=notify`로 관찰한다(최종 기본값은 `auto`; Stage 2에서 기본값을 auto로 전환). 실제 기록된 PID kill로 분류/UI가 맞고 spawn이 없는지 확인.
3. **Stage 2 — hub mode auto 활성**: 기본 `auto`; Windows에서 M01~M04 수동 시나리오; `tui hub *` 이벤트 관찰. `docs/PROJECT.md`/`docs/01-model-and-versions.md`의 버전/commit 기록 갱신.
4. **Stage 3 — 범위 밖(구현하지 않음)**: TUI 없이 복구하는 외부 watchdog/예약 작업은 사용자 요구 범위 밖이므로 이번 설계/구현에서 제외한다. 향후 별도 요청이 있으면 같은 코어로 `opencode hub ensure|status|retry`를 노출할 수 있다(그때 `.ps1`은 UTF-8 BOM + `deploy/manifest.json` entry + `deploy-all -Verify` FAIL=0).
5. 허브 시작/업그레이드 흐름은 공유 lock 경유 외에는 바꾸지 않는다. `/global/hub/restart` 의미 유지(`hub-state.ts:78-89`).

### 14.2 롤백

- 런타임 kill switch: 터미널 env에 `OPENCODE_HUB_RECOVERY=off`(또는 `notify`) 설정 후 TUI 재시작. fork 재빌드 불필요. env는 TUI/가디언 시작 시 한 번 읽음.
- 바이너리 롤백: `scripts/install-opencode.ps1`로 이전 fork commit 재설치; 허브/TUI 재시작은 사용자 동작.
- 상태: `hub-<port>.json`, `hub-<port>-recovery.json`, `hub-<port>-status.json`, Flock dir는 추가적이며 남겨도/지워도 안전. 구 binary는 무시. DB migration/config schema 변경 없음.
- 새 health 필드가 클라이언트 문제를 일으키면 선택 필드이므로 `handlers/global.ts`/`groups/global.ts`/`hub-state.ts` 되돌리면 이전 응답.

### 14.3 구현자가 지켜야 할 hard rules (하지 말 것)

- **이름/이미지 이름 기반 kill 금지**: `Stop-Process -Name opencode*`, `taskkill /IM opencode*`, `Get-Process opencode | Stop-Process`, `pkill -f opencode`, `wmic process ... delete`, `bun`/`powershell` 매칭. 이번 사건의 원인이 잘못된 PID kill이었다. PID 기반 kill도 §6.5 증명 없으면 금지.
- **무한 재시작 루프 금지**: 모든 자동 복구 spawn은 Flock + 공유 3회/10분 window 경유. 초기 `connectHub()` spawn은 Flock + 90초 예산 내 최대 3회의 로컬 재시도. `while(true) spawn`, backoff 없는 retry 금지.
- **hung/foreign/unauthorized 서버 자동 kill 금지**: `/global/dispose`/`/global/hub/restart`를 복구 동작으로 호출하지 않는다(살아 있는 서버가 필요하기도 함).
- **pre-probe/lock 없는 spawn 금지**: SSE 오류를 사망 증거로 취급하지 않는다(health probe가 진실).
- **기존 기능 축소/비활성 금지**: `--pure`, 플러그인/MCP 비활성, subagent 제한, Verifier-Sisyphus 변경 금지.
- **TUI 수명주기 건드리지 않기**: 서버 소실 시 TUI exit/restart 금지; reconnect에서 `bootstrap` fatal 금지; 저장 세션 데이터 삭제 금지; 중단 세션 자동 재개 금지.
- **`opencode-supervisor.ps1`를 허브 감시용으로 개조하지 않기**(continue prompt 주입과 TUI child 복구가 섞임); `opencode-crash-cleanup.ps1` 의미 변경 금지.
- **포트 4310 하드코딩 금지**: 항상 `hub.json`/`OPENCODE_HUB` 해석(`hub.ts:55-69`).
- **`OPENCODE_SERVER_PASSWORD`/Authorization 헤더 저장·로그 금지**; registry/state 파일에 비밀 금지.
- **spawn 오류 삼키지 않기**(현재 `spawn(...).unref()`에 error listener 없음 — 고칠 gap). 허브 stdout에 진단 의존 금지.
- **1차에서 Windows 서비스/외부 데몬 추가 금지**; 새 의존성 추가 금지(Flock, fetch, fs는 이미 있음).
- **범위 확대 금지**: worker mode(`--port`/`--hostname`/embedded), `opencode run` 복구는 이번 변경에서 제외; 변경 목록은 §13으로 제한.

---

## 15. 구현 전 확인이 필요한 결정 (요약)

1. **Q1**: `hub.json` 관리 허브는 사용자가 수동으로 멈춘 경우에도 자동 재시작할지(기본: 예, `notify` opt-out).
2. **Q2**: `OPENCODE_HUB` env-only 로컬 허브도 auto 기본으로 재시작하는 것 확인(권장: 예; `notify` opt-out).
3. **Q3**: 임계값 — 3회/10분, health wait 45초, debounce 1.5초, stable reset 5분.
4. **Q7**: `/global/health`에 `pid`/`instanceId`/`startedAt` 선택 필드 추가.
5. **Q4**: 수동 “Restart hub server” palette command를 지금 넣을지.
6. **Q6**: TUI 없을 때 복구하지 않는다(요구 범위 밖). 외부 watchdog/예약 작업은 구현하지 않는다.

---

## 부록 — 핵심 코드 앵커

- 허브 모드/포트: `packages/opencode/src/cli/tui/hub.ts:55-69`
- health probe: `hub.ts:71-84`
- spawn: `hub.ts:113-145`; connectHub: `hub.ts:148-220`
- TUI hub wiring: `packages/opencode/src/cli/cmd/tui.ts:252-262`, `:291-306`, `:330-356`
- SSE reconnect: `packages/tui/src/context/sdk.tsx:140-238`; backoff `:103-104`, `:222-233`; health log `:240-248`
- reconnect resync: `packages/tui/src/context/sync.tsx:178-199`
- health route: `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:80-87`; schema `.../groups/global.ts:12-16`
- hub restart gate: `packages/opencode/src/server/hub-state.ts:78-89`; `packages/opencode/src/cli/cmd/serve.ts:20-37`
- Flock: `packages/core/src/util/flock.ts:127-272`, `:310-346`; state dir `packages/core/src/global.ts:9,25,35`
- runID: `packages/core/src/observability/shared.ts:1`
- 기존 테스트 패턴: `packages/opencode/test/cli/tui/hub.test.ts:12-46`; `packages/tui/test/context/sdk-sse.test.tsx:23-63`
- supervisor(참고, 변경 안 함): `scripts/opencode-supervisor.ps1:530-582`, `:584-631`; `scripts/opencode-supervisor-start.ps1:78-119`
- autostart lock 패턴(참고): `.opencode/plugins/opendeepwiki-agent-autostart.js:441-568`


---

## 부록 B — 검토 이력 및 반영 내역

- **1차 설계**: 서브에이전트 5개 병렬 분석(로그 포렌식, w09 kill 분석, TUI/서버 수명주기, supervisor 공백, Oracle 설계) 결과를 통합해 본 문서를 작성. 원본 조사 보고서는 `.opencode/state/econnrefused-2026-12-21/01-log-forensics.md`, `02-w09-kill-analysis.md`, `03-server-lifecycle.md`, `05-supervisor-gap.md`에 저장.
- **2차 검토(상태 전이·정책)**: `waiting`+`reportDown` 표/pseudocode 불일치, `restarting` 중 `reportUp`가 `waiting`에 갇히는 문제(`linkUp`/`wakeAndIdle`/T10), env-only 허브 notify-only 정책과 사용자 요구의 충돌(`auto` 기본으로 변경), `connectHub` 단발 spawn의 90초 대기 문제(bounded retry), spawn 오류 후 health wait 지속 문제(`failRestart`), 다중 버전 TUI 경쟁(F16), `ServerControl` 인터페이스 정의, `HubStatusProvider`와 health 요청 중복/SDK 타입 누락을 수정.
- **3차 검토(정책·타이머·breaker)**: `R7`/비목표 문구를 새 정책에 맞게 수정, hard rule의 “모든 spawn 공유 breaker”와 `connectHub` 초기 로컬 재시도의 충돌 분리, `failRestart`에서 breaker open 시 즉시 `paused` 처리, `onDown`의 stable timer 취소/`onUp`의 pending evaluate 취소 추가.
- **4차 검토(코드 API)**: `connectHub()` 반환에 `port`/`settingsSource` 포함, `Flock.release()`의 async 및 예외 처리 명시, `--mini`/`attach`를 비목표에 추가.
- **5차 검토(실코드 대조)**: `Flock.acquire`/`Lease.release` 시그니처, `Global.Path.state`, `hub.ts`의 `hubPort`/`probe`/`start`/`connectHub`, `TuiInput`/`SDKProvider`/`sync.tsx` store, `HubState.versionInfo`/health 스키마/`runID`, `types.gen.ts` 누락 필드를 확인. 이번 대조에서 추가 모순은 발견되지 않았고, 남은 것은 구현 전 확인 사항으로 §2.2·§10·§12.4에 기록.
- **참고 문서**: 원인 분석 `docs/2026-12-21-econnrefused-rootcause.md`, 전체 작업 백업 `docs/2026-12-21-vs-odw-work-backup.md`.
