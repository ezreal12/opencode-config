# 병렬 팬아웃 개선 — 조사·제안·결정·실행 계획

- 상태: **결정 확정, 구현 미착수**
- 작성일: 2026-12-07
- 범위: `Verifier-Sisyphus` 시스템과 `exp-system-agent`(EXP 시스템)의 계획·디스패치 방식
- 관련 문서: `docs/2026-12-07-subagent-concurrency-audit.md` (실측 감사), `docs/2026-12-07-parallel-fanout-plan.md` (1차 제안, 본 문서로 대체)

이 문서는 이 작업의 **전부**를 담는다. 조사한 대상, 확인된 코드 사실, 실측 수치, 1차 제안, 사용자의 결정, 결정에 따라 바뀐 설계, 구현 순서, 검증 기준, 남은 결정을 모두 적는다.

---

## 0. 한 문장 요약

두 시스템은 계획서에 `max_concurrent`(동시 실행 한도)를 적는데, 문서가 “기본 3”이라고 가르치고 있었고, `vs_control`은 실행 중 작업 추가가 불가능했다. 그래서 작업을 나눠도 3개씩만 실행됐다. 이제 (1) `max_concurrent` 기본값을 없애고 누락 시 오류로 거절하며, (2) `vs_control`에 작업 추가를 넣고, (3) 시스템별로 분리된 병렬 규칙을 두되 거부는 하지 않고 경고만 하며, (4) EXP의 기본 시스템 프롬프트는 유지하면서 경험 DB가 일부/대부분을 동적으로 바꾸는 구조를 명시한다.

---

## 1. 조사 대상과 방법

| 대상 | 확인 방법 |
|---|---|
| OpenCode 세션 DB | `~/.local/share/opencode/opencode.db`를 read-only로 열어 `task` 호출 1,951행, child session 3,992개 분석 |
| 에이전트 프롬프트 | `.opencode/agents/Verifier-Sisyphus.md`, `.opencode/agents/exp-system-agent.md` 전문 읽기 |
| 엔진 | `.opencode/plugins/verifier-engine/core.mjs`, `tools.mjs`, `render.mjs`의 계획 검증·실행·렌더 경로 읽기 |
| EXP | `.opencode/plugins/experience-system/core.mjs`, `render.mjs`의 시스템 프롬프트 주입 경로 읽기 |
| 지시 이력 | 사용자 발화 11,336건 중 자동 주입을 분리해 진짜 지시 115턴 확인 |

---

## 2. 실측 결과 (요약)

상세 표와 재현 파일은 `docs/2026-12-07-subagent-concurrency-audit.md`와 `docs/evidence/2026-12-07-concurrency/`에 있다.

| 항목 | 값 |
|---|---|
| `task` 호출 원본 행 | 1,951 |
| 고유 호출 (fork 중복 제거) | 1,475 |
| 중복 제거된 행 | 476 (24.4%) |
| 세션당 최대 동시 실행 분포 | 1→33, 2→6, 3→1, 4→1, 5→16, 7→1 |
| 중앙값 / p90 / 최대 | **1 / 5 / 7** |
| 10개 이상 동시 실행 세션 | **0** |
| child session 기준 최대 동시 | 19 (root 1개), 10+ 도달 root 13개 |
| 진짜 사용자 지시 턴 | 115 (5가 46, 10이 32) |
| `권장>=10` 첫 발생 | 2026-11-21 21:18 UTC |
| 메시지당 task 1개 비율 | 52.3% (484/926) |
| batch=5 메시지 | 123건 (Verifier 조건 상한과 일치) |

핵심: **지시는 10+로 올라갔지만, 실제 동시 실행은 7을 넘지 않았다.**

---

## 3. 확인된 코드 사실 (현재 동작)

### 3.1 계획 검증

`verifier-engine/core.mjs:1225` `validatePlan`:

- `tasks.length >= 2` 아니면 거부 (`tasks_min_2`)
- `max_concurrent >= 2` 아니면 거부 (`max_concurrent_min_2`)
- `after`가 없는 task가 2개 이상이어야 함 (`independent_tasks_min_2`)
- **팬아웃 상한/하한 비율 검사는 없음**

