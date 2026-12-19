# Verifier-Sisyphus 전용 엔진 복제 설계

- 작성일: 2026-11-18
- 상태: 설계 확정, 구현 전
- 범위: `parallel-sisyphus/` 엔진을 `verifier-engine/` 으로 복제하고 `vs_*` 도구 계층을 얹는다

이 문서는 Parallel-Sisyphus 엔진을 Verifier-Sisyphus 전용 엔진으로 복제하는 설계를 기록한다. 복제본은 원본 폴더 밖에 두고, 원본 `parallel-sisyphus/` 는 한 줄도 고치지 않는다. 목적은 검증 루프에 필요한 강제 장치를 넣으면서 Parallel-Sisyphus 사용자에게 아무 영향도 주지 않는 것이다.

## 1. 배경

2026-11-17 세션에서 Verifier-Team-Lead가 조건 5개 중 1개만 확인하고 보고한 뒤 멈췄다. 시각별 기록은 다음 흐름이다.

- 23:17:04 리드가 C1~C5를 `cancelled`로 바꿨다.
- 23:17:11 리드가 todo 목록을 0개로 비웠다.
- 23:25 C2만 발송됐고 23:27 C2는 PASS였으나 보고되지 않았다.
- 23:29 C3 검증 중 세션이 끝났고 C1, C4, C5는 미완료로 남았다.

근거: `docs/2026-11-18-verifier-loop-controller-work-log.md:39`, `:40`, `:43`, `:44`, `:45`.

원인은 상태 원본이 todo 목록이었다는 점이다. 리드가 todo를 비우자 감시 장치가 "할 일 없음"으로 판단하고 개입을 멈췄다. 같은 문서가 이 진단을 직접 적는다: "상태의 원본이 todo이고, 에이전트가 그 원본을 지울 수 있었다". 근거: `docs/2026-11-18-verifier-loop-controller-work-log.md:86`, `:87`.

대응으로 `verifier-loop-controller` 플러그인을 만들었다. 1549줄이고, 조건 원장(ledger)을 소유한다. 리드는 원장을 직접 수정하지 못한다. 근거: `docs/2026-11-18-verifier-sisyphus-design.md:13`, `:39`.

그 뒤 Verifier-Sisyphus가 Parallel-Sisyphus 기반으로 등장했다. Parallel-Sisyphus는 run별 journal을 상태 원본으로 두고, `ps_wait`가 턴을 붙잡고, `ps_report`가 부모에게 보고한다. 이 구조는 2026-11-17 사고의 두 결함, 즉 "에이전트가 상태를 지울 수 있음"과 "보고가 완료를 뜻하지 않음"을 구조적으로 다룰 수 있는 재료를 이미 갖고 있다.

부모와 자식의 역할 분담도 이미 나뉘어 있다. 부모는 `ps_plan`, `ps_start`, `ps_wait`, `ps_control`, `ps_view`를 쓰고, 자식은 `ps_report`, `ps_ask`만 쓴다. `ps_wait`는 이벤트가 오거나 시간이 다할 때까지 턴을 붙잡는다(`tools.mjs:413`, `:420`). 자식이 받는 프로토콜 문장은 `PROTOCOL_FOOTER` 하나로 고정돼 있다(`core.mjs:2260`).

## 2. 페인포인트

