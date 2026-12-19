# Parallel-Sisyphus 쓰기 프로필 오판 — 근본 수정 계획

- 작성일: 2026-11-12
- 대상: Parallel-Sisyphus v2 (`.opencode/plugins/parallel-sisyphus/`)
- 상태: 제안. 코드 미적용
- 관련 문서: [버그 분석](./2026-11-12-parallel-sisyphus-write-profile-bug.md), [문서 생성 계획](./2026-11-12-parallel-sisyphus-document-generation-plan.md)

## 0. 목표와 비목표

### 목표

- 자식 세션의 `write` 권한이 **플러그인 인스턴스 수, 로드 순서, 재시작, 다중 TUI와 무관하게** 동일하게 판정된다.
- 권한 판정이 실패하면 "read 프로필"이 아니라 **권한 출처를 알 수 없음**으로 명확히 실패한다.
- 같은 문제가 다시 발생하지 않도록 회귀 테스트를 남긴다.

### 비목표

- 플러그인 사본을 하나 지우는 것만으로 끝내지 않는다. 그것은 증상 완화다.
- `read_only`의 의미를 바꾸지 않는다.
- 가드를 느슨하게 만들지 않는다. fail-closed 원칙은 유지한다.
- 자식이 부모의 권한을 상속받는 동작을 새로 만들지 않는다.

## 1. 원인 요약

자식 세션은 `write` Task로 만들어지지만, 가드가 자식의 Attempt를 찾지 못하면 `findMark`가 부모 세션의 `read` Task로 폴백합니다. 그 순간 `effectiveProfile`이 `read`를 반환하고 `core.mjs:4148`이 쓰기를 거부합니다.

코어가 두 개인 이유는 같은 플러그인의 사본이 프로젝트와 전역에 각각 존재하고, OpenCode가 둘 다 로드하기 때문입니다. 각 코어는 자기 `bySession`을 가지므로, 자식을 만든 코어와 가드를 실행한 코어가 다르면 자식 매핑이 없습니다.

핵심 결함은 다음 한 문장입니다.

> **쓰기 권한이 세션에 고정되어 있지 않고, 가드를 실행하는 코어의 메모리 상태와 조상 폴백에 의존한다.**

## 2. 설계 원칙

1. **워크스페이스당 프로세스당 코어 하나**
   같은 `directory`로 플러그인을 두 번 로드해도 코어와 훅은 하나만 만든다.

2. **권한은 세션에 고정한다**
   자식 세션의 `metadata.ps`에 `profile`, `write_scope`, `read_only`를 함께 저장한다. 가드는 부모가 아니라 자기 세션의 값을 쓴다.

3. **조상 폴백을 쓰기 권한에 쓰지 않는다**
   `via: "ancestor"`는 조회/소유권에만 쓰고, 쓰기 권한에는 쓰지 않는다. 자기 마크가 없으면 fail-closed한다.

4. **저널이 공유 권위다**
   코어 메모리는 캐시일 뿐이다. 코어가 자식을 모르면 Run 저널에서 Task 정의를 복원한다.

5. **계획 단계에서 조기 거부한다**
   read 프로필 부모 아래에서 write Task를 계획하면 `ps_plan`이 명확한 코드로 거부한다.

6. **실패는 구체적으로 말한다**
   `capability_unknown: write requires a session-owned profile`처럼 원인을 직접 말한다.

## 3. 목표 아키텍처

```
[플러그인 로드]
  └─ directory 키의 프로세스 전역 싱글턴
       └─ 코어 1개
            ├─ Run/Task/Attempt 상태
            ├─ 세션별 권한 페이로드 (metadata.ps v2)
            └─ 저널 (공유 권위)

[자식 세션 생성]
  metadata.ps = {
    v: 2,
    run, task, attempt,
    profile, write_scope, read_only
  }

[도구 호출]
  tool.execute.before
    └─ ensure(sid)
         ├─ self 마크가 있으면 즉시 사용
         ├─ 없으면 Run 저널에서 Task 정의 복원
         └─ 그래도 없으면 capability_unknown (fail-closed)

[가드]
  WRITE_TOOLS:
    - 권한 출처가 self/attempt인가?
      - 아니면 deny(capability_unknown)
    - profile === write인가?
      - 아니면 deny(read/verify/orchestrate)
    - 경로가 write_scope 안인가?
      - 아니면 deny(outside write_scope)
    - allow
```

## 4. 구체 변경

### 4.1 플러그인 싱글턴 — `parallel-sisyphus.js`

현재는 플러그인이 로드될 때마다 `createSupervisor()`를 호출합니다. 이를 `directory` 키의 전역 레지스트리로 감쌉니다.

