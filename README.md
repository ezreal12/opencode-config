# opencode-config

`ezreal12`의 OpenCode CLI 환경을 여러 PC와 버전에서 재현하기 위한 설정 저장소다. 에이전트·스킬·플러그인·설치 스크립트·문서를 Git으로 버전 관리하며 비밀 값은 저장하지 않는다.

Last updated: 2026-12-21

## 주요 기능

- **OpenCode 설정 (`opencode.jsonc`)** — MiniMax(Anthropic-compatible) 프로바이더와 6개 모델(`MiniMax-M3.1-Flash`, `MiniMax-M3`, `MiniMax-M2.7`, `MiniMax-M2.7-highspeed`, `MiniMax-M2.1`, `MiniMax-M2`), `minimax-coding-plan`의 `DeepSeek-Flash` 모델, 권한·compaction·instructions·MCP·플러그인을 정의한다. `default_agent`는 `OpenCode-Builder`다.
- **ChatGPT OAuth** — ChatGPT OAuth 로그인으로 OpenCode에서 ChatGPT 계정을 사용할 수 있다. 설정·로그인 절차와 세부 동작은 `docs/16-chatgpt-oauth.md` 를 본다.
- **omO 설정 (`.omo/omo.jsonc`)** — `oh-my-openagent@5.1.10`의 agent/category 모델을 `opencode-go/deepseek-v4.1-flash`로 고정하고 telemetry를 끈다. `team_mode`, `tmux`, `hashline_edit`이 켜져 있다.
- **MCP 서버** — `playwright`(`@playwright/mcp@0.0.80`), `chrome-devtools`(`chrome-devtools-mcp@1.10.1`), `markmap`(`@jinzcdev/markmap-mcp-server@0.2.0`), `graphify`(`graphify-mcp`), `tokensave`(`tokensave serve`)를 등록한다. `opendeepwiki-agent`(remote, `http://127.0.0.1:5265/api/mcp`, `enabled: true`)는 호스트 네이티브 OpenDeepWiki 포크를 OpenCode CLI로 구동한다. 전역 플러그인 `opendeepwiki-agent-autostart.js`는 OpenCode 시작 시 `~/.opendeepwiki-agent/data/install.json`의 commit/port/mcpUrl과 실행 중 서비스의 `/health`(`status: "healthy"`)·`/api/system/version`(`productName: "OpenDeepWiki"`, `2.0.6+<commit>`)을 대조해 일치할 때만 재사용하고, 서비스가 없으면 런처로 기동해 같은 조건을 검증한다. 불일치·오류는 `data/autostart-status.json`과 `client.app.log`/콘솔에 기록하고 fail-closed로 처리한다.
- **에이전트·스킬·명령** — `.opencode/agents/`에 `verifier`, `research-coordinator`, `ste100-sisyphus`, `Parallel-Sisyphus`, `Parallel-Worker`, `Verifier-Sisyphus`, `Verifier-Team-Lead`, `Verifier-Team-Member`, `Verifier-Worker` 등이 있다. `.opencode/skills/`에는 15개 프로젝트 스킬이 있고 `.opencode/commands/orchestrate.md`는 `/orchestrate` 명령을 제공한다.
- **플러그인** — `opencode.jsonc`에 `oh-my-openagent@5.1.10`, `outlines-tools`, `instructor-tools`, `guardrails-validator`, `sycophancy-defense`, `superpowers@v7.0.0`을 등록한다. `.opencode/plugins/`에는 `bash-timeout-guard`, `fable-method-guard`, `parallel-sisyphus`, `verifier-engine`, `verifier-loop-controller`, `experience-system`, `opendeepwiki-agent-autostart` 등도 있다.
- **설치 자동화** — `scripts/deploy-all.ps1`(Windows) / `scripts/deploy-all.sh`(Linux/macOS)가 `scripts/deploy/manifest.json`을 읽어 자산 동기화·외부 스킬/도구 설치·검증을 수행한다.
- **보조 시스템** — `src/constraints/`의 Python behavior-constraints 레이어(outlines·instructor·guardrails·sycophancy defense), `exp_agent/`의 experience agent 모듈, `tests/`의 pytest 테스트, `docs/`의 설계·운영 문서 49개가 있다.

