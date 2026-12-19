# Parallel-Sisyphus 역할 없는 재귀 트리 설계

- 작성일: 2026-11-13
- 상태: **Approved (설계 승인, 프로덕션 구현 전)**
- 대체 문서: `docs/2026-11-12-parallel-sisyphus-recursive-tree-design.md` (삭제됨)
- 범위: `Parallel-Sisyphus`에서 read/write/verify/orchestrate 역할을 제거하고, 모든 노드에 동일한 도구 권한과 자식 생성 권한을 부여하는 설계
- 프로덕션 코드 수정: 이 문서 작성 시점에는 없음

---

## 1. 승인된 결정

1. **역할 제거**
   - `read`, `write`, `verify`, `orchestrate` profile을 제거한다.
   - `task.profile` 입력 필드를 제거한다.
   - `PROFILES`, `profileRules`, `ownerProfile` 검사 로직을 제거한다.

2. **모든 노드에 동일한 도구 권한**
   - 파일 읽기: `read`, `grep`, `glob`
   - 파일 생성·수정: `edit`, `write`
   - 파일 삭제: `delete` 도구 또는 동등한 삭제 도구
   - 명령 실행: `bash` (허용 목록 기반)
   - 오케스트레이션: `ps_plan`, `ps_start`, `ps_wait`, `ps_control`, `ps_view`

3. **모든 노드의 자식 생성**
   - `can_spawn` 같은 별도 허용 플래그를 두지 않는다.
   - 모든 노드는 자식을 만들 수 있다.
   - `orchestrate`는 별도 역할이 아니라 모든 노드가 수행할 수 있는 동작이 된다.

4. **조회 범위**
   - 자기 자신 조회 가능
   - 자식·손자·증손자 조회 가능
   - 부모·조상·최상위 노드 조회 불가
   - 형제·사촌·관계없는 노드 조회 불가
   - 파일 공유는 허용한다. 형제가 형제의 파일을 읽는 것은 막지 않는다.

5. **제어 범위**
   - 직접 소유한 자식만 제어할 수 있다.
   - 부모는 손자를 직접 제어할 수 없다.
   - 부모가 손자에게 전달하려면 자식을 통해 전달해야 한다.
   - 이 동작은 현재 코드와 일치하므로 변경하지 않는다.

6. **감시 코드 보호**
   - 부모·조상이 만든 감시 코드는 자식이 수정·삭제할 수 없다.
   - 감시 코드는 프로젝트 작업 폴더 밖의 별도 디렉터리에 둔다.
   - 실행 중 정책은 메모리에 고정한다.
   - 시작 시 해시를 검증한다.
   - 자식의 파일·bash 접근은 프로젝트 작업 폴더로 제한한다.

7. **검증 독립성**
   - 검증 전 코드와 테스트를 스냅샷으로 고정한다.
   - 검증자는 읽기 전용 스냅샷에서 실행한다.
   - 코드 해시, 테스트 해시, 명령, 종료 코드, 출력 해시를 기록한다.
   - 테스트 파일 해시가 기준과 다르면 검증 실패다.

8. **동시 쓰기**
   - 파일별 잠금과 `base_hash` 기반 충돌 감지를 사용한다.
   - 같은 파일을 동시에 수정하면 나중 요청을 거부하고 재적용하게 한다.

9. **Bash 정책**
   - 파일 CRUD는 전용 도구로 수행한다.
   - bash는 허용 목록에 있는 읽기·테스트·빌드 명령만 실행한다.
   - 임의 셸 실행은 이 설계의 범위가 아니다. 임의 셸을 허용하면 파일·감시 코드 보호가 성립하지 않는다.

10. **자식 수·비용 상한**
    - 사용자가 문제 5로 치지 않기로 했으므로 이 설계의 필수 요구가 아니다.
    - 구현 시 선택적 상한은 별도 설정으로 남길 수 있다.

