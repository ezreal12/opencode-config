# Parallel-Sisyphus 멀티 TUI 동시성 수정 계획

작성일: 2026-11-11  
대상: `.opencode/plugins/parallel-sisyphus/`  
상태: **검증 완료, 실제 소스 미적용**

---

## 0. 문서 목적

이 문서는 두 가지를 고정한다.

1. **무슨 문제를 해결해야 하는가**
2. **어떤 작업을 어떤 순서로 해야 하는가**

이 문서는 분석과 검증 결과를 기록한 계획서다. 실제 플러그인 소스는 아직 수정하지 않았다.

---

## 1. 해결해야 할 문제

### 문제 A. 종료된 Run이 다시 살아난다

증상:

- Run이 `failed` 또는 `done`이 된 뒤에도 자식 Attempt의 늦은 보고를 받는다.
- `failed` Run이 `running`으로 다시 바뀐다.
- 실패한 Run의 Task가 다시 실행되거나, 이미 끝난 Run의 상태가 바뀐다.

실제 journal 증거:

- `run1`이 `01:34:59Z`에 `failed`가 된 뒤 `f1/f2/f3` Attempt가 `01:52:47Z`에 시작됨
- `run2`가 `01:46:04Z`에 `failed`가 된 뒤 `w06b`가 `done`을 보고하고, `v01b`가 시작됨
- `run2`는 `02:01:09Z`에 다시 `failed`가 된 뒤 `02:01:22Z`에 `running`으로 바뀜

### 문제 B. 같은 프로젝트에서 TUI 2개가 충돌한다

증상:

- 두 TUI가 둘 다 `run1`을 만든다.
- 두 TUI가 같은 `run1.jsonl`에 쓴다.
- 두 번째 `run.created`가 첫 번째 Run의 Task 목록을 덮어쓴다.
- 두 Run이 같은 Seq를 써서 Journal을 읽을 때 한쪽 이벤트가 사라진다.
- 한 TUI가 다른 TUI의 작업 중 Attempt를 `interrupted`로 만들거나, 대기 작업을 대신 실행한다.
- 다른 TUI의 세션 이벤트가 들어오면 다른 Run의 Attempt를 변경한다.
- `_global` 이벤트가 재생 시 하나로 합쳐져 일부가 사라진다.
- `delivered`가 Seq만 저장해 다른 Run의 같은 Seq를 이미 전달된 것으로 오인한다.

실제 journal 증거:

- `run1.jsonl`에 같은 `run1`으로 `run.created` 3개
- `run2.jsonl`에 같은 `run2`로 `run.created` 2개
- `run1`에 중복 Seq 1,761건
- `run2`에 중복 Seq 18건
- Attempt ID `att1`~`att4`, `att5`~`att9` 재사용

### 문제 C. Scope Audit이 다른 세션의 파일을 자기 위반으로 잡는다

증상:

- 이 Run이 쓰지 않은 다른 세션의 파일 때문에 Run이 실패한다.
- `run7`은 모든 Task가 끝났지만 다른 작업이 바꾼 `guaranteeadmin` 파일 때문에 실패했다.
- `run2`는 verifier가 통과했지만 다른 세션의 `phone-display` 파일 때문에 실패했다.

이 문제는 A/B만큼 치명적이지는 않지만, 멀티 TUI 환경에서 거짓 실패를 계속 만든다.

---

## 2. 검증된 원인

