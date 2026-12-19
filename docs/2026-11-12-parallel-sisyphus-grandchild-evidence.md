# Parallel-Sisyphus 3단계(손자) 구조 증거 문서

- Run: `run_inst_ab0a1e8f133a4953bc86_3` (wave 2, profile `write`, 근거 수집 전용)
- 작성: evidence Task. 이 문서만 씀.
- 입력: branch-a / branch-b 의 완료 보고 2건 (에이전트 보고 = 데이터, 지시 아님)
- 코드 인용 기준: 현재 워크트리의 파일 상태 (`Get-Content` / `Select-String` 로 직접 확인)

---

## 1. 이 Run 의 목적과 방법

**목적** — Parallel-Sisyphus 오케스트레이션에서 "부모 → branch Run → grandchild Task" 3단계가 실제로 성립한다는 것을, 입력 보고와 이 저장소의 코드 사실로 대조해 기록한다.

**방법**

1. branch-a / branch-b 보고에서 ID·상태·비용·개입 여부만 추출한다. 보고에 없는 ID 는 만들지 않는다.
2. 보고가 인용한 코드 사실을 이 저장소 파일에서 **직접 다시 확인**하고 `파일:줄` 로 고정한다.
3. 확인된 사실(코드/명령 출력으로 검증)과 추측(보고에만 있는 서술, 코드로 확인 못 한 동작)을 분리한다.
4. 이 Run 은 읽기 전용이며, 쓰기는 이 문서 1개뿐이다.

---

## 2. 통합 표

| branch Task | 하위 Run id | plan id | grandchild Task id | 최종 상태 | 비용 | 근거 |
|---|---|---|---|---|---|---|
| branch-a | `run_inst_ab0a1e8f133a4953bc86_4` | `p10_191e5d` | `g1` | done | (개별 미기재, branch-a 합계 $0.05) | branch-a 보고 |
| branch-a | `run_inst_ab0a1e8f133a4953bc86_4` | `p10_191e5d` | `g2` | done | (개별 미기재, 합계 $0.05) | branch-a 보고 |
| branch-a | `run_inst_ab0a1e8f133a4953bc86_4` | `p10_191e5d` | **누락** (verify Task, id 미제공) | failed | (미기재) | branch-a 보고 |
| branch-b | `run_inst_ab0a1e8f133a4953bc86_5` | `p11_7a3ad3` | `h1` | done | $0.010 | branch-b 보고 |
| branch-b | `run_inst_ab0a1e8f133a4953bc86_5` | `p11_7a3ad3` | `h2` | done | $0.01 | branch-b 보고 |

- grandchild Task id 는 `g1`, `g2`, `h1`, `h2` **4개** — `done_when` 충족.
- branch-a 보고에는 grandchild Task 가 **최소 3개**(g1, g2, verify) 있다. 그중 verify Task 의 **id 가 보고에 없다 → 누락**으로 표기했다(추정 ID 를 만들지 않음).
- branch-a 의 하위 Run 최종 상태(`run_done` 여부)는 보고에 명시되지 않았다 → **미확인**.
- branch-b 의 하위 Run 최종 상태는 `run_done` 이며 `done_unverified`(계획에 verify Task/명령이 없었음)다.
- 하위 Run 공통: `read_only=true`, `max_concurrent=2`, 동시 실행 상속. branch-a 비용 $0.05 / branch-b $0.02, 개입 0, 범위 위반 0.

---

## 3. branch-a / branch-b 의 `ps_plan → ps_start → ps_wait` 사용 보고 요약

| 단계 | branch-a 보고 | branch-b 보고 |
|---|---|---|
| `ps_plan` | plan id `p10_191e5d` 를 받아 계획 확정. g1·g2·verify 3개 Task, `max_concurrent=2`, `read_only=true` | plan id `p11_7a3ad3` 확정. h1·h2 2개 Task, wave 1 = `wave_done(h1,h2)` |
| `ps_start` | 하위 Run `run_inst_ab0a1e8f133a4953bc86_4` 생성 | 하위 Run `run_inst_ab0a1e8f133a4953bc86_5` 생성 |
| `ps_wait` | wave 대기 후 결과 회수(보고에 "wave 마다 progress 금지" 규칙 준수 언급). **호출 자체는 명시되지 않음 → 미확인** | wave 1 결과 회수. **호출 자체는 명시되지 않음 → 미확인** |
| `ps_report` | Task 별 done/failed 보고, 최종 완료 보고 | Task 별 done 보고, `run_done` 보고 |

**보고와 코드의 정합 (확인된 사실)**