11. **하위 실패 전파**
    - 자식·손자 실패는 부모 완료를 막는다.
    - `retry`, `cancel`, `adopt`로 해소한 뒤에만 부모가 완료될 수 있다.

---

## 2. 확인된 현재 동작

### 2.1 부모-손자 제어

현재 `ps_control`은 Run 소유자만 허용한다.

```js
// .opencode/plugins/parallel-sisyphus/core.mjs:2749
if (!owns(caller, run)) return fail(canView(caller, run) ? "not_owner" : "out_of_scope");
```

- 부모는 자기 자식 Run의 소유자다.
- 할아버지는 손자 Run의 소유자가 아니다.
- 따라서 할아버지가 손자를 직접 제어하면 `not_owner`다.
- 기존 테스트도 같은 동작을 고정한다: `test/core.control.test.mjs:430`.

**결론:** 부모-손자 제어 제한은 이미 요구대로다. 변경하지 않는다.

### 2.2 조회 방향

현재 `canView`는 “호출자가 대상의 조상인가”를 검사한다.

```js
// core.mjs:2681-2682
const owns = (caller, run) => isNonEmptyString(caller) && run.owner === caller;
const canView = (caller, run) => isNonEmptyString(caller) && ownerChain(run).includes(caller);
```

- 부모는 자식·손자를 볼 수 있다.
- 자식은 부모를 볼 수 없다.
- 형제는 서로를 볼 수 없다.
- 최상위는 전체를 볼 수 있다.

**결론:** 방향은 요구와 같다. `ownerChain`의 32단계 제한만 제거한다.

---

## 3. 아키텍처

### 3.1 Node와 Run

- 하나의 Task 세션이 하나의 Node다.
- 부모 Run의 Task가 자식 Run을 소유한다.
- `root`, `parentRun`, `owner`로 트리를 구성한다.
- `depth`는 표시용으로만 유지한다. 깊이로 계획·실행·조회를 거부하지 않는다.

### 3.2 공통 도구 집합

모든 Node는 같은 도구 집합을 받는다.

```text
read, grep, glob
edit, write, delete
bash (allowlist)
ps_plan, ps_start, ps_wait, ps_control, ps_view
```

`ps_control`은 소유자만 실행할 수 있다. 도구가 모든 Node에 열려 있어도 **권한 검사는 남는다.**

### 3.3 감시 코드 디렉터리

감시 코드는 프로젝트 작업 폴더 밖에 둔다.

Windows:

```text
%LOCALAPPDATA%\opencode-guard\<workspace-hash>\
  supervisor.mjs
  policy.json
  manifest.json
```

Linux:

```text
~/.local/share/opencode-guard/<workspace-hash>/
  supervisor.mjs
  policy.json
  manifest.json
```

규칙:

- 자식의 파일 도구는 프로젝트 작업 폴더만 접근한다.
- 자식의 bash는 프로젝트 밖 경로를 읽거나 쓰지 못한다.
- 감시 코드 경로는 자식에게 노출하지 않는다.
- 부모가 자식용 감시 코드를 만들 때도 guard 디렉터리에 만든다.

### 3.4 메모리 정책

감시 정책은 매 도구 호출마다 파일에서 읽지 않는다.

```text
시작 시:
  policy.json 읽기
  manifest.json 읽기
  해시 검증
  정책을 메모리 객체로 변환

도구 호출 시:
  메모리 정책으로만 판정
```

이렇게 하면 자식이 `policy.json`을 수정해도 현재 실행 중인 정책은 바뀌지 않는다.

### 3.5 시작 시 해시 검증

`manifest.json`에 감시 코드와 정책 파일의 SHA-256을 기록한다.

```json
{
  "workspace": "<hash>",
  "files": {
    "supervisor.mjs": "<sha256>",
    "policy.json": "<sha256>"
  }
}
```

시작 시:

- 해시가 같으면 실행
- 해시가 다르면 실행 거부 또는 안전 모드
- 원본 복원 정책은 별도 설정