| 페인 | 증상 | 근거 |
|---|---|---|
| P1 상태 원본을 에이전트가 지울 수 있었다 | 리드가 todo를 0개로 비우자 감시가 종료됐다 | `docs/2026-11-18-verifier-loop-controller-work-log.md:40`, `:86` |
| P2 검증자를 1명씩 발송했다 | 23:25에 C2 하나만 발송됐다. 나머지 조건은 대기 없이 남았다 | `docs/2026-11-18-verifier-loop-controller-work-log.md:43`; `docs/2026-11-18-verifier-sisyphus-design.md:43`, `:301` |
| P3 검증 전에 적용했다 | 22:37:46 리드가 검증보다 먼저 R1~R3 적용을 실행했다 | `docs/2026-11-18-verifier-loop-controller-work-log.md:35`; `docs/2026-11-18-verifier-sisyphus-design.md:60` |
| P4 완료 전에 보고했다 | C2가 PASS였는데 보고에 들어가지 않았다 | `docs/2026-11-18-verifier-loop-controller-work-log.md:44`; `docs/2026-11-18-verifier-sisyphus-design.md:67` |
| P5 판정값이 에이전트에게 보이지 않는다 | `acceptance`가 상태에는 있는데 신호와 렌더에서 빠진다 | `core.mjs:1321-1324`, `core.mjs:4258`; `render.mjs`의 `acceptance` 0건 |

P2는 프롬프트 문장으로 고칠 수 없다. 리드가 한 번에 한 명씩 보내면, 보내는 순간에는 위반이 아니기 때문이다. 배치를 열어 두고 "전원이 아니면 거부"하는 도구가 있어야 한다. 그 선례가 `verifier_loop_begin_dispatch`다(`docs/2026-11-18-verifier-sisyphus-design.md:217-219`).

P3와 P4는 순서와 보고 시점의 문제다. 둘 다 상태 전이 규칙으로만 막을 수 있다. 문장으로 "먼저 검증하라"고 쓰는 방식은 22:37:46에 이미 실패했다.

P5는 이번 조사에서 새로 드러난 항목이다. 엔진은 `verification`과 `acceptance`를 계산해 상태에 넣지만(`core.mjs:4257-4259`), `publicEvent`가 그 두 필드를 버리고(`core.mjs:1321-1324`), `render.mjs`는 `acceptance`를 한 번도 출력하지 않는다. 그래서 검증자는 자기가 통과했는지 실패했는지를 도구 출력으로 확인할 수 없다.

## 3. 조사 결과: Parallel-Sisyphus 구조

| 계층 | 실체 | 근거 |
|---|---|---|
| 상태 저장 | run별 append-only JSONL | `journal.mjs:103-118` |
| 유일한 쓰기 경로 | `emit()` | `core.mjs:1249-1260` |
| 재시작 복구 | `replayEvents` → `recover` | `core.mjs:845`, `core.mjs:4612` |
| 턴 유지 | `ps_wait` 대기 | `tools.mjs:413`, `tools.mjs:420` |
| 상태 재주입 | `serveOwners` → `sendWake` | `core.mjs:1671-1686` |
| 완료 판정 | `run.state` + `verified` + `verification` + `acceptance` | `core.mjs:4229-4258` |
| 등록된 훅 6개 | `tool`, `event`, `tool.execute.before`, `tool.execute.after`, `chat.message`, `shell.env` | `plugin-hooks.mjs:161-241` |
| 보고 게이트 없음 | `ps_view report`는 진행 중에도 응답한다 | `core.mjs:4579-4585` |
| `acceptance` 비노출 | `publicEvent`가 버리고 `render.mjs`에 출력이 없다 | `core.mjs:1321-1324`; `render.mjs` 0건 |
| `profile`은 도구를 제한하지 않음 | roleless. `task.profile`은 표시용 메타데이터다 | `core.mjs:198-202` |
| 엔진 게이트 작업 조건 | `moreVerification` | `core.mjs:4229` |
| 판정식 | 검증자 상태 + 명령 증거 | `core.mjs:4238` |

`append`는 run 하나에 한 파일을 쓴다. `sync: true`면 flush와 fsync까지 하고, 보고·제어·전달 이벤트가 그 경로를 쓴다(`journal.mjs:100-102`, `:110`). journal이 실패하면 `append`는 false를 돌려주고, `emit`은 그 seq를 기록한다(`core.mjs:1248`, `:1254`).