### 3.2 실행

`verifier-engine/core.mjs:2371` `launchQueued`:

- `countActiveTasks(run) >= run.plan.max_concurrent`이면 **break**
- 즉 `max_concurrent`가 실제 동시 실행 상한이다.

`core.mjs:66,69`:

- `global_limit = 15` (전체 동시 실행 상한)
- `tree_task_max = 30` (Run 트리 전체 task 상한)

### 3.3 `max_concurrent` 필수 여부

- `tools.mjs:338`: `max_concurrent: z.number().int()` — **optional이 아니다.**
- `tools.mjs:345`: plan object가 `.strict()`.
- `core.mjs:1142`: `plan.max_concurrent = input.max_concurrent` — **코드가 기본값을 넣지 않는다.**
- `core.mjs:1232`: `undefined >= 2`가 false라서 누락은 이미 거부된다.

즉 **엔진에는 실제 기본값이 없다.** “기본 3”은 에이전트 문서의 문장이다.

- `Verifier-Sisyphus.md:113`: `max_concurrent: at least 2, 3 by default (verify tasks count).`
- `exp-system-agent.md:128`: 같은 문장.

이 문장 때문에 메인 에이전트가 3을 적는 관행이 생겼다.

### 3.4 `vs_control`

`tools.mjs:456-459`:

- `ACTIONS = ["note","redirect","stop","answer","ask","pause","resume","budget","retry","cancel","adopt"]`
- **작업 추가 액션이 없다.**
- `optsSchema`는 `amount`, `mode`, `orphan`, `confirmed`만 받는다.

`core.mjs:2967` `control` → `controlJob` → `controlJobInner` 경로.

따라서 실행 중에는 새 task를 만들 수 없다. 동시 실행 수는 계획 시점에 고정된다.

### 3.5 EXP 시스템 프롬프트

`experience-system/core.mjs:507` `onSystemTransform`:

- `output.system.push(state.pending)` (529행)
- `state.pending` = 경험 데이터 블록 + `exp_learn` 1회 지시
- 즉 경험 블록은 **시스템 프롬프트 배열의 맨 끝**에 붙는다.
- 에이전트 MD(기본 프롬프트)는 그 앞에 남아 있다.

현재 구조: 기본 프롬프트(고정) + 경험 데이터(동적) + 턴 지시(동적).

### 3.6 두 에이전트의 관계

- `Verifier-Sisyphus.md`와 `exp-system-agent.md`는 **거의 같은 내용**이다.
- 차이: `exp-system-agent`는 `exp_learn`, `exp_recover` 도구와 §0a 복구 절차가 추가되어 있다.
- 둘 다 같은 하위 에이전트(`Verifier-Worker`, `Verifier-Team-Member`)를 사용한다.
- 두 시스템은 **별개 시스템**이며, 사용자는 상호 참조/의존을 금지했다.

---

## 4. 사용자 결정 (확정)

### D1. `max_concurrent` 기본값 제거

- 문서의 “3 by default” 표기를 삭제한다.
- 실제 기본값도 두지 않는다.
- 메인 에이전트가 값을 직접 계산해 명시하지 않으면 **오류로 거절**한다.
- 거절은 “값이 낮음”이 아니라 **“필드 누락”**에 대한 것이다.

### D2. `vs_control` 작업 추가 기능

- 승인.
- 실행 중 새 task를 추가할 수 있어야 한다.

### D3. 규칙 파일 (A안)

- 승인. 단 **두 시스템이 같은 파일을 보거나 참조하면 안 된다.**
- Verifier-Sisyphus와 EXP 시스템은 비슷하지만 전혀 다른 시스템이므로 의존이 생기면 안 된다.
- “메인 에이전트와 서브 에이전트가 같은 규칙을 읽는다”는 것은 승인.

### D4. 팬아웃 강제 (B안)

- **반대.** 거부하면 안 된다.
- 메인 에이전트는 정말 불가능한 경우 사용자 요청을 무시하고 서브 에이전트를 **1개만 순차 실행**할 수 있어야 한다.
- 단 사유는 있어야 한다.
- 경고는 허용. 거부는 금지.

### D5. EXP 시스템 프롬프트 (C안)

