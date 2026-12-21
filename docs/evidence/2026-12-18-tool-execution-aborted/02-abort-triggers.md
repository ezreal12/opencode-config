# 중단 트리거(source) 열거 — `Tool execution aborted`

- 작성일: 2026-12-18
- 목적: `Tool execution aborted` 를 만들 수 있는 **중단 트리거 소스 경로**를 fork/upstream 소스에서 열거한다.
- 분석 기준 체크아웃: `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort`
  - branch `fix/model-inheritance-2026-12-08`, HEAD `7faef80ba4` (`2026-12-17 17:30:17 +09:00`, `feat(hub): reload config and skills on disk changes without restart`)
  - remote: `origin=https://github.com/ezreal12/opencode-bun144-thinking-effort.git`, `upstream=https://github.com/anomalyco/opencode.git`
- 아래 `파일:라인` 은 모두 위 체크아웃 루트 기준이다.

> 이 문서는 **소스상 가능한 트리거의 열거**다. 2026-12-17 이후 관측된 개별 `Tool execution aborted` 가 어느 트리거였는지는 이 문서만으로 확정하지 않는다(로그·DB 상관은 별도 산출물).

## 0. 공통 종착점 — 중단 문자열이 기록되는 곳

`Tool execution aborted` 는 사용자 abort 전용 문구가 아니라, **세션 processor 가 정리(cleanup)될 때 아직 settle 되지 않은 tool call** 에 붙는 오류 문자열이다.

| 근거 | 내용 |
|---|---|
| `packages/opencode/src/session/processor.ts:591-607` | `cleanup()` 이 `ctx.toolcalls` 를 순회하며 남은 tool part 를 `status: "error"` 로 갱신 |
| `packages/opencode/src/session/processor.ts:602-603` | 그 오류 문자열이 `error: "Tool execution aborted"`, metadata 에 `interrupted: true` |
| `packages/opencode/src/session/processor.ts:690` | `Effect.ensuring(cleanup())` — 성공·오류·interrupt 어느 종료에서도 cleanup 실행 |
| `packages/opencode/src/session/processor.ts:662-668` | `Effect.onInterrupt` — interrupt 시 `aborted = true`, 기존 오류가 없으면 `halt(AbortError)` |
| `packages/opencode/src/session/processor.ts:670-673` | interrupt 만 아닌 실패 cause 는 `Effect.fail(Cause.squash(cause))` 로 전달 |

따라서 아래 트리거들은 모두 **"진행 중 tool call 을 남긴 채 processor 가 종료되는 경로"** 로 이어진다.

## 1. session abort / interrupt

### 1.1 레거시 세션 abort 경로 (`Tool execution aborted` 문자열과 직접 연결)

1. HTTP API 정의: `packages/opencode/src/server/routes/instance/httpapi/groups/session.ts:253-263` — `POST /session/:sessionID/abort`.
2. 핸들러: `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:232-235` — `promptSvc.cancel(ctx.params.sessionID)`.
3. `SessionPrompt.cancel`: `packages/opencode/src/session/prompt.ts:152-155` — `logInfo("cancel")` 후 `state.cancel(sessionID)`.
4. 실행 래핑: `packages/opencode/src/session/prompt.ts:1367-1371` — `state.ensureRunning(... runLoop(...))` 로 runner 안에서 실행.
5. `SessionRunState.cancel`: `packages/opencode/src/session/run-state.ts:77-86` — background job 취소 후 `existing.cancel`.
6. `Runner.cancel`: `packages/opencode/src/effect/runner.ts:171-182` — Running 상태에서 `Fiber.interrupt(st.run.fiber)`. Shell 상태는 `packages/opencode/src/effect/runner.ts:108-113` 의 `Fiber.interrupt(shell.fiber)`.
7. interrupt 는 processor 의 `Effect.onInterrupt`(`packages/opencode/src/session/processor.ts:662-668`)와 `cleanup()`(`:690`)으로 가서 `:602` 문자열을 남긴다.

