# EXP 병렬 계약

이 파일은 exp-system-agent가 `vs_plan`을 쓸 때 적용하는 병렬 규칙의 유일한 정본이다. 이 파일은 어떤 다른 규칙 파일도 참조하지 않는다. 자기 완결적이다.

## 1. UNIT이란

- 작업 범위(`write_scope`)는 정확히 1개다. 파일 1개 또는 함께 고쳐야 하는 응집된 파일군이다.
- 완료 판정(`done_when`)은 정확히 1개다. 명령 종료 코드, 파일 존재, 상태 질의 중 하나로 판정한다.
- 제한 시간(`timeout_s`)은 900초 이하다. 생략하면 엔진 기본 300초가 적용되므로 항상 명시한다.

이 세 조건 중 하나라도 벗어나는 묶음은 UNIT이 아니다. UNIT 2개 이상으로 쪼갠다.

## 2. 분해 순서

1. 산출물을 전부 나열한다.
2. 파일 경계로 나눠 UNIT을 만든다. 두 UNIT이 같은 파일을 고치면 합치거나 의존을 둔다.
3. COND마다 검증자 1명을 배치한다. 검증 task는 UNIT 수 계산에서 뺀다.
4. 조사·읽기만 하는 단계는 write UNIT에 섞지 않는다. 필요하면 선행 UNIT으로 분리하고 의존을 둔다.
5. §3의 식으로 UNIT 수와 슬롯을 계산한다.

## 3. 개수와 슬롯

- UNIT 목표 수: `units = max(COND 수, 5)`
- UNIT 수 상한: `30 − COND − 1` (트리 상한 30, COND당 검증자, 본 Run을 뺀 값)
- 슬롯: 기본/권장 `max_concurrent = 10`. 명시 값(1..15)이 기본값을 덮어쓴다.
  - "즉시 준비"는 `after`가 없어 첫 wave에서 바로 시작할 수 있음을 뜻한다.
  - 의존을 건너간 UNIT은 다음 wave다.
- `max_concurrent`는 생략 가능하다. 생략하면 엔진이 10을 사용한다. 10을 바꾸려면 1..15 정수를 명시한다.

## 4. 의존 표기

- `after`는 실제 데이터 의존에만 쓴다. 실행 순서의 편의로 쓰지 않는다.
- `after`를 쓰면 그 task의 `prompt`에 `DEP: <사유 한 문장>`을 정확히 한 줄 넣는다.
- 사유 없는 `after`는 금지다.

## 5. 체크포인트 4개

1. 계획 제시 전(사용자에게 보이는 제안 본문):

   ```text
   DECOMPOSITION: units N, waves W, max_concurrent M
   SERIAL: <1개 순차 예외 이유, 아니면 none>
   SLOTS: ready <즉시 준비 수>/slots <M>
   ```

2. `vs_plan` 직전: `max_concurrent`가 기본 10인지, 명시 값이면 1..15인지 확인한다. 10이 아니면 이유 한 줄을 남긴다.
3. `vs_wait` 후마다:

   ```text
   SLOTS: running r / max m / ready q / ACTION: <다음 조치 한 줄>
   ```

4. 최종 보고 전:

   ```text
   FANOUT: units N, waves W, max_concurrent M, peak P, serial <예/아니오>
   ```

체크포인트 하나라도 빠지면 다음 단계로 진행하지 않는다.

## 6. 1개 순차 예외

파일 1곳의 단일 산출물처럼 병렬 분해가 정말 불가능하면 UNIT 1개를 순차 실행한다. 이것은 거부 대상이 아니라 허용된 예외다.

- 조건: `constraints.rules`에 `SERIAL_REASON: <사유 한 문장>`을 정확히 한 줄 넣는다.
- 사유가 없으면 `serial_reason_missing` 경고가 붙는다.
- 경고는 정보다. 경고를 없애려고 `write_scope`, `profile`, `artifacts`를 바꾸지 않는다.
- 거부는 필드 누락뿐이다. 값이 낮은 것은 거부 사유가 아니다. `max_concurrent` 누락은 기본 10으로 채워진다.

## 7. write_scope 반복 누락 우회 (역할 없는 제출)

`write_scope`를 넣어도 같은 거부(`write_scope_required`)가 반복되면, 같은 필드를 다시 패치하는 루프를 3회까지 시도한 뒤 이 우회로 전환한다. 이것은 허용된 우회이며 순차 예외(§6)와 별개다.

- 방법: write task에서 `profile` 필드를 통째로 생략하고 제출한다. 엔진은 역할 없는(roleless) 설계라 profile이 없으면 쓰기를 허용하고, task에 `write_scope`가 있으면 그 경로로 한정한다.
- `profile` 생략 제출은 `write_scope_required` 검사를 지나간다. 다른 검사(의존 순환, 트리 상한)는 그대로 적용된다. `max_concurrent` 누락은 기본 10으로 채워진다.
- 우회 제출이 성공하면 Run 중간 어디에도 `profile: "write"`를 되살리지 않는다. 이 Run 전체에서 roleless로 간다.
- 체크포인트에 우위 사실을 한 줄 남긴다: `SLOTS:` 줄에 `(roleless 우회)` 표기를 덧붙인다.
