# verifier-loop-controller v3 설계

- 작성일: 2026-11-19
- Run: `vtl-20261119-052036`
- 대상: `.opencode/plugins/verifier-loop-controller.js` (v3, 1325줄)
- 상태: 구현·전역 설치·live E2E 완료 (2026-11-19). 하네스 18/18, live 3/3.
- 운영 안내: [`docs/12-verifier-sisyphus.md`](12-verifier-sisyphus.md)
- Live 증거: [`docs/2026-11-19-verifier-loop-v3-live-test.md`](2026-11-19-verifier-loop-v3-live-test.md)
- 운영 안내: [`docs/12-verifier-sisyphus.md`](12-verifier-sisyphus.md)
- 감사 원본: [`docs/2026-11-19-verifier-loop-nlp-hook-audit.md`](2026-11-19-verifier-loop-nlp-hook-audit.md)

## 1. 목적과 실패 모드

v2 컨트롤러는 사용자·어시스턴트·task·체크리스트의 텍스트를 읽어 루프 상태를 추정했다. 그 구조가 만든 실패는 네 가지다.

1. **거짓 PASS (O-02).** 검증자 프롬프트 템플릿에 `VERDICT: PASS | FAIL` 줄이 있었고, 검증자가 그 줄을 고치지 않아도 `checklistValid`가 첫 `VERDICT:`를 PASS로 읽을 수 있었다.
2. **stale inflight (BUG-01).** `beforeHook`이 `work.dispatched`와 `inflight`를 먼저 기록했고, fable-method 가드가 task를 실행 전에 차단하면 `tool.execute.after`가 오지 않아 inflight가 영구히 남았다. 조건은 pending에 고정됐고 검증자는 0명 실행됐다.
3. **자연어 훅 27개.** `looksLikePermissionQuestion`, `looksLikePrematureCompletion`, `session.idle` 의도 판별, `checklistValid` 정체성 판별, 리드/스킬의 마지막 줄 읽기, 프로토콜 리터럴 처방이 상태 판정에 섞여 있었다.
4. **0조건 경로 부재와 부분 배치.** 스킬은 `N=0`을 허용했지만 `open`은 1개 미만을 거부했다. `begin_dispatch`는 ready 전원을 요구하지 않아 부분 배치가 가능했다.

v3의 목표는 하나다. **루프 상태는 원장과 도구 인자로만 결정한다.** 대화 읽기 0, 정규식 상태 판정 0, 체크리스트 내용 파싱 0이다. 컨트롤러 헤더도 이 계약을 명시한다 (`verifier-loop-controller.js:1-6`).

## 2. 불변식

| 불변식 | 규칙 | 구현 |
|---|---|---|
| Zero | 조건 0개는 `zero_authorized:true`와 비어 있지 않은 `zero_reason`이 **둘 다** 있을 때만 허용한다. 추론하지 않는다. | `:710-715`, 원장 필드 `:748-750` |
| One condition = one verifier | `begin_dispatch`가 ready 전원을 배치에 고정하고 verify 호출을 조건당 1개 발급한다. 부분 배치는 `missing_conditions`, 여분은 `extra_conditions`로 거부한다. | `:814-872` |
| Work barrier | 실행 중인 work unit이 하나라도 있으면 verifier dispatch를 거부한다. nextStep은 `wait`를 반환한다. | `:545-549`, `:826-828` |
| Full re-verification | 한 조건이라도 FAIL이면 round를 올리고 **모든** 조건을 pending으로 초기화한다. 이전 PASS도 token과 verdict를 지우고 다시 검증한다. | `:460-485` |
| Report gate | 모든 조건이 pass/fail/blocked이고 pass/fail 체크리스트 파일이 존재할 때만 `can_report:true`. | `:1027-1060` |
| Apply gate | `complete`는 `can_report` + all pass + (`applied` 또는 zero)일 때만 true. apply는 phase가 `apply`일 때만 허용되는 work envelope 작업이고, 다른 phase에서는 `work_wrong_phase`다. | `:1046`, `:1163-1175`, `:1239` |
| User-only stop | `USER_STOP` 파일 또는 `VTL_USER_STOP=1`이 없으면 stop을 거부한다. | `:1008-1027` |
| VTL-only inert | 활성 원장이 없는 세션의 훅은 즉시 반환한다. 일반 세션은 컨트롤러의 영향을 받지 않는다. | `:1036-1037`, `:1133-1134`, `:1184-1185` |

## 3. 상태 머신과 원장 스키마

### 3-1. Phase

```text
workers -> verifiers -> apply -> report -> done
                    \-> report (blocked / rounds exhausted)
workers -> report (zero conditions, after work settles)
any active phase -> report (user stop)
```

- `workers`: work unit을 실행한다. running unit이 있으면 `wait`.
- `verifiers`: ready/retryable 조건에 대해 `begin_dispatch`를 호출한다. 모든 task 호출은 `load_skills: ["fable-method"]` 를 포함해야 한다; 가드는 이 항목이 없으면 차단한다.
- `apply`: 모든 조건 pass, `applied=false`. apply envelope task를 한 번 보낸다.
- `report`: terminal 상태지만 complete가 아니거나, applied 후 최종 보고 단계.
- `done`: report가 complete를 반환한 상태. `isActive`가 false가 된다 (`:309-311`).
- `failed`: 종료 상태. `FINISHED_PHASE`에 포함된다 (`:30`).

### 3-2. 원장 필드 (ledger v3)

`open`이 만드는 원장은 다음과 같다 (`:739-760`).

