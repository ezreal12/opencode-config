# 07 — `Tool execution aborted` 원인 분류 규칙

- 작성: 2026-12-18 (w8)
- 근거 문서: `E/01-source-trace.md`, `E/02-abort-triggers.md`, `E/04-log-correlation.md`, `E/04-log-correlation.jsonl`, `E/05-patch-window.md`, `E/11-prior-claims.md`
- 사용 입력: `.opencode/state/abort-forensics/input/` 스냅샷(`opencode.log`, `aborts-raw.jsonl`, `watched-files.jsonl`, `export-meta.json`)과 그에서 파생된 `E/03-aborts.jsonl`, `E/04-log-correlation.jsonl`. OpenCode 데이터 폴더와 `*opencode.db*` 는 직접 읽지 않는다.

## 0. 전제

- `Tool execution aborted` 는 원인 라벨이 아니라 **cleanup 결과**다. `packages/opencode/src/session/processor.ts:602` 는 `cleanup()` (`:553`) 안에서 `ctx.toolcalls` 에 남아 있는 미완료 tool part 를 `status: "error"` / `error: "Tool execution aborted"` / `metadata.interrupted: true` (`:601-603`) 로 덮어쓴다. `cleanup()` 은 `:690` `Effect.ensuring(cleanup())` 에서 실행되므로 정상 종료·실패·인터럽트 어느 경로에서도 호출된다 (`E/01-source-trace.md` §1-§2, `E/02-abort-triggers.md` §0).
- 따라서 분류 규칙은 **이 cleanup 을 유발한 상위 트리거가 무엇인지**를 로그·스냅샷 증거로 판정한다. 근거가 없으면 `미확정` 으로 남긴다.
- 분류 대상은 `aborts-raw.jsonl` 스냅샷의 각 행 중 `part_type == "tool"` 이고 `status == "error"` 인 행이다 (`E/03-aborts.jsonl` 은 그중 `session_id`, `part_id`, `tool`, `time_created`, `directory` 5필드를 투영한 것이다) (`E/11-prior-claims.md` 유의사항: 스캔 결과에는 reasoning/text/조사용 문자열 매치 행이 섞인다). 그 밖의 행은 이 규칙의 분류 대상에서 제외한다.
- `packages/core` / `packages/server` interrupt 경로가 남기는 문자열은 `"Tool execution interrupted"` (`packages/core/src/session/runner/llm.ts:316`)이며 `"Tool execution aborted"` 와 다르다 (`E/02-abort-triggers.md` §1.2, §7). 두 문자열을 같은 라벨로 합치지 않는다.

## 1. 공통 입력 필드

분류에 사용하는 필드는 스냅샷에서 확인한 다음 것들이다.

| 입력 | 필드 |
|---|---|
| `E/03-aborts.jsonl` | `session_id`, `part_id`, `tool`, `time_created`, `directory` |
| `aborts-raw.jsonl` (스냅샷) | `E/03-aborts.jsonl` 5키 외 나머지 필드: `message_id`, `time_created_utc`, `parent_session_id`, `part_type`, `status` 등 |
| `E/04-log-correlation.jsonl` | `part_id`, `log_evidence` (원문 로그 문자열 배열 또는 빈 배열) |
| `opencode.log` (스냅샷) | `timestamp=<ISO-8601Z>`, `level`, `run`, `message`, `session.id`, `messageID`, `error`, `stack` (예: `timestamp=2026-11-17T22:34:04.268Z level=ERROR run=de97be55 message=process session.id=ses_... messageID=msg_... error=Aborted stack=undefined`) |
| `watched-files.jsonl` | `path`, `mtime_ms`, `mtime_utc`, `size` |
| `export-meta.json` | `watched_dirs`, `generated_at_utc`, `abort_count` |

- 시간 비교 기준은 UTC 다. `time_created` 는 epoch ms(UTC)이며 `time_created_utc` 는 그 UTC 표기다 (`E/04-log-correlation.md` 시간대 변환). 로그 `timestamp=` 는 UTC ISO-8601 이다.
- **abort 시각 앵커** `t_abort_anchor` 는 `E/04-log-correlation.jsonl` 의 `log_evidence` 가 비어 있지 않으면 그 줄의 `timestamp=` 를 파싱해 사용한다. `log_evidence` 가 빈 배열이면 abort 시각 앵커가 없다. `time_created_utc` 는 도구 part 생성(=호출 시작) 시각이지 abort 시각이 아니므로 대체 앵커로 쓰지 않는다 (`E/04-log-correlation.md`: 로그 시각 − part `time_created` 차이는 min 0.007s ~ max 5079.034s 로 편차가 크다).
- 트리거 로그가 abort 보다 **먼저** 발생하고 그 간격이 아래 임계값 이내일 때만 시간 상관 증거로 인정한다: `0 <= t_abort_anchor - t_trigger <= W`.

