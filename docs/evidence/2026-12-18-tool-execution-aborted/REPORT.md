# Tool execution aborted 조사 보고서 (2026-12-18)

기준 스냅샷: `.opencode/state/abort-forensics/input/` (스캔 시각 `2026-12-17T23:57:03.046Z`). OpenCode 데이터 폴더와 `*opencode.db*` 는 직접 읽지 않았고 스냅샷만 사용했다.
`E` = `docs/evidence/2026-12-18-tool-execution-aborted`.

## 요약

- 스냅샷의 DB 스캔 결과 `Tool execution aborted` 관련 행은 **327건**이다. 전체 part 785,354개, 전체 세션 5,856개, DB 크기 37,515,309,056 bytes 기준이다 (`E/03-inventory.md`, `E/03-aborts.jsonl`).
- 소스상 이 문자열은 **원인이 아니라 cleanup 결과**다. `packages/opencode/src/session/processor.ts:602` (`cleanup` 내부, `metadata.interrupted: true` 는 `:603`)에서 기록되고, `cleanup()` 은 `processor.ts:690` 의 `Effect.ensuring(cleanup())` 로 정상 종료·실패·인터럽트 어느 경로에서도 호출된다 (`E/01-source-trace.md` §1-§2, `E/02-abort-triggers.md` §0).
- 로그 상관 결과 327개 part_id 는 로그에 0회 등장했고(`E/04-log-correlation.md` 상관 방법 1), `session.id` + `messageID` 정확 매칭으로 **243건**에 `error=Aborted` 로그 근거를 찾았으며 **84건**은 근거가 없어 미확정으로 두었다 (`E/04-log-correlation.md` 결과).
- 원인 분류 집계(총 327): `subagent-cancel` 189, `session-abort` 29, `process-exit` 15, `reload-dispose` 8, `stream-error` 0, `미확정` 86 (`E/08-causes.jsonl` 327줄, `E/classify.mjs` 실행 결과 일치).
- 커밋 시각 기준 패치 전·후 비교(기준 시각 `2026-12-17T08:30:17Z`): 패치 전 262건(80.12%) vs 패치 후 65건(19.88%). 시간 정규화하면 일당 8.9073건 vs 100.9962건(11.34배)이지만, **설치된 바이너리가 패치(`7faef80ba4`)를 포함하는지 미확정이므로 인과 해석은 하지 않는다** (`E/05-patch-window.md`, `E/09-before-after.md`).
- 이전 회차의 수치 주장 6행을 스냅샷으로 재계산해 전부 정정했다 (`E/11-prior-claims.md`).

## 전수 집계

| 항목 | 값 | 근거 |
|---|---:|---|
| 스캔 시각 (`generated_at_utc`) | `2026-12-17T23:57:03.046Z` | `E/03-inventory.md`, `.opencode/state/abort-forensics/input/export-meta.json` |
| 전체 건수 (`abort_count` = `03-aborts.jsonl` 줄 수) | 327 | `E/03-inventory.md`, `E/03-aborts.jsonl` |
| 전체 part 수 (`total_parts`) | 785,354 | `E/03-inventory.md` |
| 전체 세션 수 (`total_sessions`) | 5,856 | `E/03-inventory.md` |
| DB 크기 (`db_bytes`) | 37,515,309,056 | `E/03-inventory.md` |
| aborted part 비율 | 327 / 785,354 = 0.0416% (참고값) | `E/09-before-after.md` |

- **분류 대상과 비대상**: `part_type == "tool"` 이고 `status == "error"` 인 행은 268건이며, 나머지 59건은 스캔 needle 문자열에 매치된 비대상 행이다(이 중 `미확정` 라벨 59건: reasoning 31, text 11, tool completed 16, tool running 1) (`E/07-classification-rules.md` §0, `E/08-causes.jsonl`, `E/11-prior-claims.md` 유의 사항).
- **로그 상관**: 327개 `part_id` 전부 로그에서 0회 검색됨 → `session_id` + `message_id` 정확 매칭과 epoch ms → UTC ISO 변환으로 비교. `log_evidence` 비어 있지 않은 part 243건(서로 다른 메시지 227개), 빈 배열 84건(그중 66건은 같은 메시지의 `level=INFO message=process` 줄만, 18건은 관련 줄 없음). 로그 − part 시간차는 min 0.007s, median 23.532s, mean 163.027s, max 5079.034s, 음수 0건 (`E/04-log-correlation.md`).
- **reload 로그**: `message="reloading config and instances"` 28줄, 전부 2026-12-17 UTC (`08:12:39.237Z` ~ `23:16:38.098Z`). 그중 2개 reload 시각에 `.claude\skills` 파일 mtime 이 2초 이내 일치(42개, 241개) (`E/06-reload-trigger.md` §2-§4, `E/11-prior-claims.md` 판정 1).
- **이전 주장 정정 요약**: reload 26→28회, 12-17 로그 `error=Aborted` 15→21건(10초 내 8→13건), 12-16 UTC tool error 59→60건, 12-01..17 UTC tool error 170건(도구별 분포 차이: bash 35, vs_wait 9, task 5, exp_learn 1), DB 스캔 171→170건(`status="running"` 1건 포함 시 171) (`E/11-prior-claims.md`).

