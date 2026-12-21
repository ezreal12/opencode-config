# 01 — 소스 추적: `Tool execution aborted` 기록 지점과 cleanup 도달 경로

조사 대상: 포크 소스 `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort` (아래 인용의 경로는 이 포크 루트 기준 상대 경로).
이 문서의 모든 주장은 포크 소스 `read`/`grep` 결과에 근거한다. 소스에서 확인되지 않은 동작은 "미확정"으로 표시했다.

## 1. 문자열이 기록되는 지점

`"Tool execution aborted"` 는 `packages/opencode/src/session/processor.ts:602` 의 한 곳에서만 도메인 코드에 리터럴로 등장한다 (나머지 grep 일치는 테스트와 `subagent-data.ts` 의 비교 조건).

`SessionProcessor.create` 내부의 `cleanup` (정의: `packages/opencode/src/session/processor.ts:553`) 안에서 기록된다.

- `packages/opencode/src/session/processor.ts:591` — `Object.keys(ctx.toolcalls)` 를 순회하며 `readToolCall(toolCallID)` (`:592`) 로 part 를 읽는다. `match` 가 없으면 `continue` (`:593`).
- `packages/opencode/src/session/processor.ts:597-606` — 해당 tool part 를 `session.updatePart` 로 덮어쓰며:
  - `:601` `status: "error"`
  - `:602` `error: "Tool execution aborted"`
  - `:603` `metadata: { ...metadata, interrupted: true }`
  - `:604` `time: { start: ..., end }`
- `packages/opencode/src/session/processor.ts:608` — `ctx.toolcalls = {}`
- `packages/opencode/src/session/processor.ts:609-610` — `assistantMessage.time.completed = Date.now()` 후 `session.updateMessage`.

기록 전 대기:

- `packages/opencode/src/session/processor.ts:585-589` — `ctx.toolcalls` 의 각 `call.done` Deferred 를 최대 250ms (`Effect.timeout("250 millis")`) 기다리고 결과는 ignore. 즉 아직 안 끝난 tool 은 250ms 뒤에도 unsettled 면 아래 루프에서 error 로 마킹된다.

`ctx.toolcalls` 등록/제거:

- 등록: `packages/opencode/src/session/processor.ts:246-251` (`ensureToolCall` 이 `Deferred.make<void>()` 와 함께 `ctx.toolcalls[input.id]` 를 만든다).
- `tool-call` 이벤트에서 `ensureToolCall(value)` 호출: `packages/opencode/src/session/processor.ts:331-335`, 이어서 part 상태를 `running` 으로 갱신 (`:337-351`).
- 제거: `settleToolCall` (`packages/opencode/src/session/processor.ts:123-127`) 이 `delete ctx.toolcalls[toolCallID]` 및 Deferred succeed. 호출 지점은 `completeToolCall` (`:183`) 과 `failToolCall` (`:203`). 따라서 `ctx.toolcalls` 에 남아 있는 항목 = stream 종료/중단 시점에 settle 되지 않은 tool call.

## 2. cleanup 에 도달하는 경로

`cleanup` 은 `process` 파이프라인의 `Effect.ensuring(cleanup())` 에서 호출된다.

- `packages/opencode/src/session/processor.ts:641` — `process` 정의 시작.
- `packages/opencode/src/session/processor.ts:649-660` — `Effect.gen` 안에서 status `busy` 설정 후 `llm.stream(streamInput)` 을 `Stream.tap(handleEvent)` / `Stream.takeUntil(() => ctx.needsCompaction)` / `Stream.runDrain` 으로 소비.
- `packages/opencode/src/session/processor.ts:662-669` — `Effect.onInterrupt` 핸들러:
  - `:664` `aborted = true`
  - `:665-667` `ctx.assistantMessage.error` 가 없으면 `halt(new DOMException("Aborted", "AbortError"))` 실행.
- `packages/opencode/src/session/processor.ts:670-673` — `Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), ...)` — interrupt-only cause 는 failure 로 변환하지 않고 통과시킨다.
- `packages/opencode/src/session/processor.ts:674-688` — `Effect.retry(SessionRetry.policy(...))`.
- `packages/opencode/src/session/processor.ts:689` — `Effect.catch(halt)` — 실패(비-interrupt)를 `halt` 로 처리.
- `packages/opencode/src/session/processor.ts:690` — `Effect.ensuring(cleanup())` — **정상 완료·실패·인터럽트 모두에서** cleanup 이 실행된다. 따라서 `:602` 는 인터럽트 전용 기록이 아니라 "process 가 어떤 이유로 끝날 때 unsettled tool call 이 남아 있으면" 찍히는 경로다.
- `packages/opencode/src/session/processor.ts:693-695` — cleanup 이후 `needsCompaction` 이면 `"compact"`, `blocked` 또는 `assistantMessage.error` 가 있으면 `"stop"`, 아니면 `"continue"` 반환.

