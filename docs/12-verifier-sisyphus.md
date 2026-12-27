# 12. Verifier-Team-Lead 루프 제어 (v3)

> v3 설계: [`docs/2026-11-19-verifier-loop-v3-design.md`](2026-11-19-verifier-loop-v3-design.md). 과거 설계: [`docs/2026-11-18-verifier-sisyphus-design.md`](2026-11-18-verifier-sisyphus-design.md). 이 문서는 운영 안내다. 파일명은 기존 링크 호환을 위해 유지한다.

## 무엇인가

`Verifier-Team-Lead` 는 `TASK` 와 조건 검증을 실행하는 primary 에이전트다. 기존 `Verifier-Team-Lead` + `Verifier-Team-Member` + `verifier-team-loop` skill을 그대로 쓰고, 여기에 **`verifier-loop-controller` v3 플러그인**을 붙인다.

- 새 primary 에이전트를 만들지 않는다.
- 새 검증 에이전트를 만들지 않는다.
- 작업자와 검증자는 리드의 `task` 호출로 보낸다.
- 리드는 파일을 만들지 않는다 (`edit: false`, `write: false`, `permission.edit: deny`).
- 루프 상태는 `.opencode/state/verifier-team-loop/<run_id>/ledger.json` 과 도구 인자로만 결정한다. 컨트롤러는 대화 텍스트, 체크리스트 산문, `VERDICT:` 줄을 읽지 않는다.

## 왜 존재하나

리드가 조건을 남겨둔 채 "보고"하고 멈추는 문제를 막기 위해서다. 프롬프트만으로는 막을 수 없다. 리드가 todo를 비우면 기존 TODO CONTINUATION이 "할 일이 없다"고 판단하기 때문이다.

컨트롤러는 **조건 원장(ledger)** 을 소유하고, 훅으로 다음을 강제한다.

- 열린 조건이 있는데 todo를 비우거나 `cancelled`로 바꾸는 것
- 검증자 수와 조건 수가 다른 것
- work가 실행 중인데 검증자를 보내는 것
- 검증 전에 적용하는 것
- `verifier_loop_report` 전에 최종 보고하는 것
- 사용자 승인 없이 0조건으로 여는 것

## 선행 조건

- `Verifier-Team-Member` 가 설치되어 있어야 한다 (`scripts/install-verifier-team-loop.ps1`).
- `verifier-loop-controller.js` v3 플러그인이 로드되어야 한다.
- 하나라도 없으면 리드는 "컨트롤러 사용 불가"로 보고하고 완료를 주장하지 않는다.

## 입력

```text
TASK: <한 문장으로 만들거나 해야 하는 일>
COND: <합격 조건 1>
COND: <합격 조건 2>
```

- `TASK` 가 없으면 한 번 묻고 기다린다.
- 조건은 리드가 `verifier_loop_open({ task, conditions: [...] })` 로 넘긴 배열이다. 컨트롤러는 `COND:` 줄을 파싱하지 않는다.
- 조건 상한은 트랙별로 다르다. Verifier-Team-Lead(트랙 (a))는 5개다 (`verifier-loop-controller.js` 의 `MAX_CONDITIONS = 5`). Verifier-Sisyphus(트랙 (b))는 5개 상한을 쓰지 않고 엔진 상한을 쓴다 (`verifier-engine/core.mjs` 의 `tree_task_max = 30`).

### 0조건 규칙

조건 0개는 **사용자의 명시적 구조화 승인**이 있을 때만 허용한다.

```json
{
  "task": "문서만 갱신한다",
  "conditions": [],
  "zero_authorized": true,
  "zero_reason": "사용자가 검증 생략을 명시적으로 승인함"
}
```

- `zero_authorized` 가 `true` 가 아니거나 `zero_reason` 이 비어 있으면 `zero_not_authorized` 로 거부한다 (`:710-715`).
- 리드는 대화 문맥에서 "0개 같다"고 추론하지 않는다. 사용자가 명시하지 않았으면 한 번 묻는다.
- 승인 값은 원장에 `zero_authorized_by_user`, `zero_reason`, `verification_skipped` 로 남는다 (`:748-750`).
- 0조건이면 work가 끝난 뒤 verifier 없이 report 단계로 간다.

## 실행 방법

```powershell
opencode run --agent Verifier-Team-Lead "TASK: 로그인 API에 rate limit 추가 COND: npm test -- auth/rate-limit.test.ts 가 종료 코드 0으로 끝난다"
```

## 무슨 일이 일어나나