| 필드 | 의미 |
|---|---|
| `version` | `3` (`:15`) |
| `run_id` | `vtl-<compactStamp>` 형식, 충돌 시 `-2` 접미 (`:247-257`) |
| `session_id` | 리드 세션. active 조회의 키 |
| `task` | 사용자 TASK 원문 |
| `phase`, `round`, `max_rounds` | 상태와 라운드. 최대 3 (`:17`) |
| `applied` | apply task 완료 여부 |
| `zero_authorized_by_user`, `zero_reason`, `verification_skipped` | 0조건 승인 증거 |
| `conditions[]` | 조건 배열 |
| `work.units[]` | work 회계. `id`, `round`, `status`, `started_ms`, `ended_ms`, `reason` |
| `batch` | 고정된 검증 배치. `{id, ids, opened_at}` |
| `inflight{}` | callID별 실행 중 작업. `kind`, `condition_id`, `started_ms` |
| `events[]`, `injections` | 관측용 이벤트와 idle 주입 횟수. 이벤트 80개 상한 (`:19`) |
| `created_at`, `updated_at`, `seq` | 타임스탬프와 단조 증가 순번 |

조건 객체는 `id`, `ordinal`, `text`, `status`, `attempts`, `token`, `checklist`, `verdict`, `reason`, `dispatched_at`, `settled_at`, `prior_verdict`를 가진다 (`:723-736`). 상태 값은 `pending`, `ready`, `running`, `pass`, `fail`, `retryable`, `blocked`다. terminal 집합은 `pass`, `fail`, `blocked` (`:29`).

`saveLedger`는 원장과 `current.json`을 원자적으로 쓴다 (`:296-307`). `current.json`은 `run_id`, `session_id`, `phase`, `updated_at`만 가진 조회용 포인터다.

## 4. VTL envelope 계약

모든 디스패치 task의 첫 비어 있지 않은 줄은 정확히 하나의 VTL JSON 줄이다.

```text
VTL: {"v":1,"run_id":"vtl-20261119-052036","phase":"work","condition":null,"token":""}
VTL: {"v":1,"run_id":"vtl-20261119-052036","phase":"verify","condition":"C1","token":"<uuid>"}
```

검증 규칙은 `parseEnvelope`에 있다 (`:174-232`).

- `v`는 숫자 1이어야 한다.
- `run_id`는 비어 있지 않은 문자열이다.
- `phase`는 `work` 또는 `verify`다.
- `condition`은 work에서 `null`, verify에서 `C<digits>` 형식의 조건 ID다.
- `token`은 문자열이다. verify에서는 dispatch 시 발급한 UUID와 정확히 일치해야 한다.
- 파싱 실패 코드: `missing_envelope`, `invalid_json`, `invalid_version`, `invalid_run_id`, `invalid_phase`, `invalid_condition`, `invalid_token`.

`beforeHook`은 envelope의 `run_id`가 활성 원장과 다르면 `run_mismatch`로 차단한다 (`:1077-1079`). phase가 원장 phase와 맞지 않으면 `work_wrong_phase` 또는 `verify_wrong_phase`다 (`:1084-1111`). verify 조건은 열린 배치에 속해야 하고 (`not_in_batch`), token이 일치해야 한다 (`invalid_token`) (`:1113-1123`).

프롬프트 빌더는 `workCall`, `verifyCall`, `applyCall` 세 개뿐이다 (`:589-621`). work와 apply는 `phase:"work"`, verify는 `phase:"verify"`를 쓴다. 그 외 프롬프트 문자열 가공은 없다.

## 5. BUG-01 원인과 수정

### 5-1. 원인

v2는 `beforeHook`에서 `work.dispatched`를 올리고 inflight를 기록했다. fable-method 가드가 task 5개를 실행 전에 차단하자 `tool.execute.after`가 호출되지 않았고, inflight 5개가 남았다. 준비 조건이 `completed >= max(dispatched,1)`였으므로 재시도로 completed가 7이 되어도 조건은 pending에 머물렀다. 검증자 dispatch가 영구히 불가능해졌다.

### 5-2. 수정

