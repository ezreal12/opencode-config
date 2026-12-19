# Parallel-Sisyphus 검증 강화안(P2~P5) 타당성 검토 — 통합 보고서

- 작성일: 2026-11-12
- 입력: wave 2 보고 5건(P2 / P3·P4 / P5a / P5b / side) 통합
- 근거 범위: 이 저장소의 코드·테스트·설계 문서만. 외부 웹 조사 없음. 테스트는 **실행하지 않았다**(정적 분석 + 파일 대조만).
- 경로 약어: `core` = `.opencode/plugins/parallel-sisyphus/core.mjs`, `tools` = `.opencode/plugins/parallel-sisyphus/tools.mjs`, `render` = `.../render.mjs`, `hooks` = `.../plugin-hooks.mjs`, `fsport` = `.../fsport.mjs`, `rt` = `.../runtime-inserver.mjs`, `entry` = `.opencode/plugins/parallel-sisyphus.js`, `test/*` = `.opencode/plugins/parallel-sisyphus/test/*`
- 표기 규칙
  - **(확인)** 이번 Task에서 `read`/`grep`으로 직접 본 사실. 뒤에 `file:line`.
  - **(추론)** 확인된 사실에서 논리적으로 따라 나온 결론. 코드로 직접 본 것이 아님.
  - **(미확인)** 이번 Task에서 확인하지 못한 것.

---

## 1. 결론 요약

| 항목 | 제안 요지 | 판정 | 재발 불가 성립? | 핵심 근거 |
|---|---|---|---|---|
| **P2** | `done_when`을 기계 검사 가능한 `task.checks`로 승격 | **조건부 가능** | **불성립(선택 필드일 때)** / 성립(필수화 + 관측 가능 체크) | `core:1039`(plan 시점만 검사), `core:2446-2568`(report에 `done_when` 미사용), `core:2490-2505`(실제 강제는 artifacts) |
| **P3** | verify-profile Task를 검증 권위로 인정 + `verify.manual` opt-in | **가능(조건부)** | 성립(수동 검증을 부모/플래너만 켤 때) | `core:4133-4135`, `core:4142`, `core:964-971`, `core:4100-4118` |
| **P4** | verifier가 명령을 안 돌려도 두 번째 `done`이 수용되는 구멍 봉인 | **조건부 가능** | 성립(거부 상한 + 엄격 종결) / 불성립(설계·테스트 무수정) | `core:2508`(`!att.verifyRefused`), `core:2519`, `core:4142`, `core:4180` |
| **P5a** | write 감사 강화 4종(hash baseline / 보호경로 / bash 쓰기 / FP) | **조건부 가능** | **불성립** — "탐지 강화"이지 "재발 불가" 아님 | `core:4021-4036`, `core:2028-2036`, `rt:304-313`, `fsport:16-29` |
| **P5b** | exit 미상=ran 봉인 / 세션 lookup fail-open 축소 | **부분 가능** | 조건부(하위 세션 한정) | `core:476-483`, `core:490-495`, `hooks:61-70`, `hooks:82-98`, `core:2870` |

**요약 3줄**

1. P2/P3/P4는 **계약을 plan 시점에 강제**하면 재발을 닫을 수 있다. 단 P2를 "선택 필드"로 두면 생략한 plan이 그대로 통과해 원래 버그가 그대로 재발한다(**(추론)**, 근거 `core:995-997` + `core:1039`).
2. P5a는 "재발 불가"가 아니라 **오탐·미탐을 줄이는 탐지 개선**이다. 타 프로세스 인과 구분과 프로젝트 밖 변경은 구조적으로 불가능하다(**(추론)**, `rt:304-313`가 git status 1회에 의존).
3. side 보고의 "P5=불가"는 **"사이드 이펙트 0으로는 불가"**로 한정해 읽어야 한다. 개별 하위 항목은 P5a/P5b 보고대로 조건부 가능하다(**(확인)** 두 보고의 근거 라인이 모두 실제로 존재).

---

## 2. 문제별 근본 원인과 수정 지점

### P2 — `done_when`은 계약이 아니라 프롬프트 문장이다

**확인된 사실**

- plan 검증은 `done_when`이 **비어있지 않은 문자열인지만** 본다: `core:1039` (`!isNonEmptyString(t.done_when)` → `done_when_required`).
- `done_when`은 자식 프롬프트에 그대로 주입된다: `core:2201` (`lines.push(\`[done_when] ${def.done_when}\`)`).
- plan 뷰에 표시된다: `render:665` (테이블 셀), `core:873` (snapshot 노드).
- **`report()` 안에는 `done_when` 참조가 없다.** `report()` 본문은 `core:2446-2568`이고, 같은 파일의 `done_when` 등장은 `873, 970-971, 995, 1039, 2201, 4050, 4058`뿐이다(grep 확인). 즉 **done 시점에 아무도 읽지 않는다.**
- 실제 파일 강제는 `artifacts`가 담당한다: `core:2490-2505`(선언·보고 산출물의 존재/신선도), `core:4042`(통합 감사에서 재확인).
- 스키마는 `.strict()`다: `tools:300-315`(315 `}).strict();`). 따라서 **새 필드를 스키마에 추가하지 않으면 그 필드를 담은 plan 호출 자체가 거부된다**(**(추론)**, zod strict 의미).
- 정규화 allowlist가 별도로 있다: `core:988-990`(배열 필드 검사: `after/inputs/artifacts/write_scope/milestones`), `core:995-997`(clean key allowlist). 여기에 `checks`를 넣지 않으면 조용히 버려진다(**(추론)**, `995-997`이 `clean[key] = t[key]`만 수행).