게이트 작업 조건은 다음과 같다. 계획에 `verify`가 있고, `run.verified`가 아직 null이고, `verify` 프로파일 task가 아직 없을 때만 엔진이 검증 단계를 추가한다. 근거: `core.mjs:4229`.

판정식은 검증자 task의 상태와 명령 증거로만 결정된다. 산문 보고는 파싱하지 않는다. 근거: `core.mjs:4238` 주석 "the verdict is the verifier's `kind` (done / failed) plus the command evidence".

`acceptance` 계산은 문제 목록, 판정값, 통과 여부의 세 갈래다. 근거: `core.mjs:4258`.

복구는 journal만으로 상태를 다시 만든다. `replayEvents`는 순수 함수이고(`core.mjs:845`), `recover`는 그 결과를 상태에 덮은 뒤 시작 중이던 attempt를 `interrupted`로 바꾸고 소유자를 깨운다(`core.mjs:4608-4612`). 이 구조 덕분에 엔진 상태는 프로세스 메모리에 의존하지 않는다.

`serveOwners`는 `ps_wait`에 들어 있지 않은 소유자에게 상태를 밀어 넣는다. 조건은 일곱 가지이고, 그중 하나가 `ownerSilenced`다(`core.mjs:1671-1675`). 종료됐거나 일시정지된 attempt에는 프롬프트를 보내지 않는다(`core.mjs:1326-1332`).

보고 게이트가 없다는 점은 `ps_view`의 `report` 분기에서 확인된다. 이 분기는 진행 상태를 검사하지 않고 snapshot을 만든다(`core.mjs:4579-4585`). 즉 리드는 run이 끝나기 전에도 보고서를 받을 수 있다. 이것이 P4의 엔진 쪽 원인이다.

## 4. 설계 결정

C안(가시성 + 새 훅)을 복제본 위에서 구현한다. A안은 지시문만 강화하는 안이라 2026-11-17 사고를 막지 못한다. B안은 기존 엔진을 직접 수정하는 안이라 Parallel-Sisyphus 사용자에게 영향이 간다. D안은 동반 도구를 추가하는 안이었고, 강제력이 도구 호출에 의존한다. C안만 "에이전트가 지울 수 없는 상태 원본 + 훅 강제"를 동시에 만족한다.

복제 범위는 엔진 폴더 전체다. 원본 `parallel-sisyphus/`는 0줄 수정한다. 새 이름 공간은 접두어, 폴더, journal 경로, 환경변수 네 곳에서 분리한다.

| 결정 | 내용 | 근거 |
|---|---|---|
| 사본 위치 | `.opencode/plugins/verifier-engine/` | 원본 폴더와 물리적으로 분리 |
| 도구 접두어 | `ps_*` → `vs_*` | 도구 이름 충돌 방지. `core.mjs:211`이 등록 지점 |
| journal 경로 | `verifier-engine/<hash>` | `parallel-sisyphus.js:55-57`이 경로를 만든다 |
| lease 경로 | 사본 journal 디렉터리 아래 `_instances` | `lease.mjs:9-11`, `:46-48`이 상수를 정의한다 |
| 환경변수 | `PS_*` → `VS_*` | `PS_JOURNAL_DIR`, `PS_LIMITS_JSON`이 원본과 겹친다 (`parallel-sisyphus.js:40`, `:55`) |
| 원본 수정 | 0줄 | 사용자 제약 "PS에 영향 0" |
| 훅 등록 | 복제본이 자기 훅을 등록 | `plugin-hooks.mjs:161-241` 구조를 그대로 쓴다 |
| 게이트 구현 위치 | 클론 안 | 원본 훅을 건드리지 않는다 |

첫 트랙(Verifier-Team-Lead)은 Parallel-Sisyphus를 쓰지 않기로 확정했다. 근거: `docs/2026-11-18-verifier-sisyphus-design.md:6`, `:35`. 이 문서의 복제 결정은 그 결정을 뒤집지 않는다. 두 트랙은 서로 다른 엔진을 쓴다. Verifier-Team-Lead는 `verifier-loop-controller` 원장을, Verifier-Sisyphus는 복제 엔진을 쓴다.

