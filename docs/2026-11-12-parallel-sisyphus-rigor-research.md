# Parallel-Sisyphus 강제력·정확성 연구 보고서

- 작성일: 2026-11-12
- 범위: 이 저장소의 Parallel-Sisyphus v2 소스·테스트·문서·스킬만 사용. 외부 웹 조사 없음.
- 방법: 5개 관점(arch, plan, vfy, failure, design)의 조사 보고를 통합하고, 인용이 실제 파일에 존재하는지 `read`/`grep`으로 대조했다. 테스트는 실행하지 않았다.
- 표기: **사실**은 이번 Task에서 읽은 원문 `file:line`. **추론**은 코드 경로에서 도출한 해석. **미확인**은 원문을 읽지 못했거나 실행하지 않은 것.

---

## 1. 결론 요약

1. Parallel-Sisyphus의 강제력은 프롬프트가 아니라 **`tool.execute.before`에서 던지는 예외**에서 나온다. 자식 세션의 도구 호출은 `core.guard` 판정을 받고, 거부되면 `throw`된다(`.opencode/plugins/parallel-sisyphus/plugin-hooks.mjs:183`, `.opencode/plugins/parallel-sisyphus/core.mjs:4229-4309`). **추론**: 따라서 "에이전트를 하나 더 만든다"거나 "스킬을 모든 레벨에 붙인다"는 방식은 자식·손자 강제력이 0이다. 전역 fable 가드도 서브에이전트 세션은 통과시킨다(`.opencode/plugins/fable-method-guard.js:146`).
2. 정확성의 핵심은 **증거 기반 검증**이다. verify 판정은 verifier의 `kind`와 플러그인이 기록한 bash 완료 증거만 쓰고, 작업자의 산문은 파싱하지 않는다(`.opencode/plugins/parallel-sisyphus/core.mjs:4140-4142`). 이 원칙은 강하다.
3. 그러나 구조적 누수가 세 곳 있다.
   - **write 프로필의 bash가 사실상 무제한**이다(`core.mjs:198`). `write_scope`는 `write`/`edit` 도구에만 적용된다(`core.mjs:4270-4276`). 보호 디렉터리와 `forbid_commands`만 bash에 걸린다(`core.mjs:209-214`).
   - **`done_when`은 비어 있지 않은 문자열인지만 검사**한다(`core.mjs:1039`). 완료 시점에도 기계 대조하지 않는다(`core.mjs:2485-2525`).
   - **verify 명령이 0개면 `done` 한 번으로 `passed`**가 될 수 있다(`core.mjs:4142`; 의도된 계약 테스트 `.opencode/plugins/parallel-sisyphus/test/core.fix1.test.mjs:152`).
4. 가장 값싼 개선은 "새 아키텍처"가 아니라 **코어의 결정적 게이트 보강**이다. 추천은 C(플러그인 strict) + E(하이브리드)이며, A/B는 안내·래퍼로만 쓴다. 근거: 현재도 검증 없는 run은 `done_unverified`로 끝난다(`core.mjs:4179-4188`). **추론**: strict의 델타는 "enum 1곳 + 계획 요구 + 상태 매핑 + 두 번째 done 관용 제거"로 작다.
5. 입력 보고 중 `ps.js:273-292` 인용은 **실제 파일이 아니다**. 이 저장소에 `ps.js`는 없고(glob 0건), 같은 줄의 실제 진입점은 `.opencode/plugins/parallel-sisyphus.js:273-293`이다. 이 보고서는 실제 경로로 정정해 인용한다.

---

## 2. 현재 Parallel-Sisyphus의 강점

### 2.1 단일 supervisor와 lease

- 플러그인은 **의도적으로 export 하나만** 낸다. OpenCode가 모든 export를 플러그인으로 호출하므로, 두 사본이 한 프로세스에 로드돼도 supervisor가 둘이 되지 않게 하기 위해서다(`.opencode/plugins/parallel-sisyphus.js:8`, `:264-272`).
- 같은 workspace의 중복 초기화는 `Symbol.for("parallel-sisyphus.singleton.v1")` 전역 registry로 막는다. registry에는 resolve된 hooks가 아니라 **Promise**를 저장해 동시 로드 경쟁도 한 번의 init으로 합친다(`parallel-sisyphus.js:115-116`, `:273-293`).
- 다중 TUI는 instance token lease로 분리한다. persisted token을 claim하지 못하면 새 token을 받아 run/attempt namespace와 journal을 분리한다(`parallel-sisyphus.js:69-98`).
- lease 파일은 temp write + fsync + rename이며, Windows의 일시적 `EPERM`/`EBUSY`/`EACCES`는 짧게 재시도한다(`.opencode/plugins/parallel-sisyphus/lease.mjs:97-119`).
- lease를 잃으면 **도구 실행 자체를 throw로 막고**(`parallel-sisyphus.js:100-113`), heartbeat 실패 시 tick과 hook을 멈춘다(`parallel-sisyphus.js:214-225`). "죽은 supervisor가 계속 작업을 지휘"하는 사고를 구조적으로 막는다.