1. **시작 시점 기록.** work unit은 `beforeHook`이 실제로 task를 통과시킬 때만 `running`으로 추가된다 (`:1145-1162`). `work.dispatched` 카운터는 없다.
2. **완료 시점 제거.** `afterHook`은 work unit을 `done`으로 바꾸고 inflight를 지운다 (`:1215-1236`). apply는 `applied=true`로 바꾼다.
3. **TTL 정리.** `reconcile`은 `started_ms`가 `VTL_WORK_TIMEOUT_MS`(기본 600000ms, `:24`)를 넘긴 running unit을 `failed`/`timeout`으로 바꾸고 inflight를 제거한다 (`:412-424`). after 훅이 아예 오지 않는 차단도 여기서 정리된다.
4. **상태 기반 준비 판정.** dispatched/completed 비교를 없앴다. running unit이 없고 현재 round의 done unit이 있으면 조건을 `ready`로 올린다 (`:469-484`). done unit이 없으면 nextStep이 다시 work를 반환한다.
5. **Work barrier.** running unit이 있으면 `begin_dispatch`는 거부한다. phase가 `verifiers`가 아니면 `wrong_phase`, phase가 맞는데 unit이 남아 있으면 `work_barrier`다 (`:880-890`).
6. **회귀 테스트.** `F.bug01_before_without_after`가 after 훅이 오지 않는 timeout 경로를 고정한다 (`tests/verifier-loop-v3/evidence/w3-core-results.json`).
7. **stale call 해제 (2026-11-19 추가).** 실제 live run에서 fable-method 가드가 task를 VTL 훅 뒤에서 차단했다. before 훅이 unit을 `running`으로 저장한 뒤 가드가 throw하면 after 훅이 오지 않아 unit이 계속 남았다. 세 가지 구조 규칙으로 고쳤다.
   - **재dispatch가 이전 unit을 대체한다.** phase `workers`에서 새 work task가 들어오면 다른 running unit을 `failed`/`superseded`로 닫고 inflight를 지운다 (`releaseSupersededWork`, `:382-396`, 호출 `:1147-1150`). dispatch는 동기이므로 이전 호출이 아직 실행 중일 수 없다. 같은 이유로 verify 재시도는 같은 조건의 이전 inflight를 풀고 `retryable`로 되돌린다 (`:1187-1202`).
   - **inflight 없는 running unit은 고아다.** `reconcile`이 inflight 항목이 사라진 running unit을 `failed`/`orphaned`로 닫는다 (`:456-468`).
   - **apply 재시도도 이전 apply inflight를 지운다** (`:1167-1170`).
   - **회귀 테스트.** `F2.bug01_blocked_first_call`이 live 순서를 그대로 재현한다. 차단된 첫 work 호출 → 재시도 → stale unit 해제 확인 → 재시도가 실행 중일 때 barrier 유지 확인 → 차단된 verify 호출 → 재시도가 `condition_not_verifiable` 없이 통과하는지 확인.

## 6. 27개 NLP/문자열 훅: 제거 또는 교체

감사 문서 §4-1은 PROHIBITED 27개를 6개 범주로 분류했다. v3에는 그중 어느 것도 남아 있지 않다. 이번 턴에 컨트롤러를 `looksLike|lastAssistantText|resolveAgentModel|checklistValid|phaseLine|conditionLine|verdictLine|attemptLine|hasRunArtifacts|RegExp|.match|.test`로 검색한 결과는 0건이다. W3의 `w3-forbidden-grep.txt`도 같은 패턴으로 exit 1(무매치)을 기록했다.

| 원래 범주 | ID | v3 상태 | 교체 증거 |
|---|---|---|---|
| `looksLikePermissionQuestion` | H12, H13, R-03, R-04, R-05, H-01 | REPLACED | `question` 도구는 `nextStep().can_proceed`만 본다 (`:1062-1067`). 질문 문장 정규식 없음 |
| `looksLikePrematureCompletion` | H14, R-06, H-02 | REPLACED | 완료 판정은 report gate가 소유한다 (`:1027-1060`). idle은 상태만 주입한다 (`:1180-1224`) |
| `session.idle` 의도 판별 | H16 | REPLACED | `onSessionIdle`은 원장 phase와 nextStep만 읽는다 (`:1180-1224`) |
| `checklistValid` 정체성/표시 | H04, R-01, K-09, H-03, H-18 | REMOVED | 체크리스트는 `fileSize > 0`만 검사한다 (`:349-351`). 판정은 record_verdict가 소유한다 (`:876-920`) |
| 리드/스킬의 "마지막 줄 읽기" | H57 | REPLACED | `verifier_loop_record_verdict` 도구 호출과 report gate로 대체 (`:876-920`, `:1027-1060`) |
| 프로토콜 리터럴 처방 | D-02, D-03, D-04, D-06, D-10, D-14, D-15, D-16, D-20, D-22, D-24 | REPLACED | `PHASE:`/`CONDITION:`/`VERDICT:` 파싱 대신 VTL envelope (`:174-232`) |

핵심은 "파싱하지 않는다"가 아니라 "파싱할 것이 없다"이다. 프롬프트는 VTL 줄과 도구 호출 지시만 담고, 컨트롤러는 그 JSON과 원장만 읽는다.

## 7. Verdict 도구와 O-02 수정

`verifier_loop_record_verdict`의 인자는 `run_id`, `condition_id`, `token`, `verdict`, 선택 `reason`이다 (`:876-884`). 검사 순서는 다음과 같다.

1. 원장 존재와 active 여부 (`:886-888`).
2. 조건이 열린 배치에 속하는지 (`not_in_batch`, `:889-891`).
3. 조건 상태가 `ready` 또는 `running`인지 (`condition_not_verifiable`, `:894-896`).
4. token 정확 일치 (`invalid_token`, `:897`).
5. verdict가 정확히 `PASS` 또는 `FAIL` (`invalid_verdict`, `:898-900`).

통과하면 상태를 `pass`/`fail`로 바꾸고 `verdict`, `reason`, `settled_at`을 기록한다. verify inflight를 지우고 reconcile 후 저장한다 (`:901-910`). 조건을 terminal로 움직이는 경로는 이 도구 하나뿐이다. 두 번째 verdict는 `condition_not_verifiable`로 거부된다 (테스트 E).

O-02는 구조적으로 사라졌다. verify 프롬프트는 `VERDICT:` 템플릿 줄을 포함하지 않는다. 대신 record_verdict 호출을 지시한다 (`:610`). 컨트롤러는 체크리스트 파일 내용이나 대화 텍스트에서 verdict를 읽지 않는다. 따라서 "템플릿을 안 고쳐서 PASS로 읽히는" 경로가 없다.

## 8. session.idle 상태 주입

`onSessionIdle`은 세션의 active 원장을 찾고 reconcile한다 (`:1180-1187`).