- 조건부 승인.
- EXP의 메인 에이전트는 경험 DB에 의해 시스템 프롬프트의 **일부 또는 대부분**이 능동적으로 바뀌어야 한다.
- 그러나 **모든 시스템 프롬프트가 바뀌면 안 된다.** 기본 운용을 위한 기본 시스템 프롬프트는 남아 있어야 한다.
- 남아 있는 기본 프롬프트의 **내용을 수정하는 것은 승인**.

### D6. 문서화

- 이 작업의 모든 내용과 결정을 담은 md 파일 1개 작성.
- 절대 경로 제공.

---

## 5. 결정 간 충돌 검토와 해소

### 5.1 D1(누락 시 오류) vs D4(거부 금지)

충돌하지 않는다.

- D1은 **필드가 없을 때** 거절한다. 값이 1이든 3이든 **적혀 있으면** 통과한다.
- D4는 **값이 낮을 때** 거절하지 말라는 뜻이다. 경고만 한다.

### 5.2 D4(1개 순차 허용) vs 현재 엔진(최소 2)

현재 엔진은 `max_concurrent >= 2`, `tasks >= 2`, 독립 task 2개를 요구한다. D4를 지키려면 이 세 검사를 완화해야 한다.

- `max_concurrent >= 1` 허용
- `tasks >= 1` 허용
- 독립 task 2개 요구는 **경고**로 변경
- `max_concurrent == 1`이면 `serial_run` 경고 + 사유 요구

이 변경은 “항상 병렬” 불변식을 “기본은 병렬, 예외는 사유와 함께 허용”으로 바꾼다.

### 5.3 D3(공유 금지) vs 공유 서브 에이전트

두 시스템은 `Verifier-Worker`, `Verifier-Team-Member`를 공유한다. 서브 에이전트가 특정 시스템의 규칙 파일을 읽으면 간접 의존이 생긴다.

해소:

- 규칙 파일은 시스템별로 **2개** 만든다.
  - `verifier-sisyphus-parallelism.md`
  - `exp-system-parallelism.md`
- 각 메인 에이전트는 **자기 파일만** 읽는다.
- 서브 에이전트는 파일을 읽지 않는다. 메인 에이전트가 해당 task에 필요한 규칙을 **프롬프트에 복사**한다.
- 두 파일은 서로를 언급하지 않는다. 금지 문구 검사로 확인한다.

---

## 6. 수정 설계

### A. 시스템별 병렬 규칙 (프롬프트만)

#### A1. 파일 2개

1. `.opencode/instructions/verifier-sisyphus-parallelism.md`
2. `.opencode/instructions/exp-system-parallelism.md`

두 파일은 내용 구조가 같아도 되지만, **서로 참조하지 않는다.** 복사해서 독립적으로 유지한다.

#### A2. 공통 내용 (각 파일에 독립적으로 기재)

- **UNIT 정의**: write_scope 1개(파일 1개 또는 응집된 파일군) + done_when 1개 + timeout ≤ 900초.
- **분해 순서**: 산출물 열거 → 파일 경계 분할 → COND별 검증자 배치 → 조사/읽기 분리 → 목표 개수 계산.
- **목표 개수**: `units = max(COND 수, 5)`, 상한 `30 - COND - 1`. 슬롯 `max_concurrent = min(즉시 준비된 독립 unit 수, 15)`.
- **의존**: `after`는 실제 데이터 의존에만. 모든 `after`에 `DEP: ...` 한 줄.
- **4개 체크포인트**:
  1. 계획 제시 전: `DECOMPOSITION: units N, waves W, max_concurrent M` + `SERIAL: ...` + `SLOTS: ready/slots`
  2. `vs_plan` 전: `max_concurrent`가 준비 unit 수와 같은지 확인. 다르면 이유 한 줄.
  3. `vs_wait` 후마다: `SLOTS: running r / max m / ready q / ACTION: ...`
  4. 최종 보고 전: `FANOUT: units, waves, max_concurrent, peak, serial`
- **예외**: 정말 불가능하면 1개 순차 허용. 단 `SERIAL_REASON: ...` 한 줄 필수.

#### A3. 에이전트 MD 수정