## 원인 분류

분류 규칙은 `E/07-classification-rules.md` 의 라벨 6종(`session-abort`, `reload-dispose`, `process-exit`, `stream-error`, `subagent-cancel`, `미확정`)과 시간 임계값 `W_TRIGGER=10s`, `W_WATCH=5s`, `W_STREAM=120s(잠정)` 을 사용한다. 집계는 `E/08-causes.jsonl` 327줄이며 `E/classify.mjs` 출력과 같다.

| cause 라벨 | 건수 |
|---|---:|
| subagent-cancel | 189 |
| session-abort | 29 |
| process-exit | 15 |
| reload-dispose | 8 |
| stream-error | 0 |
| 미확정 | 86 |
| **합계** | **327** |

- `subagent-cancel` 189건 중 125건은 부모 cancel 로그가 존재하고, 64건은 row metadata(parent_session_id) 일치로 보강됐다 (`E/08-causes.jsonl`, `E/10-sample.md` 선정 방법 1).
- `reload-dispose` 8건은 reload 로그와 `watched-files.jsonl` mtime 대조로 판정됐으며, 2초 이내 사례 2그룹(10:39:57.723Z reload에 42파일 diff +0.446~+0.537s, 23:16:31.996Z reload에 241파일 diff −0.367~+0.756s)이 확인됐다 (`E/06-reload-trigger.md` §4).
- 대표 표본 20건(결정적 층화 추출): `subagent-cancel` 6, `session-abort` 4, `process-exit` 4, `reload-dispose` 3, `미확정` 3, `stream-error` 0 (`E/10-sample.md`).
- 라벨별 증거 조건과 적용 순서는 `E/07-classification-rules.md` §2-§8 에 있다. `packages/core` 의 `"Tool execution interrupted"` (`packages/core/src/session/runner/llm.ts:316`)는 `"Tool execution aborted"` 와 합치지 않는다 (`E/02-abort-triggers.md` §1.2, §7).

## 패치 전후 비교

기준 시각은 `E/05-patch-window.md` 의 `기준 시각: 2026-12-17T08:30:17Z` (커밋 `7faef80ba4` 시각 `2026-12-17 17:30:17 +0900` 의 UTC 환산, epoch ms `1797496217000`)다. 구분은 `E/03-aborts.jsonl` 의 `time_created < 1797496217000` (전) / `>=` (후) 이며 경계 동일 행은 0건이다 (`E/09-before-after.md`).

| 구간 | 발생 건수 | 전체 327건 중 비율 | 구간 길이 | 일당 발생률 |
|---|---:|---:|---:|---:|
| 패치 전 (< 기준 시각) | 262 | 80.12% | 29.4140일 (705.9370시간) | 8.9073 |
| 패치 후 (≥ 기준 시각) | 65 | 19.88% | 0.6436일 (15.4461시간) | 100.9962 |
| 후/전 배수 | — | — | — | 11.34배 |
| 합계 | 327 | 100.00% | — | — |

- 분모: 표의 구성비는 전체 327건, 일당 발생률은 구간 길이(시간)다. `total_parts` 785,354 / `total_sessions` 5,856 은 시간대 분할이 없어 구간 분모로 쓰지 않았다 (`E/09-before-after.md` 분모 선택 근거).
- 패치 전 구간 시작은 첫 발생 `2026-11-17T22:34:03.837Z` 이고, 패치 후 구간 끝은 스캔 시각 `2026-12-17T23:57:03.046Z` (마지막 발생 `23:56:25.784Z`)이다 (`E/09-before-after.md`).
- 한계: 설치본 `opencode --version` = `1.19.4+minimax.2` 는 패치 전 후보 `579bcb0db8` 릴리스와 일치하고 `7faef80ba4` 포함 증거는 없으므로 "패치 적용 효과"로 인과 해석하지 않는다. 패치 후 65건 중 38건은 `tool` 필드가 비어 있고 49건이 단일 세션 `ses_d7cacf134ffeYavuTUN8brVEz9` 에 집중됐으며 스냅샷 컷오프 이후는 없다 (`E/05-patch-window.md` §설치본과 후보 커밋 구분, `E/09-before-after.md` 해석 시 유의).

## 재현 방법

