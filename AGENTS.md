# Project Rules (AGENTS.md)

OpenCode 가 자동으로 읽는 **프로젝트 규칙 문서**. 저장소 최상위에서 세션 시작 시 컨텍스트에 주입된다. 이 파일은 **핵심 규칙만** 담고, 세부 이력·표·설치 절차는 `docs/` 로 분리했다. 아래 조건부 로딩 표에 해당할 때만 docs 를 읽는다.

## 0. 최우선 룰 — fable-method (2026-11-09, experiment 브랜치)

**모든 작업은 반드시 `Sahir619/fable-method` 를 기반으로만 수행한다.**

- 단순하지 않은 모든 작업은 시작 시 `skill` 도구로 `fable-method` 를 로드한 뒤, 그 4단계(PLAN -> EXECUTE -> VERIFY -> AUDIT)를 따른다.
- 오케스트레이션이 필요하면 `fable-loop`, 완료 주장 검증은 `fable-judge`, 도메인 어댑터 생성은 `fable-domain` 을 쓴다.
- 이 룰은 아래 §1~§20 의 절차 규칙보다 우선한다. 단, §6 금지 행위와 안전·보안 규칙은 예외로 한다.
- 스킬 위치: `.opencode/skills/fable-{method,loop,judge,domain}/SKILL.md` (업스트림 `Sahir619/fable-method`, commit 9924067, MIT)
- **플러그인 강제**: `.opencode/plugins/fable-method-guard.js` 가 `tool.execute.before` 에서 로드 전 변경 도구(`write`/`edit`/`apply_patch`/`bash`/`execute`/`task`)를 throw 로 차단한다. 최상위 세션만 대상이고 서브에이전트 세션은 통과한다. 단 `task` 위임은 최상위 세션에서도 `load_skills` 에 `fable-method` 가 없으면 차단된다 — 자식 세션은 주입받은 스킬 본문으로 시작한다. 전역 사본은 `~/.config/opencode/plugins/`(자동 스캔)이며 `scripts/sync-global-config.ps1` 이 동기화한다. 우회는 `FABLE_GUARD=off` 하나뿐이다.

## 우선순위

1. 이 파일 (`AGENTS.md`): 프로젝트 전역 규칙
2. `.opencode/skills/*/SKILL.md`: 작업별 자동 발동 규칙
3. `.opencode/agents/*.md`: subagent 정의
4. 사용자 메시지 중 명시적 지시

상위 규칙이 하위 규칙과 충돌하면 **상위가 우선**한다.

## 조건부 로딩 표

아래 상황이면 작업을 시작하기 전에 해당 문서를 먼저 읽는다. 평소에는 열지 않는다.

| 조건 | 먼저 볼 것 |
|---|---|
| Gradle 빌드 | `skills/gradle-build` |
| 마인드맵 / markmap | `skills/markmap` (상세: `.opencode/instructions/markmap-mcp-usage.md`) |
| PowerShell 함정 / BOM / bunx | `docs/05-powershell-pitfalls.md` |
| mnm / bridge 디버깅 | `docs/04-frankbria-and-mnm.md` |
| 환경 진단 (`team_*` 안 보임 등) | `docs/03-diagnostics.md` |
| pm-skills 설치·업데이트 | `docs/06-pm-skills.md` |
| superpowers | `docs/08-superpowers.md` |
| mattpocock | `docs/09-mattpocock.md` |
| verifier-team-loop 설치·업데이트 | `docs/11-verifier-team-loop.md` |
| 설치/업데이트 ("설치해줘"·"최신으로"·"동기화") | `scripts/deploy-all.ps1` + `scripts/deploy/manifest.json` (설계: `docs/14-deploy-and-update.md`) |
| Verifier-Team-Lead + verifier-loop-controller | docs/12-verifier-sisyphus.md |
| Ubuntu 포트 검증 | `scripts/verify-ubuntu-support.sh --list` (상세: `docs/2026-11-27-ubuntu-port.md` §8) |
| 대화형·장기 bash hang 우려 | `.opencode/instructions/bash-hygiene.md` |
| `.opencode/plugins/*.js` 작성·수정 (plugin export 규칙) | `.opencode/instructions/plugin-authoring.md` (`Unexpected server error` 재발 방지) |