- `applied && allConditionsPass`이면 주입하지 않는다 (`:1188`). 적용 완료 후 idle이 다시 돌아도 새 지시를 만들지 않는다.
- nextStep이 `can_proceed=false`이면 주입하지 않는다 (`:1193-1194`).
- action이 `work`, `begin_dispatch`, `apply`, `report`일 때만 `NEXT: <label>`을 만든다 (`:1195-1200`).
- 본문은 run id, phase, 조건별 `id status`, `NEXT: <label>`, `verifier_loop_next` 호출 지시로 끝난다 (`:1201-1208`). `PHASE:`, `CONDITION:`, `VERDICT:` 같은 마커는 넣지 않는다.
- 주입은 1500ms 스로틀과 20회 상한을 가진다 (`:23`, `:1189-1192`).
- 테스트 E7: idle 후 `NEXT: verify`가 나오고 금지 마커가 없으며, applied 상태에서는 새 주입이 없다.

## 9. VTL-only fail-closed

`findActiveBySession`은 `current.json` 또는 `vtl-*` 원장 중 `session_id`가 현재 세션과 같고 active인 것만 반환한다 (`:313-341`). active 원장이 없으면 before/after/idle 훅은 즉시 반환한다 (`:1036-1037`, `:1133-1134`, `:1184-1185`). 그래서 일반 세션은 inert이고, 테스트 G가 이를 확인한다.

VTL 세션 안에서는 반대다. task 프롬프트에 VTL 줄이 없거나 JSON이 깨졌거나 run_id가 다르면 task를 실행하기 전에 throw한다 (`:1072-1079`). 플러그인이 `tool.schema`를 얻지 못하면 컨트롤러는 inert로 남고 아무 것도 강제하지 않는다 (`:652-657`). 즉 "VTL 세션은 fail-closed, 비VTL 세션은 inert"가 계약이다.

## 10. 증거와 테스트 맵 (W3 18/18)

| 묶음 | 항목 | 결과 | 증거 |
|---|---|---|---|
| Core | A envelope | PASS | `missing_envelope`, `invalid_json` |
| Core | B zero | PASS | 미승인 `zero_not_authorized`, 승인 ok |
| Core | C malformed + run mismatch | PASS | `run_mismatch`, `missing_envelope` |
| Core | D begin_dispatch subset | PASS | 부분 배치 `missing_conditions`, 전원 배치 ok |
| Core | E record_verdict | PASS | bad token, PASS, second `condition_not_verifiable` |
| Core | F BUG-01 | PASS | stale work 정리, inflight 0, next work |
| Core | F2 BUG-01 blocked+retry | PASS | stale unit `failed`/`superseded`, 재시도 중 barrier 유지, verify 재시도 해제 |
| Core | G non-VTL inert | PASS | 일반 task가 before 훅을 그대로 통과 |
| Core | H todowrite | PASS | 빈 todo 차단, 조건 완료 차단, 작업 항목 허용 |
| E2E | E1 n2 pass/apply/report | PASS | can_report true, complete false, apply 후 complete true |
| E2E | E2 fail then full reverify | PASS | round 2, 모든 token 교체, 이전 verdict 보존 |
| E2E | E3 zero conditions | PASS | verifier 0명, report complete |
| E2E | E4 work barrier | PASS | running work 중 dispatch `wrong_phase` |
| E2E | E5 one verify per condition | PASS | 중복 verify와 배치 밖 verify 거부 |
| E2E | E6 apply gate | PASS | 조기 apply `work_wrong_phase` |
| E2E | E7 idle injection | PASS | `NEXT: verify`, applied 후 무주입 |
| E2E | E8 report gate | PASS | 체크리스트 누락 시 can_report false |

원본: `tests/verifier-loop-v3/evidence/w3-core-results.json`, `w3-e2e-results.json`, `w3-summary.md`, `w3-forbidden-grep.txt`, `w3-node-check.txt`. 합계는 core 9/9 + E2E 8/8 + legacy 1/1 = 18/18이다.

Live E2E 3건은 `tests/verifier-loop-v3/evidence/live/` 와 [`docs/2026-11-19-verifier-loop-v3-live-test.md`](2026-11-19-verifier-loop-v3-live-test.md) 에 있다.

## 11. Run 1 / Run 2 계획

- **Run 1 (core, A-H + F2).** 임시 workdir와 가짜 session id로 컨트롤러 로직만 검사한다. envelope 파싱, 0조건 승인, run mismatch, 배치 고정, verdict, BUG-01 두 경로, inert, todo gate를 포함한다. 완료 기준은 9/9.
- **Run 2 (E2E, E1-E8).** 임시 workdir에 실제 원장을 만들고 전체 수명주기를 실행한다. 2조건 pass/apply/report, FAIL 후 전체 재검증, 0조건, work barrier, 조건당 검증자 1명, apply gate, idle 주입, report gate를 포함한다. 완료 기준은 8/8.
- **Live E2E (완료).** 2026-11-19에 실제 `opencode run` 프로세스 3개로 N=2 PASS, N=2 FAIL→fix→PASS, 0조건을 실행했다. 결과와 경로는 `docs/2026-11-19-verifier-loop-v3-live-test.md`.

하네스 세 묶음은 18/18 PASS이고 live E2E도 통과했다. 남은 작업은 전역 동기화 검증과 TUI 재시작이다.

## 12. 위험과 보류 항목