### 2.2 journal 기반 상태 복원

- 상태 변경은 run별 append-only journal에 기록되고, `sync:true` 이벤트는 flush+fsync 후 반환한다(`.opencode/plugins/parallel-sisyphus/journal.mjs:103-118`).
- 재시작 시 `loadAll()`이 journal을 읽고(`journal.mjs:130-162`), `applyEvent`가 run/task/attempt 상태를 재구성한다(`core.mjs:498-508`).
- 즉 "LLM이 쓴 status 파일"이 아니라 **서버 사실 + journal**이 상태의 근거다. 이는 정확성의 가장 큰 자산이다.

### 2.3 계획 검증

- 최소 2 Task, `max_concurrent >= 2`, `after` 없는 독립 Task 2개 이상을 강제한다(`core.mjs:1027-1029`).
- task 수 상한, 중복 id, 예약 id(`verify`), `after` 대상 존재, cycle, write scope 중첩을 검사한다(`core.mjs:1030-1071`).
- write scope는 `..`, `~`, 프로젝트 밖 절대경로를 계획 시점에 거부한다(`core.mjs:1041-1046`).
- 같은 시점에 실행될 수 있는 write Task끼리 scope가 겹치면 거부한다(`core.mjs:1089-1111`). `after`로 순서가 있으면 허용한다(`core.mjs:1105`).

### 2.4 guard의 default deny와 fail-closed

- 권한 규칙은 `deny("*")`에서 시작해 허용을 더하고, `forbid_commands`를 마지막에 둬 모든 allow를 이긴다(`core.mjs:188-217`).
- 판정은 "마지막으로 매칭된 규칙"이고, 아무 규칙도 매칭하지 않으면 deny다(`core.mjs:230-259`).
- run/task 매핑이 불완전하거나 profile이 없으면 **read-only로 낙하하지 않고** `capability_unknown`으로 거부한다(`core.mjs:4260-4268`). 이는 "조용히 약한 권한으로 실행"을 막는 좋은 fail-closed다.
- journal 폴더, OpenCode data 폴더, DB는 bash로 읽을 수 없다(`core.mjs:209-210`, `core.mjs:4217-4222`).

### 2.5 증거 기반 verify

- verify 명령의 "실행됨" 판정은 플러그인이 기록한 완료 bash 호출(`attempt.tool_done`)만 본다. 정확 문자열 일치 + 정상 시작 + exit 0만 인정한다(`core.mjs:4075-4106`).
- 판정은 `kind`(done/failed)와 명령 증거의 결합이다. 산문은 파싱하지 않는다(`core.mjs:4140-4142`).
- 실행 안 된 명령, 시작 실패, 비정상 exit, abort를 구분해 사유를 남긴다(`core.mjs:4065-4073`, `:4108-4118`).
- verifier 프롬프트에는 산출물 경로를 직접 넣고, 작업자 산문을 증거로 쓰지 말라고 지시한다(`core.mjs:4051-4056`).
- 실패한 run은 `verified: true`로 emit되지 않는다(`core.mjs:4165-4168`).

### 2.6 artifact 신선도

- write Task의 `done`은 artifact가 **이번 Attempt 시작 이후** 수정됐는지 확인한다(`core.mjs:2491-2505`).
- 신선도는 mtime/ctime/birthtime 중 최신값으로 계산한다. Move/Copy가 mtime을 보존하는 경우를 보완하려는 설계다(`.opencode/plugins/parallel-sisyphus/fsport.mjs:1-29`).

### 2.7 감사와 receipt

- run 종료 시 audit이 task 실패, working tree 변경, artifact 존재를 모은다(`core.mjs:4014-4044`).
- receipts 모드에서는 이 run의 write 도구가 실제로 건드린 경로만 "자기 위반"으로 본다. 다른 프로세스의 변경은 `foreign_change`로 기록하고 실패로 만들지 않는다(`core.mjs:4028-4036`).
- foreign 변경은 `run_done` extra에 `foreign_changes`로 실린다(`core.mjs:4163`).

---

## 3. 정확성이 새는 지점

### 3.1 write 프로필의 bash가 write_scope를 우회한다 (핵심)