**근본 원인**

`done_when`은 **선언(문장)** 이고 강제(검사)는 `artifacts`·`verify.commands`라는 **다른 필드**에만 있다. 즉 "완료 기준"과 "완료 증거"가 분리되어 있고, 증거 필드가 비어 있으면 아무것도 검사되지 않는다.

**수정 지점**

| # | 위치 | 변경 |
|---|---|---|
| P2-1 | `tools:300-315` | `taskSchema`에 `checks: z.array(z.string()).optional()` 추가(.strict 유지) |
| P2-2 | `core:988-990` | 배열 타입 검사 목록에 `"checks"` 추가 |
| P2-3 | `core:995-997` | clean allowlist에 `"checks"` 추가 |
| P2-4 | `core:1035-1063` | `validatePlan`에서 profile `write`/`verify`면 `checks` 필수(또는 `done_when`+`checks` 중 최소 1) |
| P2-5 | `core:2506-2522` | `report(done)` 안, artifacts 검사 직후에 checks 평가. 거부는 기존 `attempt.report_refused` 패턴(`core:2497`) 재사용 |
| P2-6 | `core:4133/4138-4142` | 통합 단계 2차 평가(선택) — plan 시점 정적 + done 시점 동적의 이중화 |

**P2가 "선택 필드"로는 안 되는 이유(확인 기반 추론)**

`checks`가 optional이면 (i) 기존 plan은 그대로 통과하고(`core:995-997`), (ii) 새 plan도 `checks`를 생략하면 `done_when` 문자열만 남아 `core:1039`만 통과한다. 결과적으로 **원래 버그(문장만 있고 검사 없음)가 그대로 재발**한다. P2 보고의 (e) 판정과 일치한다.

**plan hash 영향(확인)**

- `hashPlan`은 `core:118`, 사용처는 `core:1990`. 12자 hex.
- hash에 `checks`가 포함되므로 **checks를 넣은 plan은 hash가 바뀐다**(**(추론)**, `core:118`이 plan 전체를 stable stringify).
- 생략한 plan은 clean allowlist(`core:995-997`)를 거쳐도 필드가 없으므로 hash 불변(**(추론)**).
- **restart 후 hash 검증은 불가능하다**: `run.created`가 plan을 저장하지만(`core:2059`) hash는 저장하지 않고, replay 시 `hash: null`로 복원된다(`core:4518`). 따라서 "hash 불변"을 안전장치로 쓰면 안 된다.

### P3 — verify-profile Task의 검증 권위와 수동 검증 opt-in

**확인된 사실**

- Run의 verdict는 **verify-profile Task들의 상태 + 명령 증거**로만 결정된다: `core:4138-4142`. `verdict = 모두 done ? (missing.length ? "unverified" : "passed") : "failed"`.
- `plan.verify`가 없어도 verify-profile Task가 있으면 검증으로 인정된다: `core:4133`(자동 주입 조건) + `core:4135`(`verifiers = tasks.filter(profile === "verify")`) + 테스트 `test/core.integrate.test.mjs:443-454`.
- 증거 필드는 `core:4100-4105`, 사람이 읽는 문장은 `core:4109-4118`(`notRunNote`).
- `plan.verify`는 plan 시점에 별도 검증된다: `core:964-971`(`verify.done_when must be a string`, 필드별 복사).
- `verify.manual` 같은 opt-in 필드는 **현재 스키마에 없다**: `tools:317-340`의 `planSchema`(336 `done_when: z.string().optional()`까지 확인, `manual` 없음).

**근본 원인**

검증 권위가 `plan.verify`(통합 검증)와 verify-profile Task(중간 점검)로 이원화되어 있고, 후자는 **선언 커맨드가 없으면 done 보고만으로 통과**한다(`test/core.fix1.test.mjs:152-159`가 이 동작을 고정). "수동 검증"을 정당화할 **명시적 표식**이 없다.

**수정 지점**

| # | 위치 | 변경 |
|---|---|---|
| P3-1 | `tools:317-340` | `planSchema`에 `verify.manual: z.boolean().optional()` 추가 |
| P3-2 | `core:964-971` | `manual` 필드 정규화·보존 |
| P3-3 | `core:4109-4118` | `manual: true`면 note에 "수동 검증" 표기, verdict는 그대로 계산 |
| P3-4 | `core:1980-1987` | `manual`은 **상위(부모/플래너)만** 설정 가능하도록 plan owner profile 검사에 편입. 근거: 자식도 plan을 만들 수 있고(`core:1963-1988`), read/verify owner에게 write 권한을 못 주는 기존 규칙이 이미 같은 자리에 있다 |