## 5. 필수 변경 5개

복제가 성립하려면 다음 다섯 곳을 반드시 바꾼다. 이 다섯 곳을 빼면 두 엔진이 같은 journal과 같은 lease를 두고 서로의 상태를 덮어쓴다.

| 번호 | 대상 | 변경 | 이유 |
|---|---|---|---|
| 1 | 도구 이름 | `ps_*` → `vs_*` (`core.mjs:211`) | 같은 이름으로 두 번 등록할 수 없다. OpenCode 도구 레지스트리가 이름으로 구분한다 |
| 2 | journal 경로 | `parallel-sisyphus/<hash>` → `verifier-engine/<hash>` (`parallel-sisyphus.js:55`) | 같은 폴더를 쓰면 복제 엔진이 원본 run을 replay한다 |
| 3 | lease 경로 | 사본 journal 디렉터리 아래로 분리 (`lease.mjs:9-11`, `:46-48`) | lease는 journal 디렉터리 안 `_instances`에 산다. 경로가 같으면 두 프로세스가 같은 인스턴스 토큰을 두고 경합한다 |
| 4 | 환경변수 | `PS_LIMITS_JSON` → `VS_LIMITS_JSON`, `PS_JOURNAL_DIR` → `VS_JOURNAL_DIR` | 원본 사용자가 설정한 값이 복제 엔진에 새어 들어간다 |
| 5 | 워커 에이전트 | 신규 작성. 산문이 `vs_report`/`vs_ask`를 가리켜야 한다 | 주입 프롬프트가 `ps_report`를 지시하면 자식이 없는 도구를 부른다. 권한 선언은 필요 없다(§10 참조) |

1번은 등록 지점이 두 곳이다. 도구 객체는 `plugin-hooks.mjs:162`의 `tool` 훅으로 넘어가고, 허용 규칙은 `core.mjs:211`에서 만들어진다. 이름을 바꾸면 두 곳이 같은 이름을 써야 한다. 한 곳만 바꾸면 등록된 도구와 허용 규칙의 이름이 어긋나고, 자식은 부를 수 있는 도구가 없어진다.

2번과 3번은 같은 뿌리에서 갈라진다. lease는 journal 디렉터리를 받아 그 아래 `_instances`와 `_claims`를 만든다(`lease.mjs:9-10`, `:46-47`). journal 경로만 바꾸고 lease가 원본 디렉터리를 계속 받으면, 두 엔진이 하나의 owner 토큰을 두고 claim 경합을 벌인다.

4번을 빼면 사용자가 원본에 맞춰 둔 `PS_JOURNAL_DIR`이 복제 엔진의 journal 위치를 바꾼다. 이 경우 2번 분리가 무효가 된다.

5번은 프롬프트 문제다. `PROTOCOL_FOOTER`가 `ps_report`를 이름으로 지시한다(`core.mjs:2260`). 복제본이 이 문장을 `vs_report`로 바꾸지 않으면 자식은 존재하지 않는 도구를 부르고, 보고 없이 턴이 끝난다.

삭제 위험이 하나 있다. `journal.mjs:164`의 `cleanup()`은 보존 기간이 지난 journal 파일을 `fs.unlinkSync`로 지운다(`journal.mjs:180`). 원본과 복제본이 같은 디렉터리를 쓰면 복제본의 cleanup이 원본 run 파일을 지운다. 그래서 변경 2와 3은 선택이 아니라 필수다.

## 6. 문자열 인벤토리

2026-11-18에 이 저장소에서 grep으로 센 값이다.