**사실**: `profileRules`는 write 프로필에 `edit`, `write`, `bash`를 모두 allow한다(`core.mjs:198`). 반면 guard의 write_scope 검사는 `WRITE_TOOLS`에만 적용된다(`core.mjs:4270-4276`). bash 분기는 allow-list와 `forbid_commands`만 본다(`core.mjs:4278-4299`).

**추론**: write 자식은 bash 한 줄로 `write_scope` 밖의 파일을 쓸 수 있다. 보호 디렉터리(`.omo`, `.opencode`, `.git` 등)와 journal/data 폴더, `forbid_commands`는 여전히 막히지만(`core.mjs:209-214`), "이 Task는 `src/api/**`만 쓴다"는 계약은 bash 앞에서 성립하지 않는다.

**추론**: receipts 모드에서 이 bash 쓰기는 `attempt.write`에 기록되지 않는다. `attempt.write`는 write 도구 경로에서만 emit된다(`core.mjs:4275`). audit의 `intended` 집합은 `attempt.writes`에서 만들어진다(`core.mjs:4031-4033`). 따라서 bash로 쓴 파일은 "외부 프로세스 변경"으로 분류되어 **실패가 아니라 foreign으로 통과**할 수 있다(`core.mjs:4028-4036`).

**사실**: 감사 입력은 `git status --porcelain -z -uall`뿐이다(`.opencode/plugins/parallel-sisyphus/runtime-inserver.mjs:304-313`). 내용 해시나 쓰기 주체는 보지 않는다.

### 3.2 done_when은 사실상 장식이다

**사실**: 계획 검증은 `isNonEmptyString(t.done_when)`만 본다(`core.mjs:1039`). 스키마도 `z.string()`이다(`.opencode/plugins/parallel-sisyphus/tools.mjs:306`). 테스트는 공백 문자열만 거부한다(`.opencode/plugins/parallel-sisyphus/test/core.plan.test.mjs:55`). e2e driver는 `done_when: "OK"`를 쓴다(`.opencode/plugins/parallel-sisyphus/e2e/drivers/common.mjs:588`).

**사실**: 일반 Task의 `done` 처리에서 확인하는 것은 artifact 존재/신선도와 milestone 누락 note다(`core.mjs:2485-2525`). `done_when` 문장과 실제 상태를 대조하는 코드는 없다.

**추론**: "보고서 파일이 존재하고 5개 관점을 포함한다" 같은 기준을 써도, 코어는 파일 존재만 본다. 내용 기준은 verifier의 `kind` 신뢰로 남는다.

### 3.3 verify 0-command는 자기충족이다

**사실**: verify Task가 plan 안에 있으면 `verifyEvidence`의 `wanted`가 빈 배열이 될 수 있다(`core.mjs:4081-4106`). 이때 `missing`도 비고, 모든 verifier가 `done`이면 verdict는 `passed`다(`core.mjs:4142`).

**사실**: 이 동작은 테스트에 "의도된 계약"으로 고정돼 있다. "in-plan verify task without verify.commands passes by its done report"(`test/core.fix1.test.mjs:152`).

**사실**: plan의 `verify` 자체가 optional이다(`tools.mjs:333-337`, `core.mjs:950`). plan.verify가 없으면 주입 verifier도 생기지 않고(`core.mjs:4133`), verdict는 null로 남아 `done_unverified`가 된다(`core.mjs:4161-4162`, `:4186-4188`). 즉 "검증 없음"은 표시되지만, "verify Task는 있는데 명령이 0개"는 `passed`가 될 수 있다.

### 3.4 verify의 one-strike 관용

**사실**: verifier가 선언 명령을 실행하기 전에 `done`을 보내면 첫 번째는 `verify_commands_missing`으로 거부된다(`core.mjs:2506-2521`). 이 거부는 `attempt.verify_refused`로 기록되어 `att.verifyRefused = true`가 된다(`core.mjs:573-574`).

**사실**: 두 번째 `done`에서는 `!att.verifyRefused` 조건이 false가 되어 명령 검사 블록을 건너뛴다(`core.mjs:2508`).

**추론**: 첫 거부 후 verifier가 명령을 실행하지 않고 다시 `done`을 보내도 두 번째는 수락된다. 이후 verdict는 evidence의 `missing` 때문에 `unverified`가 되지만(`core.mjs:4142`), 이는 "verifier가 스스로 만든 unverified"이며, 명령 검사를 두 번 할 기회를 주는 관용이 상태를 느슨하게 만든다.

### 3.5 milestone 누락은 note뿐