## 규칙 파일 지도

규칙은 4개 레이어로 주입된다. 위쪽이 우선한다.

- **L0 core**: `AGENTS.md` (이 파일). 우선순위 · 트리거 · 금지 · post-work.
- **L1 instructions**: `.opencode/instructions/*` (5개, `bash-hygiene.md` 포함; `plugin-authoring.md`·`markmap-mcp-usage.md` 는 온디맨드). 매 prompt 자동 inject.
- **L2 global rules**: `~/.omo/rules/*` (evidence-gate, verification-gate, execute-or-stop, mnm, veritaserum, selfcheck).
- **L3 project rules**: 프로젝트 `.omo/rules/*` (해당 프로젝트에 있을 때만).

## 1. 프로젝트 목적

이 저장소는 **OpenCode 환경을 GitHub repo로 백업/재현**하기 위한 config repo다.

- 어느 PC, 어느 OpenCode 버전에서도 `git clone` 후 동일 환경 재현
- API key 등 비밀 값은 **절대 커밋하지 않는다** (`{env:MINIMAX_API_KEY}` 참조만 허용)
- 새 설정/provider/model/MCP 추가 시 `README.md` 와 `opencode.jsonc` 를 **동시에 갱신**
- 부속 도구 추가 시 `scripts/` 에 installer 작성 + `AGENTS.md` 에 운영 규칙 명시

## 2. 모델 규칙 (요약)

기본 모델 pin 은 두지 않는다. 모델은 TUI 선택 또는 `~/.local/state/opencode/model.json` 의 `recent[0]` 이 결정한다.
default agent 는 native build (`default_agent: "OpenCode-Builder"`). `"build"` 를 그대로 두면 `Error: default agent "build" is a subagent` 로 실패한다.
**`anthropic/claude-*` 모델 ID 는 어떤 변형도 금지.** omO 의 Claude fallback 을 막으려고 `.omo/omo.jsonc` 의 5개 agent + 8개 category + `multimodal-looker` 에 `opencode-go/deepseek-v4.1-flash` pin 을 둔다. omO plugin 은 `oh-my-openagent@5.1.10` 고정.
버전 이력 · ste100-sisyphus · OpenCode MiniMax fork · MCP 표 · 상세 설정: `docs/01-model-and-versions.md`.
## 3. Skill 자동 발동 트리거

사용자 요청에 다음 키워드가 포함되면 **해당 skill을 자동 발동**한다.

| 사용자 요청 키워드 | 자동 발동 skill |
|---|---|
| "명세 작성", "스펙 작성", "API 설계", "요구사항 정리", "design doc" | `spec-writer` |
| "장기 작업", "내일 이어서", "multi-step", "DB 마이그레이션", "멀티세션" | `persistent-agent` |
| "자세히 설명", "ELI5", "비전문가용 설명", "어떻게 동작해", "deep dive" | `detail-explainer` |
| "위임할까", "subagent 써?", "7단계 위임", "위임 전략", "fan-out 결정" | `subagent-delegation` |
| "frankbria 실행해줘", "랄프 루프 시작", "PRD 따라서 알아서 구현해줘", "iterate until complete", "autonomous agent loop 돌려줘" | `frankbria-orchestrator` |
| "compound engineering", "/ce-brainstorm", "/ce-plan", "/ce-work", "/ce-code-review", "/ce-compound", "/lfg", "brainstorm → plan → work", "전체 파이프라인 실행" | `compound-engineering-loop` |
| "모든 세션 한눈에", "cross-project session view", "세션 히스토리 대시보드", "session insight HTML", "각 프로젝트별 작업 요약", "내 모든 opencode 세션" | `cross-project-session-insight` |
| "Use the prd skill", "Use the lean-canvas skill", "Use the retrospective skill", "Use the user-stories skill", "Use the okr-writer skill", "product manager skill", "PM skill", "Use the stakeholder-briefings skill", "Use the interview-synthesis skill", "Use the opportunity-tree skill" | `pm-skills` (product-on-purpose/pm-skills v2.33.0, 68 skills) |
| "before any creative work", "write a spec", "implementing any feature or bugfix", "any bug, test failure", "requesting code review", "use superpowers" | `superpowers` 스킬 15개 (obra/superpowers v7.0.0) |
| "grill me", "grill with docs", "use the tdd skill", "use the to-spec skill", "to-tickets", "triage", "wayfinder", "improve-codebase-architecture", "setup-matt-pocock-skills" | `mattpocock` 스킬 27개 (mattpocock/skills v1.3.1) |

