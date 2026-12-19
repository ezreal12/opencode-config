# OpenCode Agents Catalog

OpenCode subagent 카탈로그. `@<name>` 또는 자동 트리거로 호출되며, 메인 컨텍스트와 분리된 별도 세션에서 실행된다.

## 메타데이터

| 항목 | 값 |
|---|---|
| Custom agents | 5 |
| Built-in agents | 4 (`build`, `plan`, `general`, `explore`) |
| Hidden built-ins | 3 (`compaction`, `title`, `summary`) |
| Format | Markdown + YAML frontmatter |
| Location convention | `.opencode/agent(s)/<name>.md` |

---

## Custom agents

| Agent | Mode | Model | Tools | Permission |
|---|---|---|---|---|
| `verifier` | subagent | `세션 기본 모델` | `read`, `grep`, `glob`, `bash`(git만) | read-only + `bash`는 `git diff*/log*/status*`만 |
| `research-coordinator` | subagent | `세션 기본 모델` | `read`, `grep`, `glob`, `webfetch`, `websearch` | read-only + `bash`/`edit` 모두 차단 |
| `ste100-sisyphus` | primary | `세션 기본 모델` | all tools (config) | ASD-STE100 Issue 9 한국어 답변; `doom_loop` ask |
| `Parallel-Sisyphus` | primary | `세션 기본 모델` | read, grep, glob, bash, edit, write | Always-parallel; min 2 tasks; operation plan first; `task`/`call_omo_agent` deny |
| `Parallel-Worker` | primary | `세션 기본 모델` | read, grep, glob, bash, edit, write | C-only leaf; `task`/`call_omo_agent` deny; mailbox protocol |

---

## Agent 상세

### `verifier`

- **Mode**: `subagent`
- **Model**: `세션 기본 모델`
- **목적**: 코드/설정 변경 후 3-stage 검증 게이트를 강제한다 (Content / File-format / Visual-behavior QA).

**Trigger** (description 발췌):

> 변경 구현 후, "done"이라고 선언하기 전에 사용. "verify this", "check it works", "is this ready to ship", 또는 사소하지 않은 코드 변경 직후에 발동. 오타 수정이나 사용자가 검증을 명시적으로 스킵한 경우엔 사용하지 않는다.

**사용 예시**:

```
@verifier 방금 변경한 opencode.jsonc 검증해줘
```

**권장 호출 위치**:

- 비-자명한 코드/설정 변경 직후
- PR 열기 전
- "완료" 선언 전 (anti-pattern: 무증거 done)

**상세 파일**: `.opencode/agents/verifier.md`

---

### `research-coordinator`

- **Mode**: `subagent`
- **Model**: `세션 기본 모델`
- **목적**: 여러 source/topic/file을 병렬로 조사하는 research 작업을 workstream 단위로 fan-out 한다.

**Trigger** (description 발췌):

> 여러 source, topic, file에 걸친 병렬 research 작업에 사용. "research X", "find information about Y", "compare Z across N sources", 또는 독립 workstream으로 분할 가능한 모든 작업에서 발동. 단일 source 조회나 subagent 위임이 컨텍스트 오버헤드를 더 키우는 경우엔 사용하지 않는다.

**사용 예시**:

```
@research-coordinator Next.js, Django, Rails 각각의 인증 패턴 비교
```

**권장 호출 위치**:

- 독립적인 N개 sub-question으로 분해 가능한 리서치
- N개 product/paper/framework 비교
- 여러 URL/파일을 병렬로 수집해야 할 때

**상세 파일**: `.opencode/agents/research-coordinator.md`

---

## Built-in agents

| Agent | Mode | 특징 |
|---|---|---|
| `build` | primary | 전체 tool access. default agent. |
| `plan` | primary | `edit: deny`. plan 모드(읽기 전용 사고). |
| `general` | subagent | 일반 위임용. |
| `explore` | subagent | 탐색/매핑 전용 (read-only). |

> Hidden built-ins (`compaction`, `title`, `summary`)은 OpenCode가 컨텍스트 관리용으로 자동 호출한다. 사용자 호출 대상 아님.

---

## Subagent 호출 규칙

- **호출 형식**: `@<agent-name> <prompt>`
- **격리**: 메인 세션의 대화 이력과 컨텍스트를 공유하지 않는다. 결과만 텍스트로 반환된다.
- **읽기 전용 검증에 적합**: `verifier`처럼 main을 더럽히지 않는 게 핵심 가치인 작업에 최적.
- **결과 흐름** subagent → main context (plain text report).
- **메인 컨텍스트 보호**: fan-out으로 workstream N개를 병렬 실행하면 메인에는 합성된 최종 보고지만 남는다.

### 권한 정책

| 정책 위치 | 효과 |
|---|---|
| `tools.<name>: true/false` | 해당 tool 자체의 on/off |
| `permission.bash.<pattern>` | bash 명령 prefix 별 allow/deny |
| `mode` | `subagent`면 호출 격리, `primary`면 메인 컨텍스트 |

---

## Agent 추가 / 수정 방법

1. **새 agent**: `.opencode/agents/<name>.md` 생성 (또는 `.opencode/agent/` 단수형).
2. **Frontmatter 필수 키**:
   - `description` — 자동 트리거 매칭에 사용 (verbatim 자연어).
   - `mode` — `primary` / `subagent` / `all`.
   - `model` — 모델 ID. 고정하지 않는다 (세션 기본 모델 사용).
   - `permission` — tool/command 별 allow/deny.
3. **mode 선택 기준**:
   - `subagent` — 메인 컨텍스트 격리가 필요할 때 (검증, 리서치, 위임).
   - `primary` — 사용자가 직접 상호작용하는 메인 에이전트.
4. **카탈로그 동기화**: 새/수정 agent는 이 README도 함께 갱신.

---

## 검증 명령

| 명령 | 용도 |
|---|---|
| `opencode agent list` | 등록된 모든 agent (custom + built-in) |
| `opencode debug agent <name>` | 특정 agent의 frontmatter / 권한 / tools 상세 |
| `opencode debug config` | merged permission 정책 + provider 설정 |

---

## 호출 빈도 가이드

| 작업 | 호출 |
|---|---|
| 코드/설정 변경 후 검증 필요 | `@verifier <대상>` |
| 다관점 병렬 리서치 | `@research-coordinator <주제>` |
| 단순 오타 / env 1개 값 수정 | 호출 안 함 |

---

## 관련 문서

- [`AGENTS.md`](../../AGENTS.md) — 프로젝트 전역 규칙 + 호출 규칙
- [`.opencode/agents/verifier.md`](verifier.md) — verifier 전체 명세
- [`.opencode/agents/research-coordinator.md`](research-coordinator.md) — research-coordinator 전체 명세