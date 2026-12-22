# 08. obra/superpowers 통합

> AGENTS.md §18 과 §3 의 "superpowers 우선 사용 규칙" 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 18. obra/superpowers 통합 (2026-10-21 추가)

[obra/superpowers](https://github.com/obra/superpowers) (MIT, v7.0.0) 의 15개 개발 방법론 스킬을 plugin 으로 등록했다. plugin 이 `config.skills.paths` 에 스킬 디렉토리를 주입해 자동 등록하고, `using-superpowers` 부트스트랩이 세션 첫 메시지에 주입된다.

- **버전 핀 필수**: `opencode.jsonc` 의 `plugin` 배열에 `superpowers@git+https://github.com/obra/superpowers.git#v7.0.0`. `@latest` 금지 (§2 와 동일 원칙).
- **설치**: `.\scripts\sync-global-config.ps1` → `.\scripts\install-superpowers.ps1` (Linux/macOS 는 `install-superpowers.sh`). 멱등.
- **슬래시 명령 노출**: plugin 이 주입하는 `skills.paths` 는 TUI `/` 명령 목록과 omO prompt catalog 에서 빠지고, 프로젝트가 자체 `skills.paths` 를 정의하면 전역 `skills.paths` 도 덮어써진다. installer 가 `~/.agents/skills/<name>` 에 npm 사본으로 **정션/심볼릭 링크** 15개를 만들어 모든 프로젝트에서 명령으로 보이게 한다 (2026-10-26). 복사가 아니라 링크라 version drift 가 없다.
- **Telemetry off**: `SUPERPOWERS_DISABLE_TELEMETRY=1` (User scope). omO PostHog 차단과 같은 정책.
- **모델 정책**: 고정 모델 pin 없음. Claude(`anthropic/*`) 모델도 제한하지 않는다(2026-12-22 해제).
- **도구 매핑 오버라이드**: `.opencode/instructions/superpowers-tool-mapping.md` — plugin 매핑의 `apply_patch` 를 `write`(생성) / `edit`(수정) / `bash`(삭제) 로 교체.
- **skill 이름에 접두어 없음**: `superpowers:brainstorming` 이 아니라 `brainstorming`.
- **충돌 규칙**: `brainstorming`↔`spec-writer`, `writing-plans`↔`/ce-plan`, `verification-before-completion`↔`@verifier`.

## §3 부록. superpowers 우선 사용 규칙 (2026-10-21 추가)

**작업 시작 전에 superpowers 스킬을 먼저 확인하고, 해당하는 스킬이 있으면 반드시 불러서 그 절차대로 진행한다.** 직접 판단해서 대신하지 않는다. superpowers 는 선택지가 아니라 기본 작업 절차다.

| 상황 | 먼저 쓸 superpowers 스킬 |
|---|---|
| 새 기능 · 수정 · 버그수정 | `test-driven-development` — 코드를 쓰기 전에 실패하는 테스트를 먼저 쓴다 |
| 버그 · 테스트 실패 · 예상 밖 동작 | `systematic-debugging` — 원인을 규명하기 전에 고치지 않는다 |
| "무엇을 만들지"가 모호함 | `brainstorming` — 질문으로 의도와 범위를 확정한다 |
| 여러 단계 작업의 계획 | `writing-plans` → 승인 후 `executing-plans` (또는 `subagent-driven-development`) |
| 작업을 subagent 로 나눠 실행 | `subagent-driven-development`, 병렬이면 `dispatching-parallel-agents` |
| 코드 리뷰 요청 · 수령 | `requesting-code-review` / `receiving-code-review` |
| 격리된 작업 공간이 필요함 | `using-git-worktrees` |
| 브랜치 마무리 (merge / PR / 버림) | `finishing-a-development-branch` |
| **"완료"라고 말하기 전** | `verification-before-completion` — 검증 명령을 실제로 실행하고 출력을 확인한다 |

**Hard rule**:

1. **skill 이름에 접두어 없다.** `superpowers:brainstorming` 이 아니라 `brainstorming` 이다.
2. **도구 매핑은 `.opencode/instructions/superpowers-tool-mapping.md` 를 따른다.** plugin 은 `apply_patch` 를 지시하지만 우리 환경엔 그 도구가 없다. `write`(생성) / `edit`(수정) / `bash`(삭제) 로 바꾼다.
3. **`verification-before-completion` 을 건너뛰지 않는다.** "완료" 주장 전에 검증 명령을 실제로 실행하고 출력을 읽는다 (AGENTS.md §7 과 함께 적용).
4. **superpowers 스킬이 우리 환경과 맞지 않으면 그 스킬 대신 동등한 우리 repo 스킬을 쓴다.** MiniMax 정책은 superpowers 로 바꾸지 않는다 (docs/01 §2 · AGENTS.md §6 참조).
5. **우리 repo 스킬과 겹칠 때** — `brainstorming`↔`spec-writer`, `writing-plans`↔`/ce-plan`, `verification-before-completion`↔`@verifier`. 상세: 이 문서 상단 §18.

> 추가 이력: `docs/2026-10-21-superpowers-integration.md`. README §"obra/superpowers 통합" 참조.