### 3.6 조상 감시 코드 불변성

각 Node는 다음 목록을 상속한다.

```text
ancestor_guard_paths = [
  { path, hash, owner, created_at },
  ...
]
```

`edit`, `write`, `delete` 요청 시:

1. 대상 경로를 절대 경로로 정규화한다.
2. 프로젝트 작업 폴더 밖이면 거부한다.
3. `ancestor_guard_paths`에 포함되면 거부한다.
4. 해시가 다르면 거부한다.
5. 아니면 허용한다.

자식은 자기 자식용 감시 코드를 새로 만들 수 있다.  
자식은 조상의 감시 코드를 읽거나 수정할 수 없다.

### 3.7 검증 스냅샷

검증 절차:

1. 코드와 테스트를 스냅샷으로 고정한다.
   - git commit
   - 별도 폴더 복사
   - 읽기 전용 worktree
2. 스냅샷의 파일 해시를 기록한다.
3. 검증자는 스냅샷에서만 테스트를 실행한다.
4. 검증 결과에 다음을 기록한다.
   - `snapshot_id`
   - 코드 해시
   - 테스트 파일 해시
   - 실행 명령
   - 종료 코드
   - 출력 해시
5. 부모는 테스트 파일 해시가 기준과 같은지 확인한다.
6. 테스트를 고쳐야 하면 검증 전에 별도 write 작업으로 처리하고 다시 스냅샷을 만든다.

### 3.8 동시 쓰기

파일 쓰기 절차:

1. 파일을 읽고 현재 해시를 기록한다.
2. 쓰기 요청에 `base_hash`를 포함한다.
3. 저장 시 현재 해시와 `base_hash`를 비교한다.
4. 다르면 `write_conflict`로 거부한다.
5. 노드는 최신 파일을 다시 읽고 변경을 재적용한다.

잠금:

- 파일별 잠금
- TTL
- 작업 종료 시 해제
- 노드 종료 시 자동 해제
- 삭제에도 동일 적용

bash 쓰기는 이 잠금을 우회하므로 bash는 허용 목록 기반으로 제한한다.

---

## 4. 데이터 모델과 API

### 4.1 Task

```ts
{
  id, title, agent, prompt, done_when,
  write_scope?: string[],   // 제거 예정. 전환 기간에만 허용
  checks?: Check[],
  milestones?: string[],
  after?: string[],
  inputs?: string[],
  artifacts?: string[],
  model?: string,
  variant?: string,
  timeout_s?: number
}
```

`profile`은 없다.

### 4.2 Plan

```ts
{
  objective,
  max_concurrent,
  tasks,
  constraints?: {
    forbid_commands?: string[],
    verification?: "legacy" | "receipts",
    read_only?: boolean   // 선택적. 역할이 아니라 계획 제약
  },
  budget?: {
    max_cost_usd?: number,
    max_tasks_total?: number,
    max_nodes?: number,
    max_fanout?: number,
    max_wall_time_ms?: number
  },
  verify?: {
    commands?: string[],
    agent?: string,
    done_when?: string
  }
}
```

### 4.3 View

```ts
ps_view(mode: "status" | "tree" | "node" | "runs" | "comm" | "report", ...)
```

- `tree`: 자기 + 하위 트리 전체
- `status`: 자기 + 하위 트리 우선순위 페이지
- `node`: 자기 + 하위 트리의 단일 노드
- `report`: 자기 + 하위 트리 롤업
- 부모·조상·형제·관계없는 Run은 `out_of_scope`

### 4.4 Control

```ts
ps_control(run_id, target, action, ...)
```

- 직접 소유한 자식 Run만 가능
- 손자는 자식을 통해 전달
- 조회 가능하지만 제어 불가한 경우 `not_owner`

### 4.5 오류 코드

추가:

- `guard_path_denied`
- `guard_hash_mismatch`
- `write_conflict`
- `snapshot_required`
- `verification_tampered`
- `subtree_unresolved`

제거:

- `depth_exceeded`
- `owner_profile_read`
- `write_scope_required` (전환 기간 후)

---

## 5. Agent 설정 정리

역할 제거는 코어만 고쳐서 끝나지 않는다. Agent 설정도 같이 바꾼다.

| 파일 | 현재 | 변경 |
|---|---|---|
| `verifier.md` | `edit: false` | `edit` 허용. 검증 독립성은 스냅샷으로 보장 |
| `Parallel-Worker.md` | `task: deny`, `call_omo_agent: deny` | `task` deny 제거. `ps_*` 허용 |
| `Parallel-Sisyphus.md` | `edit: deny`, `write: deny`, `tools: "*": false` | `edit`/`write` 허용. 전체 도구 명시 |
| `tools.mjs` | `profile` enum | `profile` 제거 |
| `core.mjs` | `PROFILES`, `profileRules`, `ownerProfile` | 제거 또는 `uniformRules`로 대체 |
| `core.control.test.mjs` | profile/depth 테스트 | 공통 도구·조회·제어 테스트로 교체 |

전환 기간:

- 기존 plan의 `profile`은 한 릴리스 동안 경고 후 무시할 수 있다.
- 새 plan은 `profile`을 보내지 않는다.
- 엄격 모드에서는 `profile`이 있으면 `schema_invalid`로 거부한다.

---

## 6. 마이그레이션 순서

1. **감시 코드 보호**
   - guard 디렉터리
   - 메모리 정책
   - 시작 시 해시
   - 경로 제한

2. **공통 도구 + 역할 제거**
   - `tools.mjs` schema
   - `core.mjs` `PROFILES`/`profileRules`/`ownerProfile`
   - agent 설정
   - 테스트·문서

3. **조회/제어**
   - `ownerChain` 32 cap 제거
   - `ps_view` 모든 Node 허용
   - 자기 + 하위 트리 테스트
   - 직접 자식 제어 테스트

4. **검증 스냅샷**
   - snapshot 생성
   - 해시 기록
   - 테스트 파일 변조 감지
   - 검증 결과 형식

5. **동시 쓰기**
   - 파일 잠금
   - `base_hash`
   - `write_conflict`
   - 삭제 잠금

6. **하위 실패 전파**
   - `subtreeHealth`
   - 부모 `done` 거부
   - `retry`/`cancel`/`adopt`

7. **문서·프롬프트·테스트**
   - `Parallel-Sisyphus.md`
   - `Parallel-Worker.md`
   - `verifier.md`
   - `docs/2026-11-06-parallel-sisyphus-v2-design.md`
   - README/AGENTS

---

## 7. 검증 계획

### 7.1 실제 코어 + 임시 프로토타입

- 모든 Node가 `ps_plan`/`ps_view`/`edit`/`write`를 사용할 수 있는가
- 모든 Node가 자식을 만들 수 있는가
- 40단계 체인이 생성되는가
- root가 40단계 전체를 조회하는가
- 중간 Node가 자기 하위만 조회하고 형제·부모는 못 보는가
- 할아버지가 손자를 직접 제어하면 `not_owner`인가
- 감시 디렉터리 밖 경로 쓰기가 거부되는가
- 하위 실패 후 부모 `done`이 거부되는가

### 7.2 스냅샷·동시 쓰기

- 스냅샷 생성 후 코드/테스트 해시 기록
- 검증자가 테스트를 고치면 `verification_tampered`
- 두 writer가 같은 `base_hash`로 쓸 때 한쪽이 `write_conflict`
- 재적용 후 성공
- 삭제도 같은 잠금 적용

### 7.3 합격 기준

