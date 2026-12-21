# 3회차 계획 — `Tool execution aborted` 원인 규명과 증거 수집

- 날짜: 2026-12-18
- 범위: 3회차만 다룬다. 12-17 패치(`7faef80ba4`, 허브 파일 감시) 이후 opencode 의 `Tool execution aborted` 원인·증거.
- 1·2회차(타임아웃 가드)는 범위에서 뺀다.
- `E` = `docs/evidence/2026-12-18-tool-execution-aborted`

## 요약

- DECISION: 1·2회차(타임아웃 가드)는 범위에서 빼고, 3회차(12-17 패치 이후 `Tool execution aborted` 원인·증거)만 다루는 14-unit / 14-COND 안이다.
- COST: 예정 작업 14개 + 조건 검증자 14명 = 28 task. wave 5개, 최대 동시 6.
- NEXT: 아래 업무 목록과 COND 14개를 승인하거나 고친다. 승인 후 스냅샷 명령 제시 → `vs_plan` → `todowrite` → `vs_start` 순서로 연다.

## PURPOSE / PAIN

- PURPOSE: 12-17 패치 이후 opencode 의 `Tool execution aborted` 발생을 전 기간·전 프로젝트·전 세션에서 전수 열거하고, 각 원인을 소스·로그·DB 증거로 확정하며, 패치 전후를 정량 비교한다.
- PAIN: 이전 3회차 조사는 일부 구간만 봤다(재로드 26건, 15건 중 8건, 12-16 59건). 전수 열거·원인별 증거·정규화 비교가 없어서 "패치 때문인지" 를 확정할 수 없다.

## 3회차로 재정의한 문제와 목표

- 문제: 12-17 포크 패치(`7faef80ba4`, 허브 파일 감시) 이후 `Tool execution aborted` 가 늘어난 듯하다. 이전 확인은 로그 끝부분 45MB와 12-01 이후 세션만 봤고, 원인 분류·전수 집계·패치 전후 비교는 하지 않았다.
- 목표 G1(전수성): `opencode.db` 전체에서 `Tool execution aborted` 인 tool part 를 모두 열거한다.
- 목표 G2(원인 확정): 각 발생을 소스 경로 + 로그·DB 증거로 분류한다. 증거가 없으면 `미확정` 으로 남기고 추정으로 채우지 않는다.
- 목표 G3(패치 영향): 12-17 패치 전후 발생 건수와 비율(분모 포함)을 비교해 "패치 이후 증가" 를 숫자로 판정한다.
- 목표 G4(사슬 입증): 허브 감시 파일 변경 → reload → `disposing all instances` → `processor.ts` cleanup 의 중단 사슬을 소스·시각 증거로 보인다.
- 목표 G5(재현): 재현 스크립트와 원자료를 남기고, 이전 3회차 수치(26·8/15·59 등)를 다시 계산해 `확인`/`정정` 한다.

## 체크포인트

```text
DECOMPOSITION: units 14, waves 5, max_concurrent 6
SERIAL: none
SLOTS: ready 6/slots 6
```

## TASK

`TASK: opencode 의 모든 'Tool execution aborted' 발생을 전수 열거해 원인을 소스·로그·DB 증거로 확정하고, 12-17 패치 전후 영향을 정량 판정한다.`

## 전제와 스코프

- 스코프: `opencode.db` 전체 session/part(기간 제한 없음, 자식 세션 포함), `opencode.log` 전체, fork 소스 `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort`, 감시 디렉터리 파일 시각(`~/.claude/skills` 등).
- 가드 전제: Verifier-Engine 가드는 작업 세션의 `~/.local/share/opencode` 와 `*opencode.db*` 접근을 거부한다(`core.mjs:302-304`, `scope.mjs:201-215`). Run 전에 사용자가 `.opencode/state/abort-forensics/input/` 에 스냅샷(`aborts-raw.jsonl`, `export-meta.json`, `opencode.log`, `log-extract.txt`)을 둔다. 스냅샷이 없으면 w4 는 착수할 수 없다. 생성 명령과 스키마는 승인 후 제시한다.
- `E` = `docs/evidence/2026-12-18-tool-execution-aborted`.
- 로그 시각은 UTC(`Z`), DB 시각은 epoch ms 이다. 대조 문서에 변환 사실을 적는다.

## 업무 목록 (14개)

