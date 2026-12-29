# 01. 모델 · 버전 · MCP

> AGENTS.md §2 에서 분리 (2026-11-07). 원문을 그대로 옮기고 섹션 번호를 유지했다. §4 의 상세 부록 2개도 함께 둔다.

## 2. 모델 규칙

**기본 모델**: top-level `model` 을 두지 않는다 (2026-10-26 제거). default agent(`OpenCode-Builder`), `build`, 나머지 대부분의 agent 에도 `model` pin 을 두지 않는다. 모델은 OpenCode 가 `~/.local/state/opencode/model.json` 의 `recent[0]` → provider 기본값 순서로 고른다. 단, omO 의 Claude fallback 을 막기 위해 `.omo/omo.jsonc` 의 5개 agent(`sisyphus`, `sisyphus-junior`, `prometheus`, `atlas`, `metis`) + 8개 category 에 `opencode-go/deepseek-v4.1-flash` pin 을 둔다 (2026-10-26). 추가로 `look_at` 이 쓰는 `multimodal-looker` 도 같은 모델로 pin 한다 (2026-10-26).

### 금지

- **`anthropic/*` 모델은 차단하지 않는다** (2026-12-22 해제). `claude-sonnet-4-5`, `claude-opus-4-1` 등 Claude 모델도 다른 provider 모델과 같이 선택할 수 있다. OpenCode 모델 ID 는 `<provider>/<model>` 형식이다.
- **omO 기본 chain 은 pin 없이 쓴다** (2026-12-22 해제). `.omo/omo.jsonc` 의 agent·category `opencode-go/deepseek-v4.1-flash` pin 을 제거했다. 과거에는 omO 의 Claude fallback 을 막으려고 pin 을 두었다. (`scripts/install-omo.ps1` 참조)
- **Hephaestus 는 비활성화** — omO 의 GPT-only hardcoded `requiresProvider` 필터로 MiniMax 환경 비호환 (2026-09-03 확인, 2026-09-09 v4/v5 stable 재검증 — version 한정 문제 아님). `disabled_agents` 로 비활성화했으며 omO upstream PR #5568 fix 후 재활성화 가능.

### omO plugin 통합