### 임계값 (규칙 상수)

| 상수 | 값 | 적용 대상 | 근거 / 비고 |
|---|---|---|---|
| `W_TRIGGER` | 10,000 ms (10 s) | cancel / reload / dispose / subagent 트리거 로그 → abort 앵커 | `E/11-prior-claims.md` 가 reload 와 abort 상관에 10초 창을 사용한 것과 동일 기준 |
| `W_WATCH` | 5,000 ms (5 s) | watched file `mtime_utc` → abort 앵커 (보조 증거) | `packages/opencode/src/server/hub-watch.ts:14-15` `DEBOUNCE_MS = 400`, `COOLDOWN_MS = 1000` 기준으로 감지·reload 지연이 수 초 이내 |

- `W` 는 분류 규칙의 결정 임계값이지 관측된 물리 법칙이 아니다. 적용한 임계값과 실제 `Δt` 를 분류 결과에 기록한다.

## 2. 라벨 `session-abort`

의미: 세션에 대한 명시적 cancel/interrupt(HTTP `POST /session/:sessionID/abort`, TUI `session_interrupt`, CLI `opencode run` interrupt, control-plane, ACP)가 `SessionPrompt.cancel` → `SessionRunState.cancel` → `Runner.cancel`(`Fiber.interrupt`) → processor `onInterrupt` + `cleanup` 으로 전달된 경우.

- 진입점: `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts:232-235`, `packages/opencode/src/cli/cmd/run/runtime.ts:340-354`, `packages/tui/src/config/keybind.ts:97`.
- 전파: `packages/opencode/src/session/prompt.ts:152-155`(`Effect.logInfo("cancel", { "session.id": sessionID })` :153) → `packages/opencode/src/session/run-state.ts:77-86` → `packages/opencode/src/effect/runner.ts:171-182`(`Fiber.interrupt` :178) → `packages/opencode/src/session/processor.ts:662-669`, `:690`, `:601-603`.
- 제외: `parent_session_id != null` 인 세션은 `subagent-cancel` 절차를 먼저 적용한다.

증거 조건: `aborts-raw.jsonl` 스냅샷 행의 `parent_session_id == null` 이고, `E/04-log-correlation.jsonl` 의 `log_evidence` 에서 파싱한 `t_abort_anchor` 가 존재하며, `opencode.log` 스냅샷에 `level=INFO` 이고 `message=cancel` 이며 `session.id=<session_id>` 인 줄이 있고, `0 <= t_abort_anchor - t_cancel <= W_TRIGGER(10 s)` 이고, 같은 창에 `reload-dispose`·`subagent-cancel` 의 증거 조건을 만족하는 줄이 없어야 한다. 로그 필드 형식 예: `timestamp=<ISO-8601Z> level=INFO run=<hex8> message=cancel session.id=<ses_...>`.

## 3. 라벨 `reload-dispose`

의미: hub 파일 감시 → `POST /global/reload` → 전역 instance dispose, 또는 `/instance/dispose`·`/global/dispose`·config update·project reload 로 instance/runner 가 dispose 되어 `ScopedCache.invalidate` → `SessionRunState` finalizer(`runner.cancel` forEach) → `Fiber.interrupt` → processor `onInterrupt` + `cleanup` 이 실행된 경우.

- 근거: `packages/opencode/src/server/hub-watch.ts:116-121`, `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:89-93`(`Effect.logInfo("reloading config and instances")` :90), `packages/opencode/src/project/instance-store.ts:166-180`(`disposing all instances` :167), `:79-105`(`disposing instance` :95), `:126-145`(`reloading instance` :134), `packages/opencode/src/effect/instance-state.ts:30-41`, `packages/opencode/src/session/run-state.ts:35-47`, `packages/opencode/src/effect/runner.ts:171-182`, `packages/opencode/src/session/processor.ts:601-603`, `:690`.
- `hub-watch.ts` 자체는 정상 reload 시 로그를 남기지 않는다(소스에 `logInfo` 없음). reload/dispose 증거는 `global.ts:90`·`instance-store.ts:95`·`:134`·`:167` 로그와 `watched-files.jsonl` 이다.
- 주의: hub 파일 감시(`hub-watch.ts`)는 fork HEAD `7faef80ba4` 기준 소스다. `E/05-patch-window.md` 에 따르면 설치본 버전 문자열 `1.19.4+minimax.2` 는 패치 전 `579bcb0db8` 과 일치하고, 실행 중 바이너리가 `7faef80ba4` 를 포함한다는 증거는 없다(미확정). 다만 `reloading config and instances` 로그 줄은 스냅샷에 28회 존재한다(`E/11-prior-claims.md`). 이 라벨은 로그·watcher 스냅샷 증거가 있을 때만 붙인다.

