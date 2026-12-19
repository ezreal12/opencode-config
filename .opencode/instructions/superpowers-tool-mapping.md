# Superpowers Tool Mapping — 우리 환경 오버라이드

`obra/superpowers` plugin 이 주입하는 V1 도구 매핑을 **우리 환경 기준으로 덮어쓴다**.
plugin 은 "Create a file" 같은 행동을 OpenCode V1 도구 이름으로 번역하는데,
우리는 omO + hashline_edit 조합이라 이름이 다르다. 아래 표를 따른다.

| superpowers 가 말하는 행동 | 우리 환경 도구 | 비고 |
|---|---|---|
| Create or update todos | `todowrite` | 그대로. `todo` 항목 = plan task |
| `Subagent (general-purpose):` | `task` + `subagent_type: "general"` | 코드 탐색은 `subagent_type: "explore"` |
| Invoke a skill | `skill` | skill 이름은 `brainstorming`, `writing-plans` 처럼 짧은 이름 |
| Read files | `read` | 그대로 |
| **Create a file** | `write` | 아래 "파일 수정 규칙" 참조 |
| **Edit a file** | `edit` (LINE#ID) | 아래 "파일 수정 규칙" 참조 |
| **Delete a file** | `edit` (`delete: true`) 또는 `bash` (`Remove-Item`/`rm`) | 별도 delete 도구는 없다. `edit` 삭제는 같은 도구 호출로 끝난다 |
| Run shell commands | `bash` | stdin·timeout 규칙은 `bash-hygiene.md` 를 따른다 |
| Search files | `grep`, `glob` | 그대로 |
| Fetch a URL | `webfetch` | 그대로 |

## 파일 수정 규칙 (중요)

도구 가용성은 호스트마다 다르다. 이 호스트에 `apply_patch` 가 있으면 그것을 쓴다(AGENTS.md §0 이 변경 도구로 열거한다). 없으면 아래를 쓴다. 아래는 "없을 때의 대체"다.

1. **파일 생성** — `write` (경로, 내용)
2. **파일 수정** — `edit` (LINE#ID 앵커 기반). 대상 파일을 먼저 `read` 해서
   LINE#ID 태그를 얻는다. 태그를 추측하지 않는다.
3. **파일 삭제** — `edit({ delete: true })` 로 지우면 별도 승인 없이 같은 도구 호출로 끝난다. 또는 `bash` 로 `Remove-Item` (Windows) / `rm` (Linux/macOS). `bash` 삭제는 permission 승인이 필요하다.

## 스킬 이름 표기

superpowers 스킬 본문은 다른 스킬을 `superpowers:brainstorming` 처럼
접두어로 부른다. 우리 환경에서 실제 skill 이름에는 접두어가 없다.
다음처럼 불러야 한다.

- `superpowers:brainstorming` → `brainstorming`
- `superpowers:writing-plans` → `writing-plans`
- `superpowers:subagent-driven-development` → `subagent-driven-development`
- `superpowers:requesting-code-review` → `requesting-code-review`
- `superpowers:finishing-a-development-branch` → `finishing-a-development-branch`

## skill 이름 충돌

우리 repo 의 스킬과 superpowers 스킬은 이름이 겹치지 않는다.
다만 비슷한 목적을 가진 쌍이 있어, 둘 다 후보가 될 수 있다.

| superpowers | 우리 repo | 선택 기준 |
|---|---|---|
| `brainstorming` | `spec-writer` | 대화로 결정을 내리려면 `brainstorming`. 문서 산출물이 필요하면 `spec-writer` |
| `writing-plans` | `compound-engineering-loop` (`/ce-plan`) | 한 작업 계획은 `writing-plans`. 6단계 파이프라인은 `/ce-plan` |
| `test-driven-development` | — | superpowers 만 제공 |
| `verification-before-completion` | `@verifier` (subagent) | 완료 주장 검증은 `verification-before-completion`. 변경 후 3단계 검증은 `@verifier` |

## 우회 방법

맞지 않는 superpowers 스킬 대신 동등한 우리 repo 스킬을 쓴다.
MiniMax-only 정책과 permission 규칙은 바꿀 수 없다.