| id | 하는 일 | write_scope | done_when | timeout_s | after (DEP 사유) |
|---|---|---|---|---|---|
| w1 | 체크리스트 빈 파일 14개 생성 | `.opencode/state/verifier-team-abort-2026-12-18-r1/**` | `verify-01.md` 부터 `verify-14.md` 까지 14개 파일이 존재한다. | 300 | — |
| w2 | `Tool execution aborted` 기록 지점과 cleanup 경로 소스 추적 | `E/01-source-trace.md` | `E/01-source-trace.md` 가 `processor.ts:602` 와 cleanup 도달 경로 file:line 인용 2개 이상을 포함한다. | 600 | — |
| w3 | 중단 트리거 소스 열거(session abort·dispose·종료·error halt·Effect interrupt) | `E/02-abort-triggers.md` | `E/02-abort-triggers.md` 가 서로 다른 file:line 인용을 4개 이상 포함한다. | 600 | — |
| w4 | DB 전수 열거와 스캔 기록 | `E/03-*` | `E/03-aborts.jsonl` 의 모든 줄이 5개 키를 가진 JSON 객체이고, 줄 수가 `E/03-inventory.md` 의 `전체 건수:` 값과 같다. | 900 | — |
| w5 | 발생별 로그 대조(UTC 변환 포함) | `E/04-*` | `E/04-log-correlation.jsonl` 의 part_id 집합이 `E/03-aborts.jsonl` 의 part_id 집합과 같다. | 900 | w4 (발생 시각 입력) |
| w6 | 패치 식별과 기준 시각 | `E/05-patch-window.md` | `E/05-patch-window.md` 가 `7faef80ba4` 와 커밋 시각을 인용하고 `기준 시각:` 줄을 하나 가진다. | 600 | — |
| w7 | reload 트리거와 파일 시각 대조 | `E/06-reload-trigger.md` | `E/06-reload-trigger.md` 가 `hub-watch.ts` 의 `~/.claude/skills` 감시 항목 file:line 과 2초 이내 mtime 일치 사례 2개 이상을 적는다. | 600 | w5, w6 (reload 시각·기준 시각) |
| w8 | 원인 라벨 규칙 정의 | `E/07-classification-rules.md` | `E/07-classification-rules.md` 가 원인 라벨 4개 이상과 라벨별 `증거 조건:` 줄을 가진다. | 600 | w2, w3 (트리거 목록) |
| w9 | 원인 분류 적용 | `E/08-causes.jsonl` | `E/08-causes.jsonl` 의 part_id 집합이 `E/03-aborts.jsonl` 과 같고, 모든 줄이 part_id·cause·evidence 키를 가진다. | 900 | w4, w5, w8 (입력·규칙) |
| w10 | 패치 전후 정량 비교 | `E/09-before-after.md` | `E/09-before-after.md` 가 패치 전·후 구간의 발생 건수·분모·비율 표를 적는다. | 600 | w4, w6 (발생·기준 시각) |
| w11 | 표본 20건 선정 | `E/10-sample.md` | `E/10-sample.md` 가 part_id 20건 목록과 선정 방법을 적는다. | 300 | w9 (분류 결과) |
| w12 | 이전 3회차 주장 재검증 | `E/11-prior-claims.md` | `E/11-prior-claims.md` 가 이전 주장 5개 이상을 `확인`/`정정` 과 근거와 함께 표로 적는다. | 600 | — |
| w13 | 최종 보고서 | `E/REPORT.md` | `E/REPORT.md` 가 6개 절 문구를 모두 포함한다. | 600 | w2~w12, w14 (모든 산출물) |
| w14 | 재현 스크립트 | `E/classify.mjs` | `node E/classify.mjs` 가 exit 0 으로 끝난다. | 300 | w9, w10 (집계 입력) |

- wave 1: w1, w2, w3, w4, w6, w12
- wave 2: w5, w8, w10
- wave 3: w7, w9
- wave 4: w11, w14
- wave 5: w13

## 검증조건 (N = 14)

`E` = `docs/evidence/2026-12-18-tool-execution-aborted`