| 파일 | `ps_` 개수 | 처리 |
|---|---|---|
| `tools.mjs` | 70 | `vs_`로 치환 |
| `core.mjs` | 65 | `vs_`로 치환 |
| `parallel-sisyphus.js` | `ps_` 0 / `PS_` 29 / `parallel-sisyphus` 14 | 경로·env·이름 변경 |
| `render.mjs` | 6 | `vs_`로 치환 |
| `fork-prover.mjs` | 3 | `vs_`로 치환 |
| `inherit.mjs` | 1 | `vs_`로 치환 |
| 런타임 합계 (`ps_`) | 145 | 도구 이름 치환 대상 |
| `Parallel-Worker.md` | 15 | 복제 후 치환 |
| `Parallel-Sisyphus.md` | 29 | 그대로 둔다 |

도구 이름 `ps_` 치환 대상은 145건이다. 진입점 `parallel-sisyphus.js`는 `ps_` 0건이지만 `PS_` 29건과 `parallel-sisyphus` 14건을 따로 바꿔야 한다. 테스트와 문서까지 합치면 약 1,050건이다. 폴더 전체는 1,281건, 98파일이다.

`Parallel-Sisyphus.md`를 그대로 두는 이유는 그것이 원본 엔진의 에이전트이기 때문이다. 복제 엔진의 리드는 `Verifier-Sisyphus.md`이고, 그 파일만 `vs_*`로 바꾼다. 워커는 `Parallel-Worker.md`를 복제해 새 파일로 만든다.

치환은 단순 문자열 교체로 끝낼 수 없다. `ps_`는 다른 단어의 일부로도 나온다. 복사본에서 `ps_` 0건을 확인하는 검증이 필요하다(§8 2단계).

## 7. 남는 부작용과 완화

훅은 모든 세션에서 실행된다. OpenCode는 플러그인 훅을 세션 단위로 걸러 주지 않는다. 복제본을 폴더로 분리해도 훅 등록 자체는 사라지지 않는다. 원본 `plugin-hooks.mjs:161-241`의 여섯 훅이 복제본에서도 등록된다.

훅 중 셋은 이미 조기 반환을 갖고 있다. `tool.execute.before`는 `isRestricted`가 아닌 세션에서 guard 예외를 삼킨다(`plugin-hooks.mjs:180-181`). `tool.execute.after`는 제한 세션이 아니면 즉시 반환한다(`:199`). `shell.env`도 같은 검사를 한다(`:232`). `shell.env`는 서버 환경변수 이름을 지우는 훅이라, 조기 반환이 없으면 다른 세션의 환경까지 건드린다.

완화 1은 소유 세션 조기 반환이다. 원본은 이미 `isRestricted(sid)`로 세션을 걸러낸다(`plugin-hooks.mjs:181`, `:199`, `:232`). 복제본은 여기에 "이 run의 소유 세션이 아니면 즉시 반환"을 더한다. 비용은 함수 호출 한 번이다.

완화 2는 선택이다. `VS_ENGINE=1`일 때만 훅을 등록한다. 대신 그 환경변수가 없는 PC에서는 엔진이 동작하지 않는다. 설치 절차가 환경변수 설정을 포함해야 하고, 사용자가 변수를 잊으면 도구는 등록되는데 강제는 꺼진 상태가 된다. 이 조합은 조용한 실패를 만든다.

권장은 완화 1만 쓰는 것이다. 완화 2는 `VS_ENGINE`의 부재를 감지해 설치 스크립트가 경고하는 장치를 함께 넣을 때만 쓴다.

## 8. 작업 순서

| 단계 | 작업 | 검증 |
|---|---|---|
| 1 | 런타임 17파일 복사 | 파일 수 17 확인 |
| 2 | `ps_` → `vs_`, `PS_` → `VS_` 치환 | 복사본에서 `ps_` 0건, `PS_` 0건 |
| 3 | journal·lease 경로 분리 | 기본 경로 문자열 확인 |
| 4 | 워커 에이전트 신규 작성 (산문 `vs_*`) | frontmatter 확인 |
| 5 | `Verifier-Sisyphus.md`를 `vs_*`로 변경 | 도구 목록 확인 |
| 6 | `sync-global-config.ps1`에 복사 블록 추가 | 2회 실행 후 SKIP |
| 7 | C안 4개 게이트를 클론 안에 구현 | 게이트별 확인 |
| 8 | 3조건 E2E 1회 | `verification: passed`, `acceptance: accepted` |
| 9 | PS 회귀 1회 | 기존 `ps_*` 정상 |