증거 조건: `opencode.log` 스냅샷에 `message="reloading config and instances"` 인 줄(`timestamp`·`level=INFO`·`run`·`message` 필드) 또는 `message="reloading instance"` 이고 `directory=<part.directory>` 인 줄이 있고, `E/04-log-correlation.jsonl` 의 `log_evidence` 에서 파싱한 `t_abort_anchor` 와의 차이가 `0 <= t_abort_anchor - t_reload <= W_TRIGGER(10 s)` 이며, 보조 증거로 `watched-files.jsonl` 항목의 `path` 가 `export-meta.json` 의 `watched_dirs` 아래이고 `mtime_utc` 가 `0 <= t_abort_anchor - mtime_utc <= W_WATCH(5 s)` 인 항목이 있으면 가중한다. `message="disposing all instances"` / `message="disposing instance" directory=<part.directory>` 줄은 reload 로그와 같은 창에 있을 때만 이 라벨의 보강 증거로 쓰고, reload/reloading 로그 없이 dispose 줄만 있으면 이 라벨로 분류하지 않는다.

## 4. 라벨 `process-exit`

의미: 정상 프로세스 종료 경로 — standalone TUI 종료(`worker.ts` `disposeAllInstances`), CLI command 종료(`effect-cmd.ts` `finally store.dispose(ctx)`), daemon 재시작/정지의 정상 dispose — 가 instance dispose 를 거쳐 진행 중 runner 를 interrupt 한 경우.

- 근거: `packages/opencode/src/cli/cmd/tui.ts:278-286`, `:357-365`, `packages/opencode/src/cli/tui/worker.ts:72-76`, `packages/opencode/src/cli/effect-cmd.ts:79-94`(특히 `:92-94`), `packages/cli/src/services/daemon.ts:91-115`, `packages/opencode/src/project/instance-store.ts:95`, `:167`, `packages/opencode/src/session/processor.ts:601-603`, `:690`.
- 강제 종료(`SIGKILL`·crash)는 in-process `cleanup()`(`processor.ts:690`)이 실행된다는 보장이 없으므로 이 라벨의 증거가 될 수 없다(`E/02-abort-triggers.md` §3 끝, §7).

증거 조건: `opencode.log` 스냅샷에 `message="disposing all instances"` 줄 또는 `message="disposing instance"` 이고 `directory=<part.directory>` 인 줄이 있고, 그 줄의 `timestamp=t_dispose` 가 `E/04-log-correlation.jsonl` 의 `log_evidence` 에서 파싱한 `t_abort_anchor` 와의 차이 `0 <= t_abort_anchor - t_dispose <= W_TRIGGER(10 s)` 이며, 같은 창에 `message="reloading config and instances"`·`message="reloading instance"` 줄이 없고 `message=cancel session.id=<session_id>` 줄도 없어야 한다. dispose 줄 없이 프로세스 종료 정황만 있거나 강제 종료가 의심되면 이 라벨을 붙이지 않고 `미확정` 으로 둔다.

## 6. 라벨 `subagent-cancel`

의미: Task tool 이 만든 자식 세션(subagent)이 부모 세션의 abort/interrupt 또는 task tool cancel 경로로 취소되어, 자식 세션의 진행 중 tool call 이 cleanup 된 경우.

- 근거: `packages/opencode/src/tool/task.ts:322`(`runTask().pipe(Effect.onInterrupt(() => ops.cancel(nextSession.id)))`), `:347-352`(`ctx.abort` listener → `ops.cancel(nextSession.id)`), `:373-376`(`Exit.hasInterrupts(exit)` → `cancel` + `background.cancel`), `:207-212`(task metadata `parentSessionId`/`sessionId`), `packages/opencode/src/session/prompt.ts:360-377`(handleSubtask interrupt 시 tool part 를 `error: "Cancelled"` :371 로 기록), `packages/opencode/src/session/run-state.ts:111-143`(부모 cancel 시 background job 연쇄 취소), `packages/opencode/src/session/session.ts:606-616`.
- `handleSubtask` 가 남기는 문자열은 `"Cancelled"` (`prompt.ts:371`)이므로 `"Tool execution aborted"` 와 섞지 않는다. 이 라벨은 자식 세션 쪽 part 에서 `"Tool execution aborted"` 가 관측된 경우에만 적용한다.

