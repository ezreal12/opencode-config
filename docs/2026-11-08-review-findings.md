# 2026-11-08 적대적 검토 지적 통합본 (4개 검토자, 읽기 전용 검토 결과)

출처: ① 체크리스트 vs 설계 ② 소스 vs 설계 (A=메시지 전달·조회, B=통제·상속·검증·가드, C=도구·렌더러·훅·프롬프트).
분류: DIVERGE(설계와 다름) / OMISSION(설계에 있는데 없음) / EXTRA-VALID(설계에 없으나 유효, PASS) / EXTRA-INVALID(설계에 없고 무익·위험, FAIL) / DRIFT(구현자가 승인 없이 설계·결정 변경).
리드가 직접 확인한 것: A5(focus), A6/B3/C1(stop 경로·ps_ask instruction 무시), B5/C5(mtime 없음), B8(ParserError 없음).

## 결정 (사용자 지시 "전부 개선하고 보고" = 아래 추천안 적용. 사용자가 되돌릴 수 있도록 변경 기록에 남긴다)
- DEC1 설계서 5.14의 구현자 추가 문장: "guard가 막은 범위 위반은 Run을 실패시키지 않는다"는 **유지**(막힌 호출은 흔적을 남기지 않음)하되 변경 기록에 기재. `audit_ignore` 기본값은 **`[]`로 되돌리고**(환경 우회를 설계 기본값으로 박지 않음) 하네스가 `PS_LIMITS_JSON`으로 `["undefined/**"]`를 주입(HOME 격리는 유지).
- DEC2 `done` 본문의 FAIL 문자열 파싱(`FAIL_BODY`)은 **삭제**(설계 5.5 "LLM이 쓴 값은 상태 전이의 근거가 아니다"). 검증자의 불합격은 `ps_report kind=failed`로만 판정(VERIFY_FOOTER·verifier.md가 이미 지시). 검증 **명령 실행 증거**(선언된 문자열이 정상 시작·종료 코드 0으로 실행됨)는 **유지**하고 설계 5.14/5.24.19에 반영. `verify_commands_missing`(첫 `done` 1회 거부)도 유지하되 5.24.19 오류 코드 표에 추가.
- DEC3 끝난 노드 개별 표시: 4,000자 한도 이내면 펼치고 초과 시 오래된 끝난 노드부터 접는다 → 설계 5.24.8·5.24.17 문구를 코드에 맞춘다.
- DEC4 EXTRA-VALID 12건(아래 목록)은 설계서에 반영한다.