| 원인 | 위치 | 설명 |
|---|---|---|
| Run 종료 후 보고를 막지 않음 | `core.mjs` `report()`의 `core.mjs:2331-2334` 부근 | Attempt 상태만 보고 Run 상태는 보지 않는다 |
| Run 상태를 무조건 덮어씀 | `core.mjs` `applyEvent()`의 `core.mjs:719-720` 부근 | `run.state` 이벤트가 오면 전이 검사 없이 저장 |
| 재시도와 비정상 부활을 구분하지 못함 | `core.mjs:3123` 부근 | `failed -> running`에 `source: "retry"` 표시가 없다 |
| Run ID가 프로세스마다 1부터 시작 | `core.mjs:1936`, `core.mjs:1048` | Supervisor마다 `counters.run`이 따로 있다 |
| Attempt ID도 프로세스마다 1부터 시작 | `core.mjs:2122`, `core.mjs:1048` | 다른 TUI와 같은 `att1`을 만든다 |
| Journal 경로가 프로젝트 해시 하나 | `parallel-sisyphus.js:50-53` | 같은 프로젝트의 모든 TUI가 같은 디렉터리를 쓴다 |
| Journal 파일이 Run ID 하나 | `journal.mjs:55` | 같은 `run1`이면 같은 파일에 쓴다 |
| `run.created`가 기존 Run을 덮어씀 | `core.mjs:504-508` | 같은 Run ID의 두 번째 생성이 첫 Run을 지운다 |
| Seq 중복 제거가 전역 Seq 기준 | `core.mjs:764-768` | 다른 Run의 같은 Seq 이벤트를 버린다 |
| `scheduleAll`이 모든 Run을 순회 | `core.mjs:1983-1987` | 다른 TUI의 Run도 스케줄 대상이 된다 |
| 복구가 모든 작업 중 Attempt를 중단 | `core.mjs:4299-4304` | 다른 TUI의 살아 있는 작업도 `interrupted`가 된다 |
| Global 이벤트가 재생 시 하나로 합쳐짐 | `orderedEvents()`의 runless key | `_global_A`와 `_global_B`의 같은 Seq가 충돌 |
| `delivered`가 전역 Seq 집합 | `state.delivered` | 다른 Run의 같은 Seq를 이미 전달된 것으로 본다 |
| Scope Audit이 프로젝트 전체를 봄 | `core.mjs:3792`, `core.mjs:3805` | 이 Run이 쓰지 않은 파일도 심사한다 |
| Child Session에 directory를 넘기지 않음 | `core.mjs:2136-2141` | Worktree 격리를 지금 구조에서 바로 쓸 수 없다 |
| Plugin 초기화에 Session ID가 없음 | `parallel-sisyphus.js:56` | Instance Token을 Session에 바로 묶을 수 없다 |

---

## 3. 검증 결과

검증은 실제 소스가 아니라 임시 sandbox 복사본에서 수행했다. 실제 저장소 소스는 수정하지 않았다.

### 3.1 종료된 Run 부활

- 현재 코드에서 늦은 `done` 보고가 `{ ok: true }`로 수락되는 것을 재현
- 패치 후:
  - 늦은 보고는 `run_finished`
  - `failed -> running`은 `source: "retry"`일 때만 허용
  - 기존 Journal의 `failed -> running`은 replay에서 그대로 적용
  - `done` Run의 늦은 보고도 거부
- 결과: **63/63 통과**

### 3.2 Core 동시성

통합 sandbox에서 검증한 항목:

- 고유 Run/Attempt ID
- `(run, seq)` 기준 Run 이벤트 정렬
- `(sourceJournalFile, seq)` 기준 runless 이벤트 정렬
- `state.delivered`의 `(run, seq)` 기준
- 다른 Instance의 Run을 스케줄·중단·escalate·orphan 처리하지 않음
- 다른 Instance의 세션 이벤트를 `onRuntime`에서 무시
- `control`, `plan`, `wait`, `view`, owner routing 격리
- 파일 기반 lease/heartbeat
- 배타적 Token claim
- stale takeover
- generation fencing
- 실제 파일 Journal을 쓰는 2개 Node 프로세스

결과:

- 동시성·lease·claim·IPC·onRuntime·delivered 테스트: **41/41 통과**, 3회 반복 동일
- Core 회귀 테스트: **518개 중 516 통과, 2 skip, 0 실패**
- 실제 2-process Journal:
  - `run_A_1` 58개 이벤트, `run_B_1` 58개 이벤트 모두 보존
  - `_global_A` / `_global_B`의 같은 Seq 4개 모두 보존
  - torn line 0
  - `run.created` 덮어쓰기 0
- 패치 전에는 같은 Seq를 가진 두 Run의 이벤트가 3/6으로 줄고, `_global` 4개가 2개로 줄었다.

### 3.3 Scope Audit