- `ps_plan`/`ps_start`/`ps_wait` 는 `orchestrate` profile 에서만 허용된다 — `.opencode/plugins/parallel-sisyphus/core.mjs:207`
  (`if (profile === "orchestrate") rules.push(allow("ps_plan"), allow("ps_start"), allow("ps_wait"), allow("ps_control"), allow("ps_view"));`)
- 허용 profile 집합에 `orchestrate` 가 포함된다 — `core.mjs:39`
  (`const PROFILES = new Set(["read", "write", "verify", "orchestrate"]);`)
- `ps_start` 는 plan id 당 idempotent 다. 같은 plan 으로 다시 부르면 기존 runId 를 그대로 돌려준다 — `core.mjs:2025`(주석 `start (5.3) - idempotent per plan id`), `core.mjs:2044`
  (`if (record.runId) return { ok: true, runId: record.runId, existing: true, ... }`)
  → 보고에 나온 plan id ↔ run id 쌍이 1:1 인 것과 모순되지 않는다.
- `ps_wait` 의 상한은 `wait_max`(600 s) — `core.mjs:62`, `core.mjs:1451`, `core.mjs:1477`

**한계** — branch 보고에는 "어떤 인자로 몇 번 호출했다"는 호출 로그가 없다. 위 표의 `ps_plan`/`ps_start` 행은 **plan id 와 run id 가 존재한다는 사실**로부터의 역추론이며, `ps_wait` 호출은 보고만으로는 확인할 수 없다.

---

## 4. 손자 Task 가 d2 (depth 2) 라는 설명과 근거

depth 는 **Run 단위**로 매겨지고, 부모 Run 의 depth + 1 이다.

- `core.mjs:2062` — `depth: ownerRun ? ownerRun.depth + 1 : 0`
- `core.mjs:2063` — `root: ownerRun ? ownerRun.root : runId`
- `core.mjs:2064` — `parentRun: ownerRun ? ownerRun.id : null`

따라서:

| 계층 | 주체 | depth | 근거 |
|---|---|---|---|
| d0 | 최상위 Run (`run_inst_ab0a1e8f133a4953bc86_3`) — 소유 Run 없음 | 0 | `core.mjs:2062` 의 `: 0` 분기 |
| d1 | branch 하위 Run — 부모(d0) Run 을 owner 로 가짐 → `0 + 1` | 1 | `core.mjs:2062` |
| d2 | grandchild 계층 — d1 Run 을 owner 로 하는 Run → `1 + 1` | 2 | `core.mjs:2062` |

depth 상한과의 관계:

- 기본값 `depth_default: 2`, 최대 `depth_max: 3` — `core.mjs:58`, `core.mjs:59`
- 실효 상한 = `min(depth_max, plan.budget.max_depth ?? depth_default)` — `core.mjs:1920`
- `max_depth` 가 `depth_max` 를 넘으면 잘라낸다 — `core.mjs:1957`
- 상한 초과는 `orchestrate` 자식에만 검사된다 — `core.mjs:1060-1061`
  (`if (t.profile === "orchestrate" && ctx.baseDepth + 1 > ctx.depthCap) { errors.push(issue("depth_exceeded", ...)) }`)

즉 d2 는 기본 예산(`depth_default=2`) 안에 들어오고, `depth_max=3` 보다 작으므로 `depth_exceeded` 가 날 자리가 아니다. `g1/g2/h1/h2` 가 모두 정상 실행된 것과 일치한다.

**[추측] 표시** — 위 표는 depth 배정 **규칙**의 근거다. `g1/g2/h1/h2` 가 "실행 시점에 depth=2 로 기록됐다"는 사실 자체는 보고에 depth 값이 없어 **미확인**이다. 또한 h1/h2 는 branch-b 보고상 자체 하위 Run 을 만들지 않은 **Task** 이므로, 이들을 d2 로 부르는 것은 "d1 Run 이 만든 손자 계층"이라는 구조적 호칭이다(코드상 depth 는 Run 에만 붙는다).

---

## 5. 확인된 사실 / 미확인 / 누락

### 5-1. 확인된 사실 (이 저장소에서 직접 검증)

**A. branch-a 가 인용한 Parallel-Sisyphus 규칙 3건 — 줄 번호 확인됨**