- **쓰기 범위 런타임 차단 없음.** 작업자 프롬프트에 금지 경로를 쓰는 방식은 그대로다. 사후 `git diff --name-only` 확인이 필요하다.
- **최종 산문 차단 없음.** 컨트롤러는 task/report 게이트와 idle 주입까지다. 이미 출력된 문장은 회수하지 못한다.
- **체크리스트 품질은 검증자 책임.** v3는 내용을 파싱하지 않으므로 빈 파일만 아니면 통과한다. 검증자 프롬프트와 에이전트 정의의 품질이 중요하다.
- **work timeout 기본 10분.** 긴 빌드는 `VTL_WORK_TIMEOUT_MS`로 늘린다. 상한 1시간 (`:26`).
- **installer 덮어쓰기 위험.** `install-verifier-team-loop.ps1`을 다시 실행하면 전역 리드/멤버/스킬이 upstream 판으로 덮인다. 반드시 sync를 다시 실행하고 해시를 비교한다 (`docs/11`).
- **live run은 3건이다.** N=2 PASS, N=2 FAIL→fix→PASS, 0조건. 해피 패스 밖의 조합(예: 5조건, 3라운드 소진)은 아직 live로 돌리지 않았다.
- **stale call 해제는 동기 dispatch를 전제한다.** work/verify task는 `run_in_background: false` 계약이다. 백그라운드로 두면 새 dispatch가 이전 unit을 `superseded`로 닫을 수 있다.
- **TUI 재시작 필요.** 전역 파일은 새 프로세스에서만 로드된다. 이미 떠 있는 TUI는 재시작해야 v3 수정이 적용된다.

## 13. Verifier-Team-Lead 신규 계약 → Verifier-Sisyphus 병합 설계

이 절은 설계다. 구현은 사용자 컨펌 후에만 시작한다 (13-6). 이번 턴 범위는 이 절 추가뿐이고, 에이전트·플러그인·스크립트·스킬 파일은 바꾸지 않는다.

### 13-1. 배경: 무엇이 바뀌었고 왜인가

v3 작업 중 리드 프로필은 130줄 prototype 판이었다. Run 2 병합은 그 판에 upstream 373/374줄 리드의 목적·고통 확인, 결정 우선, STE-100, 전송 전 점검을 유지·복원하고, 기계가 검사할 수 있는 `VTL_FINAL` 줄을 추가했다 (`docs/2026-11-20-verifier-loop-v3-handover.md` §3-2). 이 병합이 commit `8eedf24` (`feat(verifier-loop): merge Run 2 C2/C3 lead contract and installer ownership`)이고, 같은 커밋이 `Verifier-Team-Lead.md` 를 258줄 추가·12줄 삭제, `verifier-team-loop/SKILL.md` 를 25줄 추가·1줄 삭제했다 (총 변경 270줄·26줄). 계약 테스트 `tests/verifier-loop-v3/test-c2-c3-contract.ps1` 은 59/59 PASS 로 기록됐다. 병합 전에는 이 규칙이 없어서, 루프가 기술적으로 맞아도 사용자의 실제 요청을 놓칠 수 있었다.

리드 원문은 현재 `.opencode/agents/Verifier-Team-Lead.md` 에 있다. Gate 1은 `:131`, 조건 상한 5는 `:142`, Gate 7은 `:184`, `VTL_FINAL` 템플릿은 `:270`, STE-100 절은 `:291`, pre-send 체크리스트는 `:399` 다. 인용과 줄 번호는 이 파일 기준이며, 같은 커밋의 계약 테스트가 `VTL_FINAL` 키 집합을 고정한다.

### 13-2. 규칙마다 막으려는 실패 (1:1)

| 리드 요소 | 원문 위치 | 막으려는 구체적 실패 |
|---|---|---|
| Gate 1 PURPOSE/PAIN | `Verifier-Team-Lead.md:131-138` | 목적을 모른 채 조건부터 만들어, 검증 목록이 사용자의 고통과 무관해진다 |
| Gate 2 조건 예산 | `:140-144` | 조건이 5개에서 9개로 늘어나 검증자·라운드·시간이 사용자 승인 없이 커진다 (`:380` condition inflation) |
| Gate 3 질문에 먼저 답하기 | `:146-156` | 사용자의 필요성 질문에 답하지 않고 새 계획만 제시한다 (`:382`) |
| Gate 4 review = 결정 | `:158-166` | "review"에 이유 없이 "전부 유지"로 답해 삭제·수정 결정을 피한다 (`:383`) |
| Gate 5 결정 우선 | `:168-176` | 결정이 보고서 끝에 묻혀 사용자가 앞부분만 읽고 잘못 판단한다 (`:384`) |
| Gate 6 "continue" ≠ 범위 승인 | `:178-182` | "계속"을 범위 확대로 해석해 조건·파일·비용을 몰래 늘린다 (`:381`) |
| Gate 7 아부·무단 확장 금지 | `:184-188` | 칭찬 오프너 뒤에 더 큰 범위를 붙여 사용자가 확장을 승인으로 오해한다 (`:385`) |
| `VTL_FINAL` | `:262-285` | "완료" 산문에 기계가 확인할 값이 없어 거짓 완료가 통과한다 (`:387` inventing a verdict/PASS) |
| STE-100 한국어 | `:287-336` | 긴 문장·난해어·은유로 계약과 조건을 사용자가 오해한다 (`:386`) |
| pre-send 체크리스트 | `:399-411` | 위 규칙을 알면서도 전송 직전 확인을 건너뛰어 같은 위반이 반복된다 |

### 13-3. 요소별 적용 설계