매칭이 애매하면 skill을 발동하지 말고 사용자에게 확인한다.
### ⚠️ Skill 실행 시 즉시 tool call 의무 (2026-09-24 추가)

**반성적 사고를 텍스트로 풀어낸 후 멈추는 행동 패턴 차단**: Skill 은 prompt 본문만으로는 실행되지 않는다. tool call 이 동반되어야 한다.

**Hard rule** (모든 skill 발동 시 적용):

1. **Skill 본문에 명시된 tool call 사양을 읽으면, 그 tool call을 다음 turn에 실행한다.** "작업 시작" / "이제 실행하겠습니다" 같은 메타 문구를 텍스트로만 출력하고 멈추는 것은 skill 실패다.
2. **Skill 본문에 `task(subagent_type="...", prompt="...")` 형태가 있으면 그대로 실행**한다. `@verifier` / `@sisyphus` 같은 mention 은 자동 실행이 아니다. 반드시 `task()` tool call을 작성해야 한다.
3. **Skill 이 multi-stage pipeline 이면 한 turn에 한 stage만 실행**한다. stage 결과를 받은 후 다음 stage로 진행한다.
4. **Skill 실행 후 다음 turn이 텍스트-only 응답이면 안 된다.** 사용자가 "계속 작업이 멈춰버립니다" 류 진단을 하면, 그 응답에 **지금 즉시 실행할 tool call 1개**가 포함되어야 한다.

**Skill 자체에 `### EXECUTE-OR-STOP MANDATE` 같은 강제 섹션이 있으면 우선 적용** (compound-engineering-loop, frankbria-orchestrator). 동일 취지의 상시 규칙은 `~/.omo/rules/execute-or-stop.md` 다.
### Slash command

| 명령 | 용도 |
|---|---|
| `/orchestrate <args>` | multi-agent 워크플로우 실행기 (의도 파악 → 4요소 검증 → 위임 → 통합 → adversarial verification) |

## 4. Subagent 호출 규칙

| 상황 | 호출 |
|---|---|
| 코드/설정 변경 후 검증 필요 | `@verifier <대상 디렉토리 또는 파일>` |
| 다관점 웹 리서치 필요 | `@research-coordinator <주제>` (3-5 workstream fan-out) |
| 1-2줄 단순 수정 (오타, 환경설정 1개 값 등) | 호출 안 함 |
| 위임 결정이 애매할 때 (위 7단계 적용) | `subagent-delegation` skill 먼저 활용 |

subagent는 **read-only**다. 파일 수정은 메인 세션에서 한다. 중첩 subagent / background / Parallel-Sisyphus 상세: `docs/01-model-and-versions.md` 부록 A·B.

## 5. Context 보호

- 이 파일은 **180줄 이하**로 유지한다 (compaction 보호). 초과 시 `docs/` 로 분리한다.
- 큰 외부 파일(> 500줄)을 통째로 attach하지 않는다. 필요한 부분만 발췌 인용한다.
- persistent 작업의 중간 state는 `.opencode/state/<task>/` 아래에 파일로 기록한다. 예: `.opencode/state/migration-2026-08/progress.md`

## 6. 금지 행위

