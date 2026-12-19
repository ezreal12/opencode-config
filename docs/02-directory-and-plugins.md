# 02. 디렉토리 구조 · Behavior Constraints Plugin

> AGENTS.md §8 + §9 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 8. 디렉토리 구조 (참조)

```
opencode-config/
├── AGENTS.md · README.md · opencode.jsonc · .gitignore
├── .omo/                     ← omO 설정 (omo.jsonc + rules/ — 매 prompt 자동 inject)
├── scripts/                  ← cross-platform bootstrap · diagnostic · sync 스크립트
│   install-opencode.ps1 · install-omo.{ps1,sh} · install-frankbria.ps1 · install-mnm.ps1
│   install-pm-skills.ps1 · install-mattpocock-skills.{ps1,sh} · install-superpowers.{ps1,sh}
│   install-cross-project-session-insight.ps1 · install-self-audit-complete.ps1
│   sync-all.ps1 · sync-global-config.ps1 · sync-omo-user.{ps1,sh}
├── logs/                     ← server logs (gitignored)
├── docs/                     ← 통합 결정 · ADR 문서 + 2026-11-07 분리 문서 (01~09)
├── research/                 ← 초기 조사 자료
├── src/constraints/          ← Behavior Constraints Python (4 modules) · tests/ (pytest 25) · pytest.ini
└── .opencode/                ← Project-local OpenCode assets
    ├── skills/               ← 9 SKILL.md (자동 발동)
    │   spec-writer · persistent-agent · detail-explainer · subagent-delegation
    │   frankbria-orchestrator · compound-engineering-loop
    │   cross-project-session-insight · gradle-build · markmap
    ├── agents/               ← verifier.md · research-coordinator.md · ste100-sisyphus.md · Parallel-Sisyphus.md · Parallel-Worker.md
    ├── commands/             ← orchestrate.md
    ├── instructions/         ← 매 prompt 자동 inject 규칙 (4개)
    │   bash-hygiene · sycophancy-prevention · superpowers-tool-mapping
    │   (온디맨드: markmap-mcp-usage — AGENTS.md 조건부 로딩 표가 참조)
    │   ※ 구 bash-hang-prevention + bash-mandatory-timeout → bash-hygiene 로 병합 (2026-11-07)
    │   ※ gradle-daemon-hang-prevention → skills/gradle-build, skill-execution-mandate → .omo/rules/execute-or-stop 로 이동 (2026-11-07)
    ├── plugins/              ← Behavior Constraints plugin 4개 + bash-timeout-guard 1개
    ├── state/                ← persistent-agent state 저장소
    └── research/             ← 조사 자료 (gitignored 가능)
```

## 9. Behavior Constraints Plugin (2026-09-19 추가)

- **Outlines** (`src/constraints/outlines_layer.py`, `.opencode/plugins/outlines-tools.js`) — Pain Point 1/2/3 (과잉 사고, 어려운 단어, 장황)
- **Instructor** (`src/constraints/instructor_layer.py`, `.opencode/plugins/instructor-tools.js`) — Pain Point 4 ("정리해달라" 과잉)
- **Guardrails** (`src/constraints/guardrails_layer.py`, `.opencode/plugins/guardrails-validator.js`) — Pain Point 2 (어려운 단어) — regex 후처리 거부
- **Sycophancy Defense** (`src/constraints/sycophancy_defense.py`, `.opencode/plugins/sycophancy-defense.js`) — Pain Point 6 (아부형 응답) — 입력 변환 + 3연속 동의 시 회로 차단
- **OpenCode permission** (`opencode.jsonc`) — Pain Point 5 (scope creep) — bash 정책
- **Bash Timeout Guard** (`.opencode/plugins/bash-timeout-guard.js`) — §10 강제 (Behavior Constraints 와 별개 관심사) — `timeout` 없는 bash 호출을 실행 전 거부 (2026-11-11 추가)

| Plugin | Hook | 자동 적용? |
|---|---|---|
| Guardrails | `tool.execute.after` | ✅ 모든 tool 출력에 자동 |
| Sycophancy Defense | `message.part.updated` | ✅ 모든 user/assistant 메시지에 자동 |
| Bash Timeout Guard | `tool.execute.before` | ✅ timeout 없는 bash 호출을 실행 전 거부 (throw) |
| Outlines/Instructor | (tool 등록) | ⚠️ LLM이 tool 호출 시에만 적용 |

배포 시 (다른 PC) 추가 작업: `scripts/install-omo.ps1`은 Python 의존성을 자동 설치하지 않음. 수동 설치: `pip install outlines==1.3.3 instructor==1.17.0 guardrails-ai==0.11.0 pydantic==2.13.5`

검증: `python -m pytest tests/ -v` (25/25 PASS) · `node .opencode/plugins/.test/_smoke.js` (6/6 OK) · `node .opencode/plugins/.test/_e2e.js` (6/6 PASS) · `opencode debug config` (6 plugin_origins 표시)

> 추가 이력: `docs/2026-10-21-behavior-constraints-and-diagnostics.md`

## Plugin export 규칙 (2026-11-21)

OpenCode 는 plugin 모듈의 **모든 함수 export 를 plugin 팩토리로 호출**한다. helper 를 `export` 했는데 `null` 을 반환하면 hook 목록에 `null` 이 들어가 모든 hook 이 죽고 `Unexpected server error` 가 난다 (`verifier-loop-controller.js` 의 `parseEngineCaps`, 커밋 `1e5b84e`, 모든 프로젝트에서 `opencode` 기동 불가).

- 규칙: 이름 있는 export 는 `export const XxxPlugin = async (input) => ({...})` 하나. helper/상수/클래스/`export {}` 금지. 테스트용 helper 는 `globalThis[Symbol.for("<name>.testHelpers")]` 에 등록. 상세: `.opencode/instructions/plugin-authoring.md`.
- 검사: `bun scripts/check-plugin-exports.mjs [--static] [dir...]` (exit 1 = 위반). 회귀 테스트: `node tests/plugin-export-guard/run.mjs`.
- 강제: `scripts/sync-global-config.ps1` 이 전역 반영 전에 검사하고 위반이면 sync 없이 중단한다.
- 템플릿: `.opencode/templates/plugin-template.js`.