**사실**: `done` 시 선언된 milestone 중 `milestonesDone`에 없는 것을 계산해 note에 붙인다(`core.mjs:2523-2525`). 거부하거나 실패로 만들지 않는다. audit도 milestone을 검사하지 않는다(`core.mjs:4014-4044`).

### 3.6 시작 시 dirty 파일은 audit 면제

**사실**: run 시작 시 `baseline: await loadChangedFiles()`로 이미 dirty인 파일 목록을 저장한다(`core.mjs:2066`). audit은 `known`에 든 파일을 outside 후보에서 제외한다(`core.mjs:4025-4027`).

**추론**: run 시작 전에 존재하던 파일은 **내용이 바뀌어도** 경로가 baseline에 있으면 audit에서 빠진다. per-file 해시가 없기 때문이다.

### 3.7 bookkeeping 경로 면제는 플러그인·테스트 개조를 숨긴다

**사실**: `.omo/`, `.opencode/`, `.mnm/`, `.git/`, `node_modules/`, `runs/claude-code/`는 tool bookkeeping으로 간주되어 변경 목록에서 필터된다(`core.mjs:1007-1010`, `core.mjs:2028-2032`). 테스트도 이 면제를 계약으로 고정한다(`test/core.integrate.test.mjs:397-412`).

**추론**: bash가 `.opencode/plugins/...`를 고쳐도 audit의 "working tree 변경"에는 나타나지 않는다. write 프로필 bash 무제한(3.1)과 결합하면 "플러그인·테스트를 고쳐 감사를 약화"하는 경로가 열린다.

### 3.8 exit를 모르면 `ran`으로 센다

**사실**: `classifyCommand`는 exit가 숫자가 아니고 실패 marker도 없으면 `{status:"ran"}`을 돌려준다(`core.mjs:468-484`, 특히 `:483`). 플러그인은 `output.metadata.exit`가 숫자일 때만 exit를 넘긴다(`plugin-hooks.mjs:193-207`, 특히 `:200`).

**추론**: 어떤 OpenCode 버전/도구 경로에서 exit가 제공되지 않으면, 실제 실패한 명령도 `ran`으로 기록될 수 있다. verify 증거의 단일 축이 "exit 0"이므로 이 fallback은 정확도 손실이다.

### 3.9 미확인 세션은 fail-open

**사실**: 세션 lookup이 예외를 던지면 `ensure()`는 로그만 남기고 `false`를 반환한다. 주석도 "fail open: unmarked sessions are not restricted"라고 명시한다(`plugin-hooks.mjs:123-125`). 이후 guard는 제한 세션이 아니면 그대로 통과시킨다(`plugin-hooks.mjs:172-183`).

**추론**: 서버 lookup 장애 시 PS 자식이 제한 없이 실행될 수 있다. 반대로 run/task는 알지만 profile이 없는 경우는 fail-closed다(`core.mjs:4260-4268`). 두 실패 모드의 방향이 다르다.

### 3.10 unknown event는 조용히 버려진다

**사실**: `applyEvent` 주석은 "Unknown or inconsistent events are skipped"라고 말한다(`core.mjs:498`). 알 수 없는 이벤트를 세는 카운터는 이번에 읽은 범위에서 확인하지 못했다.

**추론**: journal 손상이나 버전 불일치로 이벤트가 누락돼도 상태가 조용히 달라질 수 있다. 최소한 "unknown event N개"를 report에 노출할 필요가 있다.

---

## 4. 5개 관점의 발견

### 4.1 arch — 구조와 경계

- 강점: 단일 export/singleton(`parallel-sisyphus.js:8`, `:273-293`), lease(`lease.mjs:97-119`), journal 복원(`journal.mjs:130-162`, `core.mjs:498-508`), plan 검증(`core.mjs:1027-1071`), guard default deny(`core.mjs:192-259`, `:4229-4309`), audit→verify→run_done(`core.mjs:4122-4191`).
- 누수: write bash 무제한(`core.mjs:198` vs `:4270-4276`), done_when 문자열 검사(`core.mjs:1039`), baseline 경로 면제(`core.mjs:2066`, `:4025-4027`), verify one-strike(`core.mjs:2508-2521`), milestone note(`core.mjs:2523-2525`), 세션 lookup fail-open(`plugin-hooks.mjs:123-125`).
- 정정: 입력의 `ps.js`는 존재하지 않는다. 실제 경로는 `parallel-sisyphus.js`다.

### 4.2 plan — 계획 스키마와 검증