- `--force`, `--no-verify` 플래그 사용 (사용자가 명시적으로 요청한 경우 제외)
- `git push --force` to `main` / `master`
- hardcoded API key 커밋
- `anthropic/claude-*` 모델 ID 사용 (docs/01 §2)
- `.env`, `auth.json` 등 비밀 파일을 git 추적에 추가
- 새 provider/model 추가 시 `README.md` 미갱신
- **`oh-my-openagent installer` 를 `--skip-auth` 플래그 없이 실행 금지**: user `~/.omo/omo.jsonc` 가 `opencode/gpt-5-nano` (omO ULTIMATE_FALLBACK) 로 기록되어 repo 외부 호출이 깨진다. 재발 시 `scripts/sync-omo-user.ps1` (Linux/macOS 는 `.sh`) 로 동기화한다.
- **`oh-my-opencode` / `oh-my-openagent@beta` (v5 prerelease) 사용 금지**: `@beta`(5.1.0) / `@next`(4.5.12) 는 stable 아님. `oh-my-openagent@5.1.10` 로 고정한다. default agent 이슈 우회는 docs/01 §2 의 3중 조합으로 처리한다.
- **`claude` CLI 직접 호출 금지** (frankbria 통합): `scripts/install-frankbria.ps1` 이 `claude` 를 `opencode run --agent OpenCode-Builder --auto --format json` 으로 patch 한다. 직접 `claude -p "..."` 호출은 정책 위반이다.

## 7. 작업 후 (Post-work)

코드/설정 변경 후 다음을 수행한다:

1. **`@verifier <변경 대상>` 호출**: 3-stage 검증 (구문 / 동작 / 정합성)
2. persistent 작업이었다면 `.opencode/state/<task>/` state 파일 정리/갱신
3. 새 provider/model 추가 시 README, opencode.jsonc, 이 파일 3곳 동시 갱신 확인
4. **설치 가능한 자산을 바꿨다면** `scripts/deploy/manifest.json` 에 entry 를 추가하고 `scripts/deploy-all.ps1 -Verify` 로 `FAIL=0` 을 확인. entry 없는 기능은 배포되지 않는다 (§25)

## 8. 디렉토리 구조 (요약)

`AGENTS.md` · `opencode.jsonc` · `.omo/` · `scripts/` · `docs/` · `.opencode/`(skills · agents · commands · instructions · plugins · state) 구성. 상세: `docs/02-directory-and-plugins.md`.

## 9. Behavior Constraints Plugin

LLM 6가지 행동 문제(과잉 사고 · 어려운 단어 · 장황 · "정리해달라" 과잉 · scope creep · 아부)를 막는 4 plugin + permission 통합. 상세: `docs/02-directory-and-plugins.md`.

## 10. Bash / Terminal Hang Prevention

bash tool 은 stdin 이 닫힌 상태로 spawn 되므로 대화형 명령이 무한 hang 을 만든다. `< /dev/null` · 비-대화형 flag 를 쓰고, **모든 호출 전에 예상 소요시간을 먼저 계산해 그에 맞는 `timeout` 을 명시**한다 (표: `.opencode/instructions/bash-hygiene.md`). **timeout 부족으로 끊기면 같은 명령을 최소 2배 timeout 으로 재시도**하고 이전/새 값을 보고한다. **서버·데몬은 foreground bash 로 띄우지 않고**, stdin/stdout/stderr 를 파일로 돌리는 백그라운드 런처로 즉시 반환시킨 뒤 별도 짧은 명령으로 readiness 를 확인한다. hang 의심 시 `interactive_bash`. Gradle 은 PowerShell 파이프로 돌리지 않는다. 상세: `.opencode/instructions/bash-hygiene.md` · `docs/05-powershell-pitfalls.md`.
**이 규칙은 플러그인으로 강제된다** — `.opencode/plugins/bash-timeout-guard.js` 가 `tool.execute.before` 에서 `timeout` 없는 bash 호출을 실행 전에 차단하고, "timeout 을 넣어 재실행 / timeout 으로 끊겼으면 값을 늘려 재시도" 를 담은 오류를 tool 결과로 돌려준다 (2026-11-11 추가).
**Windows 필수: `rg` (ripgrep)** — 검증 명령과 병렬 검증이 `rg` 를 쓰므로 Windows 에서는 `.\scripts\install-ripgrep.ps1` 로 설치하고 OpenCode/TUI 를 재시작해 새 PATH 를 반영한다.