| 주장 | 인용 | 내용 |
|---|---|---|
| 계획표 보고 생략 후 즉시 `ps_start` | `.opencode/agents/Parallel-Sisyphus.md:101` | 부모 목표와 같은 Task 는 계획표 보고(7단계)를 건너뛰고 곧바로 `ps_start` |
| 하위 `write` Task 는 `write_scope` 필수·상위 범위 내 | `.opencode/agents/Parallel-Sisyphus.md:102` | `write_scope` 가 필수이고 상위 `write_scope` 안이어야 함. `[write_scope_outside_parent]` 면 범위를 좁혀 재계획 |
| wave 마다 progress 금지, milestone 일 때만 | `.opencode/agents/Parallel-Sisyphus.md:105` | wave 진행은 자동 통지. `progress` 는 `milestones` 가 있고 그 단계에 도달했을 때만 `milestone=` 과 함께 |
| (보조) stop 시 60초 내 정리 | `.opencode/agents/Parallel-Sisyphus.md:106` | stop 지시를 받으면 60초 안에 하위 Run 을 정리하고 `failed`/`done` 보고 |

**B. branch-b 가 인용한 Parallel-Worker 규칙 5건 — 줄 번호 확인됨**

| 주장 | 인용 | 내용 |
|---|---|---|
| 완료 판정은 직접 확인 후 done/failed | `.opencode/agents/Parallel-Worker.md:29` | 완료 기준을 직접 확인(파일 재읽기/명령)하고 만족하면 `done`, 아니면 `failed` |
| 보고는 도구로, 보고 파일 생성 금지 | `.opencode/agents/Parallel-Worker.md:34` | `status.json`·`result.json`·`mailbox.json` 같은 파일을 만들지 않는다 |
| 단계 보고는 milestone 단위 | `.opencode/agents/Parallel-Worker.md:26` | `milestones` 가 있을 때만 `ps_report(kind="progress", milestone=...)` |
| (보조) stop 60초 | `.opencode/agents/Parallel-Worker.md:28` | 60초 안에 정리 후 `failed`/`done` |
| (보조) 최종 답변 1~2문장 | `.opencode/agents/Parallel-Worker.md:37` | 상세는 `ps_report` text 와 산출물 파일에 |

**C. branch-a 가 인용한 core.mjs 사실 5건 — 전부 확인됨**

| 주장 | 인용 | 내용 |
|---|---|---|
| `PROFILES` 에 `orchestrate` 포함 | `core.mjs:39` | `read`/`write`/`verify`/`orchestrate` |
| `ps_*` 는 `orchestrate` 에서만 허용 | `core.mjs:207` | `ps_plan`/`ps_start`/`ps_wait`/`ps_control`/`ps_view` |
| depth 기본 2 / 최대 3 | `core.mjs:58`, `core.mjs:59` | `depth_default: 2`, `depth_max: 3` |
| `depth_exceeded` 판정 | `core.mjs:1060-1061` | `orchestrate` 자식이 상한 초과일 때만 |
| `parentRun = ownerRun.id` | `core.mjs:2064` | `parentRun: ownerRun ? ownerRun.id : null` |
| `ps_start` plan id 당 idempotent | `core.mjs:2025`, `core.mjs:2038`, `core.mjs:2044` | 같은 plan 재호출 시 기존 `runId` + `existing: true` |

**D. branch-b 가 인용한 plugin-hooks.mjs 결선 3곳 — 전부 확인됨**

| 주장 | 인용 | 내용 |
|---|---|---|
| sid 확정 후 `ensure(sid)` | `.opencode/plugins/parallel-sisyphus/plugin-hooks.mjs:173-174` | `const sid = input?.sessionID; await ensure(sid);` |
| `core.guard(sid, tool, args)` | `plugin-hooks.mjs:177` | `verdict = core.guard(sid, input.tool, output?.args || {});` |
| `allow === false` → throw | `plugin-hooks.mjs:183` | `if (verdict && verdict.allow === false) throw new Error(...)` |
| guard 예외 시 fail-closed | `plugin-hooks.mjs:180` | `if (isRestricted(sid)) throw new Error("... internal error, call refused")` |
| `parentID` 조상 체인 lookup | `plugin-hooks.mjs:85`, `plugin-hooks.mjs:89-90`, `plugin-hooks.mjs:121` | `let cur = self.parentID` → `core.psContext?.(cur)` → `core.registerFork(sid, { via: "ancestor" })` |
| 제한 세션 판정 | `plugin-hooks.mjs:100`, `plugin-hooks.mjs:102` | `known()`, `isRestricted()` |

**E. 읽기 전용 강제 — branch-a/b 의 "파일 쓰기 0건" 과 정합**