- 강점: strict schema(`tools.mjs:300-338`), min2/독립2/동시2(`core.mjs:1027-1029`), cycle/overlap(`core.mjs:1070-1071`, `:1089-1111`), scope 경로 검증(`core.mjs:1041-1046`).
- 한계 1: `done_when` 기계검사 불가(`core.mjs:1039`, `tools.mjs:306`, `test/core.plan.test.mjs:55`).
- 한계 2: `plan.verify` 선택(`tools.mjs:333-337`). 명령 0개면 `passed` 가능(`core.mjs:4142`, `test/core.fix1.test.mjs:152`).
- 한계 3: 추적성·가정·위험·롤백 필드가 없다. 자유문 `rules`만 있다(`tools.mjs:321`). normalize 화이트리스트도 고정되어 있다(`core.mjs:994-997`).
- 개선: `done_when`을 `{type,spec}`로 구조화하고 plan-time에 검증하며 `done`에서 대조. `requirements[]`/`covers[]`로 커버리지 강제. `risks[]`/`rollback` 필수화.

### 4.3 vfy — 검증과 리뷰

- 강점: 플러그인 기록 bash 완료, 정확 문자열·exit 0(`core.mjs:4075-4106`), 작업자 산문 미전달(`core.mjs:4051-4056`), 미실행을 passed로 쓰지 않음(`core.mjs:4108-4118`, `:4140-4142`).
- 약점 1: verify commands가 선택이고 0개면 done 한 번에 passed(`core.mjs:4081-4106`, `:4142`; `test/core.fix1.test.mjs:152`). 명령 강도 심사는 경고만 한다(`core.mjs:264-289`).
- 약점 2: 테스트 변경은 경로 scope로만 감사한다(`core.mjs:4006-4035`). receipts의 foreign은 비실패이며 report에도 별도 섹션이 없다(`core.mjs:4028-4036`, `:4163`; `render.mjs:753-773`).
- 약점 3: 리뷰 증거 차원이 없다. 명령 분류와 `kind`뿐이다(`core.mjs:4100-4105`, `:4142`). exit 미상이면 `ran`이다(`core.mjs:483`, `plugin-hooks.mjs:200`).
- 개선: 명령 0개 verify 거부 또는 강제 unverified, protected path 감사, foreign을 report에 노출, reads/inspected 증거 추가, exit 미상은 `unknown`으로 분류.

### 4.4 failure — 레드팀 시나리오

아래 S1-S8은 입력 failure 보고의 시나리오를 코드 경로로 재확인한 것이다. 공격을 실제로 실행하지 않았으므로 **추론**이다.

- S1 write bash로 scope 밖 기록(`core.mjs:198`, `:4270-4276`; 감사는 git status뿐 `runtime-inserver.mjs:304-313`).
- S2 bookkeeping 경로 면제로 플러그인·테스트 개조가 위반 0(`core.mjs:1007-1010`, `:2028-2032`; 테스트 `test/core.integrate.test.mjs:397-412`).
- S3 receipts에서 bash 쓰기는 `attempt.write`에 없어 foreign으로 통과(`core.mjs:4031-4036`).
- S4 baseline 경로는 내용 무시 면제(`core.mjs:2066`, `:4025-4027`).
- S5 verify commands 0이면 kind=done만으로 passed(`core.mjs:4082-4091`, `:4142`).
- S6 milestone 누락은 note만(`core.mjs:2523-2525`).
- S7 하위 Run failed가 상위 수용에 반영되지 않는다. 상위 `done`은 live subrun만 거부하고(`core.mjs:2486-2489`), audit은 상위 run의 task 상태만 본다(`core.mjs:4017-4019`). **미확인**: 손자 run의 failed가 상위 task 상태로 승격되는지 끝까지 추적하지 못했다.
- S8 artifact 신선도는 시간 기반이라 Copy/타임스탬프 조작에 취약(`fsport.mjs:1-29`, `core.mjs:2491-2505`).
- 구조 원인: 감사 입력이 작업 트리뿐이고, 차단은 실패가 아니며, `done_when`이 미검사다.

### 4.5 design — 강제 레벨과 옵션

- 강제력은 hook throw에서 나온다(`plugin-hooks.mjs:183`, `core.mjs:4229-4309`, `:4260-4268`).
- fable 전역 가드는 서브에이전트를 통과시킨다(`fable-method-guard.js:146`). **추론**: 따라서 A(새 primary agent)와 B(전 레벨 skill)는 자식·손자 강제 불가.
- strict 모드는 현재 미구현이다. `verification` enum은 `legacy|receipts`뿐이다(`core.mjs:950`, `tools.mjs:324`).
- D는 기존 verifier를 재사용할 수 있다. verifier는 PS verify Task 계약을 이미 문서화하고 있다(`.opencode/agents/verifier.md:250-259`).
- 추천은 E(하이브리드), 코어는 C(plugin strict).