- `## Mandatory first action`에 자기 시스템의 규칙 파일 읽기 추가.
- §3 plan-level field에서 “3 by default” 삭제, “명시 필수, 계산식”으로 교체.
- §3 self-check에 `max_concurrent` 계산 확인 추가.
- §4-3 교체: 2개 못 찾으면 거부 → **분해 알고리즘 + 1개 예외 허용**.
- §5 보고에 `FANOUT` 줄 추가.
- §8 체크리스트에 2항목 추가.

### B. 경고만 (거부 없음)

`validatePlan`에 추가:

- `fanout_below_ready` (warning): 준비 독립 task가 4개 이상인데 `max_concurrent`가 `min(ready,5)`보다 작으면 경고.
- `serial_run` (warning): `max_concurrent == 1`이면 경고. 사유는 계획의 `constraints.rules`에 `SERIAL_REASON: ...`로 적게 한다. 없으면 `serial_reason_missing` 경고.
- `max_concurrent_required` (error): 필드 누락 시. D1 전용. 값이 낮은 것과 무관.

**금지**: `VS_FANOUT_STRICT` 같은 거부 모드. D4에 따라 넣지 않는다.

계획표 렌더(`render.mjs:652`)에 `준비 N / 슬롯 M` 추가. 슬롯이 남으면 `(슬롯 비어 있음)` 표시.

### C. EXP 기본/동적 분리

시스템 프롬프트를 3구간으로 나눈다.

| 구간 | 내용 | 변경 주체 |
|---|---|---|
| BASE | 정체성, 게이트, 안전 규칙, 병렬 계약, 보고 형식 | 파일(에이전트 MD). 경험 DB가 삭제/대체 불가 |
| DYNAMIC | 운용 정책의 일부/대부분 | 경험 DB |
| GUARD | 고정 6줄 계약 + 경험 데이터는 참고 자료라는 우선순위 문장 | 플러그인. DYNAMIC 뒤에 매 턴 push |

- BASE는 남는다. D5의 “기본 프롬프트 유지”를 만족한다.
- DYNAMIC은 경험 DB가 일부/대부분을 바꿀 수 있다. D5의 “능동적으로 바뀌어야”를 만족한다.
- GUARD는 DYNAMIC이 BASE를 침범하지 못하게 한다.
- BASE 내용 수정은 승인됐으므로, 병렬 계약을 BASE에 넣는다.

구현:

- `experience-system/render.mjs`에 `PARALLELISM_GUARD` 상수 추가.
- `onSystemTransform`에서 경험 블록 push 후 `PARALLELISM_GUARD` push.
- `audit.mjs`에 검사 추가:
  - BASE에 `PARALLELISM CONTRACT` 마커가 있어야 통과.
  - GUARD가 시스템 배열의 마지막이어야 통과.
  - 두 시스템 규칙 파일이 서로를 참조하면 실패.

### D. `max_concurrent` 필수화

- 에이전트 문서 2곳에서 “3 by default” 삭제.
- `tools.mjs:338`을 `.optional()`로 바꾸고, `normalizePlan`에서 누락을 `max_concurrent_required` 오류로 반환.
  - 이유: zod의 일반 오류 대신 `[code]`가 있는 구조적 거절을 주기 위해서.
- `validatePlan`의 `max_concurrent_min_2`를 `max_concurrent_min_1`로 변경.
- `tasks_min_2` → `tasks_min_1`.
- `independent_tasks_min_2` → warning `independent_tasks_below_2`.
- `tools.mjs:222`의 `parallel_required` 안내 문구도 “기본은 병렬, 1개는 사유와 함께 허용”으로 수정.

### E. `vs_control` 작업 추가

#### E1. 인터페이스

```
vs_control({
  run_id,
  action: "add",
  opts: {
    tasks: [ { id, title, agent, profile, prompt, done_when,
               write_scope?, artifacts?, after?, inputs?, milestones?, timeout_s? }, ... ],
    max_concurrent?: number
  }
})
```

- `target`은 쓰지 않는다.
- `text`는 쓰지 않는다.
- `max_concurrent`는 선택. 주면 Run의 값을 갱신한다(1 이상 15 이하).