1. 리드가 `verifier_loop_open(task, conditions)` 를 호출한다. 원장과 `run_id` 가 만들어진다.
2. 리드가 `verifier_loop_next(run_id)` 로 정확한 다음 호출을 받는다. work 단계면 worker task 프롬프트가 온다.
3. worker task의 첫 줄은 VTL work envelope다. 컨트롤러가 이를 검사하고 work unit을 `running` 으로 기록한다.
4. 리드가 `verifier_loop_wait` 로 기다린다. worker가 끝나면 `afterHook` 이 unit을 `done` 으로 바꾼다.
5. 리드가 `verifier_loop_next` 를 다시 호출한다. ready 조건 전원이 나오면 `begin_dispatch` 를 호출한다.
6. `begin_dispatch` 가 배치를 고정하고 조건당 verify task 프롬프트 1개를 발급한다. 각 프롬프트의 첫 줄은 VTL verify envelope이고, 조건별 `token` 이 들어 있다.
7. 검증자는 체크리스트를 쓰고 `verifier_loop_record_verdict({ run_id, condition_id, token, verdict: "PASS"|"FAIL", reason })` 를 호출한다. 컨트롤러는 이 도구 호출만 판정으로 인정한다.
8. FAIL이면 round를 올리고 **모든 조건**을 다시 검증한다. PASS였던 조건도 token과 verdict를 지우고 새 라운드에서 다시 본다.
9. 모든 조건이 pass이면 apply 단계로 간다. apply task도 VTL work envelope를 쓰고, 완료되면 `applied=true` 가 된다.
10. 리드가 `verifier_loop_report` 를 호출한다. `can_report=true` 이고 `complete=true` 일 때만 최종 보고를 쓴다.

## VTL envelope

모든 디스패치 task의 첫 비어 있지 않은 줄은 정확히 하나의 JSON 줄이다.

모든 task 호출은 `load_skills: ["fable-method"]` 를 포함해야 한다. 글로벌 fable-method 가드는 이 항목이 없는 task 호출을 실행 전에 차단한다.

```text
VTL: {"v":1,"run_id":"vtl-20261119-052036","phase":"work","condition":null,"token":""}
VTL: {"v":1,"run_id":"vtl-20261119-052036","phase":"verify","condition":"C1","token":"<uuid>"}
```

- `v` 는 숫자 1이다.
- `run_id` 는 활성 원장의 `run_id` 와 같아야 한다. 다르면 `run_mismatch`.
- `phase` 는 `work` 또는 `verify` 다.
- `condition` 은 work에서 `null`, verify에서 `C<digits>` 다.
- `token` 은 verify에서 dispatch 시 발급한 값과 정확히 같아야 한다.
- VTL 줄이 없거나 JSON이 깨지면 task는 실행 전에 차단된다 (`missing_envelope` 또는 `invalid_json`).

파서와 검증은 `parseEnvelope` (`:177-235`), before 훅의 phase/토큰 검사는 `:1132-1213` 에 있다.

## 게이트

| 게이트 | 동작 | 근거 |
|---|---|---|
| Zero | `zero_authorized:true` + 비어 있지 않은 `zero_reason` 없이는 0조건 거부 | `:770-778` |
| One condition = one verifier | ready 전원이 배치에 없으면 `missing_conditions`, 여분은 `extra_conditions` | `:896-911` |
| 중복 검증자 | 같은 조건의 두 번째 verify 또는 verdict는 `condition_not_verifiable` (재시도는 stale inflight만 해제) | `:950-957`, `:1187-1202` |
| Work barrier | running work unit이 있으면 dispatch는 거부된다 (`wrong_phase` 또는 `work_barrier`) | `:880-890` |
| Full re-verification | FAIL 시 round++ 후 모든 조건 pending 초기화 | `:498-532` |
| Verdict | `PASS`/`FAIL` 정확히, token 일치, 열린 배치 소속만 기록 | `:937-975` |
| Apply | phase가 `apply` 이고 모든 조건 pass, `applied=false` 일 때만 work 허용 | `:1163-1176` |
| Report | 모든 조건 terminal + pass/fail 체크리스트 존재일 때만 `can_report` | `:1027-1066` |
| Complete | `can_report` + all pass + (`applied` 또는 zero) | `:1046` |
| Stop | `USER_STOP` 파일 또는 `VTL_USER_STOP=1` 필요 | `:1069-1093` |
| Todo | 열린 조건을 지우거나 미종료 조건을 `completed`/`cancelled` 로 바꾸면 거부 | `:1104-1122` |
| VTL-only | active 원장이 없는 세션은 inert. VTL 세션의 잘못된 envelope는 fail-closed | `:1095-1097`, `:1132-1140` |