1단계의 17파일은 엔진 폴더의 모듈 전체다: `cmdnorm.mjs`, `core.mjs`, `escalation.mjs`, `event-map.mjs`, `fork-prover.mjs`, `fsport.mjs`, `guard-store.mjs`, `inherit.mjs`, `journal.mjs`, `lease.mjs`, `messageid.mjs`, `plugin-hooks.mjs`, `render.mjs`, `runtime-inserver.mjs`, `scope.mjs`, `tools.mjs`, `verify-store.mjs`.

2단계는 두 접두어를 함께 본다. 도구 이름은 소문자 `ps_`, 환경변수는 대문자 `PS_`다. 환경변수는 `parallel-sisyphus.js:40`과 `:55` 두 곳에서 읽는다. 치환 후 복사본 전체에서 소문자 `ps_`가 0건인지 세고, 대문자 `PS_`도 같은 방식으로 확인한다.

3단계에서 볼 문자열은 `parallel-sisyphus.js:55-57`의 경로 조립부와 `lease.mjs:46-48`의 세 상수다.

4단계는 권한 선언을 새로 만들지 않는다. 자식 세션의 도구 표면은 엔진의 `profileRules`가 정한다(§10). 워커 파일이 할 일은 산문에서 `vs_report`, `vs_ask`를 가리키는 것과 역할 설명을 주는 것뿐이다.

5단계는 리드 파일만 다룬다. `Verifier-Sisyphus.md`의 도구 목록이 `vs_*`를 가리켜야 리드가 복제 엔진을 조작한다. 이 파일은 원본 `Parallel-Sisyphus.md`와 별개다.

6단계는 전역 설치 경로다. `scripts/sync-global-config.ps1`은 이미 원본 엔진과 세 에이전트를 복사한다. 여기에 복제 폴더와 복제 에이전트를 추가한다. 같은 스크립트를 두 번 실행해 두 번째가 SKIP으로 끝나면 멱등성이 확인된다.

7단계의 4개 게이트는 §11의 후보 목록에서 확정된 것이다: 보고 게이트, 취소 동의, 재시도 해시, compaction 보존.

8단계의 통과 기준은 journal의 마지막 `run.state`에 `verification: "passed"`와 `acceptance: "accepted"`가 함께 있는 것이다. 2026-11-18의 기존 run도 같은 형태로 끝났다(§10의 journal 인용, seq 21984).

9단계는 복제가 원본을 건드리지 않았다는 증거다. 기존 `ps_*` 도구가 그대로 동작해야 한다.

## 9. 위험과 비용

| 위험 | 정도 | 대응 |
|---|---|---|
| 치환 누락 | 중 | 복사본에서 `ps_` 0건 확인 |
| upstream 변경 미반영 | 중 | 수동 이식, 문서 기록 |
| 훅 오버헤드 | 낮음 | 소유 세션 조기 반환 |
| 테스트 미이관 | 중 | 핵심 테스트 이관 또는 E2E 대체 |
| 코드 중복 약 5,000줄 | 중 | 감수, PS 무영향 확보 |

upstream 위험은 복제의 구조적 비용이다. 원본이 바뀌어도 복제본은 자동으로 따라가지 않는다. 이식은 수동이고, 어느 시점의 원본을 복제했는지 이 문서에 남긴다. 이 기록이 없으면 다음 사람은 어느 쪽이 최신인지 판단할 수 없다.