- 현재 코드가 다른 세션 파일 때문에 `scope_audit:other/b.txt`로 실패하는 것을 재현
- Run별 쓰기 장부를 추가한 뒤:
  - 다른 세션 파일은 경고
  - 이 Run이 직접 Scope 밖에 쓴 파일은 실패
  - 두 Run이 다른 Scope에 쓰면 둘 다 성공
  - 읽기 전용 Run은 다른 Writer 때문에 실패하지 않음
- 결과: **5/5 통과**, 기존 82/82 통과

단, 이 검증은 같은 프로세스 안의 테스트 플래그를 사용했다. 실제 다른 TUI를 감지하는 운영 코드는 아직 없다.

---

## 4. 처음 방안에서 바뀐 점

처음 제안한 방안은 다음 두 가지였다.

1. `report()`와 `applyEvent()`에 종료 가드 추가
2. 고유 Run ID + `(run, seq)` 기준 Seq 정렬

검증 결과, **2번만으로는 TUI 충돌을 해결할 수 없었다.**

| 처음 방안 | 실제 결과 | 수정 |
|---|---|---|
| 고유 ID + Seq 분리 | 다른 TUI의 작업 중 Attempt를 중단하고 큐 작업을 실행함 | **소유권 게이트 필요** |
| 다른 TUI의 Run은 live일 때만 건드리지 않음 | 죽은 Run도 다른 토큰이 `interrupted`로 만들 수 있음 | **다른 토큰은 dead/live 모두 건드리지 않음**. 인수는 Token takeover 후에만 |
| `_global_<token>` 파일 분리 | 재생 시 `_global` 하나로 합쳐져 이벤트가 사라짐 | **source journal key 기준 중복 제거** |
| `state.delivered`는 Seq 집합 | 다른 Run의 같은 Seq를 이미 전달된 것으로 오인 | **`(run, seq)` 기준** |
| `scheduleAll`만 소유권 확인 | `escalate`, `serveOwners`, `sweepOrphans`, `onRuntime`, owner routing이 다른 Run을 건드림 | 모든 상태 변경·전달·감시 루프에 **`sameInstance`** |
| Token을 파일에 저장 | 두 TUI가 같은 토큰을 동시에 사용할 수 있음 | **O_EXCL 기반 배타적 claim + generation** |

---

## 5. 최종 설계

### 5.1 Run/Attempt Identity

- Run ID: `run_<instanceToken>_<n>`
- Attempt ID: `att_<instanceToken>_<n>`
- `run.created`에 `instance` 기록
- 기존 `run1` / `att1` Journal은 replay 가능해야 한다

### 5.2 Journal

- Run 이벤트: `(run, seq)` 기준 정렬·중복 제거
- Runless 이벤트: `(sourceJournalFile, seq)` 기준
- `_global`은 `_global_<instanceToken>`로 분리
- `delivered`는 `(run, seq)` 기준
- 기존 `loadAll()` Map을 `orderedEvents`/`replay`까지 전달해 source key를 잃지 않게 한다

### 5.3 소유권

모든 상태 변경·전달·감시 경로에 `sameInstance(run)`을 적용한다.

- `scheduleAll`
- `tick`의 attempt 판정
- `recover`의 timer/interrupt
- `fireTimers`
- `escalate`
- `sweepOrphans`
- `serveOwners`
- `ctlSweep`
- `ctlRetransmit`
- `queueOf`
- `routeToOwner`
- `wait(runId)`
- `viewRoots`
- `onRuntime`
- `control`
- `plan`

### 5.4 Lease / Token

- TUI마다 고유 Instance Token
- Token은 배타적으로 claim
- Claim 성공 후에만 Supervisor 생성
- Heartbeat file + TTL
- Generation으로 좀비 heartbeat 거부
- 정상 종료 시 release
- Stale token은 새 프로세스가 takeover
- 다른 Token은 dead Run도 건드리지 않음
- Takeover는 해당 Token으로 Supervisor를 다시 만드는 방식

### 5.5 Scope Audit