`halt`:

- `packages/opencode/src/session/processor.ts:613-639` — `halt(e)` 는 `Effect.logError("process", ...)` (`:614-619`), `parse(e)` (`:620`), ContextOverflowError 특수 처리 (`:621-632`), 일반 오류는 `ctx.assistantMessage.error = error` (`:633`), `Session.Event.Error` publish (`:634-637`), `status.set(sessionID, { type: "idle" })` (`:638`).
- `parse` 는 `MessageV2.fromError(e, { providerID, aborted })` (`packages/opencode/src/session/processor.ts:117-121`) 이며 `aborted` 플래그는 `:664` 에서 true 로 설정된다. `fromError` 는 `DOMException` `AbortError` 를 `AbortedError` 로 매핑한다 (`packages/opencode/src/session/message-v2.ts:624-630`).

인터럽트가 아닌 실패의 경우: interrupt-only 가 아니므로 `catchCauseIf` (`:670-673`)가 failure 를 전파 → retry 정책 소진 후 `catch(halt)` (`:689`) → `ensuring(cleanup())` (`:690`). 이때도 unsettled tool call 이 있으면 `:602` 문자열이 기록된다.
(세부적으로 retry 정책의 각 시도/포기가 `cleanup` 을 몇 번 호출하는지에 대한 별도 근거는 이 문서에서 추적하지 않았다 — 미확정.)

## 3. 인터럽트가 전달되는 상위 경로

세션 취소 진입점:

- HTTP API: `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:232-234` — `abort` 핸들러가 `promptSvc.cancel(ctx.params.sessionID)` 호출.
- CLI run: `packages/opencode/src/cli/cmd/run/runtime.ts:340-354` — `onInterrupt` 가 `ctx.sdk.session.abort({ sessionID: state.sessionID })` 호출 (`:346-350`).
- control-plane: `packages/opencode/src/control-plane/workspace.ts:584` — `prompt.cancel(input.sessionID)` 호출.
- ACP: `packages/opencode/src/acp/service.ts:338` — `input.sdk.session.abort(...)` 호출.
- Task tool 자식 취소: `packages/opencode/src/tool/task.ts:322` (`Effect.onInterrupt(() => ops.cancel(nextSession.id))`), `:348`, `:376`.

취소 전파 체인:

1. `packages/opencode/src/session/prompt.ts:152-155` — `SessionPrompt.cancel(sessionID)` → `state.cancel(sessionID)`.
2. `packages/opencode/src/session/run-state.ts:77-86` — `SessionRunState.cancel` → `cancelBackgroundJobs(...)` (`:78`) 후 `existing.cancel` (`:85`).
3. `packages/opencode/src/session/run-state.ts:52-69` — runner 생성 시 `onInterrupt` 를 전달 (`:65`), `ensureRunning` 이 runner 를 통해 작업 실행 (`:88-94`).
4. `packages/opencode/src/effect/runner.ts:171-183` — `cancel` 의 `Running` 분기에서 `Fiber.interrupt(st.run.fiber)` (`:178`), `Deferred.fail(st.run.done, new Cancelled())` (`:179`), `idleIfCurrent()` (`:180`).
5. `packages/opencode/src/effect/runner.ts:64-65` — `awaitDone` 이 `RunnerCancelled` 를 잡아 `onInterrupt` 효과를 실행. shell 경로도 `:155-162` 에서 interrupt-only 시 `onInterrupt` 실행.
6. `packages/opencode/src/session/prompt.ts:1243` — `processor.create(...).pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))`; `finalizeInterruptedAssistant` (`:1227-1235`)는 `msg.time.completed` 가 없으면 `msg.error` 를 `MessageV2.fromError(new DOMException("Aborted", "AbortError"), { providerID, aborted: true })` 로 채우고 완료 시각을 기록 후 `sessions.updateMessage(msg)`.
7. `packages/opencode/src/session/prompt.ts:1296-1310` — `handle.process({...})` 호출이 실제 processor `process` 로 들어가는 지점.
8. `packages/opencode/src/session/prompt.ts:1354-1357` — 루프 outcome 효과에 `Effect.ensuring(instruction.clear(handle.message.id))` (`:1355`) 와 `Effect.onInterrupt(() => finalizeInterruptedAssistant)` (`:1356`).