```js
const PS_SINGLETON = Symbol.for("parallel-sisyphus.singleton");

export const ParallelSisyphusPlugin = async ({ client, serverUrl, directory }) => {
  const registry = (globalThis[PS_SINGLETON] ??= new Map());
  const key = String(directory ?? "");
  if (registry.has(key)) return registry.get(key).hooks;

  // ... 기존 초기화 ...
  const entry = { hooks, core, stop };
  registry.set(key, entry);
  return hooks;
};
```

주의할 점:

- 싱글턴은 **같은 서버 프로세스 안에서만** 유효하다. 다른 프로세스는 리스로 분리한다.
- 두 번째 로드가 첫 번째의 `hooks`를 그대로 반환하므로 `tool.execute.before`가 중복 등록되지 않는다.
- 첫 번째 인스턴스가 리스를 잃으면 `hooks`가 예외를 던진다. 두 번째 인스턴스가 몰래 이어받지 않는다.

### 4.2 세션 권한 페이로드 — `core.launch`

`metadata.ps`에 권한 필드를 추가합니다.

```js
metadata: {
  ps: {
    v: 2,
    run: run.id,
    task: def.id,
    attempt: attemptId,
    profile: def.profile,
    write_scope: def.write_scope ?? [],
    read_only: !!run.plan.constraints?.read_only,
  },
}
```

규칙:

- `profile`은 `def.profile`을 그대로 쓴다. `read_only`가 true이면 `read`로 강제한다.
- `write_scope`는 세션 생성 시점의 값이다. Task가 바뀌면 새 Attempt/새 세션을 만들므로 값이 바뀌지 않는다.
- 이 페이로드는 **모델이 쓸 수 없다**. 플러그인이 세션 생성 시 넣는다.

### 4.3 세션 메타데이터 내구성 — `runtime-inserver.mjs`

`createSession`은 이미 `metadata`를 body에 넣습니다. 문제는 다른 코어가 `sessionInfo`로 그 값을 읽을 때입니다.

필요한 확인:

1. `sessionInfo(sid)`가 `metadata.ps`를 그대로 반환하는가.
2. 반환하지 않는다면, 세션 생성 직후 **저널에 `session.mark` 이벤트**를 남겨 다른 코어가 저널에서 읽을 수 있게 한다.

```js
// core.launch, createSession 직후
emit("session.mark", {
  run: run.id,
  task: def.id,
  attempt: attemptId,
  sid,
  profile: def.profile,
  write_scope: def.write_scope ?? [],
  read_only: !!run.plan.constraints?.read_only,
});
```

저널은 이미 공유 권위입니다. 메타데이터가 서버에서 유지되지 않더라도, 이 이벤트로 복원할 수 있습니다.

### 4.4 `findMark` / `ensure` — `plugin-hooks.mjs`

현재 `findMark`는 자기 마크가 없으면 부모로 올라갑니다. 권한 판정에는 이 폴백을 쓰지 않습니다.

```js
async function findSelfMark(sid) {
  const info = await getInfo(sid);
  const ps = info?.metadata?.ps;
  if (ps && typeof ps === "object") return { ps, via: "self" };
  return null;
}

async function ensure(sid) {
  if (!sid) return false;
  if (known(sid)) return true;
  const self = await findSelfMark(sid);
  if (self) {
    core.registerFork(sid, { ...self.ps, via: "self" });
    return true;
  }
  // 저널에서 복원
  const restored = await core.restoreFromJournal(sid);
  if (restored) return true;
  // 부모 폴백은 조회용으로만 등록하고, 권한에는 쓰지 않는다.
  const ancestor = await findAncestorMark(sid);
  if (ancestor) core.registerFork(sid, { ...ancestor.ps, via: "ancestor", authorization: "none" });
  return false;
}
```

`registerFork`의 페이로드에 `via`와 `authorization`을 보존합니다.

### 4.5 `psContext` / `guard` — `core.mjs`

`psContext`는 권한 출처를 함께 돌려줍니다.

```js
function psContext(sid) {
  const att = attemptOfSession(sid);
  if (att) return { kind: "child", run: att.run, task: att.task, attempt: att.id, via: "attempt", policy: att.policy };
  const fork = forks.get(sid);
  if (fork) return { ...fork, via: fork.via ?? "fork" };
  return null;
}
```

가드는 `write` 도구에 대해 다음 순서로 판정합니다.