---

## 5. 설계 옵션(A-E) 비교

강제력·판정 열은 코드 경로에서 도출한 **추론**이다. 근거 인용은 한계 열에 둔다.

| 옵션 | 내용 | 강제력 | 장점 | 한계 | 판정 |
|---|---|---|---|---|---|
| A | 새 primary agent 추가 | 낮음 | 역할 분리 명확 | 자식·손자 강제 0. fable 가드가 subagent 통과(`fable-method-guard.js:146`), PS 강제는 hook throw(`plugin-hooks.mjs:183`) | 보조 |
| B | 전 레벨 skill 주입 | 낮음 | 문서·안내 일관성 | skill은 프롬프트다. `tool.execute.before` 차단을 대체하지 못한다(`core.mjs:4229-4309`) | 보조 |
| C | plugin strict 모드 | 높음 | 결정적, 자식·손자 동일 | 현재 미구현(`core.mjs:950`). 계획 요구·상태 매핑 추가 필요 | **코어 채택** |
| D | 기존 verifier 재사용 | 중간 | 구현량 적음, 계약 이미 존재(`verifier.md:250-259`) | verifier도 0-command면 자기충족 가능(`core.mjs:4142`) | C와 결합 |
| E | 하이브리드(C+D+가드 보강) | 높음 | 점진 적용, 회귀 위험 낮음 | 설계·테스트 비용 | **추천** |

**추천 조합**: E. 코어는 C(strict)로 두고, D(기존 verifier)를 재사용하며, A/B는 문서·래퍼로만 둔다.

---

## 6. 추천 아키텍처와 단계별 로드맵

### 6.1 목표 상태

- **계획 시점**: `done_when`이 구조화되고, `verify.commands`가 최소 1개 또는 명시적 `unverified` 허용으로 강제된다. `write` Task는 `write_scope`와 함께 bash 쓰기 금지(또는 대상 결속)가 선언된다.
- **실행 시점**: guard가 write 프로필의 bash 쓰기 대상을 `write_scope`에 결속한다. 보호 경로(`.opencode`, `.omo`, `.git`, `.mnm`, 테스트)는 별도 `protected_paths` 감사로 검사한다.
- **완료 시점**: `done`이 `done_when` 타입별 검사(파일 해시/명령 exit/정규식)를 통과해야 한다. milestone 누락은 실패다. verify는 선언 명령 전부 실행 + exit 0이 아니면 `unverified`다.
- **감사 시점**: baseline은 경로가 아니라 per-file hash로 저장한다. foreign은 report에 별도 노출한다. unknown journal event는 카운터로 표면화한다.

### 6.2 로드맵

**0단계 — 즉시(저위험, 1일)**
1. verify one-strike 관용 제거: `verifyRefused` 후에도 두 번째 `done`에서 명령 검사를 다시 한다(`core.mjs:2506-2521`, `:573-574`).
2. verify commands 0개는 `passed`가 아니라 `unverified`로 매핑한다(`core.mjs:4142`). 기존 계약 테스트(`test/core.fix1.test.mjs:152`)를 새 계약으로 바꾼다.
3. foreign_change를 report에 노출한다(`core.mjs:4036`, `:4163`; `render.mjs:753-773`).
4. unknown journal event 카운터 추가(`core.mjs:498`).
5. exit 미상은 `ran`이 아니라 `unknown`으로 분류하고 verdict에서 unverified로 처리(`core.mjs:483`, `:4142`).

**1단계 — write 경계(2-3일)**
6. write 프로필의 bash를 "읽기 전용 + 선언된 쓰기 명령"으로 좁히거나, bash 실행 후 쓰기 대상을 파싱해 `attempt.write`로 기록한다(`core.mjs:198`, `:4270-4276`, `:4278-4299`, `:4275`).
7. `protected_paths` 감사 추가: bookkeeping 면제(`core.mjs:1007-1010`, `:2028-2032`)와 별개로 플러그인·테스트 디렉터리 변경을 실패로 만든다. 추론: bash 쓰기 파싱이 선행돼야 한다.

**2단계 — done_when 구조화(3-5일)**
8. `done_when`을 `{type:"file"|"command"|"regex", spec}`로 확장하고 plan-time에 검증한다(`core.mjs:1039`, `tools.mjs:306`).
9. `done`에서 타입별 대조한다. 파일은 해시, 명령은 exit 0, regex는 report 텍스트가 아니라 산출물에 적용한다(`core.mjs:2485-2525`).