### P4 — 두 번째 `done`이 거부를 무효화한다

**확인된 사실**

- verify 프로필의 첫 `done`에서 선언 커맨드가 없으면 거부한다: `core:2508-2522`. 조건은 `effectiveProfile(...) === "verify" && !att.verifyRefused`(`core:2508`).
- 거부는 저널 이벤트로 남는다: `core:2519` (`attempt.verify_refused`).
- `verifyRefused`가 이미 true면 더 이상 거부하지 않고 done을 수용한다(**(추론)**, `2508`의 부정 조건 + `2523` 이후 정상 종료 경로).
- 그 결과 verdict는 `unverified`가 되고 Run은 `done_unverified`로 끝난다: `core:4142`, `core:4179-4185`.
- 설계 문서도 이 동작을 명시한다: `docs/2026-11-06-parallel-sisyphus-v2-design.md:447` (명령이 하나라도 빠지면 `unverified`, Run은 `done_unverified`이며 실패는 verifier의 `failed` 보고로만 낸다).
- 테스트가 "두 번째 done 수용"을 고정한다: `test/core.fix3.test.mjs:83-89` ("the second done is accepted after a restart"), `test/core.fix1.test.mjs:152-159`.

**근본 원인**

`verifyRefused`가 **"한 번만 봐준다"**는 의도로 쓰였지만(`core:2506-2508` 주석: "gets ONE chance … The second done is accepted as before"), 종결 판정(`core:4142`)과 결합하면 **증거 없는 완료가 정상 종료로 승격**된다.

**수정 지점**

| # | 위치 | 변경 |
|---|---|---|
| P4-1 | `core:2508` | `verifyRefused`를 boolean이 아니라 **횟수**로. `att.verifyRefusedCount >= 1`이면 수용하지 않고 `failed` 종결 |
| P4-2 | `core:4142` | `evidence.missing.length && att.verifyRefusedCount > 0`이면 `unverified`가 아니라 `failed` |
| P4-3 | `core:4180` | `done_unverified` 승격 경로에 "verifier가 거부를 무시했다" 사유 추가 |
| P4-4 | `core:27-31` | `verify_ignored`(가칭)를 WAKE_KINDS에 추가해 부모를 즉시 깨움 |

**주의(확인)**: 거부 → 재시도 루프는 교착은 아니지만 churn이다. 부모는 `stall_after: 300_000`(`core:48`)으로, attempt는 `default_timeout: 1_800_000`(`core:61`)으로 끊긴다(타임아웃 판정 `core:3890-3893`).

### P5a — write 감사의 4개 구멍

**확인된 사실**

| 구멍 | 근거 |
|---|---|
| baseline은 **경로 목록만** 저장(해시 없음) | `core:2066` (`baseline: await loadChangedFiles()`), `core:2028-2036` (경로 문자열만) |
| baseline 면제는 경로 비교만 | `core:4025-4027` (`known.has(file)`) |
| fs 포트에 해시 없음 | `entry:167-172` (`exists`, `touched`만), `fsport:16-29` (`touched` = mtime/ctime/birthtime) |
| 변경 수집은 git status 1회 | `rt:304-313`. non-git이면 `[]`(`rt:309-310`) |
| bookkeeping은 감사에서 제외 | `core:1007-1010` (prefix 목록), `core:2032` (필터) |
| `hiddenDirs` 기본값 없음 | `entry:139-141` (`PS_HIDDEN_DIRS` 없으면 `[]`) |
| guard는 `write_scope`로만 판정 | `core:4270-4276` |
| receipts 모드: 도구가 쓴 경로만 "자기 것" | `core:4031-4033`, 나머지는 foreign(`4036`) — **run 실패 아님** |
| legacy 모드는 git status로 잡는다 | `core:4035` |
| bash 쓰기는 `attempt.write`에 안 남는다 | `core:4270-4276`은 WRITE_TOOLS(`core:45`)만 기록, bash 도구 완료는 command만 저널링(`core:3476-3479`) |
| 명령 정규화는 문자열 수준 | `cmdnorm.mjs:153` (`normalizedCommands`), `:47` (`tokenize`) |

**근본 원인**

감사의 "무엇이 바뀌었나"는 **git status + 경로 비교**이고, "누가 바꿨나"는 **쓰기 도구 기록**이다. 두 축이 모두 경로/도구 이름 수준이라 ① 같은 경로의 내용 변조, ② bash를 통한 우회 쓰기, ③ bookkeeping prefix에 숨긴 변경을 구분하지 못한다.

**수정 지점**

| # | 위치 | 변경 |
|---|---|---|
| P5a-1 | `fsport:16-29` | `hash(path)`(sha256) 추가, `touched`는 유지 |
| P5a-2 | `core:2066` | baseline을 `{path, hash}`로 저장 (scope ∪ watchlist 한정) |
| P5a-3 | `core:4025-4027` | 면제 조건을 "경로 같고 hash 같음"으로 |
| P5a-4 | `core:1007-1010` | 보호 prefix(`.git/`, plugin 소스)는 bookkeeping 예외에서 제외하거나 `write_scope` 필수화 |
| P5a-5 | `core:4035` | legacy에서도 bash 쓰기 경로를 problems로 승격할 수 있게 근거 추가 |
| P5a-6 | `entry:167-172` | 포트에 `hash` 주입 |

