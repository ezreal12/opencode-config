# opencode-config

`ezreal12`의 OpenCode CLI 환경을 여러 PC와 버전에서 재현하기 위한 설정 저장소다. 에이전트·스킬·플러그인·설치 스크립트·문서를 Git으로 버전 관리하며 비밀 값은 저장하지 않는다.

Last updated: 2026-12-20

## 주요 기능

- **OpenCode 설정 (`opencode.jsonc`)** — MiniMax(Anthropic-compatible) 프로바이더와 6개 모델(`MiniMax-M3.1-Flash`, `MiniMax-M3`, `MiniMax-M2.7`, `MiniMax-M2.7-highspeed`, `MiniMax-M2.1`, `MiniMax-M2`), `minimax-coding-plan`의 `DeepSeek-Flash` 모델, 권한·compaction·instructions·MCP·플러그인을 정의한다. `default_agent`는 `OpenCode-Builder`다.
- **omO 설정 (`.omo/omo.jsonc`)** — `oh-my-openagent@5.1.10`의 agent/category 모델을 `opencode-go/deepseek-v4.1-flash`로 고정하고 telemetry를 끈다. `team_mode`, `tmux`, `hashline_edit`이 켜져 있다.
- **MCP 서버** — `playwright`(`@playwright/mcp@0.0.80`), `chrome-devtools`(`chrome-devtools-mcp@1.10.1`), `markmap`(`@jinzcdev/markmap-mcp-server@0.2.0`), `graphify`(`graphify-mcp`), `tokensave`(`tokensave serve`)를 등록한다. `opendeepwiki-agent`(remote, `http://127.0.0.1:5265/api/mcp`, `enabled: true`)는 호스트 네이티브 OpenDeepWiki 포크를 OpenCode CLI로 구동하며, 전역 플러그인 `opendeepwiki-agent-autostart.js`가 OpenCode 시작 시 서버를 기동하거나 재사용한다.
- **에이전트·스킬·명령** — `.opencode/agents/`에 `verifier`, `research-coordinator`, `ste100-sisyphus`, `Parallel-Sisyphus`, `Parallel-Worker`, `Verifier-Sisyphus`, `Verifier-Team-Lead`, `Verifier-Team-Member`, `Verifier-Worker` 등이 있다. `.opencode/skills/`에는 15개 프로젝트 스킬이 있고 `.opencode/commands/orchestrate.md`는 `/orchestrate` 명령을 제공한다.
- **플러그인** — `opencode.jsonc`에 `oh-my-openagent@5.1.10`, `outlines-tools`, `instructor-tools`, `guardrails-validator`, `sycophancy-defense`, `superpowers@v7.0.0`을 등록한다. `.opencode/plugins/`에는 `bash-timeout-guard`, `fable-method-guard`, `parallel-sisyphus`, `verifier-engine`, `verifier-loop-controller`, `experience-system`, `opendeepwiki-agent-autostart` 등도 있다.
- **설치 자동화** — `scripts/deploy-all.ps1`(Windows) / `scripts/deploy-all.sh`(Linux/macOS)가 `scripts/deploy/manifest.json`을 읽어 자산 동기화·외부 스킬/도구 설치·검증을 수행한다.
- **보조 시스템** — `src/constraints/`의 Python behavior-constraints 레이어(outlines·instructor·guardrails·sycophancy defense), `exp_agent/`의 experience agent 모듈, `tests/`의 pytest 테스트, `docs/`의 설계·운영 문서 44개가 있다.

## 사용법

### 요구사항

- **OpenCode CLI**: 이 저장소는 MiniMax thinking-effort fork `1.19.4+minimax.4` 사용을 전제로 한다. 설치는 manifest의 `opencode-fork` 항목이 담당한다. `docs/01-model-and-versions.md` 기준으로 fork 빌드에는 Bun 1.4.4+, Web UI에는 Node 20.19+ 또는 22.12+가 필요하다.
- **API 키**: `opencode.jsonc`가 `{env:MINIMAX_API_KEY}`를 참조하므로 `MINIMAX_API_KEY` 환경변수를 설정한다.
- **Windows**: PowerShell 5.1+와 `rg`(ripgrep)가 필요하다(`scripts/install-ripgrep.ps1`).
- **Python behavior-constraints**: `pip install -r requirements-behavior-constraints.txt` (문서 주석 기준 Python 3.12+).

### 설치·업데이트

설치·업데이트·동기화는 단일 경로인 `deploy-all`로 실행한다. 기능은 `scripts/deploy/manifest.json`에 entry가 있어야 배포된다.