## 12. 환경 진단 도구

`scripts/diagnose-opencode-env.ps1` 로 핵심 사실을 JSON 으로 뽑고 `scripts/compare-diagnosis.ps1` 로 snapshot 을 diff 한다. 세션 시작 시 자동 inject 하지 않는다. 상세: `docs/03-diagnostics.md`.

## 13. frankbria-ralph-minimax 통합

frankbria 의 dual-gate + circuit-breaker 알고리즘을 빌려오고 `claude` CLI 호출을 `opencode run` 으로 전부 교체했다. 상세: `docs/04-frankbria-and-mnm.md`.

## 14. make-no-mistakes (mnm) 통합

mnm source(L2) + omO bridge(L4) + git-hook(L3) 3-layer 로 turn/tool/commit 단위 강제를 건다. 상세: `docs/04-frankbria-and-mnm.md`.

## 15. PowerShell BOM 보존 + bunx ANSI 회피

`.ps1` 은 UTF-8 BOM 포함으로 저장한다(BOM 없으면 PowerShell 5.1 이 한글에서 `ParseException`). `bunx` 는 `Start-Process -RedirectStandardOutput/-Error` 로 분리한다. 상세: `docs/05-powershell-pitfalls.md`.

## 16. product-on-purpose/pm-skills 통합

`v2.33.0` 고정, 68 skill + 6 agent + 11 command. `npx skills add` 와 `pm-skills-mcp` 는 쓰지 않는다. 상세: `docs/06-pm-skills.md`.

## 17. Cross-PC Self-Audit Installer

다른 PC 에서 5-layer self-audit 환경을 한 줄로 재현하는 installer 모음. 상세: `docs/07-self-audit-installer.md`.

## 18. obra/superpowers 통합

`v7.0.0` plugin. skill 이름에 접두어를 붙이지 않고, 도구 매핑은 `.opencode/instructions/superpowers-tool-mapping.md` 를 따른다. superpowers 우선 사용 규칙 전문은 `docs/08-superpowers.md` 에 있다.

## 19. mattpocock/skills 통합

`v1.3.1`, 27 skill 파일 복사 방식. `npx skills@latest add` 금지. 상세: `docs/09-mattpocock.md`.

## 21. verifier-team-loop 통합

비공개 `ezreal12/verifier-team-loop` 의 에이전트 2개 + 스킬 1개. 소스 vendoring 없이 `scripts/install-verifier-team-loop.ps1` 이 ref(SHA) 고정으로 user-level 복사한다. 갱신은 `-Ref <sha|main>`. 상세: `docs/11-verifier-team-loop.md`.

## 22. Verifier-Team-Lead + verifier-loop-controller

`TASK`/조건 검증은 두 실행 경로 중 하나로 돌린다. (a) `Verifier-Team-Lead` + `Verifier-Team-Member` + `verifier-team-loop` skill을 v3 `verifier-loop-controller` 플러그인이 제어한다. (b) `Verifier-Sisyphus` + `Verifier-Worker` + `verifier-engine` (`vs_*`, journal `verifier-engine/<hash>`, 원본 0줄 수정).

공통 계약: 조건 1개당 검증자 1명. task 첫 줄은 `VTL: {"v":1,"run_id":"...","phase":"work|verify","condition":"Cx|null","token":"..."}` envelope이고, 판정 기록은 트랙별로 다르다. (a)는 `verifier_loop_record_verdict` 만 인정하고, (b)는 `vs_report(kind="done"|"failed")` 와 `vs_view({mode:"report"})` 의 `보고 가능` 값을 인정한다. 0조건은 (a)에서 `zero_authorized:true` 와 비어 있지 않은 `zero_reason` 이 둘 다 있을 때만 허용하고, (b)에서는 Verifier-Sisyphus §2 의 "Zero COND" 규칙을 따른다(작업만 실행하고 보고에 "not verified" 를 쓴다). work 실행 중 verifier dispatch를 금지하고, FAIL이면 모든 조건을 전체 재검증한다. report는 전 조건 terminal + 체크리스트 존재, complete는 all pass + applied 일 때만 true다. active 원장이 없는 세션은 inert이고 VTL 세션 안의 잘못된 envelope는 fail-closed다.

