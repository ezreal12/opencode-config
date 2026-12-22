# 06. product-on-purpose/pm-skills 통합

> AGENTS.md §16 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 16. product-on-purpose/pm-skills 통합 (2026-10-03 추가)

- **버전 핀**: `v2.33.0` (2026-08-29 release, npm 같은 release tag 없음 — git tag 사용). 업그레이드 시 installer 재실행 (idempotent, mtime compare).
- **Claude 모델 제한 없음** (2026-12-22 해제). pm-skills 는 LLM 호출이 없고 prompt template 만 제공하므로 모델에 무관하다. 자연 호출 시 OpenCode 가 세션 기본 모델을 쓴다.
- **`MINIMAX_API_KEY` env var만 사용** — pm-skills 는 auth 없음, telemetry 없음. 0 외부 호출.
- **`npx skills add` 사용 금지** — `vercel-labs/skills` CLI 경유 시 npm install + telemetry opt-out 분기 발생. 우리는 GitHub source 직접 clone 만 사용.
- **`pm-skills-mcp` 설치 금지** — upstream 자체가 maintenance mode 표시 (2026-05-04). 신규 사용자 권장 안 함.

**설치 (다른 PC 재현 시)**: `.\scripts\install-pm-skills.ps1` → 1. Git / OpenCode 검증 2. `git clone --depth 1 --branch v2.33.0` → `C:\Users\<user>\.pm-skills\` (없으면 clone, 있으면 fetch + checkout v2.33.0 — idempotent) 3. skills/* (68개) → `~/.config/opencode/skills/pm-skills/skills/` (재귀 복사) 4. agents/* (6개 pm-* agent) → `~/.config/opencode/agents/pm-skills/` 5. commands/* (11개 workflow-*) → `~/.config/opencode/commands/pm-skills/` 6. 검증: skill 개수 ≥ 60, 첫 SKILL.md > 100 bytes, plugin.json version 확인 7. mtime compare: 3 .bak rotation, source 가 더 오래됐으면 SKIP · **다른 PC 재현**: 1. Git + OpenCode 설치 (위 §6 Prerequisites) 2. `git clone` our opencode-config repo 3. `.\scripts\install-pm-skills.ps1` 한 줄 실행 4. OpenCode TUI 재시작 5. 검증: `opencode debug skill` 에 pm-skills 스킬들 표시 확인

| Layer | 위치 | 내용 |
|---|---|---|
| Source (single source of truth) | `C:\Users\<user>\.pm-skills\` (git clone) | 68 skills + 6 agents + 11 commands + workflows/ + library/ + docs/ (전체 repo) |
| OpenCode user-level skills | `~/.config/opencode/skills/pm-skills/skills/<name>/SKILL.md` | OpenCode 가 startup 시 자동 스캔 |
| OpenCode user-level agents | `~/.config/opencode/agents/pm-skills/*.md` | OpenCode 가 startup 시 자동 스캔 |
| OpenCode user-level commands | `~/.config/opencode/commands/pm-skills/*.md` | TUI `/pm-skills:workflow-...` 명령 |

**검증 (6개 항목)**: `Test-Path "$env:USERPROFILE\.pm-skills\.claude-plugin\plugin.json"` (expected: True) · `(Get-ChildItem "$env:USERPROFILE\.config\opencode\skills\pm-skills\skills" -Directory).Count` (expected: 68) · `(Get-ChildItem "$env:USERPROFILE\.config\opencode\agents\pm-skills" -Filter "*.md").Count` (expected: 6) · `(Get-ChildItem "$env:USERPROFILE\.config\opencode\commands\pm-skills" -Filter "*.md").Count` (expected: 11) · `opencode debug skill | Select-String -Pattern "pm-skills|lean-canvas|prd|retrospective"` (expected: skill name 매칭) · `opencode run --auto 'Use the prd skill to outline requirements for a todo app'` (expected: Skill "prd" header + 3-5 clarifying questions) · **업데이트 / 제거**: `.\scripts\install-pm-skills.ps1` (default version = v2.33.0) · `.\scripts\install-pm-skills.ps1 -Version v2.34.0` · OpenCode TUI 재시작 (config + skill scan 은 startup 시 1회) · 제거: `Remove-Item "$env:USERPROFILE\.config\opencode\skills\pm-skills" -Recurse -Force` / `Remove-Item "$env:USERPROFILE\.config\opencode\agents\pm-skills" -Recurse -Force` / `Remove-Item "$env:USERPROFILE\.config\opencode\commands\pm-skills" -Recurse -Force` / `Remove-Item "$env:USERPROFILE\.pm-skills" -Recurse -Force` (source 도)

**알려진 한계**: **`npx skills add` / `vercel-labs/skills` CLI 의 telemetry opt-out 분기** — 우리 installer 는 GitHub source 직접 clone 만 사용하므로 이 경로 자체를 안 탐 · **OpenCode 의 `skills_dir` key 이름 uncertain** (upstream docs 미공개) — `~/.config/opencode/skills/pm-skills/` user-level 자동 스캔에 의존, 별도 `opencode.jsonc` 수정 불필요 · **`pm-skills-mcp` 미통합** — upstream 자체가 maintenance mode 권고, 향후 upstream 이 active 로 전환 시 별도 통합 작업 · **Skill name 충돌 가능성** — `prd` / `lean-canvas` / `retrospective` 등, 우리 repo 의 `spec-writer` / `persistent-agent` / `detail-explainer` / `subagent-delegation` 과 달라 충돌 없음, 동일 이름 추가 시 trigger keyword 모호화 · **Token 부하** — 우리 5개 + cpsi + 68 = ~75개 skill description, MiniMax-M3 1M context 대비 안전, `opencode debug config` 로 점검 권장 · **version check 주기** — npm 같은 release tag 자동 감시 불가, GitHub release page (https://github.com/product-on-purpose/pm-skills/releases) 주기적 확인 필요 · **LICENSE** — Apache-2.0, vendored copy 없이 user home runtime 만 사용, installer log 에 upstream URL + version 명시

> 추가 이력: `docs/2026-10-21-powershell-and-pm-skills.md`