#### E2. 검증

- Run이 `running` 또는 `paused`일 때만.
- 새 task id는 기존 task와 중복 불가.
- `agent`는 서버 agent 목록에 있어야 한다.
- `profile: "write"`는 `write_scope` 필수.
- `done_when` 필수.
- `after`는 기존 task 또는 같은 요청의 새 task를 참조할 수 있다.
- 순환 의존 금지.
- `taskCountBefore + 추가 수 <= tree_task_max(30)`.
- 예산 초과 금지.
- `profile: "verify"` 추가는 **금지**한다. 조건 1개당 검증자 1명 규칙을 깨지 않기 위해서다.
- `max_concurrent`를 낮추면 실행 중 task는 죽이지 않고, 새 시작만 멈춘다.

#### E3. 상태·저널

- 새 task는 `waiting`으로 들어간다. `after`가 없으면 즉시 `queued`.
- `resolveDependencies`가 기존과 동일하게 동작해야 한다.
- 저널 이벤트 `task.added` 추가. 재시작 replay에서 복원.
- `seq`/`cseq`는 기존 제어와 같은 규칙.

#### E4. 테스트

1. 실행 중 2개 → `add` 3개 → 즉시 queued, 동시 실행 상한까지 시작.
2. 기존 task를 `after`로 참조하는 새 task.
3. 새 task끼리 의존.
4. 순환 의존 거부.
5. 30개 초과 거부.
6. 종료된 Run에 add 거부.
7. 중복 id 거부.
8. verify task add 거부.
9. `max_concurrent` 상향/하향.
10. 재시작 후 replay.

이 변경이 가장 위험하므로, 초기에는 `VS_CONTROL_ADD=1` 플래그로 켜고 테스트 후 기본 ON으로 바꾸는 것을 권한다.

---

## 7. 수정 파일 목록

| 파일 | 변경 |
|---|---|
| `.opencode/agents/Verifier-Sisyphus.md` | 규칙 파일 읽기, “3 by default” 삭제, 분해 알고리즘, FANOUT, 체크리스트 |
| `.opencode/agents/exp-system-agent.md` | 위와 동일 + EXP 기본/동적 설명 |
| `.opencode/instructions/verifier-sisyphus-parallelism.md` | 신규 |
| `.opencode/instructions/exp-system-parallelism.md` | 신규 |
| `.opencode/plugins/verifier-engine/tools.mjs` | `max_concurrent` optional, `add` 액션, `opts.tasks`, 안내 문구 |
| `.opencode/plugins/verifier-engine/core.mjs` | `max_concurrent_required`, min 1 완화, 경고 2종, `controlJobInner` add 처리, 저널 |
| `.opencode/plugins/verifier-engine/render.mjs` | `준비 N / 슬롯 M` 표시 |
| `.opencode/plugins/experience-system/render.mjs` | `PARALLELISM_GUARD` 상수 |
| `.opencode/plugins/experience-system/core.mjs` | GUARD push |
| `.opencode/plugins/experience-system/audit.mjs` | BASE 마커/GUARD 위치/교차 참조 검사 |
| `verifier-engine/test/*` | 신규 테스트 |
| `experience-system` 테스트 | 신규 테스트 |
| `docs/2026-12-07-parallel-fanout-decisions.md` | 본 문서 |

**범위 제외**: `parallel-sisyphus` 플러그인(`ps_*`)은 이번 작업 대상이 아니다. Verifier-Sisyphus와 EXP는 `vs_*`를 쓴다.

---

## 8. 실행 순서

| 단계 | 내용 | 코드 변경 | 위험 |
|---|---|---|---|
| 0 | 본 문서 확정 | 없음 | 없음 |
| 1 | 규칙 파일 2개 + 두 에이전트 MD 수정 | 없음(프롬프트) | 낮음 |
| 2 | `max_concurrent` 필수 오류 + min 1 완화 + 경고 | core/tools | 중간 |
| 3 | 계획표 슬롯 표시 | render | 낮음 |
| 4 | `vs_control add` | core/tools/journal | **높음** |
| 5 | EXP GUARD + audit | experience | 중간 |
| 6 | 수용 테스트 + 감사 재실행 | 테스트 | 낮음 |

