# OpenCode Supervisor (crash recovery)

## 목적

OpenCode TUI/run 세션이 예기치 않게 죽었을 때, 마지막으로 완료된 tool·메시지 지점을 근거로 **세션을 자동 재개**하는 외부 감독자를 정의한다.

**핵심 원칙: 기존 opencode 소스는 수정하지 않는다.** `C:\Users\<user>\.opencode\bin\opencode.exe` 와 opencode 저장소 코드는 그대로 두고, 오직 **외부 도구(스크립트 + 프로세스 감시)와 플러그인 확장 지점(`.opencode/plugins/crash-checkpoint.js`)** 만 사용한다. 크래시 복구는 opencode 내부에 패치를 넣지 않고 바깥에서 감싸서 달성한다.

허브 모드 TUI 전용 자동 재시작은 이 감독자의 범위가 아니다. 위 "opencode 소스 미수정" 원칙과 `session.json`·`checkpoint.json` 복구 게이트도 외부 supervisor 에만 적용한다. fork 내부 허브 guardian 은 별도 메커니즘이며 `docs/15-hub-auto-restart.md` 에 정리한다.

## 구성 요소

| 구성 요소 | 절대 경로 | 역할 |
|---|---|---|
| 런처 (detached launcher) | `C:\Users\<user>\Desktop\work\opencode-config\scripts\opencode-supervisor-start.ps1` | 감독자를 분리·숨김 프로세스로 기동하고 `supervisor.pid` 를 기록한 뒤 즉시 반환한다 |
| 감독자 (watchdog) | `C:\Users\<user>\Desktop\work\opencode-config\scripts\opencode-supervisor.ps1` | `session.json` 의 argv 로 opencode 를 띄우고, 크래시 시 PHASE1/2/3 재개 시퀀스를 수행한다 |
| Continue 주입기 | `C:\Users\<user>\Desktop\work\opencode-config\scripts\opencode-continue.ps1` | 재개 메시지를 run/tui 두 경로로 주입한다 (아래 "Continue 주입" 참조) |
| 크래시 후 정리 | `C:\Users\<user>\Desktop\work\opencode-config\scripts\opencode-crash-cleanup.ps1` | 고아 프로세스 제거·stale `index.lock` 정리·대용량 로그 축약 (ORPHANS/GITLOCK/TRIM/BIGLOG) |
| 정기 유지보수 | `C:\Users\<user>\Desktop\work\opencode-config\scripts\opencode-housekeeping.ps1` | 오래된 세션 삭제·tool-output 정리·로그 로테이션 (opt-in, `-WhatIf` 지원) |
| WER dump 활성화 | `C:\Users\<user>\Desktop\work\opencode-config\scripts\enable-opencode-localdumps.ps1` | HKCU 에 `opencode.exe` LocalDumps 를 기록해 크래시 dump 를 남긴다 |
| 설치기 | `C:\Users\<user>\Desktop\work\opencode-config\scripts\install-opencode-supervisor.ps1` | STATE_DIR·`session.json`·Scheduled Task 를 멱등 설치한다 (감독자는 시작하지 않는다) |
| 검증기 | `C:\Users\<user>\Desktop\work\opencode-config\scripts\verify-opencode-supervisor.ps1` | 아래 C1–C5 를 각각 PASS/FAIL 로 판정한다 |
| 체크포인트 플러그인 | `C:\Users\<user>\Desktop\work\project\.opencode\plugins\crash-checkpoint.js` | `tool.execute.after`·`session.idle` 에서 `checkpoint.json` 을 원자적으로 갱신한다 |
| 상태 디렉터리 (STATE_DIR) | `C:\Users\<user>\Desktop\work\project\.opencode\state\supervisor` | `session.json`·`checkpoint.json`·`supervisor.log`·`.gitkeep` 을 둔다 |

STATE_DIR 산출물:

- `session.json` — 런처가 기록하는 실행 스펙(아래 참조). 다른 워커가 소유하며 플러그인은 쓰지 않는다.
- `checkpoint.json` — 플러그인이 기록하는 크래시 지점. `{"sessionId":"ses_...","lastCompletedTool":"<name>","lastMessageId":"<id>","updatedAt":"<ISO8601>"}`.
- `supervisor.log` — 감독자 이벤트 로그. 토큰: `CRASH_DETECTED`, `PHASE1_BEGIN`, `PHASE1_END`, `PHASE2_START`, `PHASE3_START`, `PHASE3_END`, `RETRY_BACKOFF`, `STOP`, `HOUSEKEEPING_DONE`.

## 크래시 처리 시퀀스 (PHASE1 / PHASE2 / PHASE3)

감독자는 대상 프로세스 종료를 감지하면 `supervisor.log` 에 `CRASH_DETECTED` 를 1회 남기고 다음 3단계를 순서대로 수행한다.

1. **PHASE1 (판독·고정)** — `PHASE1_BEGIN` … `PHASE1_END`.
   `checkpoint.json` 과 `session.json` 을 읽어 마지막 `sessionId`·`lastCompletedTool`·`lastMessageId` 를 확정한다. 두 파일이 없거나 손상되면 재개하지 않고 안전하게 중단한다.
2. **PHASE2 (재개 준비)** — `PHASE2_START`.
   확정된 `sessionId` 로 opencode 를 재기동할 인자(`argv`·`cwd`·`auto`·`mode`)를 `session.json` 에서 복원한다. 재기동 실패 시 `RETRY_BACKOFF` 토큰과 함께 지수 백오프로 재시도한다.