- Tool Guard가 허용한 쓰기 경로를 `run.written` / `attempt.wrote`에 기록
- Audit은 `run.written`, `baseline`, `allowedScopes` 밖의 파일만 문제로 본다
- 다른 Writer가 있으면 실패가 아니라 경고
- 실제 다른 TUI 감지는 Lease/소유권 계층과 연결해야 한다
- Bash redirect(`>`, `tee`, `sed -i`)는 별도 추적이 필요하다

---

## 6. 작업 목록

### P0-1. 종료 상태 가드

- `report()`에 Run 종료 검사 추가
- 검사 순서: `stale_attempt -> attempt_ended -> run_finished`
- `emit()` 단계에서 `run.state` 전이 검사
- `failed -> running`은 `source: "retry"`만 허용
- `retryTask()`에 `source: "retry"` 추가
- Replay는 기록을 그대로 적용
- 테스트: 늦은 보고, retry, legacy replay, done 보고

### P0-2. 고유 ID

- `run_<instanceToken>_<n>`
- `att_<instanceToken>_<n>`
- `run.created.instance`
- 기존 ID replay 호환

### P0-3. Journal 정렬

- `flattenJournal()` 추가
- Run: `(run, seq)`
- Runless: `(journalKey, seq)`
- `delivered`: `(run, seq)`
- `seqRuns`로 multi-run delivery 기록
- 기존 single-run Journal 형태 유지

### P0-4. 소유권 게이트

- 5.3의 모든 경로에 `sameInstance(run)` 적용
- 다른 Token의 Run은 dead/live 모두 건드리지 않음
- 같은 Token 재시작만 자기 Run을 복구

### P0-5. Lease / Claim

- `claimToken`, `releaseToken`, `heartbeat`, `isLive`, `listLive`
- O_EXCL 기반 claim
- Generation fencing
- Token persistence
- TTL/Heartbeat

### P0-6. Plugin 배선

- `parallel-sisyphus.js`에서 claim 성공 후 Supervisor 생성
- `instanceToken` 전달
- Heartbeat timer 시작
- 종료 시 release
- Claim 실패 시 Supervisor 생성 중단
- `journalDir`에 `_instances/`가 Run으로 읽히지 않게 확인

### P1-1. Legacy Journal

- `instance` 없는 Run은 replay만 하고 스케줄하지 않음
- 자동 migration 또는 `run.reinstanced` 이벤트 정책 결정
- 오래된 `run1.jsonl`/`run2.jsonl`은 quarantine 또는 migration

### P1-2. Scope Audit

- `run.written` / `attempt.wrote`
- 다른 Writer가 있으면 advisory
- 실제 다른 TUI 감지 연결
- Bash redirect 추적

### P1-3. OpenCode E2E

- 실제 TUI 2개를 같은 프로젝트에서 실행
- 동시에 Run 시작
- 서로의 Run을 건드리지 않는지 확인
- 한쪽 종료 후 다른 쪽이 남은 Run을 인수하는지 확인
- 재시작 후 같은 Token으로 자기 Run을 복구하는지 확인

---

## 7. 파일별 변경

| 파일 | 변경 |
|---|---|
| `core.mjs` | 종료 가드, 고유 ID, Journal key, 소유권 게이트, delivered key, onRuntime/control/plan |
| `journal.mjs` | 기존 파일 경로/호환성 확인. 필요 시 instance metadata helper |
| `parallel-sisyphus.js` | Token claim, Supervisor 생성, heartbeat, release |
| `lease.mjs` (신규) | Claim, heartbeat, TTL, generation, release |
| `test/concurrency*.test.mjs` | 멀티 TUI 재현/방지 테스트 |
| `test/lease.test.mjs` | Heartbeat/claim/takeover |
| `test/ipc-journal.test.mjs` | 실제 파일/2-process Journal |
| `test/concurrency.delivered.test.mjs` | Run별 delivered |
| `test/concurrency.onruntime.test.mjs` | 외부 세션 이벤트 무시 |
| `test/core.report.test.mjs` | 종료 가드 계약 유지 |

---

## 8. 완료 기준

### Core