BUG-01 stale inflight와 O-02 거짓 PASS는 수정했고, v2의 자연어/문자열 훅 27개는 제거 또는 교체했다. BUG-01은 구조적으로 닫혔다 — 재dispatch가 이전 running unit을 `failed/superseded`로, inflight 없는 running unit은 `reconcile`이 `failed/orphaned`로 닫는다. 하네스는 core 9/9 + E2E 8/8 + legacy 1/1 = 18/18 PASS. live E2E 3건(N=2 PASS, N=2 FAIL→fix→PASS, 0조건)도 통과했다. 전역 설치는 `.\scripts\sync-global-config.ps1` 후 `-Verify`(4/4 MATCH). 상세: `docs/12-verifier-sisyphus.md`, 설치: `docs/11-verifier-team-loop.md`, 설계: `docs/2026-11-19-verifier-loop-v3-design.md`, live: `docs/2026-11-19-verifier-loop-v3-live-test.md`.

## 23. OpenCode Supervisor (crash recovery)

opencode 크래시 후 세션을 재개하는 외부 감독자. **기존 opencode 소스는 수정하지 않는다** — 외부 스크립트 + `.opencode/plugins/crash-checkpoint.js` 확장 지점만 사용한다.
진입: `scripts/opencode-supervisor-start.ps1`(런처) · `scripts/opencode-supervisor.ps1`(watchdog) · `scripts/verify-opencode-supervisor.ps1`(C1–C5 검증). 상태: `.opencode/state/supervisor/`(session.json, checkpoint.json, supervisor.log, PHASE1/2/3).
안전 게이트: opencode 실행 파일/소스 수정 금지, STATE_DIR 밖 쓰기 금지, fail-closed. 상세: `docs/13-opencode-supervisor.md`.

## 24. graphify (코드 knowledge graph)

`scripts/install-graphify.ps1` 로 설치한다 (`graphifyy[mcp]` uv tool 핀 고정, idempotent). 그래프는 프로젝트마다 `graphify extract . --code-only` 로 만들고 `graphify-out/` 은 커밋하지 않는다. MCP 는 `opencode.jsonc` 의 `mcp.graphify` → `graphify-mcp`, 기본 경로는 `<cwd>/graphify-out/graph.json` 이며 그래프가 없으면 tool 호출에 `project_path` 를 넘긴다. 상세: `docs/01-model-and-versions.md` § MCP. LLM 기능은 쓰지 않는다: MCP `environment` 와 User 환경변수에 `GRAPHIFY_BACKEND=none` 을 두어 provider 선택·API key 탐색을 막고, 문서/PDF/이미지 시맨틱 추출과 LLM community naming 을 끈다.

## 25. 설치·업데이트 단일 경로 (deploy-all)

설치·업데이트·동기화 요청은 **`scripts/deploy-all.ps1` 하나로만** 처리한다 (Linux: `scripts/deploy-all.sh`). 개별 `install-*.ps1` 나열이나 `sync-all.ps1` 만으로는 완료가 아니다.

레지스트리 `scripts/deploy/manifest.json` 에 **entry 가 없는 기능은 배포되지 않는다.** `-Verify` 가 선언된 모든 목적지의 존재·해시를 확인하고 `FAIL=0` 이어야 완료다 (보고에 `SUMMARY` 와 `.opencode/state/deploy/last-report.json` 경로 포함). 상세·기능 추가 절차: `.opencode/instructions/deploy-discipline.md`, `docs/14-deploy-and-update.md`. 계기: 2026-12-07 experience 서비스 번들 누락으로 `exp_recover` 가 `service_script_missing` 으로 실패.