v2는 `beforeHook` 에서 work를 기록했고, task가 실행 전에 차단되면 `afterHook` 이 오지 않아 inflight가 영구히 남았다. 조건은 pending에 고정됐고 검증자는 0명 실행됐다.

v3는 work 회계를 시작/완료/실패로 분리한다.

- `beforeHook` 은 task를 통과시키기 전에 running unit과 inflight를 쓴다 (`:1151-1159`).
- `afterHook` 은 실행이 끝난 unit을 `done` 으로 바꾸고 inflight를 지운다 (`:1215-1236`).
- `reconcile` 은 `VTL_WORK_TIMEOUT_MS` (기본 10분)를 넘긴 running unit을 `failed`/`timeout` 으로 바꾸고 inflight를 제거한다 (`:412-424`).
- 준비 판정은 dispatched/completed 카운터가 아니라 실제 unit 상태를 본다 (`:469-484`).

**2026-11-19 live 실패와 수정.** 첫 work task가 fable-method 가드에 의해 VTL before 훅 **뒤에서** 차단됐다. unit은 `running` 으로 남았고, 재시도가 성공해도 `verifier_loop_next` 는 계속 `wait` 을 돌려줬다 (`vtl-20261119-070307`, `vtl-20261119-081627`). 이제 세 구조 규칙이 같은 상황을 닫는다.

- **재dispatch 대체.** phase `workers` 에서 새 work task가 들어오면 다른 running unit을 `failed`/`superseded` 로 닫고 inflight를 지운다 (`releaseSupersededWork`, `:382-396`, 호출 `:1147-1150`). dispatch가 동기이므로 이전 호출이 아직 실행 중일 수 없다.
- **고아 정리.** inflight 항목이 없는 running unit은 `reconcile` 이 `failed`/`orphaned` 로 닫는다 (`:456-468`).
- **verify/apply 재시도.** 같은 조건의 verify 재시도는 이전 inflight를 풀고 `retryable` 로 돌린다 (`:1187-1202`). apply 재시도는 이전 apply inflight를 지운다 (`:1167-1170`).

회귀 테스트는 두 개다. `F.bug01_before_without_after` 는 after가 오지 않는 timeout 경로, `F2.bug01_blocked_first_call` 은 live 순서(차단 → 재시도 → barrier 유지 → verify 재시도)를 고정한다.

## 세션 격리

- `findActiveBySession` 은 현재 세션의 active 원장만 찾는다 (`:313-341`).
- active 원장이 없으면 before/after/idle 훅은 즉시 반환한다 (`:1036-1037`, `:1133-1134`, `:1184-1185`).
- 따라서 일반 OpenCode 세션은 컨트롤러의 영향을 받지 않는다. 테스트 G가 확인한다.
- VTL 세션 안에서는 envelope 오류가 task 실행 전에 차단된다. fail-closed다.

## 한계

- **조건 상한은 트랙별이다.** 리드(트랙 (a))는 5개(`MAX_CONDITIONS`), Verifier-Sisyphus(트랙 (b))는 엔진 상한을 쓴다. 엔진 상한은 동시 15(`global_limit`), 트리 30(`tree_task_max`), live 45(`max_live_sessions`)다. 5개를 넘기면 리드는 `invalid_conditions` 로 거부하고, Sisyphus는 엔진 상한까지 허용한다. 초과 요청은 조용히 자르지 않고 상한과 승인 필요를 보고한다.
- **최대 3라운드.** 3라운드 후에도 실패하면 `blocked` 로 보고한다.
- **`verifier_loop_wait` 상한 600초.** 더 오래 걸리면 timeout 이벤트가 오므로 다시 호출한다.
- **이미 보낸 텍스트는 지울 수 없다.** 컨트롤러는 조기 보고 후에도 작업을 계속하지만, 화면의 문장을 회수하지는 못한다. `wait` 가 턴을 붙잡아 이 창을 줄인다.
- **쓰기 범위 런타임 차단은 없다.** 작업자 프롬프트에 금지 경로를 쓰고, 작업 후 `git diff --name-only` 로 사후 확인한다.
- **체크리스트 내용은 파싱하지 않는다.** v3는 파일 존재와 크기만 본다. 체크리스트 품질은 검증자 책임이다.
- **플러그인 장애 시 fail-closed.** 원장 상태를 읽을 수 없으면 완료를 주장하지 않는다.

## 설치와 동기화

전역으로 동기화하는 파일은 네 개다.