테스트 미이관은 가장 조용한 위험이다. 원본 폴더에는 테스트가 많지만 복제본은 전부를 가져오지 않는다. 핵심 테스트를 옮기지 못하면 E2E 1회가 유일한 안전망이 된다. 그래서 8단계의 E2E는 선택이 아니라 필수다.

코드 중복은 약 5,000줄 규모다. 줄이려는 시도는 원본 수정으로 이어지므로 하지 않는다. 공유 모듈로 빼면 원본이 복제본에 의존하게 되고, 그것이 "PS에 영향 0" 제약을 깬다.

훅 오버헤드는 낮다. 여섯 훅 중 셋은 이미 조기 반환을 갖고 있고(`plugin-hooks.mjs:181`, `:199`, `:232`), 나머지도 세션 확인 한 번으로 끝난다. 완화 1은 그 확인을 한 번 더 줄이는 정도다.

## 10. 확인 사항: 검증자 보고 도구

이 항목은 조사가 끝났다. 열린 질문이 아니라 확정된 발견이다.

관찰: `~/.config/opencode/agents/Verifier-Team-Member.md:26-27`은 `ps_report: false`, `ps_ask: false`다. 같은 파일이 `ps_plan`, `ps_start`, `ps_wait`, `ps_control`, `ps_view`도 false로 둔다(`:21-25`).

그런데 실행 `run_inst_f6ee906dbe69492f9ab8_10`은 `verification: passed`로 끝났다. journal의 마지막 `run.state`는 `state: "done"`, `verified: true`, `verification: "passed"`, `acceptance: "accepted"`다(seq 21984).

journal 근거: 596, 597, 600 (v3), 603, 604, 606 (v2), 607, 608, 610 (v1). 각 시도는 같은 순서를 따른다.

```text
attempt.tool   {name: "ps_report"}
attempt.report {report: "done"}
attempt.ended  {how: "reported_done"}
```

거부 기록은 0건이다. 도구는 살아 있었고, 실제로 보고를 받았다.

원인: 이 빌드에서 에이전트 frontmatter의 `tools` 맵은 레거시다. `tools: {x: false}`는 `permission` 규칙으로 변환된다. 요청 시 `merge(agent.permission, session.permission)`을 하고, 마지막 일치 규칙이 이긴다.

`profileRules`는 `deny("*")` 뒤에 `allow("ps_report")`를 추가한다(`core.mjs:201`, `core.mjs:211`). 세션 규칙이 그 뒤에 붙으므로 마지막 일치는 allow다. 그래서 도구가 살아 있었다. `core.mjs:191-192`의 주석이 이 순서 규칙을 명시한다: "the later rule wins".

결론: 보고 도구의 허용은 엔진이 정한다. 에이전트 파일의 `tools` 선언은 그 도구를 켜지도 끄지도 못한다.

클론 요구사항은 세 가지다.

1. `profileRules`의 해당 위치에 `allow("vs_report")`를 추가한다(`core.mjs:211` 자리).
2. 도구를 `vs_report`라는 이름으로 등록한다.
3. 주입 프롬프트 문장의 이름도 `vs_report`로 바꾼다. `PROTOCOL_FOOTER`는 `core.mjs:2260`, `VERIFY_FOOTER`는 `core.mjs:2261`, 실제 주입은 `core.mjs:2294-2295`에서 일어난다.

세 요구사항 중 하나만 빠져도 결과가 갈린다. 1번이 빠지면 도구는 등록되지만 호출이 권한에서 막힌다. 2번이 빠지면 이름이 없어 호출 자체가 불가능하다. 3번이 빠지면 자식이 `ps_report`를 부르고, 그 이름은 복제본에 없다.

확인 방법은 journal이다. 통과한 실행에는 `attempt.tool`의 `name`이 `vs_report`로 남고, 그 뒤에 `attempt.report`와 `attempt.ended`가 따라온다. 이 세 줄이 없으면 보고는 일어나지 않았다.