- [ ] 역할 없이 모든 Node가 같은 도구를 사용한다.
- [ ] 모든 Node가 자식을 만들 수 있다.
- [ ] 40단계 체인이 동작한다.
- [ ] root가 전체를 조회한다.
- [ ] 중간 Node가 형제·부모를 조회하지 못한다.
- [ ] 할아버지가 손자를 직접 제어하지 못한다.
- [ ] 감시 코드 경로가 자식에게서 보호된다.
- [ ] 하위 실패가 부모 완료를 막는다.
- [ ] 검증 스냅샷 해시가 변조를 감지한다.
- [ ] 동시 쓰기 충돌이 감지된다.

---

## 부록 A. 검증 결과

- 실행일: 2026-11-13
- 프로토타입 경로:
  - `.opencode/state/ps-flat-spike/harness.mjs`
  - `.opencode/state/ps-flat-spike/snapshot-lease.mjs`
  - `.opencode/state/ps-flat-spike/proto/` (임시 복사본)
- 실행 명령:
  - `node .opencode/state/ps-flat-spike/harness.mjs`
  - `node .opencode/state/ps-flat-spike/snapshot-lease.mjs`
- 프로덕션 코드 수정: 없음. `proto/`는 검증 후 삭제한다.

### A.1 역할 없는 40단계 체인

Task 입력에는 `profile`도 `can_spawn`도 넣지 않았다. 프로토타입은 내부적으로 모든 Task를 `write`로 정규화하고 `write_scope: ["**"]`를 부여해 "프로젝트 전체 CRUD"를 흉내 냈다.

| 항목 | 관측 결과 |
|---|---|
| 40단계 체인 | 40 runs / 80 tasks / maxTaskDepth 40 |
| root `ps_view tree` | 40 runs / 80 tasks |
| root `ps_view status` (run_id 없음) | 80 nodes / 80 total |
| leaf의 `ps_plan` guard | `allow: true` |
| leaf의 `ps_view` guard | `allow: true` |

해석: 역할 입력 없이도 체인 생성, 자식 스폰, 전체 조회가 동작한다. 단, 프로토타입은 `profile`을 내부 기본값으로 남겼으므로 **`PROFILES` 자체를 제거한 검증은 아니다.**

### A.2 조회와 제어

| 항목 | 관측 결과 |
|---|---|
| root → sub1 조회 | `true` |
| root → grand1 조회 | `true` |
| o1 → 자기 Run 조회 | `true` |
| o1 → grand1 조회 | `true` |
| o1 → 형제 sub2 조회 | `false` |
| o1 → 조상 root 조회 | `false` |
| o1이 형제 sub2를 `ps_view` | `out_of_scope` |
| o1이 grand1을 `ps_view` | `ok` |
| o1이 root를 `ps_view` | `out_of_scope` |
| root(할아버지) → grand1 제어 | `not_owner` |
| o1(할아버지) → grand1 제어 | `not_owner` |
| sub1o(부모) → grand1 제어 | `ok` |

해석: 조회는 자기 + 하위 트리, 제어는 직접 자식만이라는 요구가 실제로 동작한다. 할아버지는 손자를 직접 제어하지 못하고, 부모는 손자를 제어할 수 있다.

### A.3 감시 경로 보호와 공통 도구

프로젝트 작업 폴더를 `%TEMP%\ps-flat-workspace`, 감시 디렉터리를 `%TEMP%\ps-flat-guard`로 두고 검사했다.

| 항목 | 관측 결과 |
|---|---|
| 프로젝트 파일 `edit` | `allow: true` |
| 프로젝트 파일 `write` | `allow: true` |
| 프로젝트 파일 `delete` | `allow: true` |
| 감시 파일 `edit` | `allow: false`, `outside write_scope` |
| 감시 파일 `delete` | `allow: false`, `outside write_scope` |
| 감시 파일 `bash cat` | `allow: false`, `protected location` |
| `ps_plan` | `allow: true` |

해석: 프로젝트 안 CRUD는 허용되고, 프로젝트 밖 감시 디렉터리는 파일 도구와 bash 양쪽에서 거부된다. 단, 이는 경로 문자열 검사이며 **OS 읽기 전용 마운트/ACL 검증은 아니다.**

### A.4 하위 실패 전파