**한계(확인)**: 해시는 **mtime 위조만** 방어한다(해시를 안 쓰는 경로는 그대로). 타 프로세스 인과 구분, junction/symlink(`scope.mjs:12-14`), 프로젝트 밖·non-git(`rt:309-310`)은 이 변경으로 해결되지 않는다.

### P5b — exit 미상은 "ran", lookup 실패는 "제한 없음"

**확인된 사실**

- `classifyCommand`: exit가 숫자가 아니고 abort/실패 marker도 없으면 `ran`으로 분류한다: `core:476-483`, 특히 `483` (`return known ? {status:"failed_exit", exit} : {status:"ran"}`).
- 저널 replay는 구 기록을 재해석한다: `core:490-495` (`recordedStatus`).
- verify 증거는 이 분류에 의존한다: `core:4081-4094`, verdict `core:4142`.
- 세션 lookup 실패는 **fail open**이다: `hooks:123-125` (`catch { log(...); return false }` + 주석 "fail open: unmarked sessions are not restricted (5.24.9)").
- `getInfo`는 null도 캐시한다: `hooks:61-70` (`cache.set(sid, { info })`에 null 포함).
- `findAncestorMark`는 2상태다(찾음/없음): `hooks:82-98`. `getInfo`가 null이면 즉시 `null`(`91-92`), 체인 단절.
- `restoreMisses`는 **TTL 없는 영구 Set**이다: `core:2870`, `2881`, `2891`. (p5b 보고의 "TTL" 표현은 부정확 — 이번 대조에서 TTL 코드는 없다.)
- 가드는 `isRestricted`가 true일 때만 강제된다: `hooks:100-102`, `hooks:172-183`.

**근본 원인**

"증거가 없다"와 "증거가 실패했다"를 구분하지 않는 2상태 로직이 두 곳(exit 분류, 세션 lookup)에 있다. 둘 다 **불확실을 허용 쪽으로** 해소한다.

**수정 지점**

| # | 위치 | 변경 |
|---|---|---|
| P5b-1 | `core:476-483` | `unknown` 상태 신설. `known ? failed_exit : unknown` |
| P5b-2 | `core:3476-3479` | `attempt.tool_done`에 `exit_unknown: true` 기록 |
| P5b-3 | `core:490-495` | 구 저널 재해석 시 `unknown`을 `ran`으로 승격하지 않음 |
| P5b-4 | `core:4100-4118` | `unknown`을 `missing`에 포함, 문구 분리 |
| P5b-5 | `hooks:82-98` | `findAncestorMark`를 3상태(found / definitively-absent / lookup-failed)로 |
| P5b-6 | `hooks:61-70` | null을 캐시하지 않음(또는 짧은 TTL) |
| P5b-7 | `core:2870/2881` | `restoreMisses`에 TTL 또는 세대(generation) 무효화 |

**제약(확인)**: `hooks:124`의 fail-open 주석은 **의도된 설계**다. 전면 fail-closed는 일반 TUI 세션까지 막으므로 불가하고, `parentID`가 있는 하위 세션에 한정해야 안전하다(**(추론)**, `hooks:105-122`의 `ensure()` 경로가 하위 세션에서만 mark를 찾기 때문).

---

## 3. "재발 불가" 보장 조건

각 항목은 **성립 조건을 모두 만족할 때만** 원래 실패가 재발하지 않는다.

| 항목 | 성립 조건 | 성립하지 않는 조합 |
|---|---|---|
| **P2** | ① `checks`가 write/verify에서 **필수**(`core:1035-1063`) ② 체크 종류가 관측 가능한 것만(파일 존재/hash, 명령 exit) ③ 평가는 `report(done)` 안(`core:2506-2522`) + 통합 2차(`core:4128-4142`) ④ 거부는 `attempt.report_refused`로 남기고 attempt를 살려 재시도 가능(`core:2497`) ⑤ plan hash에 의존하지 않음(replay 시 `hash:null`, `core:4518`) | `checks` optional(생략 plan 통과) / 산문 판정(LLM 문장 파싱) / 거부 시 attempt 종료 |
| **P3** | ① `manual`은 **상위만** 설정(`core:1980-1987` 확장) ② `manual`은 verdict 계산을 바꾸지 않고 **표기만** 바꿈(`core:4142` 불변) ③ 선언 커맨드가 있으면 `manual`이어도 커맨드 증거를 요구 | 자식이 `manual`을 켤 수 있음 / `manual`이 `missing`을 무시 |
| **P4** | ① 거부 후 수용 금지(횟수 기반, `core:2508`) ② 종결은 `failed`(설계 `design:447`의 "실패는 verifier의 failed 보고로만"을 확장) ③ 설계 문서·단위 테스트를 **동시에** 갱신(`test/core.fix3.test.mjs:83-89`, `test/core.fix1.test.mjs:152-159`, `test/core.integrate.test.mjs:443-454`) | core만 수정(설계/테스트가 옛 의미를 고정) / "unverified 종결"만 유지(재발 경로가 남음) |
| **P5a** | 성립 불가. "탐지율 향상"으로 목표를 바꿔야 한다: ① baseline hash는 scope ∪ watchlist 한정 ② hash 실패는 `capability_unknown`으로 fail closed ③ FP 허용치를 문서화 | "사이드 이펙트 0" 주장 |
| **P5b** | ① `unknown` 상태가 `missing`과 동등하게 verdict에 반영(`core:4142`) ② 구 저널도 `unknown`으로 재해석(`core:490-495`) ③ lookup 실패는 **하위 세션에서만** 차단(`hooks:100-102`) | `unknown`을 `ran`으로 유지 / 전면 fail-closed(일반 세션 차단) |

