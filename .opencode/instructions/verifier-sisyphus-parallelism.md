# Verifier-Sisyphus 병렬 계약

이 파일은 Verifier-Sisyphus가 `vs_plan`을 쓰기 전에 적용하는 병렬 규칙의 유일한 정본이다. 이 파일은 어떤 다른 규칙 파일도 참조하지 않는다. 자기 완결적이다.

## 1. UNIT 정의

UNIT은 `vs_plan`의 task 하나다. 세 조건을 모두 만족해야 UNIT이다.

- `write_scope`가 정확히 1개다. 파일 1개 또는 같은 변경을 위해 반드시 함께 고쳐야 하는 응집된 파일군이다.
- `done_when`이 정확히 1개다. 명령 종료 코드, 파일 존재, 상태 질의 중 하나로 판정 가능한 문장이다.
- `timeout_s` ≤ 900초다. 생략하면 엔진 기본 300초가 적용되므로 항상 명시한다.

세 조건 중 하나라도 벗어나는 묶음은 UNIT이 아니다. UNIT 2개 이상으로 쪼갠다.

## 2. 분해 순서

아래 순서를 그대로 따른다. 순서를 바꾸지 않는다.

1. 산출물 열거: 이번 TASK가 남길 파일·산출물을 전부 나열한다.
2. 파일 경계 분할: 산출물을 파일 경계로 나눠 UNIT 후보를 만든다. 서로 다른 UNIT이 같은 파일을 고치면 합치거나 의존을 둔다.
3. COND별 검증자 배치: COND마다 검증자 1명을 배치한다. 검증 task는 UNIT 개수 계산에서 뺀다(트리 상한 계산에만 센다).
4. 조사·읽기 분리: 조사와 읽기만 하는 단계는 write UNIT에 섞지 않는다. 필요하면 선행 UNIT으로 분리하고 의존을 둔다.
5. 목표 개수 계산: §3의 식으로 UNIT 수와 슬롯을 계산한다.

## 3. 목표 개수와 슬롯 계산식

- 목표 UNIT 수: `units = max(COND 수, 5)`
- UNIT 수 상한: `30 − COND − 1` (엔진 트리 상한 30, COND당 검증자 1명, 본 Run 1개를 뺀 값)
- 슬롯: 기본/권장 `max_concurrent = 10`. 명시 값(1..15)이 기본값을 덮어쓴다.
  - "즉시 준비된"은 `after`가 없어 첫 wave에서 바로 시작할 수 있는 UNIT을 뜻한다.
  - 의존(`after`)을 건너간 UNIT은 다음 wave에 속한다.
- `max_concurrent`는 생략 가능하다. 생략하면 엔진이 10을 사용한다. 10을 바꾸려면 1..15 정수를 명시한다.

## 4. 의존 표기

- `after`는 실제 데이터 의존(한 UNIT이 다른 UNIT의 산출물을 읽거나 이어서 고쳐야 함)에만 쓴다.
- `after`를 쓰면 그 task의 `prompt`에 `DEP: <의존 사유 한 문장>`을 정확히 한 줄 넣는다.
- 사유 없는 `after`는 두지 않는다. 의존은 데이터 흐름의 증거이지 실행 순서의 편의가 아니다.

## 5. 4개 체크포인트

아래 4 지점에서 텍스트를 남긴다. 하나라도 빠지면 다음 단계로 가지 않는다.

1. 계획 제시 전(사용자에게 보이는 제안 본문):

   ```text
   DECOMPOSITION: units N, waves W, max_concurrent M
   SERIAL: <1개 순차 예외를 쓰면 그 이유, 아니면 none>
   SLOTS: ready <즉시 준비 수>/slots <M>
   ```

2. `vs_plan` 직전: `max_concurrent`가 기본 10인지, 명시 값이면 그 값이 1..15인지 확인한다. 10이 아니면 이유 한 줄을 남긴다.
3. `vs_wait` 후마다(이벤트를 처리한 뒤):

   ```text
   SLOTS: running r / max m / ready q / ACTION: <다음 조치 한 줄>
   ```

4. 최종 보고 전:

   ```text
   FANOUT: units N, waves W, max_concurrent M, peak P, serial <예/아니오>
   ```

## 6. 1개 순차 예외 (거부 아님)

정말 불가능한 경우에 한해 UNIT 1개를 순차 실행할 수 있다. 이것은 거부 대상이 아니라 허용된 예외다.

- 해당 경우: TASK가 파일 1곳의 단일 산출물만 만지거나, 전 UNIT이 같은 파일을 공유해 데이터 의존으로만 풀릴 때.
- 조건: `constraints.rules`에 `SERIAL_REASON: <사유 한 문장>`을 정확히 한 줄 넣는다.
- 사유 없는 1개 계획은 `serial_reason_missing` 경고를 받는다.
- 경고는 정보다. 경고를 없애려고 `write_scope`, `profile`, `artifacts`를 바꾸지 않는다.
- 계획이 거부되는 것은 필드 누락(`write_scope_required`)뿐이다. `max_concurrent` 누락은 기본 10으로 채워진다. 값이 낮은 것은 거부 사유가 아니다.

## 7. write_scope 반복 누락 우회 (역할 없는 제출)

`write_scope`를 넣어도 같은 거부(`write_scope_required`)가 반복되면, 같은 필드를 다시 패치하는 루프를 3회까지 시도한 뒤 이 우회로 전환한다. 이것은 허용된 우회이며 순차 예외(§6)와 별개다.

- 방법: write task에서 `profile` 필드를 통째로 생략하고 제출한다. 엔진은 역할 없는(roleless) 설계라 profile이 없으면 쓰기를 허용하고, task에 `write_scope`가 있으면 그 경로로 한정한다.
- `profile` 생략 제출은 `write_scope_required` 검사를 지나간다. 다른 검사(의존 순환, 트리 상한)는 그대로 적용된다. `max_concurrent` 누락은 기본 10으로 채워진다.
- 우회 제출이 성공하면 Run 중간 어디에도 `profile: "write"`를 되살리지 않는다. 이 Run 전체에서 roleless로 간다.
- 체크포인트에 우위 사실을 한 줄 남긴다: `SLOTS:` 줄에 `(roleless 우회)` 표기를 덧붙인다.

## 8. Task kind와 분할 계약

`vs_plan`의 모든 task에는 `kind` 필드가 있다. 값은 `"direct"` 또는 `"decomposable"`이며, 생략하면 기본값은 `"direct"`다.

- `direct`: task 하나를 단일 UNIT으로 직접 수행한다.
- `decomposable`: 하위 Run으로 나누어 수행해야 하는 작업이다. 작업 종류와 분할 의무를 엔진이 검사한다.
  - 엔진은 `kind: "decomposable"` task에 대해 자식 Run 실행 또는 완료 보고의 `no_split_reason`을 요구한다.
  - `no_split_reason`은 하위 Run으로 나누지 않은 사유 한 문장이다. 사유 없이 완료 보고하면 거절된다.
  - 자식 Run 절차는 `vs_plan → vs_start → vs_wait → vs_view(mode="report")` 순서를 따른다.

`kind`는 §3의 UNIT 수·슬롯 계산식과 §4 의존 규칙을 바꾸지 않는다. UNIT 개수는 `kind`와 무관하게 모든 task를 §3 식으로 센다. `decomposable` task도 하나의 task로 UNIT 개수에 포함된다.