사용자 입력 경로:
- TUI `session_interrupt` 키 바인딩: `packages/tui/src/config/keybind.ts:97`.
- `opencode run` TUI interrupt: `packages/opencode/src/cli/cmd/run/runtime.ts:340-354` 의 `ctx.sdk.session.abort(...)` 호출.
- TUI 명령 별칭 `session_interrupt -> session.interrupt`: `packages/opencode/src/server/routes/instance/httpapi/handlers/tui.ts:11-15`.

### 1.2 별도 `packages/server` / `packages/core` interrupt 경로 (문자열 구분 필요)

- `packages/server/src/handlers/session.ts:365-369` — `session.interrupt(ctx.params.sessionID)`.
- `packages/core/src/session/run-coordinator.ts:94-100` — `Fiber.interrupt(entry.owner)`.
- 이 runner 경로가 unsettled tool 에 붙이는 문자열은 `"Tool execution interrupted"` 이다: `packages/core/src/session/runner/llm.ts:304-319`, 특히 `:316`.
- 즉 `packages/core` 경로의 interrupt 는 같은 interrupt 계열이지만, 관측 대상 문자열 `"Tool execution aborted"` 와는 **다른 문자열**이다. 분류 시 두 문자열을 섞으면 안 된다.

## 2. instance dispose / reload

### 2.1 hub 파일 감시 → `/global/reload` → 전체 instance dispose

1. hub watcher 가 감시하는 디렉터리: `packages/opencode/src/server/hub-watch.ts:28-44` (`Global.Path.home` 아래 `.claude/skills`, `.agents/skills`, `.omo/rules`, `.opencode/skills` 등), 파일 목록은 `:46-56`.
2. 파일 변경 시 debounce 후 `POST /global/reload`: `packages/opencode/src/server/hub-watch.ts:116-121`, 변경 감지·쿨다운은 `:128-147`, recursive watch 등록은 `:150-154`, 시작은 `:178-187`.
3. `/global/reload` 핸들러: `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:89-93` — `config.invalidate()` 후 `disposeAllInstancesAndEmitGlobalDisposed({ swallowErrors: true })`.
   - `/global/dispose`: 같은 파일 `:84-86`.
   - global config update 로 변경이 있으면 같은 파일 `:78-81` 에서도 `disposeAllInstancesAndEmitGlobalDisposed` 를 fork 한다.
4. `GlobalLifecycle`: `packages/opencode/src/server/global-lifecycle.ts:16-24` — `store.disposeAll()` 후 global disposed 이벤트.
5. `InstanceStore.disposeAllOnce`: `packages/opencode/src/project/instance-store.ts:166-180` — `"disposing all instances"` 로그(`:167`) 후 각 cache entry dispose. `disposeEntry`/`disposeContext` 는 `:79-105`, 특히 `:94-97` 에서 `runDisposers(ctx.directory)` 와 `server.instance.disposed` emit.
6. `InstanceState` 는 disposer 로 `ScopedCache.invalidate(cache, directory)` 를 등록한다: `packages/opencode/src/effect/instance-state.ts:30-41` (등록 `:40`).
7. Effect `ScopedCache.invalidate` 는 entry scope 를 닫는다: `packages/opencode/node_modules/effect/src/ScopedCache.ts:885` (`Scope.close(oentry.value.scope, effect.exitVoid)`).
8. `SessionRunState` 의 `InstanceState.make` initializer 는 scope finalizer 에서 모든 runner 를 취소한다: `packages/opencode/src/session/run-state.ts:35-47` (`runner.cancel` forEach `:41`).
9. `Runner.cancel` → `Fiber.interrupt`: `packages/opencode/src/effect/runner.ts:171-182` (Running), `:108-113` (Shell).
10. 결과적으로 진행 중 session processor 가 interrupt 되고 `packages/opencode/src/session/processor.ts:662-668` + `:690` → `:602` cleanup 이 실행될 수 있다.

### 2.2 개별 instance dispose / reload endpoint