- **버전 핀**: `plugin: ["oh-my-openagent@5.1.10"]` (v5 stable, 5.1.10) 고정. 2026-10-03 npm `dist-tags.latest` 가 5.1.10 으로 이동 (5.1.7 컷오버 후 2개 patch release). `@beta`(5.1.0) / `@next`(4.5.12) 는 정식 stable 아님 → 사용 금지. 격리 검증 통과 후 main 머지 완료 (브랜치 `feat/omo-upgrade-2026-10-01` 머지 → 5.1.10 update는 2026-10-03 별도 commit).
- **설정 우선순위**: `.omo/omo.jsonc` (추적) > `~/.omo/omo.jsonc` (글로벌) — closest-wins. 모든 agent/category override 필수.
- **Telemetry 비활성화**: `[opencode].telemetry: false` (config) + `OMO_DISABLE_POSTHOG=1` (env var) — 이중 안전망. 2026-09 schema 에서 정식 지원.
- **opt-in 기능 (우리 환경 ON)**: `[opencode].team_mode.enabled: true` (Lead + 8 members parallel team system, 2026-09-01) · `[opencode].team_mode.tmux_visualization: true` (**Windows: `winget install arndawg.tmux-windows` 필수** — arndawg/tmux-windows v3.6a-win32.7, PATH reload 후 사용 가능, PowerShell 5.1 은 새 창 필요) · `[opencode].hashline_edit: true` (LINE#ID hash-anchored edit tool, ⚠️ **MiniMax-M3 미검증** — Grok Code Fast 1 에서만 6.7%→68.3%, 문제 시 즉시 false 로 롤백) · `[opencode].comment_checker: {}` (주석 AI slop 제거) · `[opencode].auto_update: true`.
- **Rules Injection** (toggle 없음, built-in): `AGENTS.md` + `.omo/rules/**` 매 prompt 자동 inject. omO plugin 로드 시 항상 active.
- **새 PC**: `scripts/install-omo.ps1` (Windows) 또는 `scripts/install-omo.sh` (Linux/macOS) 실행 필수.

**default agent = native OpenCode build (picker 이름 `OpenCode-Builder`)** (2026-09-06 결정, 2026-09-09 정정) — omO 가 native `build`/`plan` 을 Sisyphus/Prometheus 로 대체하고, 살아남은 native build 를 `mode: subagent` 로 강등한 뒤 `OpenCode-Builder` 라는 이름으로 primary 슬롯에 재등록한다. 우리 정책은 **Sisyphus 자체는 보존하되 평소엔 native 로 시작**. 아래 3중 조합이 유일한 정상 우회다.

| # | 위치 | 값 | 이유 |
|---|---|---|---|
| 1 | `opencode.jsonc.default_agent` | `"OpenCode-Builder"` | **`"build"` 그대로 두면 `Error: default agent "build" is a subagent` 로 즉시 실패** (2026-09-09 E2E 검증) |
| 2 | `.omo/omo.jsonc` `sisyphus_agent` | `disabled: false` + `default_builder_enabled: true` + `replace_plan: false` + `planner_enabled: true` | Sisyphus 보존 + native build/plan 보존 |
| 3 | `.omo/omo.jsonc` `agent_order` | `["build", "plan", "sisyphus", "prometheus"]` | omO PR #3858 (1.3+) Tab cycling override. sort shim 이 picker 정렬을 강제. 1.3 미만은 무시 (fallback: Sisyphus 우선) |

- **결과**: Tab 순환 시 `build` → `plan` → `Sisyphus` → `Prometheus` 4개 사용 가능. Startup 은 OpenCode-Builder.
- **Sisyphus 보존 확인**: `@sisyphus <요청>`, `ultrawork: <요청>`, `ulw: <요청>` 정상 동작.
- **Sisyphus 완전 OFF**: `.omo/omo.jsonc` 의 `sisyphus_agent.disabled` 를 `true` 로 변경 (`default_agent` 는 `"OpenCode-Builder"` 유지). 이 경우 `@sisyphus` / `ultrawork:` 도 불가. 되돌릴 때 `disabled: false`.
- **issue #3900 (open, omO)**: `reorderAgentsByPriority()` 가 `default_agent` 를 무시하고 Sisyphus 를 강제 1순위로 배치하는 버그. `sisyphus_agent.default_builder_enabled: true` + `default_agent: "OpenCode-Builder"` 조합이 유일한 우회이며 **v5 stable(5.1.10)에서도 fix 미확인 — 3중 조합 유지 필수** (2026-09-09 v5 beta 회귀가 5.1.10 에서도 fix 안 됨).

### ste100-sisyphus 신규 agent (2026-10-13)

- Sisyphus 와 동급 primary agent. 호출: `opencode run --agent ste100-sisyphus '...'` 또는 TUI Tab → `ste100-sisyphus`.
- 모든 답변을 **ASD-STE100 Issue 9** Writing Rules + Dictionary 일반 원칙으로, 한국어로, 강도 Hard. 시스템 프롬프트: `.opencode/agents/ste100-sisyphus.md` (한국어 plain language — 모델이 STE100 으로 답변하려면 프롬프트 자체도 STE100 따라야 함, 무한 재귀 회피).
- **primary 강제 조건**: omO 의 `OverridableAgentNameSchema` (dist/index.js line 26170) 에 hardcoded enum 이라 기본 subagent 로 등록된다. `opencode.jsonc` 의 `agent.ste100-sisyphus` 블록에 `mode: "primary"` + `permission` **객체** (`{"*": "allow", "doom_loop": "ask"}` — 단순 문자열 `"*"` 는 Zod `PermissionActionConfig` 가 reject) 명시 필수. 필드 누락 시 `(subagent)` 강등 + default fallback (2026-10-13 검증). permission 형식 오류 시에도 블록 전체 drop.
- omO picker 통합: `agent_order` 배열 5번째 항목. `opencode.jsonc.permission.task.ste100-sisyphus: "allow"` 추가. model pin 은 두지 않는다.
- **Karpathy 무관**: ASD-STE100 은 1983 년 AECMA (현 ASD Brussels) 가 제정한 spec. Karpathy 는 2026 년에 tweet 한 사람일 뿐 원자가 아님. 조사 배경: `.opencode/research/ste100-investigation/RESEARCH.md` (268 줄).
- Sisyphus 완전 OFF 와 독립 — `ste100-sisyphus` 만 끄려면 `opencode.jsonc` 의 `agent.ste100-sisyphus` 블록 + `permission.task.ste100-sisyphus` 라인 삭제.

### OpenCode 버전 — MiniMax thinking effort fork (2026-10-21 첫 도입 / 2026-11-28 Bun 1.4.4·v1.19.4 상향)

- **권장 버전 = private fork** `1.19.4+minimax.6` (base: upstream `anomalyco/opencode` v1.19.4 `148842ef7cb1bc34192b3fff57d0f9721ab9c801`). 빌드 런타임 = **Bun 1.4.4** (upstream PR `anomalyco/opencode#58087`, merge `37d973754ba6cc31732f93421c0c18b675841573`). 저장소: `https://github.com/ezreal12/opencode-bun144-thinking-effort` (private). 설치 = `scripts/install-opencode.ps1`.
- **Bun 핀**: 포크 빌드는 `bun@^1.4.4` 를 요구한다 (`packages/script/src/index.ts`). 1.4.4 미만이면 빌드가 `requires bun@^1.4.4` 로 실패하므로, `install-opencode.ps1` 이 bun 버전을 확인하고 1.4.4 미만이면 fork 빌드를 건너뛴다.
- **Node 핀 (빌드)**: 포크 빌드의 Web UI (Vite 7) 가 Node 20.19+ 또는 22.12+ 를 요구한다. Ubuntu 24.04 기본 apt nodejs 18.19 로는 `crypto.hash is not a function` 으로 빌드가 실패한다 (NodeSource 22.x 등으로 올린다).
- **fork main 갱신 (2026-12-15)**: `ezreal12/opencode-bun144-thinking-effort` 의 `main` = `579bcb0db8` — `fix/model-inheritance-2026-12-08` (모델 상속 3커밋 + 허브/웹 콘솔, `1.19.4+minimax.2`)를 fast-forward 병합. 부모는 2026-11-28 의 `a572775f7a` (v1.19.4 위 minimax vendoring, Bun 1.4.4). `install-opencode.ps1` 이 이 repo 의 `main` 을 clone 한다.
- **fork main 갱신 (2026-12-17)**: `main` = `7faef80ba4` — 허브 모드에서 전역 설정·스킬 파일 변경을 감시해 `POST /global/reload` 로 재시작 없이 반영한다(`packages/opencode/src/server/hub-watch.ts`, `serve.ts` 허브 분기). 버전 문자열은 `1.19.4+minimax.2` 유지. 검증: 스킬 추가·수정·삭제 / `opencode.jsonc` 변경 반영, 허브 PID 유지. `install-opencode.ps1`·`.sh` 는 `main` 을 fetch/reset 후 매번 재빌드하므로 재설치해도 유지된다.
- **fork main 갱신 (2026-12-18)**: `main` = `c9db0a8c65` — `default agent "OpenCode-Builder" not found` 수정. 명단(agent registry)을 플러그인 config hook 이 수정한 config 객체로 만든다(`plugin/index.ts` `config()`, `agent/agent.ts`). 허브 파일 감시는 연속 변경을 묶고 재로딩을 겹치지 않게 하며 `~/.claude/skills/synced`·`.staging` 을 무시한다(`server/hub-watch.ts`, 끄기: `OPENCODE_HUB_WATCH=0`). TUI 이벤트 스트림 안정화 6커밋 포함. 버전 문자열은 `1.19.4+minimax.2` 유지. 검증: 격리 실서버 비교 시험(수정 전 12/15 고장·로그 오류 637건 → 수정 후 0/30·0건) — `docs/evidence/2026-12-18-default-agent-not-found/`.
- **fork main 갱신 (2026-12-19)**: `main` = `ee2db8026f` — `Tool execution aborted` 자동 복구. reload·설정 갱신·인스턴스 dispose로 진행 중 tool이 중단되면 `metadata.abort`에 사유를 기록하고 모델이 보는 tool 결과에 중단 내용과 계속 진행 안내를 전달한 뒤, 새 인스턴스에서 `SessionPrompt.resume`으로 세션을 이어서 실행한다(세션당 최대 3회). 명시적 user abort·task 자식 취소·provider 오류는 자동 재개하지 않는다. 버전 문자열을 `1.19.4+minimax.3` 으로 갱신(`scripts/install-opencode.ps1`·`.sh` 포함). 검증: typecheck exit 0, 관련 테스트(processor 18, prompt 52 pass/14 skip, message-v2 43, task 26, httpapi-instance-context 9, httpapi-config 2, subagent-data 5, hub-watch 9) 통과, 빌드 smoke test `1.19.4+minimax.3`, 전역 설치본 `~/.opencode/bin/opencode.exe` 교체 및 `opencode --version` 확인.
- **fork main 갱신 (2026-12-19, hub auto-upgrade)**: `main` = `3a68c865b9` — 구버전 허브 자동 교체 + 구버전 허브 배너. TUI 시작 시 `/global/health` version과 `InstallationVersion`을 비교하고, 허브가 구버전이면 idle일 때만 `/global/hub/restart`로 교체한다. 활성 세션이 있으면 구버전 허브를 유지하면서 `/global/hub/version`으로 새 버전을 알리고 `server.hub.outdated` 이벤트를 모든 TUI에 전송한다. 각 TUI 세션 화면 상단에 `구버전 허브 사용 중 · 현재 v<hubVersion> → 새 버전 v<newerVersion>` 배너를 표시한다. 버전 문자열을 `1.19.4+minimax.4`로 갱신(`scripts/install-opencode.ps1`·`.sh` 포함).
- **fork 갱신 (2026-12-29, ChatGPT OAuth)**: `fix/model-inheritance-2026-12-08` = `c601ecc2bd` — `fix(plugin): keep Codex OAuth allowed models when metadata is missing`. ChatGPT Pro/Plus OAuth 로그인 경로를 확인·보강했다. `packages/opencode/src/plugin/openai/codex.ts` 에 `ChatGPT Pro/Plus (browser)`(PKCE + `localhost:1455` 콜백)와 `ChatGPT Pro/Plus (headless)`(기기 코드, `https://auth.openai.com/codex/device`) method 가 있고, `packages/opencode/src/plugin/index.ts` 의 `internalPlugins` 에 `CodexAuthPlugin` 이 등록된다. `codex.ts` 의 `models` hook 은 `provider.models` 메타데이터가 비어 있어도 `ALLOWED_MODELS` 기본 모델 정의로 OAuth 목록을 유지한다. 버전 문자열을 `1.19.4+minimax.6` 으로 갱신(`scripts/install-opencode.ps1`·`.sh` 포함). 검증: typecheck exit 0, `codex.test.ts` 45 pass 0 fail, `opencode auth list` 에 `OpenAI` / `oauth` 확인, `opencode models openai` 57개 목록 exit 0, 실제 호출 성공 모델 `openai/gpt-6-sol`·`openai/gpt-6-luna`·`openai/gpt-6-astra`(`gpt-5.4`/`gpt-5.5`/`gpt-5.6` 은 ChatGPT Codex 계정에서 unsupported), 전역 설치본 `~/.opencode/bin/opencode.exe` 교체 및 `opencode --version` → `1.19.4+minimax.6`. TUI `/models` 목록에서 `openai` 모델 표시와 `GPT-6 Luna` 응답을 사용자가 확인했다. 로그인·확인 절차는 `docs/16-chatgpt-oauth.md` 를 본다.
- **허브 자동 재시작 (2026-12-21, 구현)**: 허브 모드 TUI 전용 자동 재시작 구현과 운영 규칙은 `docs/15-hub-auto-restart.md` 를 본다. 포크 작업 트리에 구현했고 단위·TUI·typecheck·격리된 실제 허브 E2E를 통과했다. 수동 Windows TUI M01~M04와 실제 4310 허브 cold start 실측은 미실행이며, 커밋·릴리스 후 fork commit/version과 검증 결과를 이 절에 기록한다. supervisor(`docs/13-opencode-supervisor.md`)의 TUI/run 세션 재개와 다른 계층이다.
- **포크의 추가 기능**: MiniMax M3.1 thinking 강도 5단계 조절 (방향키 · `ctrl+o` 전용 창), 모델 상속 수정, 허브/웹 콘솔, 허브 파일 감시(전역 `opencode.jsonc`·스킬·agent·command·instruction 변경을 재시작 없이 반영), `Tool execution aborted` 자동 복구(reload·설정 갱신으로 도구가 중단되면 사유를 모델에 전달하고 세션을 이어서 실행). M3.1 은 thinking 을 끌 수 없어서 (HTTP 400) 공식 빌드는 M3 용 켜고 끄기 항목만 낸다.
- **강도 5단계 자체는 `opencode.jsonc` 의 `reasoning_options` 설정만으로 공식 1.19.4 에서도 나온다** — fork 는 조작 방식(화면)을 더 준다. 공식 빌드로 fallback 해도 강도 조절은 유지된다.
- **업데이트 없음 (의도)**: `OPENCODE_CHANNEL=minimax` 로 빌드한다. 이 채널은 npm 에 없으므로 `opencode upgrade` 가 "Couldn't check for updates" 로 끝나고 공식 빌드로 포크를 덮어쓰지 않는다. `OPENCODE_DISABLE_AUTOUPDATE=1` 로 알림도 끈다.
- **DB 공유 필수**: `OPENCODE_DISABLE_CHANNEL_DB=1` 이 없으면 채널이 화이트리스트 밖이라 `opencode-minimax.db` 로 분리되어 기존 세션 기록이 사라진다. (`packages/core/src/database/database.ts` 의 `path()`)
- **`opencode upgrade` 실행 금지** — 공식 빌드로 포크를 잃는다. 되돌리려면 `scripts/install-opencode.ps1` 를 다시 실행한다.
- 스크립트 규칙: `gh` 로 private 저장소 접근 판정 → 가능하면 clone·빌드·설치, 불가하면 사용자가 셀프 설치한 `opencode` 를 확인하고 없으면 `exit 1` 로 강제. 상세 = README §OpenCode 버전.

- **새 표준의 미확정 한계 (2026-11-28)**: 재빌드는 성공(exe sha256 `8EF88F4D4F32A5A9804E95227103559536B12CE7B2AC071C02D284B45CE1A918`, `--version` `1.19.4+minimax.1`, FileVersion `1.4.4`), 그러나 ① 라이브 바이너리 미교체, ② Bun 1.4.4 가 세그폴트를 고친다는 증명 없음(미수정 빌드 43회 크래시 0 관측뿐). 상세: `docs/2026-11-28-opencode-bun144-upgrade.md`.

### MCP (Model Context Protocol)

6개 구성 (로컬 5개 활성: Playwright · chrome-devtools · markmap · graphify · tokensave + remote 1개: opendeepwiki-agent 기본 `enabled: true`). **버전 핀 필수 — `@latest` 금지** (임의 업데이트로 config 깨짐). 업그레이드 절차: `npm view @playwright/mcp version` / `npm view chrome-devtools-mcp version` → `opencode.jsonc` 의 `command` 배열 갱신 → 이 § + README 동시 갱신. `opendeepwiki-agent` 는 installer 의 고정 커밋 `e4068d0fb3aff95c1ea81bcb0547af3fee040305` 를 검증된 커밋으로 갱신한 뒤 재설치·재기동한다.

| MCP | package / 경로 | timeout | 비고 |
|---|---|---|---|
| `opencode.jsonc.mcp.playwright` | `@playwright/mcp@0.0.80` `--caps vision,pdf,devtools` | 30000 | headed (기본). persistent profile `%USERPROFILE%\AppData\Local\ms-playwright\` — workspace-hash 별 분리되어 로그인/쿠키 자동 보존. `--isolated` 금지 (사용자 명시: headed + 영속 프로필). cross-browser UI 자동화 (Firefox/Safari/WebKit) |
| `mcp.chrome-devtools` | `chrome-devtools-mcp@1.10.1` (Google 공식, Apache-2.0) `--userDataDir=%USERPROFILE%\.cache\chrome-devtools-mcp\chrome-profile` | 60000 | headed + `--no-usage-statistics` (`CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1` env 권장). `--isolated` 금지. Chrome DevTools 전문 (Perf trace / Network throttle / Heap snapshot / Console eval — Playwright 에 없는 영역, Stable Chrome 한정). cold start 에 Chromium spawn 포함 |
| `markmap` | `%APPDATA%\npm\node_modules\@jinzcdev\markmap-mcp-server\build\index.js` 를 `node` 로 직접 호출 | 120000 | **저장소 위치에 의존하지 않음** (소스 폴더 이동해도 동작). 도구 4개 (`markdown_to_mindmap`/`list_mindmaps`/`get_mindmap`/`cleanup_mindmaps`) + 프롬프트 1개 (`mindmap_from_content`). PNG/JPG/SVG 내보내기에 Playwright 브라우저 spawn 포함. 사용 규칙: `.opencode/instructions/markmap-mcp-usage.md`. 재배포 시 `npm run build` → `npm pack` → `npm install -g <tarball>` 후 `mcp.markmap.command` 를 실제 npm prefix 에 맞춤 |
| `mcp.graphify` | `graphify-mcp` (Graphify-Labs/graphify, Apache-2.0, PyPI `graphifyy[mcp]==0.9.119`) | 180000 | 코드베이스를 tree-sitter AST 로 파싱해 만든 knowledge graph 를 조회한다. 코드 파싱은 로컬이고 LLM·API key 불필요. tool 11개 (`query_graph`/`get_node`/`get_section`/`get_neighbors`/`get_community`/`god_nodes`/`graph_stats`/`shortest_path`/`list_prs`/`get_pr_impact`/`triage_prs`). graph 기본 경로는 `<cwd>/graphify-out/graph.json` 이고, 그래프가 없어도 서버는 기동하며 tool 호출에 `project_path` 를 넘긴다. 설치: `scripts/install-graphify.ps1`. 그래프 생성: `graphify extract . --code-only` + `graphify cluster-only . --no-label` LLM 은 전면 OFF — `mcp.graphify.environment.GRAPHIFY_BACKEND=none` (User 환경변수도 동일). provider 선택·API key 탐색 없음, 문서/PDF/이미지/영상 시맨틱 추출 스킵, community 이름은 `Community N` 유지. |
| `mcp.tokensave` | `tokensave` (tokensave-dev/tokensave-cli, MIT, Rust) `serve` | 120000 | 코드베이스를 tree-sitter 로 파싱한 로컬 semantic knowledge graph (심볼/호출/타입) 를 MCP 로 노출한다. 100% 로컬, API key 없음. 기본 노출은 core 11 tool + `tokensave_more`, `~/.tokensave/config.toml` 의 `tools = "full"` 로 전체 확장. 인덱스는 `<project>/.tokensave/` 이고 `auto_init=true` 라 `serve` 가 git repo 를 자동 초기화한다 (`tokensave init` / `sync` 수동 가능). 설치: `scripts/install-tokensave.ps1` / `.sh` (prebuilt, SHA256 검증, PATH 등록). **Windows 자산은 v7.17.3 이 마지막** (2026-11-23) 이므로 설치 핀도 7.17.3. 텔레메트리 OFF — `mcp.tokensave.environment.TOKENSAVE_TELEMETRY=off`. `tokensave install` 은 쓰지 않는다 (config 덮어쓰기). |
| `mcp.opendeepwiki-agent` | `http://127.0.0.1:5265/api/mcp` (ezreal12/opendeepwiki-agent, MIT, remote) | 120000 | 무키 OpenDeepWiki 포크를 호스트 네이티브 .NET 10 서버로 실행한다. 모든 LLM 호출은 호스트 OpenCode CLI(`OpenCodeCli`)에 위임하며 OpenDeepWiki API 키가 필요 없다. 설치: `scripts/install-opendeepwiki-agent.ps1` / `.sh` → `~/.opendeepwiki-agent` (고정 커밋 `e4068d0fb3aff95c1ea81bcb0547af3fee040305`, `publish/`, 런처 `data/run-opendeepwiki-agent.ps1` / `.sh`). installer 는 pin 유효성과 HEAD 일치를 검증하고 불일치·fetch/build/health 실패를 원문 오류로 보고한 뒤 종료한다(무음 대체 없음). fresh 는 `data/opendeepwiki.db` 를 초기화하고 기존 legacy DB 는 마이그레이션하며, 이전 설치 잔재를 정리한다. JWT 서명 키는 설치마다 고유하게 생성해 보존하고 고정 기본값을 쓰지 않는다. 업그레이드 후 healthy 서버도 새 publish 반영을 위해 재기동한다. installer 가 서비스를 기동하고 `http://127.0.0.1:5265/health` 를 확인한다. MCP `/api/mcp` global + `/api/mcp/{owner}/{repo}` repo-scoped. **`enabled: true` 가 기본** — 전역 자동 기동 플러그인(`opendeepwiki-agent-autostart.js`)이 OpenCode 시작 시 health 를 확인해 이미 켜져 있으면 재사용하고, 꺼져 있으면 런처로 기동한 뒤 health 까지 기다린다. `scripts/deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config` 로 설치·전역 반영. |

**Token 부하 주의**: MCP 는 모든 agent 의 tool list 에 schema 등록. Playwright + chrome-devtools 합산 ~30K. MiniMax-M3 1M context 대비 안전하나 MCP 추가 시 `opencode debug config` 로 부하 확인.

### CLI 도구 — mdBook (문서 책 생성)

`scripts/install-mdbook.ps1` / `.sh` 가 `rust-lang/mdBook` (MPL-2.0) v0.5.4 prebuilt 바이너리를 설치한다 (SHA256 핀 고정, PATH 등록, idempotent). Windows `%LOCALAPPDATA%\Programs\mdbook\mdbook.exe`, Linux/macOS `~/.local/bin/mdbook`. `mdbook init` → `mdbook build` (`book/`) / `mdbook serve --open`. MCP 가 아니라 LLM 을 쓰지 않는 로컬 CLI 다.

### 모델 변경 절차

`opencode.jsonc` 에 고정 `model` pin 을 두지 않는다. 모델은 TUI 선택 또는 `~/.local/state/opencode/model.json` 의 `recent[0]` 이 결정한다. 이 파일의 "기본 모델" 항목과 `README.md` 모델 specs 표를 갱신한다. 검증은 `opencode debug config` 로 한다. `.omo/omo.jsonc` 에 agent/category model pin 을 추가하지 않는다. 단, `look_at` 전용 `multimodal-looker` pin 은 예외다.

---

## 부록 A. 중첩 subagent / background (구 §4, 2026-11-02)

- `opencode.jsonc` 의 `agent.build.permission` 에 `task: allow` + `call_omo_agent: allow` 를 두어, omO 가 재등록하는 default primary `OpenCode-Builder` 가 subagent 를 호출할 수 있다.
- top-level `permission.task` 에 `sisyphus-junior` 를 추가했다. `explore`/`librarian` 은 agent-specific `deny` 로 계속 leaf 다.
- top-level `permission.call_omo_agent` 는 `*: allow`. 단, `explore`/`librarian` 은 자체 deny 가 우선한다.
- `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` 를 User env 로 설정하고 `scripts/install-omo.ps1` 에 추가했다. `run_in_background=false` 는 현재 `No assistant or tool response found` 로 실패하므로 `true` 를 쓴다.
- omO task wrapper 는 `subagent_type="sisyphus-junior"` 직접 호출을 막고 `category` 를 요구한다. `category: "quick"` 등으로 Sisyphus-Junior 가 자동 spawn 된다.

## 부록 B. Parallel-Sisyphus (v2, in-server plugin, 2026-11-06~)

- agents: `.opencode/agents/Parallel-Sisyphus.md` (primary orchestrator) + `Parallel-Worker.md` (primary worker; roleless tasks may spawn children).
- plugin: `.opencode/plugins/parallel-sisyphus.js` (entry) + `.opencode/plugins/parallel-sisyphus/` modules. 자식은 외부 프로세스가 아니라 같은 OpenCode 서버의 자식 세션(`parentID`)이다.
- tools: 부모 `ps_plan`/`ps_start`/`ps_wait`/`ps_control`/`ps_view`, 자식 `ps_report`/`ps_ask`.
- Always parallel: 독립 Task 2개 이상, `max_concurrent >= 2`. 단일/순차 계획은 `ps_plan`이 거부한다. 순차 작업은 다른 agent를 쓴다.
- Journal: `<OpenCode data>/parallel-sisyphus/<directory hash>/<run-id>.jsonl`. 프로젝트 폴더에는 Supervisor가 파일을 만들지 않는다. 보존 14일, Run당 5MB 상한.
- Limits: 동시 실행 15, depth는 표시용(강제 없음), 하위 트리 Task 30, `ps_wait` 최대 600초, 보고 1,000자, 출력 1,500자(status 4,000자).
- Isolation: `lease.mjs`(O_EXCL/하드링크, heartbeat+TTL, generation fencing), `journal.mjs`(append-only, fsync 옵션), `scope.mjs`(write scope/비밀 경로), `inherit.mjs`(부모 제약 강제), `guard-store.mjs`(감시 코드 해시/경로), `verify-store.mjs`(스냅샷/쓰기 lease), `escalation.mjs`(120초 실행시간마다 한 단계 상향).
- 검증 상태: `docs/2026-11-12-parallel-sisyphus-receipts-verification.md` 및 `docs/evidence/` 참조. 같은 코드로 M1–M4 네 시나리오가 한 라운드에 모두 PASS한 기록은 아직 없다.
- Legacy v1(PowerShell 스크립트 + `config/parallel-worker.jsonc` + `scripts/parallel-sisyphus-db.py`)은 2026-11-12에 제거되었다.