| 항목 | 관측 결과 |
|---|---|
| 실패한 sub-run | `failed` |
| 부모 `done` | `ok: false`, `error: subtree_unresolved`, `failed: [run2]` |

해석: 하위 Run이 실패하면 부모의 `done`이 거부된다.

### A.5 스냅샷과 동시 쓰기

`snapshot-lease.mjs`는 실제 임시 파일을 만들어 검사했다.

| 항목 | 관측 결과 |
|---|---|
| 깨끗한 스냅샷 검증 | `ok: true`, `tampered: null` |
| 검증자가 테스트를 수정한 뒤 | `ok: false`, `tampered: test` |
| 오래된 `base_hash`로 쓰기 | `ok: false`, `write_conflict` |
| 최신 해시로 재적용 | `ok: true` |
| 오래된 `base_hash`로 삭제 | `ok: false`, `write_conflict` |

해석: 스냅샷 해시로 테스트 변조를 감지하고, `base_hash`로 동시 쓰기 충돌을 감지하고 재적용할 수 있다. 단, 이는 독립 스크립트 검증이며 PS 코어에 통합된 것은 아니다.

### A.6 프로토타입에서 수정한 것

임시 복사본에서만 다음을 수정했다.

- `profileRules`: 모든 profile에 `ps_*` 허용
- `normalizePlan`: `profile`이 없으면 `write`, `write_scope`가 없으면 `["**"]`로 정규화
- `WRITE_TOOLS`: `delete` 추가
- `validatePlan`: depth 판정 제거
- `inheritPlan`: depth 판정 제거
- `depthCapOf`: `Infinity`
- `ownerChain`: 32단계 제한 제거 + cycle 방지
- `overlappingWriters`: 프로토타입에서는 비활성화(잠금 계층이 대신한다는 전제)
- `report(done)`: 실패한 sub-run이 있으면 `subtree_unresolved`

### A.7 Agent 설정 감사 (적용 전 기록)

2026-11-13 에 아래 제한을 제거해 프로덕션 agent 설정에 반영했다. 이 표는 적용 전 상태를 기록한 것이다.

| 파일 | 적용 전 제한 |
|---|---|
| `verifier.md` | `edit: false` |
| `Parallel-Worker.md` | `task: deny`, `call_omo_agent: deny` |
| `Parallel-Sisyphus.md` | `edit: deny`, `write: deny`, `task: deny`, `call_omo_agent: deny` |

이 설정을 함께 바꾸지 않으면 "모든 agent CRUD/스폰"이 성립하지 않는다.

### A.8 판정과 한계

**핵심 구조는 구현 가능하다.**

| 요구 | 판정 | 근거 |
|---|---|---|
| 역할 없는 40단계 체인 | 가능 | 40 runs / 80 tasks |
| 모든 노드 자식 스폰 | 가능 | leaf `ps_plan` allow |
| 자기 + 하위 트리 조회 | 가능 | 형제·조상 `out_of_scope` |
| 직접 자식만 제어 | 가능 | 할아버지 `not_owner`, 부모 `ok` |
| 감시 경로 보호 | 조건부 가능 | 프로젝트 밖 edit/delete/bash 거부 |
| 하위 실패 전파 | 가능 | `subtree_unresolved` |
| 스냅샷 변조 감지 | 가능 | `tampered: test` |
| 동시 쓰기 충돌 감지 | 가능 | `write_conflict` |

**프로덕션 적용 전 남은 작업:**