- `/instance/dispose`: `packages/opencode/src/server/routes/instance/httpapi/handlers/instance.ts:24-27` 가 `markInstanceForDisposal` 호출; middleware 가 응답 후 `store.dispose(ctx)` 실행: `packages/opencode/src/server/routes/instance/httpapi/lifecycle.ts:43-53`.
- config update: `packages/opencode/src/server/routes/instance/httpapi/handlers/config.ts:18-21` 가 `markInstanceForDisposal` 호출.
- project `initGit` 로 project 정보가 바뀌면 `markInstanceForReload`: `packages/opencode/src/server/routes/instance/httpapi/handlers/project.ts:23-33`; 응답 후 `store.reload(next)` 실행: `packages/opencode/src/server/routes/instance/httpapi/lifecycle.ts:35-40`. `InstanceStore.reload` 는 이전 entry 를 dispose 하고 새로 boot 한다: `packages/opencode/src/project/instance-store.ts:126-145` (특히 `:135-139`).
- CLI `effectCmd` 기본(instance 활성)은 handler 종료·실패·interrupt 시 `finally` 에서 `store.dispose(ctx)` 실행: `packages/opencode/src/cli/effect-cmd.ts:79-94` (특히 `:92-94`).

## 3. process 종료 / 재시작

- TUI standalone 종료 시: `packages/opencode/src/cli/cmd/tui.ts:278-286` 에서 worker 에 `shutdown` RPC 후 `worker.terminate()`. worker `shutdown` 은 `InstanceRuntime.disposeAllInstances()` 후 server stop: `packages/opencode/src/cli/tui/worker.ts:72-76`. TUI 명령 종료 시 `stop()` 후 `process.exit()`: `packages/opencode/src/cli/cmd/tui.ts:357-365`.
- CLI daemon 교체/정지: `packages/cli/src/services/daemon.ts:91-107` — 기존 서버 PID 에 `SIGTERM`, 일정 시간 내 미종료면 `SIGKILL`. 버전 불일치/기존 서버 시작 시 `stopProcess(found)` 호출: 같은 파일 `:110-115`. stale registration 시 자기 프로세스에 `SIGTERM`: 같은 파일 `:174-176`.
- CLI 최상위 종료: `packages/opencode/src/index.ts:136-141` — `finally` 에서 `process.exit()`.
- 단, **강제 kill(SIGKILL·프로세스 crash)** 은 in-process cleanup(`packages/opencode/src/session/processor.ts:690`)을 실행한다고 소스만으로 보장할 수 없다. 따라서 "process 종료" 트리거는 **정상 shutdown/dispose 를 거치는 경로**와 **강제 종료 경로**를 구분해야 하며, 후자는 실제 DB 문자열 기록 여부가 미확정이다.

## 4. stream error halt

1. `provider-error` 스트림 이벤트는 예외로 전환된다: `packages/opencode/src/session/processor.ts:421-422` (`throw new Error(value.message)`).
2. LLM stream 실행/소비: `packages/opencode/src/session/processor.ts:654-660` (`llm.stream(...)` → `Stream.runDrain`).
3. 오류 흐름: `packages/opencode/src/session/processor.ts:670-673` 비-interrupt cause 전달 → `:674-688` `SessionRetry.policy` 재시도 → `:689` `Effect.catch(halt)` → `:690` `ensuring(cleanup())`.
4. `halt` 는 오류 로그·assistant error·`Session.Event.Error` 게시·status idle 처리: `packages/opencode/src/session/processor.ts:613-639`.
5. 스트림 오류 발생 지점 예:
   - AI SDK `streamText` 의 `onError` 로그 `"stream error"`: `packages/opencode/src/session/llm.ts:280-292`.
   - SSE read timeout 시 abort/error: `packages/opencode/src/provider/provider.ts:37-50`; header/chunk/idle timeout 결합은 같은 파일 `:96-116`.
6. 이 경로도 `cleanup()` 을 타므로, **사용자 abort 없이도** 미완료 tool call 이 `"Tool execution aborted"` 로 기록될 수 있다.