---

## 4. 사이드 이펙트 · 호환성 매트릭스

`additive` = 기존 입력이 그대로 동작. `breaking` = 기존 plan/동작이 거부되거나 의미가 바뀜. 테스트 열의 **(확인)** 은 이번 Task에서 해당 줄을 직접 읽은 것, **(미대조)** 는 입력 보고에만 있는 것.

| 변경 | 성격 | 깨지거나 바뀌는 테스트 | 마이그레이션 |
|---|---|---|---|
| P2 `task.checks` 필드 추가 | additive (필드만) | 없음 — 단 `tools:315` `.strict()`라 스키마에 안 넣으면 **즉시 거부** | 없음(구 plan 그대로) |
| P2 write/verify에서 checks 필수 | **breaking** | `test/core.plan.test.mjs:55`(done_when만으로 통과), `test/fake-runtime.mjs:288-296`(T 기본값에 checks 없음) — (확인) | 기존 plan/에이전트 프롬프트에 checks 추가. `done_when` 문자열은 유지(`core:2201`, `render:665` 불변) |
| P2 done 시점 checks 평가 | additive | `test/core.report.test.mjs:85-98`(milestones note) 영향 가능 — (확인: 해당 테스트는 milestone만 검사, checks 미포함) | 없음 |
| P3 `verify.manual` | additive | `test/core.integrate.test.mjs:443-454`, `test/core.fix3.test.mjs:73-81` — (확인) | 없음(기본 false) |
| P3 manual 상위 전용 | additive(거부만 추가) | `test/core.fix5b.test.mjs:370-381` — (미대조) | 자식 plan에 manual이 있으면 거부 → 프롬프트 수정 |
| P4 거부 상한 + failed 종결 | **breaking** | `test/core.fix3.test.mjs:83-89`(두 번째 done 수용), `test/core.fix1.test.mjs:152-159`, `test/core.integrate.test.mjs:443-454` — (확인). 추가: `test/core.fix3.test.mjs:37-38/247-278`, `test/core.fix5b.test.mjs:229`, `test/core.fix5c.test.mjs:56`, `test/core.fix7.test.mjs:93-99/111-117`, `test/core.fix1.test.mjs:106` — (미대조) | 설계 문서 `design:437-447` 동시 수정 필수. 기존 run의 verdict 의미가 바뀜(live run만 재판정, 완료 run은 재감사 없음 — 아래 journal 행) |
| P5a-1/2 hash baseline | additive(내부) | `test/core.integrate.test.mjs:184-193`, `:397-429` (bookkeeping 제외 고정) — (확인). `test/acceptance.test.mjs:10-22` — (확인) | 구 저널은 baseline 경로만 있음 → **hash 없으면 경로 비교로 fallback** 필요 |
| P5a-4 보호 prefix 승격 | **breaking**(엄격도↑) | `test/core.integrate.test.mjs:397-412`(.omo/.opencode/.git 제외 고정) — (확인) | `write_scope`에 보호 경로를 넣지 않은 기존 plan이 실패할 수 있음. `audit_ignore`(`core:79` 주석)와의 우선순위 문서화 필요 |
| P5a-5 legacy bash 승격 | **breaking** | `test/core.integrate.test.mjs:414-429`, `test/drivers.helpers.test.mjs:6-13` — (미대조) | receipts 모드 사용 권장 |
| P5b-1~4 exit `unknown` | **breaking** | `test/core.fix7.test.mjs:111-117`, `test/drivers-d4.test.mjs` 관련 — (미대조). `core:490-495`가 구 저널 재해석 → 과거 기록의 verdict가 달라짐 | 구 저널 fallback: `recordedStatus`가 `unknown`을 낼 수 있게 하고, 재감사 시 `run.verified` 재계산 금지 |
| P5b-5~7 lookup 3상태 | additive(하위 한정) | `test/plugin-hooks.test.mjs:178-183` — (미대조) | 없음 |
| journal(공통) | — | 완료 run은 재감사 없음: recover는 상태만 복원(`core:4503-4537`), `plans` hash는 `null`(`core:4518`) | live run만 재판정된다. "구 저널 verdict 재해석"은 P5b에서만 발생 |

**핵심 비호환 3건(확인)**: P2 필수화, P4 failed 종결, P5a-4 보호 prefix 승격. 셋 다 **기본 적용 시 기존 계획이 거부될 수 있다**. P3과 P5b-5~7은 기본 적용해도 관측 가능한 변화가 작다.