1~3을 먼저 배포하고 실제 세션 3~5개를 관찰한 뒤 4를 진행한다.

---

## 9. 수용 기준

| 번호 | 기준 | 확인 방법 |
|---|---|---|
| AC1 | `max_concurrent` 누락 계획은 `[max_concurrent_required]`로 거절 | 단위 테스트 |
| AC2 | `max_concurrent=1` 계획은 경고만 있고 수락 | 단위 테스트 |
| AC3 | 준비 task 8, `max_concurrent=3` 계획은 `fanout_below_ready` 경고만 있고 수락 | 단위 테스트 |
| AC4 | `SERIAL_REASON` 없는 1개 계획은 `serial_reason_missing` 경고 | 단위 테스트 |
| AC5 | 실행 중 `add`로 추가한 task가 상한까지 실제 시작 | 통합 테스트 |
| AC6 | add 후 재시작 replay에서 task가 복원 | 통합 테스트 |
| AC7 | 30개 초과/중복 id/순환 의존/종료 Run add가 거부 | 단위 테스트 |
| AC8 | EXP 시스템 프롬프트에 BASE 마커와 GUARD가 존재, GUARD가 마지막 | audit |
| AC9 | 두 규칙 파일이 서로를 참조하지 않음 | grep 검사 |
| AC10 | 기존 계획 테스트가 모두 통과 | 기존 테스트 |

---

## 10. 리스크와 롤백

| 리스크 | 영향 | 완화 | 롤백 |
|---|---|---|---|
| `add`로 저널/재시작 복원이 깨짐 | 실행 상태 손실 | replay 테스트 10종, 플래그 | `VS_CONTROL_ADD=0` |
| min 1 완화로 단일 task 계획이 늘어남 | 병렬성 감소 | `serial_run` 경고, 보고서 FANOUT | 검사 복원 |
| 같은 파일 동시 쓰기 | 파일 충돌 | write_scope 분리 규칙, 향후 충돌 경고 | 계획 수정 |
| EXP GUARD가 경험 데이터를 과도하게 눌림 | 경험 활용 감소 | GUARD 6줄 고정, 데이터 라벨 유지 | GUARD 제거 |
| 두 규칙 파일 드리프트 | 운영 불일치 | 각 파일 독립 검사, 교차 참조 금지 | 파일 동기화 |

---

## 11. 남은 결정 (구현 전 확인)

1. `add`가 `max_concurrent`도 바꿀 수 있게 할지. (권고: 허용, 1~15)
2. `add`로 `profile:"verify"` task를 추가할지. (권고: 금지)
3. `max_concurrent=1`일 때 검증자도 1명씩 순차인지. (권고: 예)
4. `serial_run` 경고를 최종 보고에 몇 번까지 남길지. (권고: 1회)
5. `add` 기능을 처음부터 기본 ON으로 할지, 플래그 후 ON으로 할지. (권고: 플래그 후 ON)

---

## 12. 부록 — 현재 코드/문서 위치

| 항목 | 위치 | 현재 값 |
|---|---|---|
| `tasks_min_2` | `core.mjs:1231` | 거부 |
| `max_concurrent_min_2` | `core.mjs:1232` | 거부 |
| `independent_tasks_min_2` | `core.mjs:1233` | 거부 |
| `launchQueued` 상한 | `core.mjs:2371-2385` | `max_concurrent`에서 break |
| `global_limit` | `core.mjs:66` | 15 |
| `tree_task_max` | `core.mjs:69` | 30 |
| `max_concurrent` 스키마 | `tools.mjs:338` | 필수 number |
| `ACTIONS` | `tools.mjs:456` | add 없음 |
| `optsSchema` | `tools.mjs:460` | amount/mode/orphan/confirmed |
| `control` | `core.mjs:2967` | action 분기 |
| “3 by default” | `Verifier-Sisyphus.md:113` | 삭제 대상 |
| “3 by default” | `exp-system-agent.md:128` | 삭제 대상 |
| 경험 블록 push | `experience-system/core.mjs:529` | `output.system.push` |
| 경험 렌더 | `experience-system/render.mjs:64` | `renderExperienceBlock` |