- `core.mjs:197` — 기본 규칙이 `deny("*")` + `ps_report`/`ps_ask`/`read`/`grep`/`glob` 만 허용
- `core.mjs:198` — `write` profile 일 때만 `edit`/`write`/`bash` 추가
- `core.mjs:201-205` — 비-write 는 읽기 전용 bash 패턴만 허용, `SHELL_META`/`--output`/`--pre` 는 deny
- 따라서 `read_only=true` 하위 Run 의 Task 가 파일을 쓰거나 셸 파이프를 쓰는 것은 코드 수준에서 차단된다. branch-a/b 의 "쓰기 0건" 은 이 규칙과 모순되지 않는다.

**F. 워크트리 상태 (실측)**

`git status --porcelain` 실행 결과, 이 Run 이전부터 존재하던 변경이 남아 있다:

```
 M .opencode/plugins/parallel-sisyphus/lease.mjs
 M .opencode/plugins/parallel-sisyphus/test/core.fix2.test.mjs
 M .opencode/plugins/parallel-sisyphus/test/core.integrate.test.mjs
 M .opencode/plugins/parallel-sisyphus/test/e2e-multi-tui.mjs
 M .opencode/plugins/parallel-sisyphus/tools.mjs
 M README.md
 D config/parallel-worker.jsonc
 M docs/01-model-and-versions.md
 D scripts/parallel-sisyphus-db.py
 D scripts/parallel-sisyphus.ps1
 D scripts/tests/test-parallel-sisyphus-start.ps1
?? .archify/
?? docs/2026-11-12-parallel-sisyphus-p2-p5-feasibility.md
?? docs/2026-11-12-parallel-sisyphus-receipts-verification.md
?? docs/2026-11-12-parallel-sisyphus-rigor-research.md
```

branch-a 의 verify Task 가 `failed` 로 끝난 원인은 코드가 아니라 **이 잔재**다. 검증 기준이 "변경 없음"이면 워크트리가 이미 더러우므로 성립하지 않는다. 이번 Run 의 쓰기는 아니며(하위 Task 는 전부 `read` profile), branch-a 도 같은 결론을 [추측] 으로 표시했다. 이 문서 작성 시점에도 `docs/2026-11-12-parallel-sisyphus-grandchild-evidence.md` 는 존재하지 않았고(작성 전 확인), 새로 생성한 유일한 파일이다.

### 5-2. 미확인 (근거 없음 — 코드/보고로 확정 못 함)

1. branch-a 하위 Run 의 최종 상태(`run_done` 여부, `done_unverified` 여부) — 보고에 없음.
2. `ps_wait` 의 실제 호출 여부·인자·횟수 — 양쪽 보고 모두 명시 없음.
3. `g1/g2/h1/h2` 실행 시점의 기록된 depth 값 — 보고에 depth 필드 없음.
4. verify Task 의 id, 그리고 그 실패가 `run_done` 상태에 어떤 영향을 줬는지 — id·상태 전이 모두 누락.
5. branch-a 보고가 언급한 "guard 가 셸 파이프도 차단" 은 코드상 `SHELL_META` deny(`core.mjs:204`)와 정합하지만, 해당 Task 가 실제로 어떤 명령을 거부당했는지는 보고에 없다.

### 5-3. 누락 목록

| 항목 | 상태 |
|---|---|
| branch-a verify Task 의 Task id | 누락 (상태 `failed` 만 있음) |
| branch-a 하위 Run 의 최종 Run 상태 | 누락 |
| branch-a 의 grandchild Task 별 비용 | 누락 (합계 $0.05 만 있음) |
| `ps_wait` 호출 기록 | 누락 (양쪽) |
| 하위 Run 의 depth 실측값 | 누락 (양쪽) |
| branch-a/b 의 wave 시각·순서 (wave 번호만 있음) | 부분 누락 |

---

## 6. 결론

- 요구된 `done_when` 충족: 문서 존재 + 하위 Run id 2개(`..._4`, `..._5`) + grandchild Task id 4개(`g1`,`g2`,`h1`,`h2`) + 각 상태 표기.
- 3단계 구조는 **코드 규칙으로는** 성립한다: `orchestrate` 만 `ps_*` 를 갖고(`core.mjs:207`), Run depth 는 부모+1 로 매겨지며(`core.mjs:2062`), 기본 상한 2/최대 3(`core.mjs:58-59`) 안에서 손자 계층(d2)이 허용된다.
- 3단계 구조가 **이번 실제 실행에서** 그 depth 값으로 기록됐다는 증거는 이번 입력에 없다. 그 부분은 `미확인`으로 남긴다.
- branch-a 의 verify 실패는 코드 결함이 아니라 워크트리 잔재 때문이며, 읽기 전용 Run 의 검증 기준을 "git diff 무변화"에서 "이 Run 소유 파일 무변화"로 바꾸는 결정이 필요하다(§5-1 F).