증거 조건: `aborts-raw.jsonl` 스냅샷 행의 `parent_session_id != null` 이고, `opencode.log` 스냅샷에 `level=INFO` 이고 `message=cancel` 이며 `session.id=<session_id>`(자식 세션 id) 인 줄이 있으며, `0 <= t_abort_anchor - t_cancel <= W_TRIGGER(10 s)` 이고, 보강 증거로 부모 세션(`session.id=<parent_session_id>`)의 `message=cancel` 줄 또는 task tool part/metadata 의 `parentSessionId`/`sessionId` 일치가 확인되어야 한다. 로그 필드 형식은 `session-abort` 와 같은 `message=cancel session.id=<ses_...>` 이고, 자식/부모 구분은 `aborts-raw.jsonl` 스냅샷의 `parent_session_id` 필드로 한다.

## 7. 라벨 `미확정`

의미: 스냅샷 증거만으로 위 트리거 중 어느 것인지 특정할 수 없는 경우. 추정으로 라벨을 채우지 않는다.

증거 조건: 다음 중 하나 이상에 해당하면 `미확정` 으로 기록한다 — (a) `E/04-log-correlation.jsonl` 의 `log_evidence` 가 `[]` 이고 같은 `(session_id, message_id)` 또는 같은 `session_id` 를 가진 트리거 특정 로그(`message=cancel`·reload/dispose 줄)가 스냅샷에 없음(참고: 스냅샷 전체 327건 중 `log_evidence` 가 빈 part 는 84건 — `E/04-log-correlation.md` 결과), (b) `log_evidence` 에 `error=Aborted` 인 halt 줄만 있고 위 라벨의 트리거 특정 줄이 시간창 안에 없음, (c) `disposing...` 줄만 있고 reload 증거·정상 종료 정황·명시적 cancel 중 어느 것도 없어 `reload-dispose` 와 `process-exit` 를 구별할 수 없음, (d) 강제 kill/crash 가 의심되나 in-process dispose/cleanup 증거가 없음, (e) 둘 이상 라벨의 증거 조건이 같은 시간창에서 동시에 성립해 우선순위 규칙(`§8`)으로 해소되지 않음, (f) 발생 시각이 로그 스냅샷 범위 밖이거나 로그 줄이 잘려 필드를 파싱할 수 없음.

## 8. 적용 순서와 충돌 처리

1. 분류 대상 필터: `part_type == "tool"` 이고 `status == "error"` 이며 오류 문자열이 `"Tool execution aborted"` 인 행만 남긴다.
2. `parent_session_id != null` 이면 `subagent-cancel` 증거 조건을 먼저 검사한다. 충족하면 `subagent-cancel`.
3. `parent_session_id == null` 이고 `message=cancel session.id=<session_id>` 줄이 `W_TRIGGER` 안에 있으면 `session-abort`.
4. 위에 해당하지 않으면 `reload-dispose`, `process-exit` 순서로 각 절의 증거 조건을 검사한다. 각 절의 제외 조건(같은 창에 다른 트리거 줄이 없어야 한다)으로 상호 배타성을 확인한다.
5. 어느 절도 충족하지 못하거나 둘 이상이 동시에 충족되어 해소되지 않으면 `미확정` 으로 남기고, 부족한 증거 필드(예: `log_evidence` 빈 배열, trigger 줄 없음)를 기록한다.
6. 판정 결과에는 라벨, 적용한 `W` 값, `t_abort_anchor` 출처(`log_evidence` timestamp), 근거 로그 줄의 원문 필드, 부족한 증거를 함께 남긴다.

## 9. 알려진 한계 (미확정으로 유지)

- `E/01-source-trace.md` 미확정: `Effect.retry` 정책이 실패 시 `cleanup()` 을 시도마다 호출하는지 여부. 구조상 `cleanup()` 은 retry 바깥의 `Effect.ensuring`(`processor.ts:690`)에 있으나 Effect 런타임 내부 동작은 추가 확인되지 않았다.
- `E/02-abort-triggers.md` §7 미확정: `SIGKILL`·crash 같은 강제 프로세스 종료가 `"Tool execution aborted"` 를 DB 에 기록하는지 여부. in-process `cleanup()` 이 실행되기 전에 프로세스가 사라질 수 있으므로 이 경우는 `미확정` 으로 둔다.
- `E/05-patch-window.md` 미확정: 실행 중인 바이너리(`1.19.4+minimax.2`)가 hub 파일 감시(`hub-watch.ts`, `7faef80ba4`)를 포함하는지. `reload-dispose` 라벨은 이 가정이 아니라 스냅샷 로그(`reloading config and instances` 등)와 `watched-files.jsonl` 증거로만 판정한다.
