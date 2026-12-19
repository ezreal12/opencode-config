# Parallel-Sisyphus 쓰기 프로필 오판 버그

- 작성일: 2026-11-12
- 대상: Parallel-Sisyphus v2 (`.opencode/plugins/parallel-sisyphus/`)
- 상태: 원인 분석 완료, 수정 미적용
- 관련 문서: [근본 수정 계획](./2026-11-12-parallel-sisyphus-write-profile-fix.md), [문서 생성 계획](./2026-11-12-parallel-sisyphus-document-generation-plan.md)

## 0. 초보자용 3문장

1. 문서를 만들기 위해 자식 세션에 `write`(쓰기) 권한을 주었습니다.
2. 그런데 도구 실행 전 검사(가드)가 자식의 권한이 아니라 **부모 세션의 `read`(읽기) 권한**을 보고 "이 세션은 읽기 전용"이라고 판단했습니다.
3. 그래서 파일이 하나도 만들어지지 않았습니다.

## 1. 한 문장 요약

계획의 Task는 `write` 프로필인데, 가드가 자식 세션을 부모의 `read` Task로 해석해 모든 파일 쓰기를 거부했습니다. 그 결과 문서 25개 생성이 전부 실패했습니다.

## 2. 배경

Parallel-Sisyphus v2는 감독자 세션이 계획을 만들고, 자식 세션들이 Task를 병렬로 실행하는 구조입니다.

| 용어 | 뜻 |
|---|---|
| 세션 | OpenCode의 대화 단위. 고유 ID가 있다. |
| 자식 세션 | 다른 세션이 만든 하위 세션. `parentID`를 가진다. |
| 플러그인 | OpenCode 서버에 로드되는 프로그램. 도구와 훅을 추가한다. |
| 도구 | 모델이 호출하는 함수. `write`, `read`, `bash`, `ps_plan` 등. |
| 가드 | 도구 실행 직전에 허용/거부를 판정하는 검사. |
| 프로필 | Task의 권한 묶음. `read`, `write`, `verify`, `orchestrate`. |
| 코어 | 플러그인이 메모리에 만든 관리자 객체. Run, Task, 세션 매핑을 기억한다. |
| 인스턴스 | 플러그인이 한 번 로드된 단위. 각 인스턴스는 자기 메모리를 가진다. |
| Run / Task | Run은 계획 하나의 실행 단위, Task는 그 안의 작업 하나. |
| Attempt | Task를 한 번 실행한 것. 자식 세션 하나에 대응한다. |

정상 동작은 다음과 같습니다.

1. 감독자 세션이 계획을 만든다.
2. 각 Task에 `read`/`write` 프로필을 정한다.
3. 자식 세션이 Task를 맡는다.
4. 자식이 `write`를 호출하면 가드가 "이 자식은 `write` Task다"를 확인하고 허용한다.

이번에는 3번과 4번 사이에서 권한 확인이 잘못됐습니다.

## 3. 증상

- `spec` Task가 `.archify/SPEC.md`를 쓰려 하자 다음 오류가 발생했습니다.

```
Parallel-Sisyphus guard: the read profile may not modify files
```

- `manifest` Task도 `.archify/MANIFEST.json`을 쓰지 못했습니다.
- `p1`, `p2` 프로브 Task도 같은 오류로 실패했습니다.
- `.archify` 아래에 파일이 하나도 생성되지 않았습니다.

## 4. 발견 과정

1. 전체 문서 Run(`p2_53f835` / `run_inst_8f14abc7c36f463097ac_1`)을 시작했습니다.
2. `spec`과 `manifest`가 거의 동시에 쓰기 거부를 보고했습니다.
3. `ps_view mode=node`로 확인한 Task 프로필은 모두 `쓰기`였습니다.
4. 계획의 `read_only` 플래그를 의심했지만, 계획에는 `read_only`가 없었습니다.
5. `read_only: false`를 명시한 2-Task 프로브(`p3_d0ca76` / `run_inst_8f14abc7c36f463097ac_2`)를 실행했습니다. 두 Task 모두 같은 오류로 실패했습니다.
6. 가드, 프로필 계산, 세션 매핑, 조상 폴백 코드를 추적했습니다.

## 5. 증거

### 5.1 실행 증거

| 증거 | 내용 |
|---|---|
| 오류 문구 | `Parallel-Sisyphus guard: the read profile may not modify files` |
| Task 프로필 | `ps_view mode=node`에서 `spec`, `manifest`, `p1`, `p2` 모두 `쓰기` |
| 프로브 계획 | `constraints.read_only: false`를 명시했는데도 동일 오류 |
| 생성 파일 | `glob .archify/**` 결과 `No files found` |
| Run 보고서 | "위반" 항목 0 |
| 전체 Run | `run_inst_8f14abc7c36f463097ac_1` (failed) |
| 프로브 Run | `run_inst_8f14abc7c36f463097ac_2` (failed) |

### 5.2 코드 증거