## 사용법

### 요구사항

- **OpenCode CLI**: 이 저장소는 MiniMax thinking-effort fork `1.19.4+minimax.5` 사용을 전제로 한다. 설치는 manifest의 `opencode-fork` 항목이 담당한다. `docs/01-model-and-versions.md` 기준으로 fork 빌드에는 Bun 1.4.4+, Web UI에는 Node 20.19+ 또는 22.12+가 필요하다.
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
- `opendeepwiki-agent` MCP는 `scripts/deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config`로 설치·전역 반영한다. 상세 동작은 아래 OpenDeepWiki Agent 절을 본다.
- 환경 진단은 `scripts/diagnose-opencode-env.ps1` / `.sh`와 `scripts/compare-diagnosis.ps1` / `.sh`를 사용한다.

### OpenDeepWiki Agent

- **설치·핀 검증** — `scripts/install-opendeepwiki-agent.ps1`(Windows) / `.sh`(Linux/macOS)가 기본 핀 `e4068d0fb3aff95c1ea81bcb0547af3fee040305`(전체 SHA)로 `~/.opendeepwiki-agent`를 clone·`publish/` 빌드하고 `data/run-opendeepwiki-agent.ps1` / `.sh` 런처를 작성한다. 전체 SHA는 체크아웃한 HEAD와 일치하는지 확인한다. ref 해석·fetch·checkout·publish·health 확인 실패는 원문 오류를 출력하고 0이 아닌 코드로 종료하며 다른 ref·기본값으로 조용히 대체하지 않는다. `data/install.json`은 빌드·런처 작성·기동/재기동이 모두 성공한 뒤에만 원자적으로 기록한다. `-Port`/`--port`로 포트를 바꾸면 런처 기본값·마커·기동 포트에 함께 적용된다.
- **DB 바인딩 자동 복구** — fresh 설치는 legacy endpoint/model 기본값 없이 빌트인 `opencode-cli` 공급자 바인딩으로 시작한다. 기존 legacy DB는 서버 시작 시 마이그레이션이 `WIKI_CATALOG`/`WIKI_CONTENT`/`WIKI_TRANSLATION`/`GRAPHIFY` 바인딩에서 legacy·비활성·누락 공급자나 `ark-code-latest` 모델을 빌트인 `opencode-cli`로 자동 재바인딩한다. 유효한 모델이 없으면 명시 설정/활성 모델 또는 기본 `minimax-coding-plan/DeepSeek-Flash`를 사용한다. legacy `legacy-opencodecli-*` 공급자와 `ark-code-latest` 모델은 비활성화된다. 마이그레이션 실패는 로그 후 예외를 다시 던져 기동을 중단한다.
- **JWT 비밀값** — 고정 기본값을 쓰지 않는다. `JWT_SECRET_KEY` 환경변수가 있으면 우선 사용하고, 없으면 `~/.opendeepwiki-agent/data/jwt_secret.txt`를 읽거나 최초 기동 시 임의의 긴 랜덤 값(Windows Base64 48바이트, Linux/macOS hex 32바이트)을 생성해 보존한다. 비밀 파일이 비어 있거나 읽을 수 없으면 실패한다.
- **업그레이드 재기동** — installer는 이전 서버가 healthy여도 새 publish를 반영하기 위해 관리 중인 OpenDeepWiki 프로세스를 중지하고 런처 `-Restart`/`--restart`로 재기동한 뒤 `/health`를 확인한다. 포트가 healthy인데 관리 프로세스를 찾지 못하거나 중지 후에도 healthy면 실패한다.
- **삭제 정리** — 관리자 API로 저장소를 삭제하면 soft-delete와 함께 `REPOSITORIES_DIRECTORY` 아래 작업공간(다른 활성 저장소와 공유하면 해당 브랜치 디렉터리만)과 `_uploads`의 업로드 아카이브를 정리한다. 경로 이탈·삭제 실패는 로그에 남기고 HTTP 500과 원문 오류 메시지로 응답한다.
- **fail-closed 오류 보고** — installer·런처·autostart plugin은 오류를 삼키지 않는다. OpenCode CLI 호출 실패는 모델/에이전트 컨텍스트와 stderr 요약을 포함해 보고하며 다른 CLI·provider·model·API key로 폴백하지 않는다. host-native 전용으로 동작한다.