`Fiber.interrupt` 로 process fiber 가 중단되면 `processor.ts:662-669` 의 `onInterrupt` 핸들러가 `aborted = true` 와 (error 가 없으면) `halt(AbortError)` 를 실행하고, 인터럽트는 계속 전파되어 `:690` 의 `Effect.ensuring(cleanup())` 이 실행되며, `:591-607` 루프가 unsettled tool call 에 `"Tool execution aborted"` + `metadata.interrupted: true` 를 기록한다.

Subtask 실행 경로의 interrupt 처리(별도 문자열):

- `packages/opencode/src/session/prompt.ts:323` — `taskAbort = new AbortController()`; `:329` `abort: taskAbort.signal`;
- `packages/opencode/src/session/prompt.ts:360-379` — `Effect.onInterrupt` 에서 `taskAbort.abort()` (`:362`), `assistantMessage.finish = "tool-calls"`, `time.completed`, message update, running part 를 `status: "error"`, `error: "Cancelled"` (`:371`) 로 기록. 이 경로의 문자열은 `"Cancelled"` 이며 `"Tool execution aborted"` 가 아니다.

## 4. 이 마커의 소비처 (참고)

- `packages/opencode/src/session/prompt.ts:96-100` — `isOrphanedInterruptedTool`: `part.state.status === "error" && part.state.metadata?.interrupted === true`. 주석 `:97` 은 "cleanup() marks abandoned tool_use blocks this way after retries/aborts." 라고 명시.
- `packages/opencode/src/session/prompt.ts:1130-1133` — `hasToolCalls` 계산 시 `!isOrphanedInterruptedTool(part)` 로 orphan 제외.
- `packages/opencode/src/session/prompt.ts:1141-1151` — orphan 이 있으면 `Effect.logWarning("loop exit with orphaned interrupted tool", {...})` (`:1145`) 후 루프 종료.
- `packages/opencode/src/session/message-v2.ts:338-360` — `state.status === "error"` tool part 를 모델 메시지로 변환: `metadata.interrupted === true` 이고 `metadata.output` 이 문자열이면 `output-available` + output 으로, 아니면 `output-error` + `part.state.error` (`:356`, 즉 `"Tool execution aborted"` 문자열) 로 내보낸다. `pending`/`running` 상태는 별도로 `"[Tool execution was interrupted]"` 를 쓴다 (`:364-373`).
- `packages/opencode/src/cli/cmd/run/subagent-data.ts:301` — `metadata(part, "interrupted") === true || text(part.state.error) === "Tool execution aborted"` 조건으로 interrupted 서브에이전트 tool part 를 판별.
- `packages/opencode/test/session/processor-effect.test.ts:919-935` — 테스트가 `Fiber.interrupt(run)` 후 tool part 가 `status: "error"`, `error: "Tool execution aborted"`, `metadata.interrupted: true`, `time.end` 정의됨을 단언한다.

## 5. 요약 (인용 고정)

- 기록 지점: `packages/opencode/src/session/processor.ts:602` (`cleanup` 내부, `metadata.interrupted: true` 는 `:603`).
- cleanup 진입: `packages/opencode/src/session/processor.ts:690` (`Effect.ensuring(cleanup())`), `cleanup` 정의 `:553`.
- 인터럽트 핸들러: `packages/opencode/src/session/processor.ts:662-669` (`:664` `aborted = true`, `:666` `halt(AbortError)`).
- 실패 처리: `packages/opencode/src/session/processor.ts:670-673` (interrupt-only 통과), `:674-688` (retry), `:689` (`Effect.catch(halt)`), `halt` 정의 `:613-639`.
- 상위 취소: `packages/opencode/src/session/prompt.ts:152-155` → `packages/opencode/src/session/run-state.ts:77-86` → `packages/opencode/src/effect/runner.ts:178` (`Fiber.interrupt(st.run.fiber)`); prompt 쪽 `onInterrupt` 마무리 `packages/opencode/src/session/prompt.ts:1227-1235`, `:1243`.

## 미확정 사항

- `Effect.retry` 정책이 실패 시 동일 process 효과를 재실행하면서 `cleanup()` 이 시도마다 호출되는지 여부: `cleanup()` 은 retry 바깥의 `Effect.ensuring` (`processor.ts:690`) 에 위치하므로 구조상 바깥 종료 시 1회로 보이나, Effect 런타임의 `retry` 내부 동작을 소스로 추가 확인하지 않았으므로 미확정.
- 실제 사고 인스턴스에서 어느 상위 진입점(HTTP abort / CLI abort / Task tool cancel / 예외 실패)이 발생했는지: 이 문서는 소스 경로만 추적했으며, 실행 증거 스냅샷과의 대조는 별도 산출물의 범위다.