## 26. tokensave (코드 semantic graph MCP)

`scripts/install-tokensave.ps1` / `.sh` 로 설치한다 (prebuilt 바이너리, SHA256SUMS 검증, PATH 등록, idempotent). MCP 는 `opencode.jsonc` 의 `mcp.tokensave` → `tokensave serve` 이고, 인덱스는 프로젝트마다 `.tokensave/` 에 생기며 `auto_init=true` 라 git repo 는 첫 serve 에서 자동 초기화된다 (`.tokensave/` 는 커밋하지 않는다). 100% 로컬·API key 없음. **텔레메트리 OFF**: MCP `environment` 의 `TOKENSAVE_TELEMETRY=off` (worldwide counter 업로드 차단). **Windows 배포 자산은 v7.17.3 이 마지막**(2026-11-23)이라 installer 기본 핀도 7.17.3 이고 mac/linux 도 같은 핀을 쓴다. npm 패키지 `tokensave` 는 무관한 다른 프로젝트이며, `tokensave install --agent opencode` 는 `opencode.jsonc` 를 덮어쓰므로 실행하지 않는다. 상세: `docs/01-model-and-versions.md` § MCP, README § MCP.

## 27. mdBook (Markdown 책 생성 CLI)

`scripts/install-mdbook.ps1` / `.sh` 로 설치한다 (`rust-lang/mdBook`, MPL-2.0, 고정 0.5.4, SHA256 핀, PATH 등록, idempotent). 릴리스에 체크섬 파일이 없으므로 installer 안에 자산 해시를 고정한다. 책은 `mdbook init` → `mdbook build`(출력 `book/`) 또는 `mdbook serve --open`. 설치 경로: Windows `%LOCALAPPDATA%\Programs\mdbook\mdbook.exe`, Linux/macOS `~/.local/bin/mdbook`. 상세: README § mdBook.

## 28. OpenDeepWiki Agent (무키 포크, AI repository wiki + MCP)

`scripts/install-opendeepwiki-agent.ps1` / `.sh` 가 `ezreal12/opendeepwiki-agent` (MIT, 고정 커밋 `e4068d0fb3aff95c1ea81bcb0547af3fee040305`) 를 `~/.opendeepwiki-agent` 에 clone 하고 .NET 10 백엔드를 `publish/` 로 빌드한 뒤 `~/.opendeepwiki-agent/data/run-opendeepwiki-agent.ps1` / `.sh` 런처를 생성·기동한다. installer 는 요청 pin 을 해석하고 HEAD 가 전체 SHA 와 일치하는지 검증하며, 불일치·fetch/build/health 실패 시 원문 오류를 출력하고 종료한다(다른 ref·기본값으로 대체하지 않는다). fresh 설치는 `data/opendeepwiki.db` 를 초기화하고 기존 legacy DB 는 마이그레이션하며, 이전 설치 잔재는 정리한다. JWT 서명 키는 설치마다 고유한 랜덤 값으로 생성해 보존한다(고정 기본값 금지). 업그레이드 후에는 기존 서버가 healthy 여도 새 publish 반영을 위해 재기동한다. LLM 호출은 호스트 OpenCode CLI(`OpenCodeCli`)에 위임하므로 OpenDeepWiki LLM API 키가 필요 없다. MCP 는 `opencode.jsonc` 의 `mcp.opendeepwiki-agent` → `http://127.0.0.1:5265/api/mcp` (remote, `enabled: true`) 이며 `scripts/deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config` 로 설치·전역 반영한다. 전역 플러그인 `.opencode/plugins/opendeepwiki-agent-autostart.js`(mirror-plugins 로 배포)가 OpenCode 시작 시 health 를 확인해 이미 켜져 있으면 재사용하고, 꺼져 있으면 런처를 실행해 health 까지 기다린다 (`OPENDEEPWIKI_AGENT_AUTOSTART=off` 로 비활성). host-native 로만 동작한다. 상세: README § OpenDeepWiki Agent.