- `C1`: `E/REPORT.md` 가 존재하고 크기가 2,000 바이트 이상이며 "## 요약", "## 전수 집계", "## 원인 분류", "## 패치 전후 비교", "## 재현 방법", "## 미확정" 6개 문구를 모두 포함한다.
- `C2`: `E/01-source-trace.md` 가 `processor.ts:602` 를 포함하고, cleanup 도달 경로의 file:line 인용을 2개 이상 포함한다.
- `C3`: `E/02-abort-triggers.md` 가 서로 다른 file:line 인용을 4개 이상 포함한다.
- `C4`: `E/03-aborts.jsonl` 의 모든 줄이 session_id·part_id·tool·time_created·directory 5개 키를 가진 JSON 객체이고, 줄 수가 `E/03-inventory.md` 의 `전체 건수:` 값과 같으며, `E/03-inventory.md` 가 `스캔 시각:`, `전체 part 수:`, `전체 세션 수:`, `DB 크기:` 네 줄을 포함한다.
- `C5`: `E/04-log-correlation.jsonl` 의 part_id 집합이 `E/03-aborts.jsonl` 의 part_id 집합과 같고, 모든 줄이 `part_id` 와 `log_evidence` 키를 가진다.
- `C6`: `E/05-patch-window.md` 가 `7faef80ba4` 와 커밋 시각을 인용하고 `기준 시각:` 줄을 하나 가진다.
- `C7`: `E/06-reload-trigger.md` 가 `hub-watch.ts` 의 `~/.claude/skills` 감시 항목 file:line 을 인용하고, reload 시각과 파일 변경 시각의 차이가 2초 이내인 사례를 2개 이상 기록한다.
- `C8`: `E/07-classification-rules.md` 가 원인 라벨을 4개 이상 정의하고 각 라벨에 `증거 조건:` 줄을 가지며, 정의된 라벨 집합이 `E/08-causes.jsonl` 의 `cause` 값 집합과 같다.
- `C9`: `E/08-causes.jsonl` 의 part_id 집합이 `E/03-aborts.jsonl` 과 같고, 모든 줄이 part_id·cause·evidence 키를 가지며, `cause` 가 `미확정` 이 아닌 줄은 `evidence` 배열이 비어 있지 않고 `미확정` 인 줄은 `evidence` 가 빈 배열이다.
- `C10`: `E/REPORT.md` 의 원인 분류 표가 `E/08-causes.jsonl` 의 라벨별 집계와 같고 합계가 `E/03-aborts.jsonl` 의 줄 수와 같으며, `E/REPORT.md` 의 `## 미확정` 절이 `E/08-causes.jsonl` 의 `미확정` part_id 를 빠뜨리지 않고 열거하고 각 항목에 사유 한 줄을 붙인다.
- `C11`: `E/09-before-after.md` 가 `E/05-patch-window.md` 의 `기준 시각:` 값으로 나눈 패치 전·후 표에 발생 건수·분모·비율을 적고, 그 값이 `E/03-aborts.jsonl` 에서 다시 계산한 값과 같다.
- `C12`: `E/11-prior-claims.md` 가 이전 3회차 보고의 수치 주장 5개 이상을 표로 적고 각각에 `확인` 또는 `정정` 판정과 근거(file:line 또는 집계 수치)를 붙인다.
- `C13` (성과): `node E/classify.mjs` 가 exit 0 으로 끝나고, 그 출력의 라벨별 건수와 합계가 `E/REPORT.md` 의 원인 분류 표와 같다.
- `C14` (성과): `E/10-sample.md` 의 표본 part_id 20건 각각에서 `E/08-causes.jsonl` 의 `cause` 와 `evidence` 가 원자료(`E/03-aborts.jsonl`, `E/04-log-correlation.jsonl`, `E/01-source-trace.md`, `E/02-abort-triggers.md`)와 일치한다.

### 성과 조건 6필드

`C13`
- 관측 대상: `node E/classify.mjs` 의 종료 코드와 출력의 라벨별 건수·합계
- 관측 시점: 검증 시점
- 관측 횟수: 1회
- 판정 기준: `새 기준:` exit code 0 이고 출력 라벨별 건수·합계가 `E/REPORT.md` 원인 분류 표와 같다. 근거는 보고 수치의 재현이 수치 신뢰의 최소 조건이라서다.
- 관측 방법: `bash`
- 보류 허용: 불가

`C14`
- 관측 대상: `E/10-sample.md` part_id 20건의 `cause` 와 `evidence`
- 관측 시점: 검증 시점
- 관측 횟수: 1회
- 판정 기준: `새 기준:` 20건 모두 원자료와 일치하고 불일치가 0건이다. 근거는 원자료 대조가 추측 없는 분류의 최소 조건이라서다.
- 관측 방법: `read`, `grep`, `bash`
- 보류 허용: 불가

## 검증 task

`v1`~`v14` 가 `C1`~`C14` 에 1:1 대응한다. 체크리스트 경로는 `.opencode/state/verifier-team-abort-2026-12-18-r1/verify-01.md` 부터 `verify-14.md` 이다.

- `after`: v1←w13, v2←w2, v3←w3, v4←w4, v5←w5, v6←w6, v7←w7, v8←w8+w9, v9←w9, v10←w13, v11←w10, v12←w12, v13←w13+w14, v14←w11

## 이전 6-COND 대비 보충한 점

- 추가한 조건: C3(중단 트리거 소스), C5(로그 대조 전수), C7(reload 트리거·파일 시각), C8(라벨 규칙 정합), C10(집계·미확정), C11(전후 재계산), C12(이전 주장 재검증), C13/C14(재현·표본 검증).
- 추가한 업무: w6(패치 기준 시각), w7(감시 dir·mtime), w10(전후 정규화 비교), w11(표본), w12(이전 주장 재검증), w14(재현 스크립트).