| 파일 | 프로젝트 | 전역 |
|---|---|---|
| `verifier-loop-controller.js` | `.opencode/plugins/` | `~/.config/opencode/plugins/verifier-loop-controller.js` |
| `Verifier-Team-Lead.md` | `.opencode/agents/` | `~/.config/opencode/agents/Verifier-Team-Lead.md` |
| `Verifier-Team-Member.md` | `.opencode/agents/` | `~/.config/opencode/agents/Verifier-Team-Member.md` |
| `verifier-team-loop/SKILL.md` | `.opencode/skills/` | `~/.config/opencode/skills/verifier-team-loop/SKILL.md` |

```powershell
.\scripts\sync-global-config.ps1
.\scripts\sync-global-config.ps1 -Verify
```

`-Verify` 는 복사 없이 repo와 전역의 SHA256만 비교하고, 하나라도 다르거나 없으면 exit 1 로 끝난다. 자세한 절차와 installer 덮어쓰기 위험은 [`docs/11-verifier-team-loop.md`](11-verifier-team-loop.md) 에 있다.

**TUI 재시작.** config, plugin, skill registry는 startup에 1회 로드된다. CLI는 즉시 반영되지만 TUI는 재시작해야 한다.

## 상태

**v3 구현·하네스·live E2E 완료, 2026-11-19.** 컨트롤러 1325줄, core 9/9 + E2E 8/8 + legacy 1/1 = 18/18 PASS. 자연어 훅 27개 제거, BUG-01 두 경로와 O-02 수정. live E2E 3건(N=2 PASS, N=2 FAIL→fix→PASS, 0조건) 통과. 증거는 `tests/verifier-loop-v3/evidence/w3-*.json`, `w3-summary.md`, `w3-forbidden-grep.txt`, `live/` 에 있다. 전역 설치는 4/4 SHA256 MATCH로 검증됐다.

## 전용 엔진 (verifier-engine)

원본 `parallel-sisyphus` 는 수정하지 않는다. 대신 복제본을 별도 엔진으로 쓴다. 도구 이름, journal 경로, 환경변수, 싱글톤 키, 자식 세션 metadata 키를 모두 분리했다.

| 항목 | 원본 | 복제본 |
|---|---|---|
| 도구 이름 | `ps_*` | `vs_*` |
| 실행 폴더 | `.opencode/plugins/parallel-sisyphus/` | `.opencode/plugins/verifier-engine/` |
| journal 경로 | `<data>/opencode/parallel-sisyphus/<hash>` | `<data>/opencode/verifier-engine/<hash>` |
| 환경변수 | `PS_JOURNAL_DIR` 등 4개 | `VS_JOURNAL_DIR` 등 4개 |
| 싱글톤 키 | `parallel-sisyphus.singleton.v1` | `verifier-engine.singleton.v1` |
| 자식 metadata 키 | `ps` | `ve` |
| 원본 수정 | - | 0줄 |

metadata 키를 분리한 이유: 같은 키를 쓰면 원본 플러그인이 복제본의 자식 세션을 자기 Task 로 인식하고 `vs_report` 를 차단한다.

| 게이트 | 동작 | 근거 |
|---|---|---|
| G1 `can_report` | snapshot, `vs_wait` 이벤트, 보고서 렌더에 노출 | `core.mjs:4281`, `:998`, `:1338`, `render.mjs:771` |
| G2 취소 동의 | `vs_control` 의 `cancel` 은 `opts.confirmed: true` 필요 | `core.mjs:2867` |
| G3 재시도 해시 | 직전과 같은 프롬프트면 `same_prompt` 로 거부 | `core.mjs:3441` |
| G4 compaction | 부모 세션에 복구 문장 1줄 주입 | `plugin-hooks.mjs:244` |

```text
TASK: create three text files under docs/evidence/example/
COND: a.txt exists and contains alpha
COND: b.txt exists and contains beta
COND: c.txt exists and contains gamma
```

검증 결과:

| 실행 | 결과 |
|---|---|
| 3조건 E2E `run_inst_fef2a6b485b04b84af3f_6` | `done`, `passed`, `accepted`, `can_report: true`, 보고 거부 0건 |
| 원본 회귀 `run_inst_f6ee906dbe69492f9ab8_11` | `done`, `passed`, `accepted`, `vs_` 간섭 0건 |

이 경로도 `COND` 1개당 검증자 1명이라는 사용자 계약은 같다. 컨트롤러 v3와 엔진은 서로 다른 실행 엔진이며, 한 run에서 섞지 않는다.

### 권한 차단 시 위임