1. `PROFILES`, `profileRules`, `ownerProfile`을 실제로 제거하고 `uniformRules`로 교체한다. 프로토타입은 `profile: write` 기본값으로 흉내만 냈다.
2. 감시 디렉터리 보호를 경로 문자열 검사가 아니라 OS 권한/읽기 전용 마운트/샌드박스로 강제한다. 같은 사용자로 실행되면 자식이 권한을 바꿀 수 있다.
3. bash 정책을 확정한다. 임의 bash를 허용하면 경로 보호와 잠금이 우회된다.
4. `subtreeHealth` 전체 모델과 `accept_subtree`/`accept_unverified` 계약을 구현한다. 프로토타입은 실패 sub-run 거부만 검증했다.
5. 스냅샷과 `base_hash` 잠금을 PS 코어에 통합한다. 현재는 독립 스크립트 검증이다.
6. `verifier.md`, `Parallel-Worker.md`, `Parallel-Sisyphus.md`를 공통 도구 설정으로 바꾼다.
7. 실제 OpenCode live 세션(모델 호출, 권한, TUI 렌더링)에서 재검증한다.
8. `ps_view tree`의 렌더링/페이지/출력 상한을 실제 도구 표면에 맞춘다.

**남은 미확인:** OS 수준 감시 코드 보호, 임의 bash 차단의 완전성, 전체 `subtreeHealth`, PS 코어에 통합된 스냅샷/잠금, live 모델 세션, agent 설정 변경 후 동작.

**승인 판단:** 설계는 구현 가능하다. 단, 프로덕션 기본값 전환은 위 8개 작업과 live 검증 이후에 한다.

---

## 부록 B. 생산 구현 결과 (2026-11-13)

### B.1 구현된 것

- `core.mjs`: uniform tool surface (`profile` is display metadata), no depth enforcement, 32-step owner chain cap removed, failed child sub-run blocks parent `done` with `subtree_unresolved`, guard honors `dataDirs.guardRoot`.
- `tools.mjs`: `profile` is optional metadata; `subtree_unresolved` error text/code added.
- `inherit.mjs`: depth checks removed; a parent without a declared `write_scope` imposes no file boundary; declared scopes still constrain children.
- `guard-store.mjs`: external guard root, in-memory policy, SHA-256 manifest verification, project/guard path checks, bash guard-path checks.
- `verify-store.mjs`: content-addressed snapshots, tamper detection, `base_hash` write/delete conflicts, per-path lease and TTL.
- Agents: `Parallel-Sisyphus.md`, `Parallel-Worker.md`, `verifier.md` now expose the uniform tool surface and `ps_*`.
- Tests: `roleless.core.test.mjs`, `roleless.integration.test.mjs`, `roleless.security.test.mjs`, `guard-store.test.mjs`, `verify-store.test.mjs`.

### B.2 검증 결과

| 회차 | 테스트 세트 | 결과 |
|---|---|---|
| 1 | `roleless.core.test.mjs` + `roleless.integration.test.mjs` | 11 pass / 0 fail |
| 2 | `roleless.security.test.mjs` + `guard-store.test.mjs` + `verify-store.test.mjs` | 39 pass / 0 fail |
| 전체 회귀 | `.opencode/plugins/parallel-sisyphus/test/*.test.mjs` | 1648 tests, 1589 pass, 0 fail, 59 skipped |

### B.3 남은 한계

1. `guard-store.mjs`는 모듈과 코어의 `dataDirs.guardRoot` 경로 검사로 구현됐지만, OS 읽기 전용 마운트/ACL/샌드박스 강제는 아직 없다.
2. `verify-store.mjs`는 모듈과 테스트로 구현됐지만, 코어의 검증 흐름에 아직 연결되지 않았다. 현재 코어는 검증 명령/증거 판정을 기존 방식으로 수행한다.
3. `subtreeHealth` 전체 모델은 아직 없다. 현재는 실패한 sub-run이 부모 `done`을 막는 최소 규칙만 구현됐다.
4. 실제 OpenCode live 세션(모델 호출, 권한, TUI)에서 재검증하지 않았다.
5. `ps_view tree`의 실제 렌더링/페이지 상한은 기존 도구 표면 검증 범위 밖이다.

**현재 상태:** 핵심 roleless 코어와 안전 모듈은 구현·테스트됐다. 프로덕션 기본값 전환은 live 검증과 위 1–3 통합 이후로 미룬다.