---

## 5. 권장 아키텍처 — opt-in strict vs 기본 strict

| 축 | opt-in strict (플래그 있을 때만 엄격) | 기본 strict (항상 엄격) |
|---|---|---|
| 회귀 위험 | 낮음 | 높음(P4는 설계·단위 7건+, P2는 plan 스키마) |
| 재발 가능성 | **남음** — 플래그를 빠뜨린 plan이 정확히 원래 버그를 재현 | 낮음 |
| 마이그레이션 비용 | 0 | plan/프롬프트/설계/테스트 동시 수정 |
| 디버깅 | "왜 통과했지?"가 반복 | 실패가 plan 시점에 드러남 |
| 사용자 경험 | 조용한 통과 | 명시적 거부 + 수정 힌트(`tools:214-249`) |

**권장: "계약 선언 시 기본 strict" (하이브리드)**

1. **plan 시점(정적)** — `write`/`verify` Task에 `checks`를 요구한다. 이건 opt-in이 아니라 **필수**다. 그래야 생략 경로가 사라진다(`core:1035-1063`).
2. **done 시점(동적)** — `checks` 평가는 선언된 것만 한다(관측 가능 체크로 한정). 여기서는 새 플래그가 필요 없다.
3. **P4만 opt-in 예외** — `plan.constraints.strict_verify: true`일 때 거부 후 `failed` 종결. 기본은 현행 `done_unverified` 유지하되 **경고 신호**(`core:27-31`에 `verify_ignored`)를 추가한다. 이유: P4 기본 strict는 설계 문서(`design:447`)와 단위 테스트 3건을 동시에 깨므로, 먼저 신호를 계측하고 다음 릴리스에서 기본값을 뒤집는 2단계가 안전하다(**(추론)**).
4. **P5는 opt-in + 계측** — hash baseline은 `limits.audit_hash: true`(가칭)로 시작하고, 실측 후 기본값을 결정한다(`fsport:16-29`에 해시 비용이 추가되므로 미측정 상태에서 기본 ON은 위험, **(추론)**).

**근거**: side 보고의 "opt-in strict가 유일한 방법은 아니며 좁은 additive 대안이 있다"와 일치한다. P2에서 optional `checks`는 재발을 못 막고(P2 근거), P4에서 즉시 기본 strict는 계약·테스트를 동시에 깬다(P4 근거). 즉 **P2=필수, P4=2단계**가 두 보고의 교집합이다.

---

## 6. 단계별 구현 순서와 검증 방법

각 단계는 **단독으로 되돌릴 수 있어야** 한다. 검증 명령은 제안이며 **이번 Task에서 실행하지 않았다(미확인)**.

| 단계 | 내용 | 수정 파일 | 검증 방법 | 합격 기준 |
|---|---|---|---|---|
| **0. 계측** | exit `unknown`, `verifyRefusedCount`, hash baseline 필드 추가(판정 불변) | `core:476-495`, `core:2508`, `core:2066`, `core:3476-3479` | `node --test .opencode/plugins/parallel-sisyphus/test/core.fix7.test.mjs .opencode/plugins/parallel-sisyphus/test/journal.test.mjs` (timeout 180000) | 기존 테스트 무변경 통과 + 새 저널 필드가 replay에서 보존 |
| **1. P4 신호** | `verify_ignored` 신호 + `strict_verify` opt-in | `core:27-31`, `core:2508`, `core:4142`, `core:4180` | `node --test .../test/core.fix3.test.mjs .../test/core.fix1.test.mjs` | 기본 경로에서 기존 3건 통과, opt-in에서 `failed` 확인하는 신규 테스트 1건 |
| **2. P4 기본 strict** | `strict_verify` 기본 true + 설계/테스트 갱신 | 위 + `docs/2026-11-06-parallel-sisyphus-v2-design.md:437-447` + `test/core.fix1.test.mjs:152-159`, `test/core.fix3.test.mjs:83-89`, `test/core.integrate.test.mjs:443-454` | 같은 테스트 + e2e `test/e2e-checks*.test.mjs` | "두 번째 done 수용" 테스트가 "두 번째 done 거부"로 바뀌고 통과 |
| **3. P2 checks** | 스키마·정규화·필수화·done 평가 | `tools:300-315`, `core:988-997`, `core:1035-1063`, `core:2506-2522` | `node --test .../test/core.plan.test.mjs .../test/core.report.test.mjs .../test/tools.test.mjs` | `done_when만 있는 write plan`이 plan 시점에 거부됨을 확인하는 신규 테스트 |
| **4. P3 manual** | `verify.manual` + 상위 전용 | `tools:317-340`, `core:964-971`, `core:1980-1987`, `core:4109-4118` | `node --test .../test/core.integrate.test.mjs .../test/inherit.test.mjs` | 자식 plan의 `manual`이 거부되고, 부모 plan은 통과 |
| **5. P5a hash** | fs 포트 hash + baseline 비교 + 보호 prefix | `fsport:16-29`, `entry:167-172`, `core:2066`, `core:4025-4027`, `core:1007-1010` | `node --test .../test/fsport.test.mjs .../test/core.integrate.test.mjs .../test/acceptance.test.mjs` + 실측(파일 1000개 baseline 시간) | 동일 내용 재터치가 문제로 승격되지 않고, 내용 변조가 승격됨 |
| **6. P5b lookup** | 3상태 lookup + null 캐시 제거 + restoreMisses TTL | `hooks:61-98`, `core:2870-2891` | `node --test .../test/plugin-hooks.test.mjs .../test/core.recover.test.mjs` + live probe(§7) | 일시적 lookup 실패가 재시도로 회복되고, 일반 TUI 세션은 여전히 비제한 |