**3단계 — baseline·receipt 정확도(3-5일)**
10. 시작 baseline을 per-file hash로 저장한다(`core.mjs:2066`, `:4025-4027`).
11. receipts의 `intended`를 `attempt.writes` + bash 쓰기 기록으로 확장한다(`core.mjs:4031-4033`).

**4단계 — strict 모드와 후손 상태(1주)**
12. `verification: "strict"` 추가(`core.mjs:950`, `tools.mjs:324`). `plan.verify` 또는 verify-profile task를 필수로 한다.
13. milestone 전부 완료를 `done` 조건으로 승격한다(`core.mjs:2523-2525`).
14. 하위 run의 failed를 상위 task 상태로 롤업한다(`core.mjs:2486-2489`, `:4017-4019`). **미확인**: 현재 승격 경로를 끝까지 확인하지 못했으므로 구현 전 추적 필요.

---

## 7. 최상위·부모·자식 레벨별 책임

| 레벨 | 강제 수단 | 책임 | 하면 안 되는 것 |
|---|---|---|---|
| 최상위(사용자/전역 설정) | config, plugin 등록 | threat model 승인, strict on/off 결정, report에서 foreign·unverified 확인 | 프롬프트만으로 자식 강제를 기대하기 |
| 부모(Parallel-Sisyphus primary) | `ps_plan`/`ps_start`/`ps_wait`/`ps_view` | `done_when` 구체화, `verify.commands` 선언, milestone 정의, foreign·unverified를 수용하지 않기 | "OK" 같은 문자열 done_when 허용(`e2e/drivers/common.mjs:588`) |
| 자식(Parallel-Worker) | guard가 실제 차단(`core.mjs:4229-4309`) | 선언 명령을 문자 그대로 실행, 증거와 함께 report, scope 준수 | bash로 scope 밖 쓰기, 명령 없이 verify done |
| 플러그인/코어 | `tool.execute.before` throw(`plugin-hooks.mjs:183`), audit(`core.mjs:4014-4044`) | 결정적 게이트, fail-closed(`core.mjs:4260-4268`), journal 증거 | LLM 산문을 상태 근거로 쓰기(`core.mjs:4140-4142`) |

핵심: **책임은 레벨별로 나누되, 강제는 코어에 둔다.** A/B 옵션이 강제력이 없는 이유가 여기에 있다.

---

## 8. 검증·리뷰 체크리스트

### 8.1 계획 리뷰

- [ ] Task 2개 이상, 독립 Task 2개 이상, `max_concurrent >= 2`인가(`core.mjs:1027-1029`).
- [ ] 모든 `done_when`이 관찰 가능한가. "OK", "완료" 같은 문자열이 없는가(`core.mjs:1039`, `e2e/drivers/common.mjs:588`).
- [ ] write Task마다 `write_scope`가 있고, bash로 scope를 넘을 계획이 없는가(`core.mjs:1040`, `:198`, `:4270-4276`).
- [ ] `verify.commands`가 최소 1개이고, 실행 가능한 문자열인가(`core.mjs:4142`, `:264-304`).
- [ ] milestone이 실제 `ps_report(kind=progress)`와 대응하는가(`core.mjs:2465-2466`, `:2523-2525`).
- [ ] `after`로 순서를 만들 때 scope 중첩이 정당한가(`core.mjs:1089-1111`).

### 8.2 실행 리뷰

- [ ] write 자식의 bash 쓰기 대상이 scope 안인가(3.1 누수 확인).
- [ ] `.opencode`, `.omo`, `.git`, `.mnm`, 테스트를 건드리지 않았는가(`core.mjs:1007-1010`).
- [ ] verify Task가 선언 명령을 문자 그대로 실행했는가(`core.mjs:4075-4106`).
- [ ] exit 미상 명령이 `ran`으로 둔갑하지 않았는가(`core.mjs:483`).
- [ ] milestone이 전부 보고됐는가(`core.mjs:2523-2525`).

### 8.3 종료 리뷰

- [ ] `verification`이 `passed`인가, `unverified`인가(`core.mjs:4161-4188`).
- [ ] `foreign_changes`가 있는가. 있다면 누가 썼는지 설명 가능한가(`core.mjs:4036`, `:4163`).
- [ ] baseline에 있던 파일이 내용만 바뀌지 않았는가(`core.mjs:2066`, `:4025-4027`).
- [ ] artifact가 이번 Attempt에서 만들어졌는가(`core.mjs:2491-2505`).
- [ ] 하위 run의 failed가 상위에 반영됐는가(4.4 S7, 미확인 항목).

---

## 9. 미확인 항목과 열린 질문