## 5. Effect interrupt / subagent cancel

- processor 의 generic interrupt 처리: `packages/opencode/src/session/processor.ts:661-669` (`Effect.onInterrupt`). 원인이 무엇이든 Effect interruption 이 도달하면 `aborted = true`, `halt(AbortError)` 후 cleanup.
- parent prompt 쪽 interrupt 처리: `packages/opencode/src/session/prompt.ts:1237-1243` (`Effect.onInterrupt(() => finalizeInterruptedAssistant)`).
- subagent(task tool) foreground:
  - `ctx.abort` listener 가 `ops.cancel(nextSession.id)` 호출: `packages/opencode/src/tool/task.ts:347-352`.
  - `Effect.acquireUseRelease` release 에서 `Exit.hasInterrupts(exit)` 이면 subagent cancel + background cancel: 같은 파일 `:373-376`.
  - `handleSubtask` 는 interrupt 시 `taskAbort.abort()` 하고 subtask tool part 를 `error: "Cancelled"` 로 기록: `packages/opencode/src/session/prompt.ts:323`, `:360-377`.
- subagent background:
  - `run: runTask().pipe(Effect.onInterrupt(() => ops.cancel(nextSession.id)))`: `packages/opencode/src/tool/task.ts:322`.
  - task metadata 에 `parentSessionId`/`sessionId` 저장: 같은 파일 `:207-212`.
- parent session cancel 시 background job 연쇄 취소:
  - `SessionRunState.cancel` → `cancelBackgroundJobs(background, sessionID)`: `packages/opencode/src/session/run-state.ts:77-79`.
  - `parentSessionId`/`sessionId` 일치 job 을 반복 취소: 같은 파일 `:111-143` (특히 `:118-124`).
- `Session.remove` 도 background job 을 취소한다: `packages/opencode/src/session/session.ts:606-616` (특히 `:616`). 단, 이 경로는 active runner 자체가 아니라 background job 취소 중심이다.
- 별도 새 core runner interrupt 는 `packages/core/src/session/run-coordinator.ts:94-100`; 이 경로의 tool 오류 문구는 `"Tool execution interrupted"` (`packages/core/src/session/runner/llm.ts:311-319`)로, 레거시 `:602` 문자열과 다르다.

## 6. 트리거 요약표