```js
if (WRITE_TOOLS.has(name)) {
  const policy =
    ctx?.via === "attempt" || ctx?.via === "self" ? ctx.policy :
    ctx?.policy?.v === 2 ? ctx.policy :
    null;

  if (!policy) {
    return deny("capability_unknown: write requires a session-owned profile");
  }
  if (policy.read_only || policy.profile !== "write") {
    return deny(`the ${policy.profile} profile may not modify files`);
  }
  const targets = writeTargets(input);
  const offender = targets.find((p) => !pathInScope(p, policy.write_scope ?? [], root()) || isSecretPath(absolute(p), dataDirs ?? {}));
  if (offender !== undefined) return deny("outside write_scope");
  return allow();
}
```

중요한 변화:

- `ancestor` 컨텍스트는 쓰기 권한에 쓰지 않는다.
- 권한이 없으면 `read`로 폴백하지 않는다. `capability_unknown`으로 실패한다.
- 부모의 프로필을 자식에게 적용하지 않는다.

### 4.6 저널 기반 복원 — `core.restoreFromJournal(sid)`

Run ID는 세션 메타데이터 또는 `session.mark`에서 얻습니다. 저널에서 `run.created`와 `session.mark`를 찾아 Task 정의를 복원합니다.

```js
async function restoreFromJournal(sid) {
  const mark = forks.get(sid) ?? await readSessionMark(sid);
  if (!mark?.run || !mark?.task) return false;
  const events = await journal.load(mark.run); // 캐시
  const created = events.find((e) => e.type === "run.created" && e.run === mark.run);
  const def = created?.plan?.tasks?.find((t) => t.id === mark.task);
  if (!def) return false;
  forks.set(sid, {
    kind: "fork", run: mark.run, task: mark.task, attempt: mark.attempt ?? null,
    via: "journal", policy: {
      v: 2, profile: def.profile, write_scope: def.write_scope ?? [],
      read_only: !!created.plan.constraints?.read_only,
    },
  });
  return true;
}
```

### 4.7 계획 단계 가드레일 — `core.plan` / `validatePlan`

부모 세션의 자체 프로필이 `read`/`verify`인데 `write` Task를 계획하면 거부합니다.

```js
const ownerAtt = attemptOfSession(owner);
const ownerProfile = ownerAtt ? ownerAtt.def?.profile : null;
if (ownerProfile === "read" || ownerProfile === "verify") {
  for (const t of effective.tasks) {
    if (t.profile === "write") {
      errors.push(issue("owner_profile_read", `owner task is ${ownerProfile}; a write task cannot be planned below it`, t.id));
    }
  }
}
```

이 코드는 런타임의 조용한 실패를 계획 단계의 명확한 오류로 바꿉니다.

### 4.8 진단 로그

가드 거부 시 다음을 남깁니다.

```js
log(`guard deny instance=${instanceToken} sid=${sid} via=${ctx?.via ?? "none"} task=${ctx?.task ?? "?"} profile=${policy?.profile ?? "none"} tool=${name}`);
```

이 로그 한 줄로 다음을 확정할 수 있습니다.

- 어느 인스턴스가 거부했는가
- 권한 출처가 `attempt`, `self`, `ancestor`, `journal` 중 무엇인가
- 어떤 Task/프로필을 사용했는가

## 5. 데이터 계약

### 5.1 `metadata.ps` v2

| 필드 | 타입 | 필수 | 의미 |
|---|---|---|---|
| `v` | number | 예 | 2 |
| `run` | string | 예 | Run ID |
| `task` | string | 예 | Task ID |
| `attempt` | string | 예 | Attempt ID |
| `profile` | `read\|write\|verify\|orchestrate` | 예 | Task 프로필 |
| `write_scope` | string[] | write일 때 | 쓰기 가능 경로 |
| `read_only` | boolean | 예 | Run 제약 |

### 5.2 `psContext` 결과

| 필드 | 의미 |
|---|---|
| `via` | `attempt`, `self`, `fork`, `ancestor`, `journal` |
| `policy` | 위 `metadata.ps` v2와 같은 권한 페이로드 |
| `run`, `task`, `attempt` | 위치 정보 |

### 5.3 가드 결정

| 상황 | 결정 |
|---|---|
| `via`가 `attempt`/`self`/`journal`이고 `profile=write`이고 경로가 scope 안 | allow |
| `via`가 `ancestor` | deny `capability_unknown` |
| `policy` 없음 | deny `capability_unknown` |
| `profile`이 write가 아님 | deny `the ${profile} profile may not modify files` |
| 경로가 scope 밖 | deny `outside write_scope` |

## 6. 마이그레이션과 롤아웃

1. **중복 사본 제거**: 프로젝트 또는 전역 중 하나만 남긴다. OpenCode 재시작.
2. **코드 배포**: 4.1~4.8을 적용한다.
3. **재시작**: 플러그인은 시작 시 1회 로드된다.
4. **프리플라이트**:
   - `opencode debug config`에서 플러그인 로드가 하나인지 확인.
   - `ps_*` 도구가 한 세트인지 확인.
   - `.archify/probe`에 2-Task 쓰기 프로브를 실행.