### 허브 자동 재시작

- **동작(설계 기준)** — 허브 모드 TUI가 로컬 허브(`hub.json` 또는 `OPENCODE_HUB=<port>`)의 소실을 감지하면 `/global/health` 로 확인한 뒤 같은 포트에 허브를 다시 띄우고 TUI를 재연결한다. 재시작 경로는 어떤 프로세스도 kill 하지 않는다. 10분에 3회 breaker와 palette `server.restart` 수동 재시도를 둔다.
- **환경 변수** — `OPENCODE_HUB_RECOVERY=auto|notify|off`(기본 `auto`; `notify` 감지·알림만, `off` 비활성). `off`/`notify` 는 TUI 시작 시 초기 `connectHub()` 기동을 막지 않으며, 시작 기동까지 끄려면 `OPENCODE_HUB=off` 를 쓴다.
- **범위** — 허브 모드 TUI가 연결한 로컬 허브만 대상이다. `opencode run`, `--mini`, `attach`, `--port`/`--hostname`, embedded worker, TUI가 실행 중이 아닐 때의 복구는 범위 밖이다.
- **상태** — 2026-12-21 포크에 구현을 반영했고 단위·TUI·typecheck·격리된 실제 허브 E2E를 통과했다. 수동 Windows TUI M01~M04와 실제 4310 허브 cold start 실측은 미실행이다. 상세와 검증 상태는 `docs/15-hub-auto-restart.md` 를 본다.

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
├── docs/                           # 설계·운영 문서 49개
└── .githooks/pre-commit
```

## 요구사항 및 주의사항

- **비밀 값 금지**: `auth.json`, `.env`, `.env.*`, `*.local.json`은 `.gitignore`에 있다. API 키는 커밋하지 않고 `{env:MINIMAX_API_KEY}` 참조만 쓴다.
- **모델 규칙**: Claude(`anthropic/*`) 모델도 다른 provider 모델과 똑같이 선택할 수 있다(2026-12-22 차단 해제). `default_agent`를 `"build"`로 두면 subagent 오류가 나므로 `"OpenCode-Builder"`를 유지한다.
- **omO 버전 고정**: `oh-my-openagent@5.1.10`을 쓴다. `@beta`/`@next`는 쓰지 않는다.
- **설치 단일 경로**: 개별 installer를 나열하기보다 `scripts/deploy-all.ps1` / `.sh`를 사용한다. 검증은 `-Verify`로 `FAIL=0`을 확인한다.
- **PowerShell BOM**: 한글이 들어간 `.ps1`은 UTF-8 BOM으로 저장한다. BOM이 없으면 PowerShell 5.1에서 `ParseException`이 날 수 있다(`docs/05-powershell-pitfalls.md`).
- **MCP/플러그인 전제**: `graphify`·`tokensave`는 각각 `graphify-mcp`·`tokensave`가 PATH에 있어야 한다. `opendeepwiki-agent`는 `~/.opendeepwiki-agent` 설치와 호스트 OpenCode CLI 인증이 필요하며, 전역 자동 기동 플러그인이 설치 마커의 commit/port/mcpUrl과 실행 중 서비스의 health·version을 검증해 일치할 때만 재사용하고 불일치는 fail-closed로 보고한다.
- **문서 참고**: 모델·버전 이력은 `docs/01-model-and-versions.md`, 디렉터리·플러그인은 `docs/02-directory-and-plugins.md`, 배포 규칙은 `docs/14-deploy-and-update.md`, verifier 계열은 `docs/11-verifier-team-loop.md`·`docs/12-verifier-sisyphus.md`, supervisor는 `docs/13-opencode-supervisor.md`, 허브 자동 재시작은 `docs/15-hub-auto-restart.md`를 본다.
- **테스트**: `pytest.ini`가 `tests/`를 대상으로 설정되어 있으나, 이 README 갱신 시점에 테스트 실행 결과를 주장하지 않는다.