1. **테스트 미실행**. `docs/2026-11-12-parallel-sisyphus-receipts-verification.md:28-36`은 `tests 1583 / pass 1524 / fail 0`을 주장하지만, 이번 Task에서 `node --test`를 실행하지 않았다. 문서 주장으로만 인용한다.
2. **OpenCode의 exit 제공 여부**. `plugin-hooks.mjs:200`은 `output.metadata.exit`가 숫자일 때만 exit를 넘긴다. 실제 모든 bash 결과에 exit가 오는지 **미확인**. 오지 않으면 `core.mjs:483`의 `ran` fallback이 상시 작동한다.
3. **bash 쓰기 대상 파싱 가능성**. `core.mjs:4275`의 `attempt.write`는 write 도구 경로에서만 emit된다. bash 명령 문자열에서 쓰기 대상을 안정적으로 파싱할 수 있는지 **미확인**. 1단계 개선의 선행 조건이다.
4. **하위 run failed의 상위 롤업**. `core.mjs:2486-2489`는 live subrun만 거부하고, `core.mjs:4017-4019`는 상위 task 상태만 본다. 하위 run의 failed가 상위 task로 승격되는 경로를 끝까지 추적하지 못했다. **미확인**.
5. **escalation의 후손 상태**. `escalation.mjs:26-30`은 failed를 승격 가능 cause로 나열하지만, 이것이 상위 run의 `acceptance`에 어떻게 반영되는지는 **미확인**.
6. **unknown journal event 처리**. `core.mjs:498` 주석은 unknown event를 skip한다고만 말한다. 카운터·경보가 있는지 **미확인**.
7. **receipts 모드의 foreign 표시**. `render.mjs:753-773`은 verify evidence를 보여주지만 `foreign_changes` 전용 섹션은 이번에 읽은 범위에서 확인하지 못했다. `run_done` extra에는 있다(`core.mjs:4163`).
8. **입력 인용 정정**. `ps.js`는 저장소에 없다(glob 0건). 실제 진입점은 `.opencode/plugins/parallel-sisyphus.js`다. `core.mjs:4229-4308`은 실제로 `4229-4309`까지 guard 함수다.

---

## 부록 A. 이번 Task에서 확인한 핵심 인용

| 주장 | 인용 |
|---|---|
| 단일 export/singleton | `.opencode/plugins/parallel-sisyphus.js:8`, `:115-116`, `:273-293` |
| lease 획득/상실 차단 | `parallel-sisyphus.js:69-98`, `:100-113`; `lease.mjs:97-119` |
| journal append/load | `journal.mjs:103-118`, `:130-162`; `core.mjs:498-508` |
| plan min2/독립2/동시2 | `core.mjs:1027-1029` |
| done_when 문자열 검사 | `core.mjs:1039`; `test/core.plan.test.mjs:55` |
| write scope 계획 검증 | `core.mjs:1040-1046`, `:1089-1111` |
| default deny | `core.mjs:188-217`, `:230-259` |
| write 프로필 bash 허용 | `core.mjs:198` |
| guard write_scope는 write 도구만 | `core.mjs:4270-4276` |
| guard bash allow-list | `core.mjs:4278-4299` |
| fail-closed capability_unknown | `core.mjs:4260-4268` |
| verify 증거 수집 | `core.mjs:4075-4106` |
| verdict = kind + evidence | `core.mjs:4140-4142` |
| 미실행 사유 노출 | `core.mjs:4108-4118` |
| verify one-strike | `core.mjs:2506-2521`, `:573-574` |
| milestone note | `core.mjs:2523-2525` |
| artifact 신선도 | `core.mjs:2491-2505`; `fsport.mjs:1-29` |
| baseline 경로 면제 | `core.mjs:2066`, `:4025-4027` |
| bookkeeping 면제 | `core.mjs:1007-1010`, `:2028-2032`; `test/core.integrate.test.mjs:397-412` |
| receipts foreign | `core.mjs:4028-4036`, `:4163` |
| exit 미상 = ran | `core.mjs:468-484`; `plugin-hooks.mjs:193-207` |
| 세션 lookup fail-open | `plugin-hooks.mjs:123-125`, `:172-183` |
| hook throw 강제 | `plugin-hooks.mjs:183` |
| fable 가드 subagent 통과 | `.opencode/plugins/fable-method-guard.js:146` |
| strict 미구현 | `core.mjs:950`; `tools.mjs:324` |
| verify 선택 | `tools.mjs:333-337` |
| verifier PS 계약 | `.opencode/agents/verifier.md:250-259` |
| 감사 입력 = git status | `runtime-inserver.mjs:304-313` |
| report verify 표시 | `render.mjs:687-692`, `:753-773` |
