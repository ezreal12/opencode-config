# Parallel-Sisyphus 6단계 중첩 한계 실험 (2026-11-12)

## 0. 결론 먼저

**6단계 중첩은 도달하지 못했다.** 기본 설정(depth_max = 3)에서 live chain은 3번째 계획 제출 지점에서 `depth_exceeded`로 거부됐고, 실제로 생성된 하위 Run은 0개다. 정적 근거와 기존 테스트도 같은 한계를 보여준다: 기본 코드로 허용되는 중첩은 **depthCap 단계**이고, depthCap의 최대값은 3이다(`.opencode/plugins/parallel-sisyphus/core.mjs:59`, `:1920`, `:1957`). 6단계는 `PS_LIMITS_JSON`으로 `depth_max`를 올리고 root plan이 `budget.max_depth`를 함께 올려야만 가능하다(`.opencode/plugins/parallel-sisyphus.js:38-48`, `core.mjs:1920`).

이 문서는 두 입력의 통합이다.
- **L1 (live)**: 실제 중첩 체인을 돌린 Task의 보고. 목표 미달(6 미도달)이므로 **실패 기록으로 남긴다**.
- **B1 (static)**: `read` profile이라 런타임 실행이 차단되어 정적 근거만 남긴 보고.

---

## 1. 실험 목적과 방법

**목적**: 부모 → 자식 → 손자로 이어지는 orchestrate 중첩이 실제로 6단계까지 생성되는지 확인하고, 병목이 되는 판정 지점과 설정 우회 경로를 특정한다.

**방법**
- L1이 orchestrate Task로 하위 체인을 만들고, 각 단계가 다시 하위 orchestrate Task를 포함한 계획을 `ps_plan`으로 제출하게 했다. 거부되면 그 지점에서 체인이 멈춘다.
- 병렬로 B1이 `read` profile(쓰기 불가)로 코드 정적 분석을 수행했다. read profile에서는 node 실행이 차단되어 런타임 재현 없이 file:line 근거만 수집했다.
- 이 문서는 추가 실험을 하지 않고 두 입력을 통합·대조했다. 파일은 이 문서 1개만 작성했다.

**실행 식별자**: L1 Run id `run_inst_ab0a1e8f133a4953bc86_6`.

---

## 2. 정적 근거

### 2.1 한도 값과 주입 경로

| 항목 | 위치 | 내용 |
|---|---|---|
| `depth_default` | `core.mjs:58` | `2` |
| `depth_max` | `core.mjs:59` | `3` (절대 상한) |
| inherit 측 기본값 사본 | `inherit.mjs:94` | `{ depth_default: 2, depth_max: 3, tree_task_max: 30, ...opts.limits }` |
| run depth 결정 | `core.mjs:2062` | `depth: ownerRun ? ownerRun.depth + 1 : 0` — 최상위 Run이 0 |
| task depth | `core.mjs:861`, `core.mjs:4348` | `run.depth + 1` |
| depthCap 계산 | `core.mjs:1920` | `Math.min(L.depth_max, rootPlan?.budget?.max_depth ?? L.depth_default)` |
| 최상위 clamp | `core.mjs:1957` | `clean.budget?.max_depth > L.depth_max` 이면 `max_depth`를 `L.depth_max`로 낮춘 effective plan 생성 |
| 한도 override 경로 | `.opencode/plugins/parallel-sisyphus.js:38-48`, `:173` | `parseLimits()`가 `process.env.PS_LIMITS_JSON`을 파싱 → `createSupervisor({ limits: parseLimits() })` |
| 한도 병합 | `core.mjs:1119` | `const L = { ...DEFAULTS, ...limits, ... }` |

핵심: depthCap은 **root Run의 계획**에서 결정되고(`:1920`이 `rootPlan`을 인자로 받고, 호출부는 `core.mjs:1967` `depthCapOf(limitsSource)`), root가 `max_depth`를 지정하지 않으면 기본 2가 되며, 지정해도 3을 넘지 못한다(`:1957`).

### 2.2 `depth_exceeded` 판정 지점 3곳