우선순위는 `vs_*` 도구 결과와 엔진 상태 > 이 절의 새 규칙 > 기존 §1~§5 > 엔진 렌더 문구다. 충돌 세 건은 기존 규칙이 이긴다. 첫째, 조건 5개 상한은 Verifier-Sisyphus에 적용하지 않는다 (§2의 N 조건 규칙이 이긴다). 둘째, Verifier-Sisyphus에는 `todowrite` 도구가 없다 (`todowrite: false`, `:14`). 그래서 pre-send 9번은 "`vs_view` 상태 확인"으로 대체한다. 셋째, 완료 판정은 `vs_view({ mode: "report" })` 의 `보고 가능: 예` 가 소유하고, `VTL_FINAL` 은 값을 복사만 한다.

| 요소 | 대상 파일·절 | 삽입할 최종 문장 | 우선순위·충돌 해소 |
|---|---|---|---|
| Gate 1 | `.opencode/agents/Verifier-Sisyphus.md` 새 절 `## 0. 응답 계약` | "조건을 만들거나 바꾸기 전에 `PURPOSE:` 와 `PAIN:` 을 한 줄씩 쓰고, 둘 중 하나를 채울 수 없으면 질문 하나를 남기고 멈춘다." | §2의 "No TASK: ask once"가 TASK 파싱에 우선한다. 이 에이전트의 tools 목록에 `question` 항목이 없으므로 질문은 텍스트 한 줄로 끝낸다 |
| Gate 2 | 같은 절 | "Verifier-Sisyphus는 5개 상한을 쓰지 않는다. 조건 수 상한은 엔진 상한이다(13-4)." | 리드 Gate 2는 트랙 (a) 전용이다. 컨트롤러가 아직 5로 막으면(13-4 말미) 5 초과 요청을 조용히 자르지 않고 상한과 승인 필요를 보고한다 |
| Gate 3 | 같은 절 | "사용자가 질문을 했으면 항목별로 먼저 답하고, 그 다음에 변경을 제안한다." | 기존 §2~§5와 충돌 없음 |
| Gate 4 | 같은 절 | "review 요청에는 기존 조건마다 `KEEP`, `MODIFY`, `DELETE` 중 하나와 이유를 붙인다." | 이유 없는 "전부 유지"를 금지한다 |
| Gate 5 | 같은 절 | "제안·리뷰·보고의 첫 세 줄은 `DECISION:`, `COST:`, `NEXT:` 다." | 최종 보고도 첫 세 줄은 같다. `VTL_FINAL` 은 그 아래, 조건 표 위에 온다 (리드 `:266-275` 와 같은 순서) |
| Gate 6 | 같은 절 | "`continue` 는 현재 계획의 재개일 뿐이고, 범위·조건·비용 증가는 별도 승인이다." | 기존 §5 "do not open round 2 without telling them" 과 같은 방향이다 |
| Gate 7 | 같은 절 | "칭찬으로 시작하지 않고, 동의하는 점과 바꾸지 않을 점을 함께 쓴다." | 없다 |
| `VTL_FINAL` | 새 절 `## 6. Final text hook` | "`VTL_FINAL:` 한 줄을 최종 메시지에 정확히 한 번 쓰고, 값은 `vs_view` 보고 객체에서 복사한다." | `verifier_loop_report` 가 없는 트랙 (b)이므로 값 원천은 `vs_view` 다. 키 집합은 리드와 동일하게 `v, run_id, can_report, complete, terminal, all_pass, applied, phase, conditions` 다 |
| STE-100 | 새 절 `## 7. Answer style (ASD-STE100 Korean adaptation)` | "사용자에게 보내는 모든 문장에 STE-100 원칙을 적용하고, 코드·경로·명령·식별자는 바꾸지 않는다." | 기존 §5 보고 형식(조건 표)은 유지한다 |
| pre-send | 새 절 `## 8. Pre-send checklist` | "전송 전에 11개 항목을 확인하고, 하나라도 빠지면 보내지 않는다." | 9번은 `todowrite` 대신 `vs_view` 확인으로, 10번은 `vs_view` 보고 게이트로 바꾼다 |

### 13-4. 조건 개수 정책 (결정)

**리드는 5개 상한을 유지한다.** 상한은 `verifier-loop-controller.js:16` 의 `MAX_CONDITIONS = 5` 이고, `:265` 와 `:768` 에서 강제된다. 이유는 리드가 검증자마다 `task` 를 한 메시지에 동시에 보내기 때문이다. OpenCode 서브에이전트 동시 실행 한도와 검증 비용 때문에 5를 넘기지 않는다. 리드 원문도 `:142` 에서 "Default and hard maximum: **5 conditions**" 로 같은 값을 쓴다.

**Verifier-Sisyphus는 5개 상한을 쓰지 않는다.** 상한은 엔진 값이다. 실제 값은 `.opencode/plugins/verifier-engine/core.mjs` 의 `DEFAULTS` 에 있다.

| 상한 | 값 | 근거 |
|---|---|---|
| 동시 실행 attempt | 15 (`global_limit`) | `core.mjs:59`, dispatch 루프가 `:2240` 에서 멈춘다 |
| tree 당 task | 30 (`tree_task_max`) | `core.mjs:62`, `taskCapOf` `:2037` |
| live session | 45 (`max_live_sessions`) | `core.mjs:76`, `:2151` |
| 계획 최소 동시성 | 2 (`max_concurrent`) | `core.mjs:1130` 의 `max_concurrent_min_2` |
| depth | 상한 없음 | `core.mjs:2036` 주석. 표시용 metadata 다 |