3. **PHASE3 (재기동·인계)** — `PHASE3_START` … `PHASE3_END`.
   재개된 세션에 마지막 체크포인트를 인계하고 정상 흐름으로 복귀한다. 완료 후 `HOUSEKEEPING_DONE` 으로 상태 파일을 정리하고, 재개가 더 이상 불가능하면 `STOP` 으로 종료한다.

감독자는 위 토큰만 로그에 기록하며, 각 토큰은 1회 이상 나타나야 한다(재시도 시 `RETRY_BACKOFF` 는 여러 번 가능).

## Continue 주입 (재개 메시지)

크래시 후 `opencode-continue.ps1` 이 재개 메시지(`<PromptText>`)를 세션에 주입한다. 메시지는 **위치 인자**로 넘긴다.

- **run 모드** — `opencode run -s <SessionId> --auto "<PromptText>"` (메시지는 위치 인자, `cwd` 는 `-ProjectDir`)
- **tui 모드** — `tmux new-session -d -s <name> -c <ProjectDir> "opencode -s <SessionId> --auto"` 후 `tmux send-keys -t <name> "<PromptText>" Enter`

## 실행 스펙 (`session.json`)

런처가 opencode 를 띄우기 직전에 `session.json` 을 기록한다. 스키마(다른 워커 소유, 플러그인은 읽기만):

```jsonc
{
  "argv": ["..."],        // opencode 실행 인자
  "cwd": "C:\\...",       // 작업 디렉터리
  "auto": true,           // --auto 여부
  "sessionId": "ses_...", // 재개 대상 세션
  "mode": "tui",          // "tui" | "run"
  "updatedAt": "<ISO8601>"
}
```

- `mode` 는 `tui` 또는 `run` 만 허용한다.
- `updatedAt` 은 매 기록마다 ISO8601 로 갱신한다.
- 감독자는 `session.json` 이 없으면 재개하지 않는다(실행 스펙이 없으면 안전하지 않음).

## 검증 방법 (C1–C5)

`verify-opencode-supervisor.ps1` 이 아래 조건을 각각 검사해 PASS/FAIL 을 출력한다. 스크립트의 종료 코드는 모든 조건 PASS 일 때만 0 이다.

| 조건 | 무엇을 검증 | verify 스크립트 매핑 |
|---|---|---|
| **C1** | 플러그인 export 형태가 정확하다 — export 는 async 팩토리 1개, 반환은 항상 객체(절대 null 아님), helper export 없음. `opencode run` 기동 시 `Unexpected server error` 가 없다 | `scripts/check-plugin-exports.mjs` 정적 검사 결과 + 플러그인 파일의 단일 named export 확인 |
| **C2** | `checkpoint.json` 이 스키마(4필드)를 지키고, `.tmp` → rename 원자적 쓰기이며, STATE_DIR 밖에 아무것도 쓰지 않는다 | STATE_DIR 파일 목록/내용 검사 + 체크포인트 4필드 존재 확인 |
| **C3** | `session.json` 이 스키마를 지키고 `mode ∈ {tui,run}`, `updatedAt` 이 ISO8601 이다 | `session.json` 파싱 + 필드/형식 검사 |
| **C4** | 크래시 시퀀스가 계약대로 동작한다 — `supervisor.log` 에 필수 토큰이 모두 나타난다 | 로그에서 PHASE1/2/3·STOP·HOUSEKEEPING_DONE 토큰 존재 검사 |
| **C5** | 안전 게이트가 지켜진다 — opencode 실행 파일/소스 미수정, STATE_DIR 밖 쓰기 없음 | opencode 소스 hash/미수정 확인 + STATE_DIR 외 산출물 부재 확인 |

## 안전 게이트

- **opencode 소스·실행 파일 수정 금지**: `C:\Users\<user>\.opencode\bin\opencode.exe` 및 opencode 저장소 코드는 읽기 전용 취급한다. 복구는 외부 감독자와 플러그인 확장 지점으로만 한다.
- **STATE_DIR 봉쇄**: 플러그인·감독자는 `C:\Users\<user>\Desktop\work\project\.opencode\state\supervisor` 밖에 쓰지 않는다.
- **fail-closed**: `session.json` 또는 `checkpoint.json` 이 없거나 손상되면 재개를 시도하지 않고 `STOP` 한다.
- **1회성 토큰**: 각 PHASE 시작/종료 토큰은 시퀀스당 1회만 기록한다(중복 재개 방지).
- **검증 실패 시 중단**: C1–C5 중 하나라도 FAIL 이면 `verify-opencode-supervisor.ps1` 은 비-0 종료로 실패를 드러낸다.

## 알려진 한계

- **crash-free 는 보장할 수 없다.** 감독자는 사후 재개일 뿐, 크래시 자체를 막지 못한다. 원인 제거는 별개 작업이다.
- **30일 무크래시는 직접 관측 불가** → 게이트로 판정한다. 즉 "30일 동안 감독자 로그에 미처리 크래시(`CRASH_DETECTED` 후 `HOUSEKEEPING_DONE` 미도달)가 없다"는 로그 기반 조건으로 대체하며, 이는 실제 무결함의 증명이 아니라 통과 기준일 뿐이다.
- **WER dump 필요**: 실제 크래시 원인 분석은 Windows Error Reporting dump 가 있어야 가능하다. dump 가 없으면 재개는 되어도 근본 원인 규명은 불가능하다.
- 플러그인은 best-effort 로 체크포인트를 쓰며, 크래시 직전 마지막 쓰기가 유실될 수 있다(그 경우 직전 완료 지점으로 재개).