| # | 위치 | 조건 | 문구 |
|---|---|---|---|
| A | `core.mjs:1060-1061` | `t.profile === "orchestrate" && ctx.baseDepth + 1 > ctx.depthCap` | ``an orchestrate child would sit at depth ${baseDepth+1}; the limit is ${depthCap}`` (영문 템플릿) |
| B | `inherit.mjs:183-184` | `ownerDepth + 1 > depthCap` (`ownerAtCap`) | `MSG.depth` = "깊이 한도를 넘는다" (`inherit.mjs:32`) |
| C | `inherit.mjs:200-202` | orchestrate Task이고 `!ownerAtCap && ownerDepth + 2 > depthCap` | `MSG.depthOrchestrate` = "이 깊이에서는 하위 지휘 Task를 둘 수 없다" (`inherit.mjs:33`) |

**실효 판정은 B/C다.** `core.mjs:1973`이 `ownerRun`이 존재할 때 `validatePlan`의 `depth_exceeded`·`task_limit_exceeded`를 제거하고 inheritPlan에 단독 판정을 위임하기 때문이다. inheritPlan 호출부는 `core.mjs:1947-1949`이고 `ownerRun`이 있을 때만 호출된다(`core.mjs:1949`가 유일한 비-테스트 호출부 — 정적 확인). 따라서 `inherit.mjs:165-168`(부모 없는 계획이 `depth_max`를 넘을 때의 `depth_exceeded`)은 supervisor 경로에서는 도달하지 않고, 그 역할은 `core.mjs:1957` clamp가 맡는다.

**계층별 의미**
- B: 계획 소유 세션의 depth + 1(그 계획의 Task들이 놓일 depth)이 cap을 넘으면 계획 전체 거부.
- C: 계획 안의 orchestrate Task가 만들 run의 **자식 Task** depth(`ownerDepth + 2`)가 cap을 넘으면 그 Task만 거부. `ownerDepth = ownerRun.depth + 1`(`core.mjs:1950`).

### 2.3 write 범위 연쇄 오류

`inherit.mjs:197-215`는 계획의 write 계열 Task(`profile === "write"` 또는 `write_scope`가 있는 orchestrate — `:206`)에 대해 상위 orchestrate Task의 `write_scope`(`:195`) 포함 여부를 검사하고, 상위 scope가 비었으면 `write_scope_outside_parent` + `MSG.noScope`(`:35`, `:208-210`)를 낸다. 상위에 scope가 있어도 하위 패턴이 밖이면 같은 코드로 거부한다(`:212-215`).

### 2.4 기존 테스트: depth 4 거부

`test/core.control.test.mjs:434-460`의 테스트 제목은 "depth: the default cap is 2, the root plan may raise it to 3 with budget.max_depth, never beyond"(`:434`).

- 기본 cap 거부: `:441-443` — o1 세션이 `[orchestrate("o2"), T("c")]`를 계획하면 `ok === false`이고 `depth_exceeded` 포함.
- 깊은 plain Task 허용: `:444` — `[T("d"), T("e")]`는 같은 depth에서 `ok === true` ("plain tasks are fine at any depth").
- 상한 상향: `:447-449` — root plan에 `budget: { max_depth: 9 }`(`:448`)를 주고 시작.
- **depth 4 거부**: `:450-451` — `assert.equal(tooDeep.ok, false, "depth 4 is never allowed")`.
- 하위 계획의 자기 상향 거부: `:455-456`.

테스트가 뒷받침하는 해석: `max_depth: 9`는 3으로 clamp되고(`:1957`), 그 상태에서도 orchestrate 3단 중첩 시도의 자식 depth가 4가 되므로 거부된다.

---

## 3. live chain 결과 (L1 보고, 실패 기록)

L1 보고 원문 요지(인용):