**전역 회귀**: `node --test .opencode/plugins/parallel-sisyphus/test/` 는 파일 수가 많아 10분 이상 걸릴 수 있다(**(추론)**, 60+ 테스트 파일 확인). timeout 1800000 권장.

---

## 7. 확인하지 못한 항목과 필요한 live probe

| # | 미확인 항목 | 왜 확인 못 했나 | 필요한 probe |
|---|---|---|---|
| 1 | **어느 plugin 사본이 로드되는가** (repo vs `~/.config/opencode/plugins/`) | 전역 config/데이터 폴더는 이 Task의 읽기 금지 범위 | `opencode debug config`의 `plugin_origins`에서 `parallel-sisyphus.js` 경로 확인(명령 1회, 30초) |
| 2 | `sync-global-config.ps1`이 parallel-sisyphus를 동기화하지 않는다 | **확인됨**: `scripts/sync-global-config.ps1:148`은 `bash-timeout-guard.js`, `fable-method-guard.js` 2개만 복사. `opencode.jsonc:123-131`의 plugin 배열에도 parallel-sisyphus 없음(디렉터리 자동 스캔에 의존) | 수정 사본이 전역에 반영되는지 `Get-FileHash` 비교 |
| 3 | hook `output.metadata.exit` 실측값(숫자/문자열/부재) | 실행 중 서버 필요 | 실제 도구 호출 1회 후 저널 `attempt.tool_done`의 `exit` 필드 형태 확인 |
| 4 | events `output.metadata`가 exit를 못 주는 경우의 비율 | 동일 | e2e run 1회에서 `exit` 없는 `tool_done` 카운트 |
| 5 | baseline hash의 비용(경로당 2읽기 vs git 1회) | 미측정 | 1000/10000 파일에서 `git status` 시간 vs `sha256` 합계 시간 |
| 6 | `restoreMisses` 영구 캐시가 실제로 문제를 일으키는 빈도 | 런타임 데이터 필요 | 긴 세션에서 `restoreFromJournal` 호출/미스 비율 |
| 7 | P4 `failed` 종결이 e2e에서 churn을 얼마나 늘리는가 | 미실행 | e2e `test/e2e-checks*.test.mjs` 1회 실행 + `verify_refused` 카운트 |
| 8 | `render.mjs:873` 인용의 근거 | **파일이 808줄**이라 해당 줄이 존재하지 않음 → 입력 인용 오류로 판정 | 없음(인용 삭제) |

**probe 공통 규칙**: 서버를 foreground로 띄우지 않고, 결과 파일만 읽는다. 각 probe는 1회 30~120초 timeout.

---

## 8. 최종 권고

1. **P2는 "필수 필드"로만 의미가 있다.** optional `checks`는 재발을 막지 못한다(§3). `done_when`은 프롬프트 문장으로 유지하고(`core:2201`), `checks`를 계약으로 추가한다.
2. **P4는 2단계로 간다.** 먼저 신호(`verify_ignored`)만 넣고, 다음 릴리스에서 `failed` 종결을 기본값으로. 설계 문서(`design:437-447`)와 테스트 3건을 같은 커밋에서 고쳐야 한다(§4).
3. **P3은 지금 넣어도 안전하다.** `manual`은 표기만 바꾸고 verdict 계산(`core:4142`)을 건드리지 않으며, 상위 전용 규칙이 이미 있는 자리(`core:1980-1987`)에 얹으면 된다.
4. **P5a는 "재발 불가"로 팔지 말 것.** hash baseline은 scope ∪ watchlist 한정 탐지 개선이고, 타 프로세스 인과·non-git·symlink는 범위 밖이다(`rt:309-310`, `scope.mjs:12-14`).
5. **P5b는 하위 세션 한정으로만.** `hooks:124`의 fail-open은 의도된 설계이므로 전면 fail-closed는 금지하고, `parentID` 있는 하위 세션에서만 강제한다.
6. **배포 전 확인 1건**: 수정한 사본이 실제 로드 사본인지 `opencode debug config`의 `plugin_origins`로 확인한다. `sync-global-config.ps1:148`이 parallel-sisyphus를 복사하지 않으므로 전역 사본은 수동 동기화 대상이다.

---

## 부록 A. 이번 Task에서 대조한 인용(발췌)