## ① 체크리스트 지적 (CL-F#)
BLOCKER: F1 §3 담당표가 공통 불변조건(I1~I13)을 좁힘 → 공통 항목(S1,S2,K1,Q3,L1~L4,V*,O1)은 모든 시나리오에서 PASS/FAIL만, 면제는 표에 열거된 것만. F2 귀책 M은 설계 7장의 행동 관찰(I9,I12,J1,배정된 bash 쓰기)에만; 요구사항 1~5 불변조건 위반은 원인이 모델이어도 P. F26 K5(stop/cancel/budget 하위 트리 전파)는 드라이버 D2에 단계가 없음 → 드라이버에 추가하고 K5a~c로 세분화, 없으면 미실증=라운드 불합격.
MAJOR: F3 미배정 항목(O2,O3,J1,Q5,D7)에 담당 지정. F4 D9(subruns_active)는 M4/드라이버로, 시도≥1회·거부를 커버리지로. F5 각 항목에 "발생 조건" 열, 0회면 PASS 금지·"미실증". F6 체커 INVALID 사유는 검증자가 P로 인정하거나 근거로 반박해야 함. F7 무효 횟수 상한(3회째 사용자 보고)과 드라이버 대체 가능 목록. F10 V1 증거: 하네스가 meta에 명령(serve/run/follow-up 인자, 비밀번호 제외) 기록. F11 V4 증거: 하네스가 시작·종료 시 플러그인·체커·시나리오 파일 SHA256을 meta에 기록. F14 D6은 상한만 있어 일찍 도착도 PASS → "30초±허용오차, 즉시 사건 동봉 시 예외, 이르면 FAIL". F15 D8·O3 임계값 통일(3회 초과), D8 체커는 I9+polling(I12는 별도 항목). F16 K6에 설계 문장만 쓰고(차단된 위반 비상향은 설계에 추가된 규칙이므로 DEC로 처리) 빠진 규칙 4개(ps_view는 해소 아님, about 없는 ps_ask는 시계 안 멈춤, 최상위에서 멈추고 토스트, P가 지휘 자식이면 한 단계 더) 추가. F17 K3/K6 에스컬레이션 관련 체커 매핑 과장 → 수동 표기와 판정 방법. F18 K3은 설계 5.24.12 항5의 시계 전부(도구 실행 한도·질문 시간 초과·note 지연·stop 정리·제공자 오류 재전송·보고 없는 종료 포함) 인용. F26~F35 신설 항목: 하위 트리 stop/cancel/budget(K5a~c), 상속 완화 거부(K7b: read_only·예산·깊이·task_limit), 아래 방향 소통(질문-답 짝, parent_message 즉시 해제, 경로별 전달), idle/busy 부모 깨움(감시 주기 + 5초)과 I12, 전달 실패 경로(새 messageID 재전송·unreachable·중복 #seq·too_long·rate_limited), 보고 독촉(noReply/도구 결과로만, report_overdue, 면제), 조회 범위의 나머지 표면(ps_wait(run_id), inputs run_id:task, focus, 감사 보고, 오류 문구)과 **성공 출력의 과잉 노출 금지**, 지휘 자식 감시 예외·orchestrator_max_silence, 일시정지 세부(겹침·pause_leak·재시작 유지·권한 reject·시작 경쟁·우선순위).
MINOR: F8 검증자 독립성(구현/체커 작성자가 아님, checks.json 열기 전 DB·일지로 먼저 판정). F9 ID 충돌: 항목 `R1~R9`, 드라이버 `DRV1~DRV5`. F12 V6→checkerErrors 자동, V8→ENVIRONMENT_ARTIFACT 노트. F13 허용오차 숫자 확정(D6 -1.5/+2 s, Q2/K3 ±4 s). F19 K4: 모델 행동(중단 단계 재실행)은 관찰로, 보관 지시 재전달·ps_wait/ps_ask `paused` 반환을 조건에. F20 K2 구간 기점은 pause_complete(또는 abort 반환+1.5 s). F21 Q4는 수락된 지시와 상향 보고의 from→to 일치(거부 표시는 설계에 없음→DEC3처럼 설계 반영 대상이면 유지). F22 H4 설계 근거 부족 → 설계 5.14에 근거 추가 또는 삭제(권고: `ps_plan` 경고 `verify_command_shell_syntax`를 구현하고 설계에 반영). F23 D1 대리 보고 처리 명시. F24 Q1 필드 목록·접기 허용·시점 기준. F25 L1 "끝난 뒤 5초 대기". F36~F40 adopt/orphan, 사람 개입, 슬롯, 위협 모델, 폴링 유도 문구 정적 검사. F41~F50 체커 매핑 정정.

## ② 소스 지적

### A (메시지 전달·조회, core.mjs 중심)
- A1 [DIVERGE BLOCKER] `orderForDelivery`(F4-4)가 같은 Task의 오래된 묶음 사건을 새 즉시 사건 앞으로 끌어올려, 출력 한도(1,500)가 차서 **대기를 깨운 즉시 사건이 이월**됨. 설계 5.24.13 순서(등급→seq) 복귀, 대기를 깨운 사건은 항상 첫 반환에 포함. 증거 e2e-out/5/M1/journal/run1.jsonl(#254).
- A2 [DIVERGE BLOCKER] `waitReleasable`: 프롬프트로 이미 알린 사건이 대기를 풀지 못함(+리드의 NEEDS_ACTION 편집이 5종만 복원). 설계 5.24.13: 알린 즉시 등급 사건(과 나이 찬 묶음)은 한 번 대기를 풀고 `consumed`; 정보 등급만 제외. INTEGRATION-LOG의 "설계가 받아들일 결정"(F4-4) 철회.
- A3 [DIVERGE MINOR] 묶음 타이머는 묶음 사건이 올 때 대기자가 있어야만 걸림; `wait()`가 큐의 가장 오래된 묶음 사건의 남은 나이만큼 타이머를 걸고, 만료 시각 기준으로 판정.
- A4 체커 쪽: M1-batch가 즉시 사건이 풀어 준 정상 동작을 "조기 전달"로 판정 → 체커를 "즉시 사건 동봉이면 정상"으로.
- A5 [DIVERGE MAJOR] `ps_view focus`: tools가 `isPsSession`(Run 소유자도 true)로 판정해 Run을 가진 최상위가 거부됨 → 자식·포크 판정(`psContext`)으로, 실제 core를 쓰는 테스트.
- A6 [DIVERGE MAJOR] `stop`이 `stopAttempt`로 곧장 가서 `ps_wait` 해제·`ps_ask` 결과 전달(5.24.4 경로 2·3)을 건너뜀 → `stop`도 같은 경로를 먼저 타게(핸드셰이크 60초 유지), stop-during-ps_ask 테스트.
- A7 [DIVERGE MINOR] `ps_control target="run99:a"`는 없는 Run이면 `task_not_found`, 남의 Run이면 `out_of_scope` → 접두사가 run 꼴이면 모두 `out_of_scope`.
- A8 [OMISSION MINOR] 부모가 `ps_wait` 중일 때 즉시 사건에 TUI 토스트 없음(5.6).
- A9 [EXTRA-INVALID 보류] `verify_commands_missing` → DEC2에 따라 유지·설계 반영. A10 [EXTRA-VALID] 끝난 노드 개별 표시 → DEC3. A11 [EXTRA-VALID] control.rejected/moot/seen/unseen 일지·report_flood·invalid_milestone. A12/A13 [DRIFT] 설계 5.14 문장·INTEGRATION-LOG의 "설계가 받아들일 결정" → DEC1~4로 처리하고 변경 기록 문서에 전부 기재.

### B (통제·상속·일시정지·에스컬레이션·검증·감사·가드)
- B1 [DRIFT MAJOR] 설계 5.14에 구현자가 넣은 두 문장 → DEC1.
- B2 [DIVERGE MAJOR] 지휘 자식 `judgeAttempt`(core ~3258-3275): 하위 Run을 기다린 시간이 시간 초과 시계에서 빠지지 않음 → 일시정지 구간처럼 빼고, 하위 Run 종료 직후 timeout이 안 나는 테스트.
- B3 = A6.
- B4 [OMISSION MAJOR] `ps_plan` 겹침 검사(core ~897-916)가 orchestrate Task의 `write_scope`를 제외 → 지휘 Task도 포함(5.4, 5.24.7).
- B5 [OMISSION MINOR] 산출물 "Attempt 시작 이후 수정됨" 검사 없음(5.14) → 엔트리의 fs 포트에 mtime 추가 + 비교.
- B6 [DIVERGE MAJOR] `pause_leak` 2초 휴리스틱(core ~2817-2823, 2936)이 시작 경쟁(쉬는 세션에 보낸 abort는 무효, G19 Q1)에서 재중단을 건너뜀 → "우리 abort 이후 idle이 관찰됐다"로 판정, 시작 경쟁 테스트.
- B7 [DIVERGE MINOR] 일시정지 시 하위 Run만 `paused_control`, 대상 Task의 Run은 `running` → 의도라면 5.24.12·5.5 문구를 "하위 Run은"으로 정정(설계 수정).
- B8 [DIVERGE MAJOR] 선언 명령이 PowerShell 5.1 `&&` ParserError(종료 코드 1)로 실패해도 `ran` → (`NOT_STARTED_EXITS`는 126/127만). 일반화: 선언 명령은 **종료 코드 0이고 정상 시작**일 때만 증거; 종료 코드 비정상은 `failed_exit`, `ParserError|InvalidEndOfLine|not a valid statement separator|syntax error|unexpected token` 등은 `not_started`; 같은 명령 재시도 성공 시 해소; 판정은 `unverified`, 첫 `done`은 1회 `verify_commands_missing`로 거부. `ps_plan`에 `verify_command_shell_syntax` 경고(win32 + SHELL 미설정 + `&&`/`||`): 보고서에 ran_instead/denied/not_started/failed_exit 노출.
- B9 [EXTRA-INVALID MINOR] `FAIL_BODY` 정규식 → DEC2: 삭제.
- B10 [EXTRA-VALID] verifyEvidence/exit·not_started 증거 → 설계 5.14·5.24.19 반영. B14 상위 규칙 문구 원문 상속+top-level `*패턴*` 포장 → 5.24.7 표에 행 추가. B15 하향 통제 수신 확인·`control_unseen`·`control.unreachable` → 5.6 정보 사건 목록. B16 에스컬레이션 해소 보강 → 5.24.6 표. B17 통합 verify 자식의 `max_tasks_total` 예외 → 5.9. B18 omO 접두어 벗기기 → 5.24.16. B19 읽기 허용 목록 확장(grep/head/tail/wc/git remote -v 등)·`--no-pager` 정규화 → 5.11 표.
- B11 [EXTRA-INVALID MINOR] `subtree_unresolved`에 손자 글 80자+#seq 부착(core ~3109-3110)이 래핑 없이 올라감 → 손자 글을 싣지 않고 감독자가 아는 필드(Task id, 종류 라벨, #seq, 경과 시간)만.
- B12 [DIVERGE MINOR] `orchestrate_write_scope_missing`(설계 오류 코드 표에 없음) → `write_scope_outside_parent` 코드로 하고 메시지로 구분(7장 행). B13 [DIVERGE MINOR] 자식 계획이 max_tasks_total/max_depth를 올리면 `constraint_relaxed` → 5.24.7 표에 한 줄 추가.

### C (도구·렌더러·훅·프롬프트)
- C1 [DIVERGE MAJOR] `ps_ask`가 코어의 `{answer:null, instruction:{action,text,cseq}}`/`paused`/`ended`를 읽지 않아 `stop`·`redirect` 지시가 사라지고 "답 없음(시간 초과)"으로 나감 → 지시문을 결과로, paused는 "일시정지됨", ended는 "Attempt 종료".
- C2 [DIVERGE MAJOR] `parent_message` 사건이 `ps_wait` 반환에서 `eventChunk`로 120자 컷 → 지시 본문 전문(≤1,000자) 경로로 렌더.
- C3 [DIVERGE MAJOR] `PENDING CONTROL`(tools `pendingBlock`)이 지시를 700자·합계 1,500자로 말없이 자름, 라벨이 `[#3 ask]` → `[부모 지시 #N]`/`[부모 질문 #N]` 라벨, 본문 전문, 넘치면 다음 결과로 이월; `ps_control` text는 1,000자 초과 시 `too_long`(core).
- C4 [DIVERGE MAJOR] `ps_ask`가 `ctx.abort`로 반환해도 코어의 `asks` 항목·`awaiting="ask"`·600초 타이머가 남음 → 코어에 `cancelAsk(sid)`(질문을 보관 상태로 되돌림, 사람 ESC면 답이 나중에 와도 안 사라짐) + tools가 abort 때 호출. `ask_pending` 등 누락 오류 문구(C11).
- C5 = B5. C6 [OMISSION] `rate_limited`에 `retryAt` 미표시. C7 [OMISSION] `renderTree` 헤더에 "하위 Run 포함" 없음(5.18).
- C8/C9 [DRIFT] → DEC. C10 `ps_ask` 설명 "최대 900초" vs 실제 600초 고정 → 설명을 "기본 600초"로, 설계 5.3 문구를 5.24.19에 맞춘다.
- C12 [EXTRA-VALID] stripEnvPrefix → B18. C13 [EXTRA-VALID] noteToolDone/tool_denied → B10. C18 `PS_E2E_EXPOSE_CORE`: 운영 코드에 시험용 전역 → 기본 꺼짐 유지, 켜질 때 plugin.log에 경고 한 줄, `PS_E2E_MARKER` 환경변수 요구.
- C14 [OMISSION MINOR] Parallel-Sisyphus.md에 orchestrate Task의 `write_scope` 필수(없으면 하위 write 불가) 한 문장. C15 워커·verifier 프롬프트에 "stop 지시를 받으면 60초 안에 ps_report(failed|done)" 한 줄. C16 [EXTRA-INVALID] 규칙 4곳 중복·지휘 자식에게 wave 종료마다 수동 progress 요구(감독자가 자동 상향) → 중복 통합, 수동 progress는 milestones가 있을 때만. C17 문구 오류("내 부모가 ps_wait 중에…") 정정.

## 설계서 반영 목록 (EXTRA-VALID 12건 + 정정)
5.3(ps_ask 타임아웃, done 거부 사유 `verify_commands_missing`), 5.6(정보 사건 `control_unseen`/`control.unreachable`), 5.9(통합 verify 자식 예외), 5.11(읽기 허용 목록), 5.14(검증 명령 실행 증거·`ran_instead`·`not_started`·`failed_exit`·Run 결과 상태, blocked violation 비실패, `audit_ignore` 기본 `[]`), 5.24.6(해소 보강), 5.24.7(규칙 문구 원문 상속, top-level `*패턴*`, 완화 입력 `constraint_relaxed`), 5.24.8·5.24.17(끝난 노드 펼침 기준), 5.24.12(Run 상태 문구), 5.24.16(omO 접두어 벗기기와 omO 버전 의존), 5.24.19(오류 코드 추가). 변경 기록 문서 `docs/2026-11-07-parallel-sisyphus-v2-design-changes.md`에 각 변경과 "구현자 선행 추가 → 2026-11-08 사용자 '전부 개선' 지시로 추천안 적용"을 기재.