- "6단계 미도달 — L2의 자식(L3) 계획이 depth_exceeded로 거부됨."
- "L2 상태: done. L2 하위 Run id: 없음(생성 0). L2가 '내 Run id'로 적은 run_inst_ab0a1e8f133a4953bc86_7 은 실제로 L1(내) Run id 이므로 L2 자신의 Run id 는 없다. ps_plan 거부 → ps_start 미호출."
- "도달한 단계: 2 (L1=1, L2=2). 6단계 도달: 아님."
- 오류(정확 인용, L2 보고): `[depth_exceeded] "이 깊이에서는 하위 지휘 Task를 둘 수 없다"`, 부수 `[write_scope_outside_parent] "the orchestrate task has no write_scope"`.
- `core.mjs:1061` 원문 형식 "an orchestrate child would sit at depth N; the limit is M"은 **형식 참조**이며 실제 치환값 N/M은 미확인(추측).
- 비용 $0.04 (L2 $0.02, B2 $0.02). 개입 0, 위반 0, 파일 쓰기 0.
- 검증: 계획에 `verify` 미정의 → run `done_unverified`. 검증되지 않음.
- 누락: L2의 milestones(계획 수립 / L3·B3 실행 / 최종 보고) progress 보고 없음.

### 3.1 문구 대조로 본 실제 판정 경로

- 거부 문구 "이 깊이에서는 하위 지휘 Task를 둘 수 없다"는 `inherit.mjs:33`(`MSG.depthOrchestrate`)과 **유일하게 일치**한다. 플러그인 전체에서 이 문자열은 `inherit.mjs:33` 한 곳에만 있고, `MSG.depth`는 다른 문구다(`inherit.mjs:32`). → **판정 지점 C(`inherit.mjs:200-202`)로 추정**(L1 보고에 line 인용이 없으므로 확정 아님).
- `core.mjs:1061`은 영문 템플릿이라 live 문구와 다르다. 즉 live 거부는 `validatePlan`이 아니라 inheritPlan에서 났고, 이는 `core.mjs:1973`의 위임과 정합한다.
- 부수 오류 "the orchestrate task has no write_scope"는 `inherit.mjs:35`/`:208-210`의 구조와 일치한다. L2 계획에 write Task가 있었고, 상위 orchestrate Task(L1)에 `write_scope`가 없었다는 뜻이다.
- 조건 C가 성립하려면 `ownerDepth + 1 ≤ depthCap` 이고 `ownerDepth + 2 > depthCap` 이어야 하므로 `ownerDepth = depthCap - 1` 이다. `ownerDepth = ownerRun.depth + 1`(`:1950`)이므로, 이 거부가 C에서 났다면 **depthCap은 3**이었어야 한다(추정). depthCap이 2라면 문구는 B(`MSG.depth`)였을 것이다. 이는 live 실행의 root plan이 `max_depth`를 3까지 올렸다는 뜻이며, L1 보고에 그 값은 기록되어 있지 않다.

---

## 4. 최대 허용 깊이 판정

**용어**: run depth = root 0, 자식 run = 부모 + 1(`core.mjs:2062`). task depth = run depth + 1(`core.mjs:861`). 중첩 단계 = run chain 길이.

**도출**: 계획 소유 세션의 depth `ownerDepth = ownerRun.depth + 1`이고(`core.mjs:1950`), orchestrate Task가 만드는 run의 자식 Task depth는 `ownerDepth + 2`다. 조건 C(`inherit.mjs:202`)가 `ownerDepth + 2 ≤ depthCap`을 요구하므로, orchestrate Task를 포함할 수 있는 run depth는 `≤ depthCap - 2`, 따라서 **생성 가능한 최대 run depth = depthCap - 1**, **최대 task depth = depthCap**이다.

| depthCap | 생성 가능 run depth | 최대 task depth | 중첩 단계 | 근거 |
|---|---|---|---|---|
| 2 (기본) | 0, 1 | 2 | 2 | `core.mjs:58`, `:1920`, 테스트 `test/core.control.test.mjs:441-443` |
| 3 (root가 상향) | 0, 1, 2 | 3 | 3 | `core.mjs:59`, `:1957`, 테스트 `:447-452`의 depth 4 거부 |
| 6 (환경 override) | 0..5 | 6 | 6 | `PS_LIMITS_JSON`(`parallel-sisyphus.js:40`) → `core.mjs:1119` → `:1920` |