5. **카나리**: 2-Task 쓰기 프로브가 통과하면 전체 문서 Run을 시작.
6. **전체 실행**: 문서 25개 계획을 새 plan ID로 시작.

## 7. 회귀 테스트

| ID | 테스트 | 기대 |
|---|---|---|
| T1 | 같은 `directory`로 플러그인을 두 번 로드 | 코어 1개, `tool.execute.before` 훅 1개 |
| T2 | 코어 A가 자식을 만들고 코어 B가 `write`를 가드 | B가 자식의 `metadata.ps.profile=write`를 사용해 허용 |
| T3 | 자식의 self 마크가 없고 부모가 read | `read profile`이 아니라 `capability_unknown` |
| T4 | 코어 B가 자식 Attempt를 모르지만 Run 저널이 있음 | 저널 복원 후 write 허용 |
| T5 | read 부모 아래 write Task 계획 | `ps_plan`이 `owner_profile_read`로 거부 |
| T6 | 다중 TUI: 인스턴스 A가 자식 생성, B가 가드 | 프로필 유지, write 허용 |
| T7 | 재시작 후 동일 Run 재개 | 저널/메타데이터로 권한 복원 |
| T8 | `sessionInfo`가 `metadata.ps`를 반환하는지 | 반환하지 않으면 `session.mark` 저널로 복원 |

T2와 T3가 이번 버그의 직접 회귀 테스트입니다. 현재 스위트에는 이 조합이 없습니다.

## 8. 수용 기준

- [ ] 같은 워크스페이스에서 플러그인을 두 번 로드해도 코어가 하나다.
- [ ] write Task의 자식이 `write`를 호출하면 거부되지 않는다.
- [ ] 자식의 권한 마크가 없으면 `capability_unknown`으로 거부한다.
- [ ] read 부모 아래 write Task 계획은 `ps_plan`에서 거부된다.
- [ ] T1~T8이 모두 통과한다.
- [ ] 기존 `core.*`, `plugin-hooks.*`, `e2e-multi-tui` 테스트가 통과한다.

## 9. 위험과 트레이드오프

| 위험 | 대응 |
|---|---|
| 메타데이터에 권한을 중복 저장하면 정의가 바뀔 때 불일치 | 세션은 Attempt마다 새로 만들고, Task 정의가 바뀌면 새 세션을 만든다. `session.mark`에 plan hash를 함께 넣어 검증한다. |
| 저널 읽기가 도구 호출마다 느려짐 | Run별 캐시, 세션별 1회 로드, LRU 제한. |
| 싱글턴이 다른 프로젝트의 플러그인을 막음 | `directory` 키로 분리한다. |
| 두 번째 TUI가 첫 번째의 훅을 공유 | 같은 서버 프로세스 안에서만. 다른 프로세스는 리스로 분리한다. |
| fail-closed가 정상 세션을 막음 | `session.mark`/저널 복원을 먼저 시도하고, 그래도 없을 때만 거부한다. |

## 10. 하지 말아야 할 것

- 전역 사본만 지우고 끝내지 않는다. 그것은 재발 가능성을 남긴다.
- 가드에서 `read`로 조용히 폴백하지 않는다.
- 부모의 프로필을 자식에게 상속하지 않는다.
- `read_only`를 false로 바꾸는 것으로 해결하려 하지 않는다. 프로브에서 이미 실패했다.
- 자식의 `metadata.ps`를 모델이 수정할 수 있게 하지 않는다.

## 11. 검증 명령

```bash
# 단위 테스트
node --test ".opencode/plugins/parallel-sisyphus/test/*.test.mjs"

# 특정 회귀
node --test ".opencode/plugins/parallel-sisyphus/test/core.guard.test.mjs"
node --test ".opencode/plugins/parallel-sisyphus/test/plugin-hooks.test.mjs"

# 실제 서버 E2E (환경이 허용할 때)
node ".opencode/plugins/parallel-sisyphus/test/e2e-multi-tui.mjs"
```

## 12. 남은 측정

- `sessionInfo(sid).metadata.ps`가 실제로 반환되는가.
- 두 번째 플러그인 인스턴스가 실제로 로드되는가.
- `session.mark` 저널 이벤트가 다른 코어에서 읽히는가.

이 세 가지는 4.8의 진단 로그와 T8로 확정한다. 해결책은 이 측정에 의존하지 않는다. 어느 쪽이든 **권한을 세션에 고정하고, 조상 폴백을 쓰지 않는다**는 원칙이 문제를 제거한다.