초과 시 처리는 상한마다 다르다. 동시 attempt가 15를 넘으면 새 dispatch가 멈추고 task는 대기한다(에러가 아니다). tree task가 30을 넘으면 plan이 `task_limit_exceeded` 로 거부된다 (`:1133`). live session이 45를 넘으면 `vs_start` 가 `session_limit` 을 돌려준다 (`:2151`). 이 검사는 owner 세션이 이미 자식 run일 때만 돈다 (`:2147-2148`). plan의 `budget.max_tasks_total` 로 tree 상한을 낮출 수 있다 (`:2037`).

**현재 격차.** 컨트롤러의 `open` 은 트랙과 무관하게 5개를 강제한다 (`:265`, `:768`). 그래서 오늘 Verifier-Sisyphus도 5개를 넘길 수 없다. 결정은 컨트롤러에 에이전트별 상한 경로를 추가하는 것이다 (13-6 파일 목록). 그 전까지 Sisyphus는 5개 초과 요청을 자르지 않고 "컨트롤러 상한 5, 초과하려면 승인 필요"로 보고한다.

### 13-5. apply gate 충돌 결정

관계는 컨트롤러가 소유한다. `complete = can_report && all_pass && (applied || zero)` (`verifier-loop-controller.js:1046`). work envelope는 phase가 `apply` 일 때만 apply로 처리되고, 다른 phase에서는 `work_wrong_phase` 로 거부된다 (`:1175`). phase가 `apply` 인데 모든 조건이 pass가 아니거나 이미 applied면 `apply_not_allowed` 다 (`:1163-1165`). `applied` 는 apply task의 after 훅에서 true가 된다 (`:1239`).

**결정: apply를 유지한다.** 근거는 회귀 기록이다. commit `6628031` 이 apply 단계를 제거하고 `complete` 에서 `applied` 조건을 뺐다. 그 변경은 하네스 E1/E2/E7/E8 을 깨뜨렸고, `c6824ec` 가 `6628031` 을 revert 해 apply gate를 복구했다 (`docs/2026-11-20-verifier-loop-v3-handover.md` §2, §8 "apply gate: v3의 완료 조건은 `all pass + applied`다"). 오늘 `w3-harness` 18/18 은 apply gate를 전제로 한다.

트랙 (b) 매핑은 다음과 같다. 엔진에는 apply phase가 없으므로, `applied` 는 write 프로필 task가 모두 `reported_done` 일 때 true로 정의한다. `all_pass` 는 모든 verify task가 done이고 선언한 명령이 실패 없이 실행된 상태다. 두 값 모두 `vs_view` 보고 객체에서 읽고, `complete = all_pass && applied` 로 계산한다. 이는 컨트롤러 식과 같은 모양이며, 컨트롤러의 apply 분기는 건드리지 않는다.

`docs/2026-11-19-verifier-sisyphus-contract.md` 의 C8(검증 전 적용 거부)은 현재 "보류"로 적혀 있다. 컨트롤러가 이미 강제하므로 구현 시 "채택"으로 바꾼다. 파일은 13-6에 있다.

**롤백 조건.** apply를 다시 제거하려면 `:1046`, `:1049`, `applyCall` 프롬프트, 하네스 E1/E6, 이 문서 §2·§3·§8을 한 변경에서 함께 고쳐야 한다. 그 변경 후 `w3-harness` 가 18/18 을 유지하지 못하면 apply 제거를 롤백한다.

### 13-6. 미구현 선언과 구현 계획

**구현은 사용자 컨펌 후에만 시작한다.** 아래 파일이 그때 바뀐다.

| 파일 | 변경 내용 |
|---|---|
| `.opencode/agents/Verifier-Sisyphus.md` | §0 응답 계약, §6 Final text hook, §7 Answer style, §8 Pre-send checklist 추가 |
| `.opencode/plugins/verifier-loop-controller.js` | `MAX_CONDITIONS` 를 에이전트별로 고르는 경로 추가 (트랙 (a) 5 유지, 트랙 (b) 엔진 상한) |
| `.opencode/plugins/verifier-engine/core.mjs` | 상한 값을 컨트롤러가 읽을 수 있게 노출. 상한 값 자체는 바꾸지 않는다 |
| `docs/2026-11-19-verifier-sisyphus-contract.md` | C8 상태를 "보류"에서 "채택"으로 갱신 |
| `docs/12-verifier-sisyphus.md` | 상한 절에 트랙별 정책 반영 |
| `tests/verifier-loop-v3/test-c2-c3-contract.ps1` | `VTL_FINAL` 트랙 (b) 키·값 원천 검사 추가 |
| `tests/verifier-loop-v3/w3-harness.mjs` | 상한 라우팅 회귀 1건 추가 |

구현 후 검증 명령과 기대값이다.

```powershell
node tests/verifier-loop-v3/w3-harness.mjs
# 기대: RESULT PASS core=9/9 e2e=8/8 legacy=1/1

powershell -NoProfile -ExecutionPolicy Bypass -File tests/verifier-loop-v3/test-c2-c3-contract.ps1
# 기대: 59/59 PASS 이상

.\scripts\sync-global-config.ps1 -Verify
# 기대: 4/4 MATCH

rg -n "PURPOSE:|VTL_FINAL:|Pre-send checklist" .opencode/agents/Verifier-Sisyphus.md
# 기대: 3개 이상 매치

git diff --name-only
# 기대: 13-6 표에 적은 파일만
```