1. 원인 분류 집계 재현(저장소 루트에서):

   ```text
   node docs/evidence/2026-12-18-tool-execution-aborted/classify.mjs
   ```

   출력: `{"counts":{"subagent-cancel":189,"session-abort":29,"process-exit":15,"reload-dispose":8,"stream-error":0,"미확정":86},"total":327}` (`E/classify.mjs`, `E/08-causes.jsonl`).

2. 원천 행 수와 스냅샷 기준 확인: `E/03-aborts.jsonl` 줄 수가 327인지, `.opencode/state/abort-forensics/input/export-meta.json` 의 `abort_count` = 327 · `total_parts` = 785354 · `total_sessions` = 5856 · `db_bytes` = 37515309056 인지 확인한다 (`E/03-inventory.md`).
3. 로그 상관 재현: `E/04-log-correlation.jsonl` 각 줄의 `part_id` 집합이 `E/03-aborts.jsonl` 과 같은지, `log_evidence` 가 243건 비어 있지 않고 84건 빈 배열인지 확인한다. 방법(part_id 0회 검색 → session_id+messageID 정확 매칭 → UTC 시각 비교)은 `E/04-log-correlation.md` §상관 방법에 있다.
4. 이전 수치 재계산 필터는 `python` 예시 그대로 `E/11-prior-claims.md` §재현 필터에 있다 (`part_type == "tool"` and `status == "error"`, UTC 날짜 `time_created_utc[:10]`).
5. 패치 기준 시각과 커밋 대조 명령은 `E/05-patch-window.md` §패치 커밋에 있다 (`git -C <fork> show -s --format="%H%n%ci%n%P" 7faef80ba4`).

## 미확정

`E/08-causes.jsonl` 에서 `cause == "미확정"` 인 86건의 `part_id` 전체 목록이다(각 줄 사유 포함). 분류 대상이면서 `log_evidence=[]` 인 27건과, 스캔 needle 문자열 매치로 분류 대상에서 제외된 59건으로 구성된다 (`E/08-causes.jsonl` `missing_evidence`·`in_scope` 필드, `E/07-classification-rules.md` §7).

### 분류 대상(tool/error)이지만 로그 증거가 없는 27건