Verifier-Sisyphus 리드의 권한은 의도적으로 제한되어 있다(`bash` 는 읽기 전용 git·rg, `edit`·`write`·`task` 거부 — `.opencode/agents/Verifier-Sisyphus.md` frontmatter). 이 차단은 정상이며 작업을 멈추거나 사용자를 다른 에이전트로 보낼 이유가 아니다.

- 요청을 수행하는 데 리드 권한 밖 작업(명령 실행, 파일 쓰기·수정 등)이 필요하면, 리드는 그 작업을 `vs_plan` 의 `Verifier-Worker` work task 로 맡기고 `vs_start` → `vs_wait` 로 이어서 운영·보고한다. 이미 Run 이 있으면 `vs_control(action="add")` 로 task 를 더한다.
- 자식 세션은 리드의 agent 권한을 물려받지 않고 엔진의 `profileRules`(`core.mjs:285`)로 실행된다: `bash` 는 허용(`allow("bash", "*")`), `edit`·`write`·`delete` 는 `constraints.read_only` 가 아닐 때 허용이다. 그래서 리드가 못 하는 명령 실행과 파일 쓰기를 맡길 수 있다.
- 계약 문구의 정본은 `.opencode/agents/Verifier-Sisyphus.md` §1a 다. 계약 테스트는 `tests/verifier-progress/contract.test.mjs` 가 확인한다.
- 스킬 워크플로(`/detective` 등)가 명령 실행·파일 쓰기를 요구해도 그 단계는 리드가 직접 하지 않고 `vs_plan` 의 `Verifier-Worker` task 로 위임한다. 스킬 절차와 vs 프로토콜이 다르다는 이유로 단계를 생략하지 않는다.
- 이 위임 경로의 live E2E 는 `tests/verifier-progress/run_e2e_permission_delegation.mjs` 가 확인한다. 전역 `~/.config/opencode/agents/Verifier-Sisyphus.md` 사본으로 `opencode run` 세션을 띄워 리드의 `vs_plan` 위임과 `Verifier-Worker` 실행을 확인한다. 실행 명령은 `node tests/verifier-progress/run_e2e_permission_delegation.mjs` 다.
- 전역 에이전트 사본이 이 문서와 같은 내용인지 확인하는 명령은 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deploy-all.ps1 -Verify -Only mirror-agents` 다.

## 감독 대기 정책 (vs_wait)

- **대기 값은 매 호출 계산한다.** 직전 엔진 판정선과 현재 시각의 차이로 `timeout_s` 를 정하고, 고정 상수를 재사용하지 않는다.
- 입력 20개와 기록 형식은 [`.opencode/instructions/vs-wait-log-format.md`](../.opencode/instructions/vs-wait-log-format.md) 를 따른다.
- 기록은 별도 파일이 아니라 세션 답변 텍스트로 남긴다.
- 작업 제한을 생략하면 기본 300초를 쓰고, 명시값이 있으면 명시값을 우선한다.
- 조건은 **충족(C)** 과 **성과 계층(G)** 두 목록으로 나눈다. G 는 6필드로 적는다.
- 설계 근거는 [`docs/2026-11-26-vs-supervision-policy.md`](2026-11-26-vs-supervision-policy.md) 다.


## 검증 하네스 연결

`scripts/verify-ubuntu-support.sh` 는 이 트랙의 회귀 검사를 포함한다. `--list` 로 19개 서브커맨드(+`--list`)를 확인하고, Verifier-Sisyphus 변경과 직접 관련된 것만 골라 실행한다.

| 서브커맨드 | 이 문서와의 관계 |
|---|---|
| `arch-both` | `verifier-loop-controller.js` + `verifier-engine/core.mjs` 의 two-phase invariant 9/9 를 현재 트리와 클린 복사에서 확인 |
| `engine-hardening` | `BOOKKEEPING_STATUS_FORM` 의 `:`/`;` 분할 안전성과 `mergeLedgerEvents` 의 lost update 0 |
| `behavior-e2e` | `.test/_e2e.js` 6개 이상 + timeout 없는 bash 거부 |
| `global-runtime` | `/tmp` 에서 behavior plugin origin 4개 + import 4/4 |
| `sandbox-onboarding` | 전역 config 트리만 복사한 샌드박스에서 `debug config`/`agent list`/`debug skill` rc0 |

각 실행은 `PASS <name>` 또는 `FAIL <name>: <reason>` 한 줄과 exit 0/1 을 낸다. 상세: [`docs/2026-11-27-ubuntu-port.md`](2026-11-27-ubuntu-port.md) §8.