부수 결과: 같은 이유로 `profileRules`의 `allow("edit")`, `allow("write")`(`core.mjs:202`)가 검증자 에이전트의 `permission.edit` 제한을 덮는다. `Verifier-Team-Member.md:10-11`은 `edit: true`, `write: true`지만, 제한을 걸고 싶다면 그 선언이 아니라 `profileRules`나 guard에서 강제해야 한다.

## 11. 결정 이력

| 날짜 | 결정 | 근거 |
|---|---|---|
| 2026-11-18 | 4개 게이트 후보 도출 (보고 게이트, 취소 동의, 재시도 해시, compaction) | 2026-11-17 사고의 실패 지점 4곳과 대응 |
| 2026-11-18 | A/B/C 선택지 제시 (A 지시문, B 기존 엔진 수정, C 강제까지) | C만 상태 원본과 강제를 함께 바꾼다 |
| 2026-11-18 | 사용자 제약: "PS에 영향 0" | B안 배제 |
| 2026-11-18 | D안(동반 도구) 제안 | 강제력이 도구 호출에 의존하는 한계 |
| 2026-11-18 | 사용자: C안 선택 + 복제 가능 여부 질문 | A/B/D 배제 |
| 2026-11-18 | 복제 검토 → 가능 결론 (필수 변경 5개) | `core.mjs:211`, `parallel-sisyphus.js:55`, `lease.mjs:9-11` |
| 2026-11-18 | 사용자: 복제 설계 수락 | 이 문서 |
| 2026-11-18 | 검증자 보고 도구 모순 조사 완료 → 원인 확인 | §10, journal 596-610 |

## 12. 참고

엔진 모듈 (원본, 복제 대상 17파일):

- `.opencode/plugins/parallel-sisyphus/core.mjs`
- `.opencode/plugins/parallel-sisyphus/tools.mjs`
- `.opencode/plugins/parallel-sisyphus/plugin-hooks.mjs`
- `.opencode/plugins/parallel-sisyphus/journal.mjs`
- `.opencode/plugins/parallel-sisyphus/lease.mjs`
- `.opencode/plugins/parallel-sisyphus/render.mjs`
- `.opencode/plugins/parallel-sisyphus/runtime-inserver.mjs`
- `.opencode/plugins/parallel-sisyphus/event-map.mjs`
- `.opencode/plugins/parallel-sisyphus/escalation.mjs`
- `.opencode/plugins/parallel-sisyphus/inherit.mjs`
- `.opencode/plugins/parallel-sisyphus/scope.mjs`
- `.opencode/plugins/parallel-sisyphus/cmdnorm.mjs`
- `.opencode/plugins/parallel-sisyphus/messageid.mjs`
- `.opencode/plugins/parallel-sisyphus/fsport.mjs`
- `.opencode/plugins/parallel-sisyphus/fork-prover.mjs`
- `.opencode/plugins/parallel-sisyphus/guard-store.mjs`
- `.opencode/plugins/parallel-sisyphus/verify-store.mjs`

플러그인 진입점과 에이전트:

- `.opencode/plugins/parallel-sisyphus.js`
- `.opencode/agents/Verifier-Sisyphus.md`
- `.opencode/agents/Parallel-Sisyphus.md`
- `.opencode/agents/Parallel-Worker.md`
- `~/.config/opencode/agents/Verifier-Team-Member.md`

스크립트와 journal:

- `scripts/sync-global-config.ps1`
- `<OpenCode data>/parallel-sisyphus/<directory hash>/<run-id>.jsonl`
- `<OpenCode data>/parallel-sisyphus/715d2728b7dd/run_inst_f6ee906dbe69492f9ab8_10.jsonl`

관련 문서:

- `docs/2026-11-18-verifier-loop-controller-work-log.md`
- `docs/2026-11-18-verifier-sisyphus-design.md`
- `docs/12-verifier-sisyphus.md`
- `AGENTS.md` §22