```powershell
.\scripts\deploy-all.ps1                 # 전체 설치 + 검증
.\scripts\deploy-all.ps1 -Verify         # 검증만 (쓰기 없음)
.\scripts\deploy-all.ps1 -Tier assets    # 네트워크 없이 repo 자산만 동기화
.\scripts\deploy-all.ps1 -DryRun         # 계획과 현재 gap만 출력
```

```bash
./scripts/deploy-all.sh
```

- 결과 보고서는 `.opencode/state/deploy/last-report.json`(gitignored)에 기록된다. `FAIL=0`이어야 완료다.
- `opendeepwiki-agent` MCP는 `scripts/deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config`로 설치·전역 반영하며, `~/.opendeepwiki-agent/data/run-opendeepwiki-agent.ps1` / `.sh`로 수동 기동할 수 있다. health는 `http://127.0.0.1:5265/health`다.
- 환경 진단은 `scripts/diagnose-opencode-env.ps1` / `.sh`와 `scripts/compare-diagnosis.ps1` / `.sh`를 사용한다.

## 저장소 구조

```text
opencode-config/
├── opencode.jsonc                  # provider/model, permission, instructions, MCP, plugin
├── AGENTS.md                       # 세션에 자동 로드되는 프로젝트 규칙
├── package.json                    # deploy 스크립트 별칭
├── pytest.ini                      # tests/ + src/ pythonpath 설정
├── requirements-behavior-constraints.txt
├── .omo/omo.jsonc                  # oh-my-openagent override
├── .opencode/
│   ├── agents/                     # verifier, Parallel-*, Verifier-*, exp-* 등
│   ├── skills/                     # 프로젝트 스킬 15개 디렉터리
│   ├── commands/orchestrate.md     # /orchestrate
│   ├── instructions/               # 공통 지침 9개 (bash-hygiene, deploy-discipline 등)
│   ├── plugins/                    # plugin entrypoint + parallel-sisyphus/, verifier-engine/, experience-system/
│   ├── experience-system/          # experience system 최소 설계 문서
│   └── templates/plugin-template.js
├── scripts/
│   ├── deploy/manifest.json        # 설치 가능 기능 레지스트리
│   ├── deploy-all.{ps1,sh}         # 단일 설치·검증 진입점
│   ├── install-*.{ps1,sh}          # 개별 installer (deploy-all이 호출)
│   ├── sync-*, diagnose-*, verify-*, opencode-supervisor-* 등
│   └── experience-system/          # experience service/설치 스크립트
├── src/constraints/                # Python behavior-constraints 레이어
├── exp_agent/                      # experience agent (db, decision, learn, retrieval, review, security, service)
├── tests/                          # pytest 테스트 (experience-*, verifier-*, guardrails 등)
├── docs/                           # 설계·운영 문서 44개
└── .githooks/pre-commit
```

## 요구사항 및 주의사항

- **비밀 값 금지**: `auth.json`, `.env`, `.env.*`, `*.local.json`은 `.gitignore`에 있다. API 키는 커밋하지 않고 `{env:MINIMAX_API_KEY}` 참조만 쓴다.
- **모델 규칙**: `anthropic/claude-*` 모델 ID는 어떤 변형도 쓰지 않는다. `default_agent`를 `"build"`로 두면 subagent 오류가 나므로 `"OpenCode-Builder"`를 유지한다.
- **omO 버전 고정**: `oh-my-openagent@5.1.10`을 쓴다. `@beta`/`@next`는 쓰지 않는다.
- **설치 단일 경로**: 개별 installer를 나열하기보다 `scripts/deploy-all.ps1` / `.sh`를 사용한다. 검증은 `-Verify`로 `FAIL=0`을 확인한다.
- **PowerShell BOM**: 한글이 들어간 `.ps1`은 UTF-8 BOM으로 저장한다. BOM이 없으면 PowerShell 5.1에서 `ParseException`이 날 수 있다(`docs/05-powershell-pitfalls.md`).
- **MCP/플러그인 전제**: `graphify`·`tokensave`는 각각 `graphify-mcp`·`tokensave`가 PATH에 있어야 한다. `opendeepwiki-agent`는 `~/.opendeepwiki-agent` 설치와 호스트 OpenCode CLI 인증이 필요하며, 전역 자동 기동 플러그인이 서버를 시작하거나 재사용한다.
- **문서 참고**: 모델·버전 이력은 `docs/01-model-and-versions.md`, 디렉터리·플러그인은 `docs/02-directory-and-plugins.md`, 배포 규칙은 `docs/14-deploy-and-update.md`, verifier 계열은 `docs/11-verifier-team-loop.md`·`docs/12-verifier-sisyphus.md`, supervisor는 `docs/13-opencode-supervisor.md`를 본다.
- **테스트**: `pytest.ini`가 `tests/`를 대상으로 설정되어 있으나, 이 README 갱신 시점에 테스트 실행 결과를 주장하지 않는다.