| 트리거 | 대표 진입점(file:line) | 공통 종착점 | 비고 |
|---|---|---|---|
| session abort | `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:232-235`, `packages/opencode/src/cli/cmd/run/runtime.ts:340-354` | `packages/opencode/src/session/prompt.ts:152-155` → `packages/opencode/src/session/run-state.ts:77-86` → `packages/opencode/src/effect/runner.ts:171-182` → `packages/opencode/src/session/processor.ts:602` | 레거시 경로 |
| TUI/CLI key interrupt | `packages/tui/src/config/keybind.ts:97`, `packages/opencode/src/cli/cmd/run/runtime.ts:340-354` | 동일 session abort | `session_interrupt` |
| hub watch reload | `packages/opencode/src/server/hub-watch.ts:116-121` | `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:89-93` → `packages/opencode/src/project/instance-store.ts:166-180` → `packages/opencode/src/effect/instance-state.ts:40` → `packages/opencode/src/session/run-state.ts:35-47` → `packages/opencode/src/effect/runner.ts:178` → `packages/opencode/src/session/processor.ts:602` | 파일 변경 트리거 |
| instance/global dispose | `packages/opencode/src/server/routes/instance/httpapi/handlers/instance.ts:24-27`, `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:84-86` | `packages/opencode/src/server/routes/instance/httpapi/lifecycle.ts:43-53` / `packages/opencode/src/server/global-lifecycle.ts:16-24` → 위 dispose 체인 | config update 포함(`packages/opencode/src/server/routes/instance/httpapi/handlers/config.ts:18-21`) |
| instance reload | `packages/opencode/src/server/routes/instance/httpapi/handlers/project.ts:23-33` | `packages/opencode/src/server/routes/instance/httpapi/lifecycle.ts:35-40` → `packages/opencode/src/project/instance-store.ts:126-145` | project/VCS 변경 |
| CLI command 종료 | `packages/opencode/src/cli/effect-cmd.ts:79-94` | `store.dispose(ctx)` → dispose 체인 | instance 사용 명령 |
| TUI/프로세스 정상 종료 | `packages/opencode/src/cli/cmd/tui.ts:278-286`, `packages/opencode/src/cli/cmd/tui.ts:357-365` | `packages/opencode/src/cli/tui/worker.ts:72-76` → disposeAll → `process.exit()` | standalone TUI |
| daemon 재시작/정지 | `packages/cli/src/services/daemon.ts:91-107`, `:110-115` | SIGTERM/SIGKILL | 강제 종료는 cleanup 미확정 |
| stream error halt | `packages/opencode/src/session/processor.ts:421-422`, `packages/opencode/src/session/processor.ts:670-690`, `packages/opencode/src/session/llm.ts:280-292` | `halt` + `ensuring(cleanup())` → `packages/opencode/src/session/processor.ts:602` | 사용자 abort 없이도 발생 가능 |
| Effect interrupt | `packages/opencode/src/session/processor.ts:661-669` | `onInterrupt` + cleanup | 상위 호출자가 누구든 |
| subagent cancel | `packages/opencode/src/tool/task.ts:322`, `packages/opencode/src/tool/task.ts:347-352`, `packages/opencode/src/tool/task.ts:373-376`; `packages/opencode/src/session/prompt.ts:360-377` | child session cancel / runner interrupt | parent cancel 시 background 연쇄(`packages/opencode/src/session/run-state.ts:111-143`) |

## 7. 미확정 / 분류 주의

- `Tool execution aborted` 는 **원인 라벨이 아니라 cleanup 결과**다. `packages/opencode/src/session/processor.ts:602` 는 세션 abort, instance dispose/reload, 정상 프로세스 종료, stream error, Effect interrupt, subagent cancel 중 어느 경로에서도 같은 문자열을 만들 수 있다.
- 이 문서의 인용만으로 2026-12-17 이후 특정 발생 건의 트리거를 특정할 수 없다. 실제 원인 분류에는 로그 시각·`disposing all instances`/`reload` 흔적·`cancel` 흔적·DB part 시각의 상관 증거가 필요하다.
- `SIGKILL`·crash 같은 강제 프로세스 종료가 `Tool execution aborted` 를 DB에 쓰는지는 **미확정**이다. in-process cleanup(`packages/opencode/src/session/processor.ts:690`)이 실행되기 전에 프로세스가 사라질 수 있기 때문이다.
- `packages/core` / `packages/server` 의 interrupt 경로는 문자열이 `"Tool execution interrupted"` (`packages/core/src/session/runner/llm.ts:316`)이므로, `"Tool execution aborted"` 와 동일 원인으로 합치지 않는다.

## 8. 서로 다른 file:line 인용 확인용 목록

- `packages/opencode/src/session/processor.ts:602`
- `packages/opencode/src/session/processor.ts:690`
- `packages/opencode/src/session/prompt.ts:152`
- `packages/opencode/src/session/run-state.ts:77`
- `packages/opencode/src/effect/runner.ts:178`
- `packages/opencode/src/server/hub-watch.ts:118`
- `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:92`
- `packages/opencode/src/project/instance-store.ts:167`
- `packages/opencode/src/effect/instance-state.ts:40`
- `packages/opencode/src/cli/cmd/tui.ts:284`
- `packages/cli/src/services/daemon.ts:95`
- `packages/opencode/src/cli/effect-cmd.ts:93`
- `packages/opencode/src/tool/task.ts:322`
- `packages/opencode/src/session/llm.ts:283`
- `packages/core/src/session/run-coordinator.ts:100`
- `packages/core/src/session/runner/llm.ts:316`