**판정**
1. 기본 코드만으로 **6단계 불가**. 절대 상한이 3이고(`core.mjs:59`), root plan이 무엇을 요청하든 `:1957`이 3으로 clamp하며, depthCap은 `:1920`에서 3을 넘지 못한다. live 실험도 3번째 계획에서 멈췄다(3.1).
2. **6단계를 보려면 두 조건이 모두 필요하다**: (a) `PS_LIMITS_JSON`으로 `depth_max`를 6으로 올리고(`parallel-sisyphus.js:40`, `core.mjs:1119`), (b) **root plan이 `budget.max_depth`를 6 이상으로 지정**해야 한다. (b)가 없으면 `:1920`의 `?? L.depth_default`가 적용되어 cap이 여전히 2다. 즉 환경 변수만으로는 부족하다.
3. 이 경로는 E2E harness/실험용 override 영역이다. 운영 기본값 변경이 아니다.

---

## 5. 확인된 사실 / 미확인 / 한계

**확인된 사실 (이 문서 작성 시 원문 직접 확인)**
- `core.mjs:58` depth_default 2, `core.mjs:59` depth_max 3.
- `core.mjs:1920` `Math.min(L.depth_max, rootPlan?.budget?.max_depth ?? L.depth_default)`, `core.mjs:1957` top-level clamp.
- `core.mjs:1060-1061` orchestrate depth 판정 + 영문 템플릿, `core.mjs:1973` ownerRun일 때 위임 필터.
- `inherit.mjs:183-184` ownerAtCap, `inherit.mjs:200-202` `ownerDepth + 2 > depthCap`, `inherit.mjs:94` 기본값, `inherit.mjs:195`/`:206`/`:208-210` write_scope 전파.
- `test/core.control.test.mjs:451` `"depth 4 is never allowed"`, `:442-443` 기본 cap 거부, `:448` `max_depth: 9`, `:455-456` 하위 상향 거부.
- `PS_LIMITS_JSON` 파싱·전달 경로: `parallel-sisyphus.js:38-48`, `:173`.
- L1 보고의 실패 사실: 6단계 미도달, L2 하위 Run 0개 생성, ps_start 미호출, 비용 $0.04, 개입/위반/파일 쓰기 0, `done_unverified`.

**미확인 (추측과 구분)**
- live 실행의 정확한 run depth 시퀀스 (L1 보고에 run id별 depth 로그 없음). "L1=1, L2=2"는 L1의 진술이며 코드 로그로 검증되지 않았다.
- live 실행의 depthCap 실제 값. 3.1의 조건 분석상 3으로 추정되지만 root plan 원문이 인용되지 않았다.
- `core.mjs:1061`의 치환값 N/M (L1도 미확인으로 표기).
- `run_inst_ab0a1e8f133a4953bc86_7`이 L1의 Run id라는 판정의 원자료(저널). 이 실험 규칙상 저널/DB를 열지 않았으므로 L1 진술을 그대로 기록한다.
- `PS_LIMITS_JSON={"depth_max":6}` + root `budget.max_depth: 6` 조합의 실제 6단계 생성 여부. **실행된 적 없다.**

**한계**
- B1은 `read` profile이라 node 실행이 차단되어 런타임 재현이 없었다. B1의 "cap 3이면 run depth 0/1/2" 진술은 코드 판독 결과이며 실행 증거가 아니다.
- L1 체인은 2단계까지만 실제 생성되었고, 실패 지점의 상세 오류는 L2의 보고를 L1이 인용한 2차 자료다. 원본 오류 객체는 이 문서에 없다.
- L2의 milestones progress 보고가 누락되어 단계별 소요/개입 이력이 비어 있다.
- 이 실험은 "6단계가 안 된다"는 것만 보였고, **6단계를 만들었을 때 상위 제어(control/ask/stop 전파)가 어떻게 동작하는지는 전혀 검증하지 않았다.** depth 한도를 우회해 6단계를 만든 뒤의 동작은 별도 실험이 필요하다.