| 위치 | 역할 |
|---|---|
| `core.mjs:4148` | `profile !== "write"`이면 쓰기 도구를 거부하는 지점. 이번 오류가 여기서 발생했다. |
| `core.mjs:828` | `read_only`가 true이거나 Task 프로필이 `read`이면 `read`로 판정한다. |
| `core.mjs:4121` | 가드가 사용할 Task 정의를 선택한다. Task를 찾지 못하면 `{ profile: "read" }`로 폴백한다. |
| `core.mjs:529-531` | `attempt.session` 이벤트가 `bySession`에 세션 ID와 Attempt ID를 기록한다. |
| `core.mjs:2224` | 자식 세션 생성 시 `metadata.ps`에 `run`, `task`, `attempt`를 넣는다. |
| `plugin-hooks.mjs:72-88` | `findMark`가 자기 세션의 `metadata.ps`를 먼저 보고, 없으면 부모 세션으로 올라간다. |
| `core.mjs:2767-2771` | `psContext`가 `attemptOfSession`을 먼저 보고, 없으면 `forks`를 본다. |

### 5.3 "위반 없음"의 의미

가드의 `violate`는 `att`(Attempt)가 있으면 `attempt.denied`와 `attempt.violations`를 올립니다. 보고서의 위반이 0이라는 것은 **가드가 자식의 Attempt를 찾지 못했다**는 뜻입니다. 이는 조상 폴백과 일치합니다.

## 6. 원인

정확한 발생 순서는 다음과 같습니다.

1. 계획의 Task 프로필은 `write`다.
2. 자식 세션은 생성 시 자신의 `metadata.ps`를 받는다.
3. 자식을 만든 코어는 `attempt.session` 이벤트로 `bySession`에 자식을 기록한다.
4. 가드를 실행한 코어가 자식을 만든 코어와 다르면, 그 코어의 `bySession`에는 자식이 없다.
5. `psContext`는 `bySession`에 없으면 `forks`를 보고, `findMark`는 자기 세션의 `metadata.ps`가 없으면 부모 세션으로 올라간다.
6. 부모는 이 감독자 세션이고, 이 세션은 상위 Run의 `read` Task다.
7. 가드는 부모의 `read` Task를 사용해 `profile = "read"`로 판정하고, `core.mjs:4148`에서 쓰기를 거부한다.

한 문장으로 정리하면 다음과 같습니다.

> 권한을 자식 세션에 고정해 두지 않고 프로그램 메모리에서 다시 찾기 때문에, 자식을 모르는 코어가 부모의 읽기 권한을 대신 적용한 것이다.

## 7. 왜 코어가 두 개인가

같은 플러그인의 사본이 두 곳에 있습니다.

- 프로젝트: `.opencode/plugins/parallel-sisyphus.js` + `parallel-sisyphus/`
- 전역: `~/.config/opencode/plugins/parallel-sisyphus.js` + `parallel-sisyphus/`

OpenCode는 두 위치의 플러그인을 로드합니다. 각 로드는 별도의 `createSupervisor()` 상태를 만듭니다. `createSupervisor`는 호출마다 새 `createState()`를 만들고, `bySession`은 그 상태의 일부입니다.

따라서 코어 A가 만든 자식의 `attempt.session`은 코어 A에만 있고, 코어 B에는 없습니다. 코어 B의 훅이 같은 `write` 호출을 검사하면 자식을 모르고 부모의 `read` Task로 폴백합니다.

## 8. 확정된 것과 추가 확인이 필요한 것

### 확정

- 계획의 Task 프로필은 `write`다.
- `read_only`는 원인이 아니다.
- 가드가 `read`로 판정했다.
- 가드가 자식의 Attempt를 찾지 못하고 부모의 Task를 사용했다.
- 같은 플러그인의 프로젝트/전역 사본이 둘 다 존재한다.

### 추가 확인 필요

- 자식의 `metadata.ps`가 OpenCode 서버의 세션 정보에 실제로 남아 있는지.
- 가드를 실행한 코어가 정확히 어느 인스턴스인지.

확인 방법: 가드 거부 시 다음 로그를 남긴다.

```
instance=<인스턴스 ID> sid=<세션 ID> via=<self|ancestor> task=<Task ID> profile=<read|write>
```

## 9. 재현 방법

1. read 프로필 부모(또는 read-only 부모) 아래에서 `ps_plan`으로 `write` Task 계획을 만든다.
2. `ps_start`로 실행한다.
3. 자식이 `write`를 호출하면 `the read profile may not modify files` 오류가 발생한다.
4. `ps_view mode=node`의 프로필은 `쓰기`로 보인다.
5. Run 보고서의 위반은 0으로 보인다.

프로브 Run `p3_d0ca76`이 이 재현입니다. `read_only: false`를 명시해도 재현됩니다.

## 10. 영향

- Parallel-Sisyphus로 파일을 생성하는 모든 작업이 실패할 수 있다.
- 실패가 계획 단계가 아니라 첫 쓰기 시점에 발생해 원인 파악이 어렵다.
- 오류 문구가 실제 원인(권한 출처 불명)과 다르게 "read 프로필"이라고 말한다.
- 다중 TUI, 재시작, 플러그인 중복 로드 환경에서 재발할 수 있다.

## 11. 왜 이것이 단순 설정 실수가 아닌가

계획의 `read_only`를 false로 바꿔도 재현됐습니다. 즉 사용자가 계획을 잘못 쓴 문제가 아닙니다. 같은 Task를 두 구성 요소가 서로 다르게 해석하는 **구성 요소 간 불일치**입니다.

- 계획/검증: Task 프로필 `write`
- 가드: 부모의 `read` Task

이 불일치는 계획 단계에서 발견되지 않고 런타임 첫 쓰기에서야 드러납니다. 그래서 문서 생성이 "시작은 됐지만 아무 파일도 없는" 상태로 끝났습니다.