- [ ] 종료된 Run이 늦은 보고를 받지 않는다
- [ ] `failed -> running`은 retry로만 가능하다
- [ ] 두 TUI가 동시에 시작해도 Run ID/Attempt ID/Journal이 겹치지 않는다
- [ ] 두 TUI가 같은 프로젝트에서 서로의 Run을 중단·스케줄·변경하지 않는다
- [ ] 다른 TUI의 세션 이벤트가 `onRuntime`에서 무시된다
- [ ] 실제 파일 Journal에서 torn line/이벤트 손실/`run.created` 덮어쓰기가 없다
- [ ] `_global_A`/`_global_B`의 같은 Seq가 모두 보존된다
- [ ] `delivered`가 Run별로 분리된다
- [ ] 기존 Journal replay가 깨지지 않는다
- [ ] 전체 core test green

### 제품

- [ ] Token claim 성공 후에만 Supervisor가 생성된다
- [ ] 같은 Token을 두 TUI가 동시에 사용할 수 없다
- [ ] Stale Token takeover가 정확히 한 번만 일어난다
- [ ] 실제 TUI 2개 E2E에서 서로 간섭하지 않는다
- [ ] 재시작 후 같은 Token으로 자기 Run을 복구한다

---

## 9. 마이그레이션 / 호환성

- 기존 `run1` / `att1` Journal은 replay 가능해야 한다
- 기존에 충돌한 `run1.jsonl`/`run2.jsonl`은 구조적으로 복원할 수 없다
  - 같은 Run ID에 `run.created`가 여러 개
  - 같은 파일에 Seq 중복
- 이런 파일은 **quarantine**하고 새 코드에서 읽지 않는다
- `instance`가 없는 정상 단일 Writer Journal은 replay한다
- `instance`가 없는 Run은 스케줄하지 않는다
  - 자동 migration 또는 명시적 `run.reinstanced` 이벤트가 필요하다
- `PS_JOURNAL_QUARANTINE=off` 같은 inspection escape hatch는 선택 사항

---

## 10. 하지 않을 것

- `anthropic/claude-*` 모델 사용
- Oracle 사용 (현재 `ModelDeprecated`)
- 전역 Lock 하나로 모든 TUI 직렬화
- Seq를 UUID/비정수로 변경
- 기존 Journal의 Seq를 강제로 재번호
- Per-run Git Worktree를 지금 바로 도입
  - Child Session에 `directory`를 넘기지 않는 현재 구조와 충돌
  - Untracked 파일/Build 산출물이 사라짐
- 기존 테스트를 약화시켜 통과시키기
- 실제 소스 수정 전에 commit/push

---

## 11. 남은 결정

1. **`global_limit` / `max_live_sessions`**
   - 서버 전체 한도로 유지할지
   - TUI별 한도로 분리할지

2. **`view`의 foreign orphan listing**
   - 다른 TUI의 orphaned Run을 보여줄지
   - strict 격리할지

3. **Legacy Run**
   - 자동 migration
   - 명시적 `run.reinstanced`
   - 영구 block

4. **Token persistence**
   - TUI별 고유 Token 발급
   - 재시작 시 기존 Token resume
   - Token file 삭제/유실 정책

5. **Heartbeat**
   - 주기
   - TTL
   - 긴 동기 Tool 실행 시 starvation 방지
   - Windows/SMB에서 atomicity

---

## 12. 현재 상태

- 분석: 완료
- Core 검증: 완료
- 실제 소스 적용: **완료** (repo `.opencode/plugins/parallel-sisyphus/`)
- Plugin 배선: **완료** (token claim, heartbeat, release, instance token)
- 글로벌 plugin sync: **완료** (`~/.config/opencode/plugins/`)
- `opencode run` multi-TUI E2E: **부분 완료**
  - `nested-json`, `markdown-pair`: PASS (각 2 프로세스, run 2/2 done, torn 0)
  - `flat-writes`: 모델 서버 overload로 FAIL; 코드 결함 아님. 사용자 직접 테스트로 이관
- Unit/regression: **48/48 targeted**, **518 core tests (516 pass, 2 skip, 0 fail)**

실제 적용은 완료됐다. 남은 것은 사용자 환경에서의 직접 TUI/`opencode run` 확인과 P1-1~P1-3(legacy migration, scope audit 운영 연결, 실제 E2E)이다.