이번 턴에는 위 명령을 실행하지 않는다. 코드가 바뀌지 않았기 때문이다. 이 절만 추가했고, `git diff --name-only -- .opencode/agents .opencode/plugins .opencode/skills scripts` 는 0건이다. 같은 시점에 `git status` 에 `.githooks/pre-commit`, `.opencode/research/*`, `docs/evidence/*` 수정이 보이지만, 이는 이번 턴 이전부터 남아 있던 변경이고 이 절의 작업 범위가 아니다.


## 14. 상태 불변식 (2026-11-21, 생성 실패 복구)

한 번의 자식 생성 실패가 세션 재시작 전까지 루프를 멈추던 결함을 닫는다. 적용 범위는 두 트랙이다.

- 트랙 a: `.opencode/plugins/verifier-loop-controller.js` (원장 + 훅)
- 트랙 b: `.opencode/plugins/verifier-engine/core.mjs` (journal + supervisor)

### 14-1. 두 단계 전이 (C1)

| 단계 | 쓰는 시점 | 의미 |
|---|---|---|
| `dispatching` (트랙 b: `starting`) | `tool.execute.before` / `launch()` | 자리를 잡았을 뿐, 자식 증거는 아직 없다 |
| `running` (트랙 b: `working`) | 자식 증거가 확인된 뒤 | `session.created`(parentID=소유 세션), `attempt.session`, 또는 성공한 task 결과 |
| `retryable` / `errored` | 생성 실패, lease 만료, 증거 없는 running | 정상 실패 경로. 재디스패치 대상이다 |

불변식: **`running`은 자식 증거 없이 기록되지 않는다.** `tool.execute.before`는 `dispatching`만 쓰고, `after` 훅의 실패 분기와 `reconcile`은 `retryable`로만 닫는다. 트랙 b의 `attempt.session`은 상태를 `working`으로 올리는 유일한 사건이고, `launch()`는 그 전에 `starting`을 journal에 남긴다.

### 14-2. 디스패치 lease (C2)

- 모든 실행 단위(work unit, condition, attempt)는 `lease_expires_ms`를 가진다. `inflight` 항목도 같은 값을 복사한다.
- 컨트롤러 기본값은 `VTL_WORK_TIMEOUT_MS`(기본 600000ms)이고, `VTL_DISPATCH_LEASE_MS`로 덮는다. 트랙 b 기본값은 `dispatch_lease_ms`(120000ms)다.
- lease가 지나면 `verifier_loop_next`는 같은 condition을 `begin_dispatch` 대상으로 돌려준다. work unit은 `retryable`이 되어 `next`가 `work`를 다시 낸다. 세션 재시작은 필요 없다.
- 트랙 b는 `tick()`의 `reconcileUnconfirmedAttempts()`가 만료된 `starting`을 `errored/dispatch_lease_expired`로 닫는다. 늦게 도착한 자식은 `TERMINAL` 검사로 abort되므로 닫힌 attempt가 다시 살아나지 않는다.

### 14-3. 증거 대조 reconcile (C3)

`reconcile`은 원장과 실제 자식 증거를 대조한다.

1. `running|dispatching` 단위는 살아있는 `inflight` 항목을 가져야 한다.
2. `inflight`는 이 프로세스가 발급한 `boot_id` + `pid`를 가져야 한다. 다른 프로세스의 항목은 재시작 전의 증거이므로 자식 증거가 아니다.
3. 증거가 없거나(`orphaned`) lease가 지났으면(`lease_expired`) `retryable`로 닫고 `orphan_closed` / `lease_expired` 이벤트를 남긴다.
4. 플러그인 로드 시 `current.json`이 가리키는 원장을 한 번 reconcile하므로, 프로세스 재시작 직후 첫 조회에서도 같은 정리가 수행된다.
5. 트랙 b의 `recover()`는 재시작 후 `starting` + `sid 없음`을 `errored/orphaned`, `working` + `sid 있음`을 `interrupted`로 닫는다.

### 14-4. 생성 실패의 정상 경로 (C4)

| 입력 | 분류 | 결과 |
|---|---|---|
| `Subagent spawn blocked ... maxLiveDescendantsPerRoot=24` | `spawn_blocked` | `retryable`, 원장 reason에 실제 문장 보존, `dispatch_failed` 이벤트 |
| `Task aborted` / `Aborted` | `aborted` | `retryable`, reason에 문장 보존, `dispatch_failed` 이벤트 |
| 생성이 응답 없이 멈춤 | lease 만료 | `retryable` / `lease_expired` |

분류는 두 트랙 모두 실제 문장을 자르지 않고(300자 상한) 원장/journal에 남긴다. `spawn_blocked`와 `aborted`는 같은 condition을 `begin_dispatch`로 다시 보내되, 조건별 dispatch 실패가 3회에 도달하면 해당 조건과 열린 조건을 `blocked`로 종료하고 `phase: aborted`로 멈춘다(회로 차단기). `~/.omo/omo.jsonc`의 `background_task.maxLiveDescendantsPerRoot`는 24에서 64로 올린다. 24는 verifier 5명 + worker + 재시도를 담기에는 너무 작다.

### 14-5. 검증

```powershell
node tests/verifier-loop-v3/w3-harness.mjs                      # 18/18
node tests/verifier-loop-v3/architecture-invariants.mjs        # 9/9 (C1-C4, 두 트랙)
node --test .opencode/plugins/verifier-engine/test/core.allowlist.test.mjs  # 24/24
powershell -File tests/verifier-loop-v3/test-c2-c3-contract.ps1 # 72/72
```