| 인용 | 대조 결과 |
|---|---|
| `core:1039` | `done_when_required` — 비어있지 않은 문자열 검사 (확인) |
| `core:2446-2568` `report()` | `done_when` 참조 없음 (확인, grep 교차) |
| `core:2490-2505` | artifacts 존재/신선도 검사 (확인) |
| `core:4042` | 통합 감사 artifact 재확인 (확인) |
| `core:2201`, `render:665`, `core:873` | `done_when` 프롬프트 주입·표시 (확인) |
| `tools:300-315` | `taskSchema` + `315 .strict()` (확인) |
| `core:988-990`, `995-997` | 배열 검사·clean allowlist (확인) |
| `core:118`, `1990` | `hashPlan` 정의·사용 (확인) |
| `core:2055-2067` | `run.created`에 plan 저장, hash 미저장 (확인) |
| `core:499-510` | replay `run.created` 처리 (확인) |
| `core:4517-4519` | replay 시 `hash: null` (확인) |
| `core:2508-2522` | `!att.verifyRefused` + `verify_refused` (확인) |
| `core:4133-4142` | verifiers 선택·verdict 식 (확인) |
| `core:4176-4188` | `passed`/`done_unverified` 종결 (확인) |
| `core:4096-4118` | `notRunNote` (확인) |
| `core:1980-1987` | owner profile read/verify → write 금지 (확인) |
| `core:4021-4036` | audit: baseline/foreign/problems (확인) |
| `core:1007-1010`, `2032` | bookkeeping prefix·필터 (확인) |
| `core:2028-2036` | `loadChangedFiles` (경로만) (확인) |
| `core:4270-4276` | WRITE_TOOLS + `attempt.write` (확인) |
| `core:45` | `WRITE_TOOLS` 정의 (확인) |
| `core:3467-3481` | `noteToolDone` (command만) (확인) |
| `core:476-495` | `classifyCommand`, `recordedStatus` (확인) |
| `core:2870-2891` | `restoreMisses` (TTL 없음) (확인) |
| `core:27-31`, `48`, `61`, `3890-3893` | WAKE_KINDS·stall·timeout (확인) |
| `hooks:61-70`, `82-98`, `100-102`, `123-125` | lookup·캐시·fail-open (확인) |
| `fsport:16-29` | `touched`만, hash 없음 (확인) |
| `entry:139-141`, `167-172` | hiddenDirs 기본 `[]`, fs 포트 (확인) |
| `rt:304-313` | git status 1회, non-git `[]` (확인) |
| `cmdnorm.mjs:47`, `153` | 문자열 토큰화·정규화 (확인) |
| `test/core.plan.test.mjs:25`, `32-40`, `55` | hash 형식·순서 무관·done_when 거부 (확인) |
| `test/core.fix1.test.mjs:152-159` | in-plan verify(커맨드 없음) done 통과 (확인) |
| `test/core.fix3.test.mjs:73-81`, `83-89` | 거부 로직·restart 후 두 번째 done 수용 (확인) |
| `test/core.integrate.test.mjs:184-193`, `397-412`, `443-454` | baseline/foreign, bookkeeping, verify 권위 (확인) |
| `test/acceptance.test.mjs:10-22`, `24-45` | receipts foreign/verified (확인) |
| `test/fake-runtime.mjs:288-296` | `T()` 기본 Task (checks 없음) (확인) |
| `test/core.guard.test.mjs:81-93` | verify 커맨드 전체 문자열 허용 (확인) |
| `design:425`, `437`, `447`, `1048`, `1261` | 5.14 섹션·판정 규칙·D5·12.6 (확인, EUC-KR 문서라 내용은 요지 수준) |
| `opencode.jsonc:123-131`, `scripts/sync-global-config.ps1:148` | plugin 등록·동기화 대상 (확인) |

## 부록 B. 실행 가능한 수정안 목록

| ID | 수정안 | 대표 위치 | 성격 | 선행 조건 |
|---|---|---|---|---|
| S1 | `task.checks` 스키마 추가 + `.strict()` 유지 | `tools:300-315` | additive | 없음 |
| S2 | `checks` 정규화·allowlist 등록 | `core:988-990`, `995-997` | additive | S1 |
| S3 | write/verify `checks` 필수화 | `core:1035-1063` | breaking | S1·S2 |
| S4 | `report(done)`에서 checks 평가 + `report_refused` | `core:2506-2522` | additive | S3 |
| S5 | `verifyRefusedCount` + `strict_verify` opt-in → `failed` 종결 | `core:2508`, `4142`, `4180` | breaking | 설계·테스트 동시 수정 |
| S6 | `verify.manual` + 상위 전용 | `tools:317-340`, `core:964-971`, `1980-1987` | additive | 없음 |
| S7 | `classifyCommand`의 `unknown` 상태 + 저널·verdict 반영 | `core:476-495`, `3476-3479`, `4100-4118` | breaking | 구 저널 fallback |
| S8 | fs 포트 `hash()` + baseline `{path,hash}` + 보호 prefix 승격 | `fsport:16-29`, `entry:167-172`, `core:2066`, `4025-4027` | breaking | 비용 측정 |
| S9 | lookup 3상태 + null 캐시 제거 + `restoreMisses` TTL | `hooks:61-98`, `core:2870-2891` | additive(하위 한정) | live probe |