- `prt_1f648a35b001Hi0dJFO9wAoVkn` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1f648a799001a0KBA6qbUMoR6b` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1f648b88d0021rnSOCS0wmhdXo` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fda250b8001EYneKFwge87YJu` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fdc57338001SjTfr4dz7mRhbo` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=7, stream_error=6, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fdc578a5001Ud0tR6ABdaMOfl` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=7, stream_error=6, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fdc57c7b001pH7VZp0EwbJ4vM` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=7, stream_error=6, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fdc582c0001fTFN2g1LNOiF2W` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=7, stream_error=6, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fdc5893c001ERD0HXOPiV6bVm` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=7, stream_error=6, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_1fdf71160001JV56v4WCf4JgqA` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_2311e8f7b001dtrNQAhAbbnDEI` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=1, stream_error=1, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_23d8f43340016YD0fiQsA8YJOC` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=35, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_23d8f6492001SvAyjPTLqfayaO` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=35, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_23d8fefc40018vmuC9I3s72N2T` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=35, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_23d8ffc33001dxVmpmwt0FOgFx` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=35, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_23d904329001ZESeTS0TS4iuTD` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=35, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_245aa098e001QGC4tFT4SCqf92` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_245aa8a73001TtA60vxCy0eclg` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_245adb14c001WG7xR3q815OkYB` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_245add715001pJ7u7k3WfVnohS` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_245aec022001Yi01yg2R6vPK2Y` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_24da4ba39001RJcjpHmhwzsmKt` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=3, stream_error=5, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_250f0d00e001116vX1wmyKdktU` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_250f0d1f4001MVIKGRFvHLTo4d` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=3, stream_error=0, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_251cb12e3001DcaiaVz5WUJMe2` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=20, stream_error=56, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_2752d10f0001v8Ec5lT5RZe6R7` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=2, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)
- `prt_27cee3a8d001qRfd7Y4x03Gl6Y` — 분류 대상(tool/error)이나 `log_evidence=[]` 로 `t_abort_anchor` 없음; 같은 세션 로그 cancel=0, stream_error=2, non-Aborted process=0 → 시간 상관 불가 (`E/08-causes.jsonl`)

### 분류 대상이 아닌 59건 (스캔 needle 문자열 매치)

- `prt_2396fc12d001dXPulZoYO47u2f` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_23d90432d001aM0CUp1KJ1qj8l` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_245aec028001T1mvP7OL6At770` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_251c6ec35001b3kvtYmjci6ZNB` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치); anchor=2026-12-07T18:32:24.035Z (`E/08-causes.jsonl`)
- `prt_28646fde60014b8oJsrkBwY57b` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864afac7001BD9d5LiudPJELm` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치); anchor=2026-12-17T23:16:35.730Z (`E/08-causes.jsonl`)
- `prt_2864badfd001Hd2Nmm3YaTHv5G` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864c618b001t7xPEJDuD1iCTH` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864cbd7c0019jjRojfwHqIjxY` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864ce5f6001aJCvwCjTCGihCa` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864d6a4e001dQjLJm8vykJcR3` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864deba5001BKYJd1dN2XSEFa` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864ebab2001fvI7554cN1GhyE` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864ed458001VXGrsFdmNiftF0` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864ee7c1001tLvblYx3uHeB1G` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864eface001psSNxapNjpTxb5` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864f1fe3001g5bKKLUt5zKxmS` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2865001f40015t9T8Vxmck21MI` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28652e58b001FioqJy4lWgtEsO` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2865ceea700171vk7vFKkvlN1Y` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2866085ad001jTb8muZ1cAgcAd` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_286615b00001VOl0TNxEOiJkfL` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_286620849001kYyhhQqcXW4pZM` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28662d78f001S0wbOb4uuFg73F` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28663533d001uLSWl84alGHKA9` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28663f53b001qNu0cJEDEN5kyX` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28664a1a6001vcUjraBAeeqUgj` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_286662c8c001hyalnkz7vzmEKZ` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28668b60400167BIRVlxOIO37c` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28669fc50001fM1xTyfGesNaqH` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2866ecf1f00170VQDgCWlY6NXA` — 분류 대상 아님: part_type=reasoning, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28357e2d0001G4aymnBWndO7Qi` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2839605b3002OdoUNWlW4EMWMH` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2839631f80017qMqM3u7lw3aQc` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28646eaec002MIbmA3nKA97neP` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28649f5c1001J6fLhvKqXSq6Em` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864adff30011f960pDsCm836D` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2865104f2001Ck8T5pbD0Xl8el` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_286570a55001AKOAiYeLgA7jks` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2865e6a41001aKMPDUI3cAwwve` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28660d73f001gjLR078xEg7ssZ` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2866bd1a0001AKcGG2aepiZmQV` — 분류 대상 아님: part_type=text, status=None (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_23ce444a0001RT5h5O4IbbtE22` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_23cf0e1c8001fD5wOhgRMdSSTt` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2453a65e8001RM8yHUDZH9YBnQ` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_283275a14001Glerg7lqkHz20k` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_28355de5c001st6LMntn2xS7fj` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_283568628001nX9tLEr0Sl2lhM` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2835700c6001CVXIg6D216LZWk` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_283572ff7001dp1mvCKd8mBkD2` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864ec301001mGvGzdPhWJ02QD` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864ed7b2001u8HADIt2EP0gyV` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864eea5c001NuBGBt5I0RnRoA` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2864efd84001pOC3OGqb0vKrxY` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2865fab5f001paOqkzoduiEanM` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_286639794001iflhHCVV8McbTM` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_286677697001L0Ya7MOK1ithJ9` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2866a99e0001W6bWgEe32XCar3` — 분류 대상 아님: part_type=tool, status='completed' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)
- `prt_2866f8737001O13L5RS82Q3mg4` — 분류 대상 아님: part_type=tool, status='running' (스캔 needle 문자열 매치) (`E/08-causes.jsonl`)

### 미확정으로 남긴 조사 전체의 한계

- 설치된 바이너리(`1.19.4+minimax.2`)가 허브 파일 감시 커밋 `7faef80ba4` 를 포함하는지 미확정이다 (`E/05-patch-window.md` §미확정, `E/07-classification-rules.md` §9).
- `SIGKILL`·crash 같은 강제 프로세스 종료가 `"Tool execution aborted"` 를 DB 에 기록하는지 미확정이며, in-process `cleanup()` 실행 전에 프로세스가 사라질 수 있다 (`E/02-abort-triggers.md` §7, `E/07-classification-rules.md` §9).
- `Effect.retry` 정책이 실패 시 `cleanup()` 을 시도마다 호출하는지는 `processor.ts:690` 의 `Effect.ensuring` 구조상 retry 바깥 1회로 보이나 Effect 런타임 내부 동작은 추가 확인되지 않았다 (`E/01-source-trace.md` 미확정 사항, `E/07-classification-rules.md` §9).
- `stream-error` 라벨은 327건 중 0건이며, `W_STREAM=120s` 는 실측 근거가 없어 잠정값이다 (`E/07-classification-rules.md` 임계값, `E/08-causes.jsonl`).
- 패치 전·후 발생률 차이의 인과관계와 구간별 전체 호출 대비 발생률은 분모(시간대별 part 수·세션 수) 부재로 미확정이다 (`E/09-before-after.md`).
