# OpenCode Reproducible Environment

OpenCode CLI configuration for **ezreal12**. Cross-PC / Cross-Version OpenCode setup with **skills, subagents, and rules** — backed by Git.

> API key sanitized — no secrets committed. Provider-agnostic model selection (no hardcoded default) — never uses `anthropic/claude-*` models.

---

## 📑 Table of contents

1. [What this is](#-what-this-is)
2. [Prerequisites](#-prerequisites)
3. [Repository layout](#-repository-layout)
4. [Quick start — this project only (5 min)](#-quick-start--this-project-only-5-min)
5. [Full setup — with global apply (recommended)](#-full-setup--with-global-apply-recommended)
6. [omO plugin (oh-my-openagent)](#-omo-plugin-oh-my-openagent)
7. [Verification checklist](#-verification-checklist)
8. [Skills & Agents catalog](#-skills--agents-catalog)
9. [Configuration reference](#-configuration-reference)
10. [Customization — add your own skill/agent/command](#-customization--add-your-own-skillagentcommand)
11. [Keeping project ↔ global in sync](#-keeping-project--global-in-sync)
12. [Model policy](#-model-policy)
13. [API key — 3 options](#-api-key--3-options-pick-one)
14. [Provider notes](#-provider-notes)
15. [Built-in web search (Exa / Parallel)](#-built-in-web-search-exa--parallel)
16. [Model specs](#-model-specs)
17. [Troubleshooting](#-troubleshooting)
18. [Background research](#-background-research)
19. [obra/superpowers 통합](#-obrasuperpowers-통합-2026-10-21-추가)
20. [OpenCode 버전 (MiniMax thinking effort fork)](#opencode-버전-minimax-thinking-effort-fork)
21. [mdBook 통합](#-mdbook-통합-2026-12-19-추가)
22. [OpenDeepWiki 통합](#-opendeepwiki-통합-2026-12-19-추가)

---

## 📌 What this is

This repository contains a **complete OpenCode environment** designed to be reproducible across PCs and OpenCode versions. It bundles:

- **Provider + model config** (`opencode.jsonc`) — pre-configured MiniMax (Anthropic-compatible) with 6 models (M3.1-Flash as default + M3 backup), permission matrix, compaction, subagent_depth, **plugin registration**.
- **omO plugin** (`.omo/omo.jsonc`) — oh-my-openagent 11 agents + 54 hooks, all forced to MiniMax/M3 (모든 agent 통합). Auto-installed via `scripts/install-omo.{ps1,sh}`.
- **Skills** (8 project + 15 plugin-registered) — auto-trigger on specific phrases (e.g. "명세 작성해줘" → `spec-writer`). superpowers 15개는 plugin 이 `config.skills.paths` 로 주입한다.
- **Custom agents** (5) — read-only subagents (`@verifier`, `@research-coordinator`) + primary agents (`ste100-sisyphus`, `Parallel-Sisyphus`, `Parallel-Worker`).
- **Slash command** (1) — `/orchestrate <args>` for multi-agent workflow execution.
- **Project rules** (`AGENTS.md`) — auto-loaded by OpenCode into every session.

You `git clone` it, set one env var, and you have the same environment as this repo's author — on Windows, macOS, or Linux.

---

## 🚀 설치·업데이트 단일 경로 (deploy-all)

**설치·업데이트·동기화 요청은 `scripts/deploy-all.ps1` 한 줄로 처리한다.** 개별 `install-*.ps1` 을 손으로 나열하지 않는다. 목록을 기억으로 만들면 반드시 빠지고, 2026-12-07 에 experience 서비스 번들이 그렇게 누락됐다.

```powershell
.\scripts\deploy-all.ps1            # 전체 기능 설치 + 검증 (FAIL=0 이어야 완료)
.\scripts\deploy-all.ps1 -Verify    # 쓰기 없이 누락 감사
.\scripts\deploy-all.ps1 -Tier assets   # 전역 설정/스킬/플러그인만 (네트워크 없음)
```

```bash
./scripts/deploy-all.sh              # Linux/macOS
```

- 레지스트리: `scripts/deploy/manifest.json`. 기능은 `provides`(결과물 경로) · `runner` · `tier` 를 선언한다. **여기에 없는 기능은 배포되지 않는다.**
- 검증: 선언된 모든 목적지의 존재(및 mirror 는 해시)를 확인한다. `FAIL>0` 이면 exit 1.
- 결과물: `.opencode/state/deploy/last-report.json` (gitignored).
- 상시 규칙: `.opencode/instructions/deploy-discipline.md` · `AGENTS.md` §25 · 설계: `docs/14-deploy-and-update.md`


---

## ⚙ Prerequisites

A new PC needs these **before** running any OpenCode command:

| Tool | Version | Why | Install |
|---|---|---|---|
| **Node.js** | ≥ 18 (fork 빌드는 20.19+ 또는 22.12+ — Vite 7 요구) | Required by OpenCode (npm) | https://nodejs.org/ |
| **npm** | ≥ 9 (bundled with Node) | OpenCode install + plugin install | (comes with Node) |
| **Bun** | ≥ 1.4.0 (fork 빌드는 1.4.4+) | Required by omO installer (`bunx`); fork 빌드 wrapper 는 `bun@^1.4.4` 요구 | `irm bun.sh/install.ps1 \| iex` (Win) / `curl -fsSL https://bun.sh/install \| bash` (macOS/Linux) |
| **Git** | any recent | Clone this repo | https://git-scm.com/ |
| **OpenCode CLI** | fork `1.19.4+minimax.4` (base 1.19.4, 내장 Bun 1.4.4) | The actual tool | `.\scripts\install-opencode.ps1` (see below) |
| **PowerShell** | 5.1+ (Windows) or PowerShell 7+ (cross-platform) | This README's commands target PowerShell | Windows: pre-installed / macOS+Linux: `brew install powershell` or `apt install powershell` |
| **tmux** (선택) | any (Windows: 3.6a-win32.x / Linux: 3.x / macOS: 3.x) | omO Team Mode `tmux_visualization` 사용 시 필요. 미설치 시 team_mode 자체는 정상, pane 시각화만 skip | Windows: `winget install arndawg.tmux-windows` / Linux: `apt install tmux` / macOS: `brew install tmux` |
| **ripgrep** (`rg`) | any recent | **Windows 필수** — 검증 명령 `rg` 와 병렬 검증(Parallel-Sisyphus worker)이 쓴다 | `.\scripts\install-ripgrep.ps1` (winget `BurntSushi.ripgrep.MSVC`) |

**Verify prerequisites**:
```powershell
node --version        # v18+
npm --version         # 9+
bun --version        # 1.4.0+ (omO installer), 1.4.4+ (fork build wrapper)
git --version         # any
opencode --version    # 1.19.4+minimax.4 after install
$PSVersionTable.PSVersion   # 5.1 (Windows) or 7+ (cross-platform)
tmux -V               # (선택) 3.x — Team Mode tmux_visualization 사용 시
```

> macOS/Linux users: substitute the PowerShell commands below with bash equivalents. The OpenCode config is identical across platforms.

> **Windows + tmux note**: `winget install arndawg.tmux-windows` 로 설치 시 PATH에 `C:\Users\<user>\AppData\Local\Microsoft\WinGet\Packages\arndawg.tmux-windows_*\tmux.exe` 가 추가됨. 터미널 재시작 후 사용 가능. PowerShell 5.1은 PATH 변경을 세션 reload 시 반영하므로 새 창에서 검증.

---

## 🪟 Windows-specific notes

Windows 환경에서 발생하는 알려진 이슈와 해결:

| 이슈 | 증상 | 해결 |
|---|---|---|
| **tmux 미설치 + `tmux_visualization: true`** | `bunx oh-my-openagent doctor` 결과: `team_mode: enabled \| tmux: missing \| git: ok` (`exit 0`이지만 1 warn). OpenCode 실행 시 콘솔에 `[team-mode] tmux_visualization=true but tmux not available; layout will be skipped at runtime` 경고. team_mode 자체는 정상 작동 (parallel members), pane 시각화만 skip | `winget install arndawg.tmux-windows` (arndawg/tmux-windows v3.6a-win32.7). PowerShell 5.1 PATH refresh 필요 (새 터미널 창). `scripts/install-omo.ps1`이 winget 있으면 자동 설치 시도. |
| **Bun 미설치 / `bunx` 실패** | `bunx oh-my-openagent install` → `bun is not available (spawnSync bun ENOENT); falling back to the node CLI` 경고. install 자체는 동작 (node fallback) | Bun 공식 설치 권장: `irm bun.sh/install.ps1 \| iex`. 그래도 동작은 함 |
| **`opencode --version` PowerShell parsing** | PowerShell 5.1에서 `opencode --version` 결과에 ANSI escape 코드가 섞여 semver regex 매칭 실패 가능 | `scripts/install-omo.ps1`은 ANSI strip 후 파싱. 일반 사용은 문제 없음 |
| **PowerShell 5.1 vs 7+ 인코딩** | UTF-8 한글 출력 시 깨짐 (commit message, install log) | `chcp 65001` 또는 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`. 본 README는 UTF-8 BOM 없음. git은 동작에 문제 없음 |
| **`.ps1` 스크립트에 BOM 없는 UTF-8 + 한글 → `ParseException`** | `scripts/install-omo.ps1` / `sync-omo-user.ps1`을 PowerShell 5.1에서 실행하면 코드가 멀쩡한데도 `Missing closing ')' in expression` 같은 파싱 에러로 즉시 실패. 원인: BOM 없는 `.ps1`은 시스템 기본 코드페이지로 읽혀 한글/em-dash 등 멀티바이트 문자가 깨지고, 우연히 따옴표/괄호처럼 보이는 바이트가 섞여 파서가 오작동함 | 저장소의 두 스크립트는 이미 **UTF-8 BOM 포함**으로 저장되어 있음. 한글 주석/문자열이 들어간 `.ps1`을 새로 추가할 때는 반드시 BOM 포함 UTF-8로 저장할 것 (`[System.IO.File]::WriteAllText($path, $content, [System.Text.UTF8Encoding]::new($true))`). 상세: [`docs/2026-09-06-project-to-global-port-and-headless-run.md`](docs/2026-09-06-project-to-global-port-and-headless-run.md) |
| **Winget PATH 변경 반영** | `winget install` 후 새 PATH가 현재 세션에 반영 안 됨 | 새 PowerShell 창 열기 또는 `$env:Path = [Environment]::GetEnvironmentVariable("PATH", "User") + ";" + [Environment]::GetEnvironmentVariable("PATH", "Machine")` |
| **Long path (>260자)** | `node_modules` 깊은 경로에서 ENOENT | Windows 레지스트리 `LongPathsEnabled: 1` 또는 Node `--max-old-space-size` 조정. omO install 자체는 영향 없음 |
| **Windows Defender 실시간 감시** | `bun install` 또는 `npm install` 시 파일 lock으로 실패 | Defender 제외 목록에 `C:\Users\<user>\AppData\Local\bun\` 추가. omO runtime 디렉토리 (`~/.omo/`)도 검토 |

---

## 🐧 Ubuntu / Linux 설치 (2026-11-27 추가)

`scripts/*.ps1` 은 Windows 원본이고, 같은 이름의 **`scripts/*.sh` 가 Ubuntu 포트**다. 공용 헬퍼는 `scripts/lib/common.sh`.
상세 검증 결과와 미해결 항목: [`docs/2026-11-27-ubuntu-port.md`](docs/2026-11-27-ubuntu-port.md).

### 필수 요건 (Ubuntu)

| 도구 | 설치 | 용도 |
|---|---|---|
| git, curl, python3, tmux, jq | `sudo apt install -y git curl python3 tmux jq` | 공통 / 감사 스크립트(`jq` 필수) |
| Node ≥ 20.19 (fork 빌드 Vite 7 요구), npm | nvm 또는 nodesource | OpenCode 설치 |
| Bun ≥ 1.4.0 | `curl -fsSL https://bun.sh/install \| bash` | fork 빌드, omO, 게이트 |
| uv | `curl -LsSf https://astral.sh/uv/install.sh \| sh` | graphify |
| gh (로그인) | `sudo apt install gh` 후 `gh auth login` | private fork 접근 |
| ripgrep | `sudo apt install ripgrep` | 검증 명령 `rg` |
| build-essential | `sudo apt install build-essential` | fork 네이티브 빌드 |
| `MINIMAX_API_KEY` | 셸 프로파일(`~/.bashrc`)에 직접 설정 | 스크립트는 값을 출력·저장하지 않음 |

### 실행 순서

```bash
./scripts/install-opencode.sh            # fork 빌드 -> ~/.opencode/bin/opencode (PATH 블록은 ~/.bashrc 에 마커로 기록)
./scripts/install-omo.sh                 # oh-my-openagent@5.1.10 (bun 필요)
./scripts/sync-all.sh                    # 전역 config 동기화 (게이트가 플러그인을 bun 으로 로드해 검증)
./scripts/install-superpowers.sh
./scripts/install-mattpocock-skills.sh
./scripts/install-pm-skills.sh           # 백업/raw 사본은 ~/.opencode-skill-backups/ (스킬 스캔 경로 밖)
./scripts/install-ripgrep.sh             # 없을 때만 apt 명령을 출력
./scripts/install-graphify.sh            # GRAPHIFY_BACKEND=none 을 ~/.profile 마커 블록으로 기록
./scripts/install-tokensave.sh             # tokensave MCP 바이너리 (prebuilt tar.gz, SHA256 검증, ~/.local/bin)
./scripts/install-mdbook.sh                # mdBook CLI (prebuilt tar.gz, SHA256 핀, ~/.local/bin)
./scripts/install-opendeepwiki.sh          # OpenDeepWiki clone (v2.0.6) + .env + portable compose (~/.opendeepwiki)
```

선택 도구(`install-frankbria.sh`, `install-mnm.sh`, `install-verifier-team-loop.sh`, `install-opencode-supervisor.sh`, `install-self-audit-complete.sh`, `install-cross-project-session-insight.sh`)는 필요할 때만 실행한다. 대부분 `--dry-run` 과 `--help` 를 지원한다.

### Windows 항목의 Ubuntu 대체

| Windows | Ubuntu |
|---|---|
| 사용자 환경변수(HKCU) | `~/.bashrc` / `~/.profile` 마커 블록 (멱등, 값 덮어쓰기 없음) |
| winget / 시스템 설치 | 공식 명령을 **출력만** 한다 (sudo 자동 실행 없음) |
| 작업 스케줄러 | `systemd --user` 유닛 작성 + enable 명령 출력 (자동 enable 없음). 헤드리스 서버는 `loginctl enable-linger $USER` 필요 |
| WER LocalDumps (HKCU) | 대응 없음. `enable-opencode-localdumps.sh` 는 현재 `core_pattern`/`ulimit` 을 보고하고 수동 명령을 안내 |
| junction (`mklink /J`) | 심볼릭 링크 (`ln -sfn`) |

> 이 저장소의 `.ps1` 은 수정하지 않았다. Ubuntu 포트는 `.sh` 로만 추가되며 Windows 동작은 그대로다.

### 검증 하네스

```bash
bash scripts/verify-ubuntu-support.sh --list
bash scripts/verify-ubuntu-support.sh --list | wc -l   # 19 subcommands (+ --list)
bash scripts/verify-ubuntu-support.sh static
```

`scripts/verify-ubuntu-support.sh` 는 Ubuntu 포트를 다시 검증하는 단일 스크립트다. 서브커맨드 19개 + `--list` 이며, 각 실행은 `PASS <name>` / `FAIL <name>: <reason>` 한 줄과 exit 0/1 을 낸다. 실제 검사를 수행하고, 환경상 불가능하면 가짜 PASS 대신 정직하게 FAIL 한다. 전체 목록과 `RESTRICTION-SURFACES` 는 [`docs/2026-11-27-ubuntu-port.md`](docs/2026-11-27-ubuntu-port.md) §8–§9 에 있다.

---

## 🗂 Repository layout

```
opencode-config/
├── opencode.jsonc             ← Provider (MiniMax 5 models) + permission + subagent_depth + plugin 등록
├── AGENTS.md                  ← Project rules (auto-loaded into every OpenCode session)
├── README.md                  ← This file
├── .gitignore                 ← Excludes auth.json, .env, .opencode/state/, omO runtime
│
├── .omo/                      ← oh-my-openagent config (tracked: omo.jsonc; runtime gitignored)
│   └── omo.jsonc              ← omO agent override (모든 agent → MiniMax/M3, telemetry off, team_mode ON)
│
├── scripts/                   ← Bootstrap scripts (cross-platform)
│   ├── install-omo.ps1        ← Windows PowerShell 5.1 호환 omO installer
│   ├── install-omo.sh         ← Linux/macOS 대응
│   ├── install-frankbria.ps1  ← frankbria (Ralph) clone + claude→opencode patch
│   ├── install-mnm.ps1        ← make-no-mistakes clone + settings.json hook merge
│   ├── install-pm-skills.ps1  ← pm-skills 68개 skill 글로벌 installer
│   ├── install-mattpocock-skills.ps1 ← mattpocock/skills 27개 skill installer (Windows)
│   ├── install-mattpocock-skills.sh  ← Linux/macOS 대응
│   ├── install-verifier-team-loop.ps1 ← 비공개 repo (verifier-team-loop) agent 2 + skill 1 installer
│   ├── install-graphify.ps1   ← graphify CLI + MCP server installer (uv tool, pinned)
│   ├── install-tokensave.ps1  ← tokensave MCP server installer (prebuilt zip, pinned, SHA256)
│   ├── install-tokensave.sh   ← Linux/macOS 대응
│   ├── install-mdbook.ps1     ← mdBook CLI installer (prebuilt zip, pinned, SHA256)
│   ├── install-mdbook.sh      ← Linux/macOS 대응
│   ├── install-opendeepwiki.ps1 ← OpenDeepWiki clone + .env + portable compose installer
│   ├── install-opendeepwiki.sh  ← Linux/macOS 대응
│   ├── install-superpowers.ps1 ← obra/superpowers plugin installer (Windows, 멱등)
│   ├── install-superpowers.sh  ← Linux/macOS 대응
│   ├── install-cross-project-session-insight.ps1 ← cpsi skill 글로벌 installer
│   ├── install-self-audit-complete.ps1 ← 5-layer self-audit installer
│   ├── sync-all.ps1           ← sync-global-config + sync-omo-user wrapper
│   ├── sync-global-config.ps1 ← 프로젝트 opencode.jsonc → ~/.config/opencode/ 동기화 (plugin export 검사 통과 필수)
│   ├── check-plugin-exports.mjs ← plugin 파일 export 검사 (async 팩토리만 허용, 반환 null 금지)
│   ├── sync-omo-user.ps1      ← Sync user `~/.omo/omo.jsonc` from project (idempotent)
│   ├── opencode-supervisor.ps1 ← OpenCode 크래시 감독자 watchdog (PHASE1/2/3 재개 시퀀스)
│   ├── opencode-supervisor-start.ps1 ← 감독자 런처 (감독자를 분리 실행, supervisor.pid 기록)
│   └── verify-opencode-supervisor.ps1 ← C1–C5 검증 (상세: docs/13-opencode-supervisor.md)
│
├── .opencode/                 ← Project-local OpenCode assets (highest priority)
│   ├── skills/                ← 9 SKILL.md (auto-trigger on description match)
│   │   ├── spec-writer/SKILL.md
│   │   ├── persistent-agent/SKILL.md
│   │   ├── detail-explainer/SKILL.md
│   │   ├── subagent-delegation/SKILL.md
│   │   ├── frankbria-orchestrator/SKILL.md
│   │   ├── compound-engineering-loop/SKILL.md
│   │   ├── cross-project-session-insight/SKILL.md
│   │   ├── gradle-build/SKILL.md
│   │   └── markmap/SKILL.md
│   ├── agents/                ← agent prompt 파일
│   │   ├── verifier.md            # subagent, read-only
│   │   ├── research-coordinator.md # subagent, read-only
│   │   └── ste100-sisyphus.md     # primary agent, ASD-STE100 Issue 9 시스템 프롬프트
│   ├── commands/              ← slash command 정의
│   │   └── orchestrate.md
│   ├── instructions/          ← 매 prompt 자동 inject 되는 규칙 파일 (+ 온디맨드 2개)
│   │   ├── bash-hygiene.md
│   │   ├── sycophancy-prevention.md
│   │   ├── superpowers-tool-mapping.md
│   │   ├── markmap-mcp-usage.md   # 온디맨드 (AGENTS.md 조건부 표가 참조)
│   │   └── plugin-authoring.md    # 온디맨드: plugin 은 async 팩토리 하나만 export (Unexpected server error 방지)
│   ├── templates/
│   │   └── plugin-template.js     # 새 plugin 시작용 (자동 로드 대상 아님)
│   ├── plugins/               ← Behavior Constraints plugin 4개 + bash-timeout-guard 1개
│   ├── state/                 ← Runtime: persistent-agent task state (gitignored)
│   │   └── TEMPLATE.md        ← Reference template (tracked)
│   ├── research/              ← 조사 자료 (claude-code-remote, adversarial-loop 등, gitignored 가능)
│   ├── skills/README.md       ← Skills catalog
│   └── agents/README.md       ← Agents catalog
│
├── docs/                      ← 통합 결정 · ADR 문서
├── vendor/                    ← 3rd-party vendored dependencies (git submodules, build artifacts excluded)
│   └── openchamber/           ← git submodule: github.com/openchamber/openchamber (MIT, 10.3k★) — OpenCode web/mobile UI. Build: `cd vendor/openchamber && bun install && bun run build:web`
└── research/                  ← 초기 조사 자료 (2026-08-27 skill prompt research, 219 files)
```

---
## 🌐 OpenChamber Web UI (`vendor/openchamber/`)

[OpenChamber](https://github.com/openchamber/openchamber) ([MIT](https://github.com/openchamber/openchamber/blob/main/LICENSE), 10.3k★, Bohdan Triapitsyn, 2025) 는 OpenCode 의 HTTP API 위에 동작하는 **브라우저/모바일 UI** 입니다. 멀티 프로젝트 관리 / SSH Remote Instances / 음성 입력 / Private Relay E2E encryption 등 production-grade 기능을 제공합니다.

### Prereqs

| 도구 | 필요 이유 | 설치 |
|---|---|---|
| **Bun ≥ 1.4.2** | OpenChamber monorepo (`packages/web` + `packages/ui` + `packages/sdk`) — `packageManager: "bun@1.4.2"` 지정 | `irm bun.sh/install.ps1 \| iex` (Windows) |
| **OpenCode CLI ≥ 1.18** | OpenChamber 가 연결할 server | `npm install -g opencode-ai` |

### 1회 셋업 (현재 PC)

```powershell
# 1. Bun 설치
irm bun.sh/install.ps1 \| iex

# 2. Submodule + build (~2 min)
git submodule update --init vendor/openchamber
cd vendor/openchamber && bun install && bun run build:web

# 3. 영구 인증 env (mini-max policy + auth 1차)
$pw = [System.Web.Security.Membership]::GeneratePassword(48, 8)
[Environment]::SetEnvironmentVariable('OPENCODE_SERVER_PASSWORD', $pw, 'User')
[Environment]::SetEnvironmentVariable('OPENCODE_SERVER_USERNAME', 'opencode', 'User')

# 4. OpenChamber UI password (browser auth 2차)
$uiPw = [System.Web.Security.Membership]::GeneratePassword(16, 4)
[Environment]::SetEnvironmentVariable('OPENCHAMBER_UI_PASSWORD', $uiPw, 'User')

# 5. opencode serve 시작 (port 4096, LAN 노출)
Start-Process opencode -ArgumentList 'serve','--hostname','0.0.0.0','--port','4096'
Start-Sleep 3; curl http://127.0.0.1:4096/global/health

# 6. OpenChamber 시작 (port 3000, LAN + UI password)
node .\vendor\openchamber\packages\web\bin\cli.js serve --host 0.0.0.0 --port 3000
# 폰/노트북에서 http://192.168.x.x:3000 → username=opencode, password=$uiPw
```

### update 절차

```powershell
git submodule update --remote vendor/openchamber
cd vendor/openchamber && bun install && bun run build:web
Stop-Process -Name opencode,node -ErrorAction SilentlyContinue
# 위 step 5·6 재실행
```

### 인증 (2중) + 항상-ON

- **OpenCode server**: `OPENCODE_SERVER_PASSWORD` → HTTP Basic Auth (auth 1차)
- **OpenChamber UI**: `OPENCHAMBER_UI_PASSWORD` / `--ui-password` → browser Basic Auth (LAN 노출 시 2차)
- **Windows Firewall rule** (UAC elevation 필요): `New-NetFirewallRule -DisplayName "OpenChamber" -Direction Inbound -LocalPort 3000 -Protocol TCP -RemoteAddress 192.168.0.0/16 -Action Allow`
- **Always-on**: `node vendor/openchamber/packages/web/bin/cli.js startup enable` (Windows Scheduled Task)

### 외부 노출 옵션 (정책 허용)

```powershell
# Cloudflare quick tunnel (계정 불필요, 임시 도메인)
node .\vendor\openchamber\packages\web\bin\cli.js tunnel start --provider cloudflare --mode quick --qr

# E2E Private Relay (QR 페어링, port-forwarding 불필요)
node .\vendor\openchamber\packages\web\bin\cli.js connect-url --relay --qr
```

상세 조사: `.opencode/research/claude-code-remote/ws/ws6-v2-report.md`, `ws6-v3-report.md`, `ws6-v4-report.md`. 종합 가이드: `SYNTHESIS.md`.

---
## 🚀 Quick start — 글로벌 기본 적용 (5분)

> **🎯 이 프로젝트의 기본 대상은 글로벌로 설치된 OpenCode입니다** (`~/.config/opencode/`).
> 이 repo에서 한 번 설정하면 PC의 **모든 프로젝트 폴더**(예: `~/Desktop/`, `~/work/foo/`)에 동일한 환경이 자동 적용됩니다.
> 특정 폴더 한정으로 쓰려면 [Quick start — this project only](#-quick-start--this-project-only-5-min) (옛 §3)을 참조하세요.


```powershell
# 1. Clone the repo and enter it
git clone https://github.com/ezreal12/opencode-config.git
cd opencode-config

# 2. Install OpenCode CLI globally (MiniMax thinking effort fork)
.\scripts\install-opencode.ps1

# 3. Set the API key (Option A in §12 below — recommended)
[Environment]::SetEnvironmentVariable("MINIMAX_API_KEY", "<YOUR-MINIMAX-KEY>", "User")
# Close and reopen your terminal for the env var to be picked up.

# 4. Copy the project config + the global rules file to OpenCode's global config dir
Copy-Item .\opencode.jsonc $env:USERPROFILE\.config\opencode\opencode.jsonc -Force
Copy-Item .\AGENTS.md        $env:USERPROFILE\.config\opencode\AGENTS.md        -Force
Copy-Item .\opencode.jsonc $env:USERPROFILE\.config\opencode\opencode.jsonc -Force

# 5. Verify
opencode --version            # 1.19.4+minimax.4
opencode models MiniMax       # lists 5 MiniMax models
opencode debug skill          # lists 10 project skills + 15 superpowers skills
opencode agent list           # lists 9 agents (incl. verifier, research-coordinator)
```

> **다른 프로젝트에서도 동일한 환경을 원한다면** — §4는 이 repo 폴더 안에서만 작동합니다. 글로벌 동기화는:
> ```powershell
> # 두 글로벌 config를 한 번에 동기화 (opencode.jsonc + ~/.omo/omo.jsonc)
> .\scripts\sync-all.ps1
> ```
> 실행 후 다른 디렉토리(예: `~/Desktop`)에서 `opencode agent list`를 띄우면 `OpenCode-Builder` 등 19개 agent가 보입니다. 이 sync는 `sync-global-config.ps1` + `sync-omo-user.ps1`를 묶은 wrapper입니다 (idempotent, backup rotation).

**Run a test trigger** to confirm the model responds:
```powershell
opencode run '명세 작성해줘: hello world endpoint'
```
Expected: `Skill "spec-writer"` header, then 3 clarification questions.

---

## 🌐 Full setup — 글로벌 적용 (RECOMMENDED — 여러 프로젝트 작업 시 필수)

> **🎯 권장: 여러 프로젝트에서 작업한다면 §6a-6c 단계를 모두 실행하거나, `.\scripts\sync-all.ps1` 한 줄로 끝낼 수 있습니다.**
> 글로벌 동기화는 idempotent하며, 적용 후 PC의 모든 프로젝트 폴더에서 동일한 agent/skill/MCP가 자동 로드됩니다.
> 

This option applies **skills/agents/commands globally** so any project folder on this PC auto-loads them — not just this repo. Recommended if you work on multiple projects.

After completing Quick start §1-5 above, run:

```powershell
.\scripts\install-ripgrep.ps1   # ripgrep (Windows 필수) — 검증/병렬 검증 명령이 rg 를 쓴다
# 6a. Skills — copy 6 SKILL directories (incl. frankbria-orchestrator + compound-engineering-loop)
$dst = "$env:USERPROFILE\.config\opencode\skills"
New-Item -ItemType Directory -Path $dst -Force | Out-Null
Copy-Item .\.opencode\skills\spec-writer          $dst -Recurse -Force
Copy-Item .\.opencode\skills\persistent-agent     $dst -Recurse -Force
Copy-Item .\.opencode\skills\detail-explainer      $dst -Recurse -Force
Copy-Item .\.opencode\skills\subagent-delegation   $dst -Recurse -Force
Copy-Item .\.opencode\skills\frankbria-orchestrator $dst -Recurse -Force
Copy-Item .\.opencode\skills\compound-engineering-loop $dst -Recurse -Force

# 6b. Agents — copy 2 subagent files + 2 Parallel primary agents
$dst = "$env:USERPROFILE\.config\opencode\agents"
New-Item -ItemType Directory -Path $dst -Force | Out-Null
Copy-Item .\.opencode\agents\verifier.md             $dst -Force
Copy-Item .\.opencode\agents\research-coordinator.md $dst -Force
Copy-Item .\.opencode\agents\Parallel-Sisyphus.md   $dst -Force
Copy-Item .\.opencode\agents\Parallel-Worker.md     $dst -Force

# 6c. Command — copy 1 slash command
$dst = "$env:USERPROFILE\.config\opencode\commands"
New-Item -ItemType Directory -Path $dst -Force | Out-Null
Copy-Item .\.opencode\commands\orchestrate.md        $dst -Force

# 6d. Global rules — AGENTS.md (CLAUDE.md 와 같은 역할) + instruction 파일
#     opencode.jsonc 의 instructions 배열이 "AGENTS.md" 를 상대경로로 참조하므로
#     글로벌 config 디렉토리에 사본이 있어야 다른 프로젝트에서도 룰이 적용된다.
Copy-Item .\AGENTS.md $env:USERPROFILE\.config\opencode\AGENTS.md -Force
$dst = "$env:USERPROFILE\.config\opencode\.opencode\instructions"
New-Item -ItemType Directory -Path $dst -Force | Out-Null
Copy-Item .\.opencode\instructions\*.md $dst -Force

# 6e. Parallel-Sisyphus plugin — entry + modules
$dst = "$env:USERPROFILE\.config\opencode\plugins"
New-Item -ItemType Directory -Path $dst -Force | Out-Null
Copy-Item .\.opencode\plugins\parallel-sisyphus.js $dst -Force
Copy-Item .\.opencode\plugins\parallel-sisyphus   $dst -Recurse -Force
```

**Verify global apply** from any directory without `.opencode/`:

```powershell
cd $HOME\Desktop   # or any folder
opencode debug skill     # should list 10 project skills (location: ~/.config/opencode/skills/...) + 15 superpowers skills
opencode agent list      # should list 9 agents (incl. verifier, research-coordinator)
```

**Restart the OpenCode TUI** for the changes to take effect (config is loaded once at startup).

### What goes where — precedence

| File type | Project (this repo) | Global (`~/.config/opencode/`) |
|---|---|---|
| `opencode.jsonc` | ✅ has it (this repo's policy) | optional (overrides project if different) |
| `AGENTS.md` | ✅ has it (project-specific rules) | optional (auto-loaded, project wins on conflict) |
| Skills, agents, commands | ✅ has them (source of truth) | ✅ recommended (auto-loaded for other projects) |

**Precedence rule**: Project > Global. Both are loaded; project wins on conflict. See "Keeping project ↔ global in sync" below.

---

## 🔌 omO plugin (oh-my-openagent)

[oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) (omO)는 OpenCode용 멀티에이전트 오케스트레이션 plugin이다. 우리 프로젝트는 omO의 **MiniMax-only 설정**을 강제하여 모든 agent를 우리 provider에 묶어둔다.

### What omO adds

- **11 agents**: Sisyphus (orchestrator), Hephaestus (deep worker), Prometheus (planner), Oracle, Momus, Metis, Atlas, Explore, Librarian, Multimodal-Looker + 1 built-in
- **54+ lifecycle hooks** (session, context, tool, todo 등)
- **5 built-in MCPs**: Exa (web search), Context7 (docs), grep_app (GitHub search), LSP, AST-grep
- **Team Mode**: lead + 8 parallel members (default OFF in our config — MiniMax quota 보호)
- **Modes**: `ultrawork` (단일 keyword로 모든 agent 활성화), `/goal` (persistent objective)

### What we override (opt-in features)

| omO default | Our override | Why |
|---|---|---|
| `claude-opus-5`, `kimi-k3`, `gpt-5.6-sol`, `glm-5.2` 등 다중 provider chain | **고정 model pin 없음** | 모델은 OpenCode 가 `recent[0]` → provider 기본값 순서로 고른다 |
| Utility agent (Explore, Librarian) → `gpt-5.6-luna-fast` | **고정 pin 없음** | 같은 규칙 |
| Telemetry ON (PostHog) | **`telemetry: false` (config) + `OMO_DISABLE_POSTHOG=1` (env)** | 사내 환경. 이중 안전망 |
| Team Mode 8병렬 default OFF | **`team_mode.enabled: true`** | opt-in. Lead + 8 members parallel team system |
| Tmux Visualization default OFF | **`team_mode.tmux_visualization: true`** | tmux pane에 team members 실시간 시각화. **Windows: `winget install arndawg.tmux-windows` 필수** |
| `hashline_edit` default OFF | **`hashline_edit: true`** | LINE#ID hash-anchored edit. ⚠️ MiniMax-M3 미검증 (Grok에서만 검증: 6.7% → 68.3%) |
| `comment_checker` default OFF | **`comment_checker: {}`** | 주석에서 AI slop 자동 제거 ("no AI slop in comments") |
| `auto_update` default OFF | **`auto_update: true`** | omO plugin 자동 업데이트 허용 |
| `sisyphus_agent` default `disabled:false, replace_plan:true` | **`disabled: false` + `default_builder_enabled: true` + `replace_plan: false`** | Sisyphus는 보존하되 native `build`/`plan`도 picker에 노출 (issue #3900 우회). Tab 순환 시 `build` → `plan` → `Sisyphus` → `Prometheus` 4개 사용 가능. Sisyphus 완전 OFF는 `disabled: true` |
| Rules Injection | **always ON (built-in, toggle 없음)** | `AGENTS.md` + `.omo/rules/**` 매 prompt 자동 inject |

전체 override 정의는 `.omo/omo.jsonc` 참조.

### Install (1회, 멱등)

```powershell
# Windows PowerShell
.\scripts\install-omo.ps1

# 또는 --skip: 설치 건너뛰고 doctor만
.\scripts\install-omo.ps1 -SkipInstall

# 또는 -VerboseOutput: 상세 로그
.\scripts\install-omo.ps1 -VerboseOutput
```

```bash
# Linux/macOS
./scripts/install-omo.sh

# 또는 --skip / --verbose
./scripts/install-omo.sh --skip
./scripts/install-omo.sh --verbose
```

**스크립트가 하는 일**:
1. Bun ≥ 1.4.0 / OpenCode ≥ 1.4.0 / `MINIMAX_API_KEY` 검증
2. tmux 확인 — 미설치 시 `winget install arndawg.tmux-windows` 자동 시도 (best-effort)
3. `bunx oh-my-openagent install --no-tui --skip-auth  --claude=no ...` 실행
4. `bunx oh-my-openagent doctor` 검증 (System/Configuration/TUI Plugin/Models/Telemetry/Team Mode 6종 체크)
5. 프로젝트 `opencode.jsonc` plugin 등록 + `.omo/omo.jsonc` opt-in feature (team_mode, hashline_edit, comment_checker, tmux_visualization, telemetry) 자동 검증

**설치 후 OpenCode 세션 재시작** 필수 (config는 startup 시 1회 로드).

### Use

```powershell
# === Terminal (1회성 호출) ===
# omO ultrawork mode (모든 agent 활성화, 작업 끝까지 진행)
opencode run 'ultrawork: README.md 영문 버전 작성'

# 특정 agent 호출
opencode run --agent oracle '이 모듈의 race condition 디버깅'
opencode run --agent momus '이 PR 리뷰해줘'

# 슬래시 커맨드
opencode run '/goal "REST API 구축"'
opencode run '/refactor src/auth --strategy=safe'
opencode run '/ulw-execute --make-pr'
```

```powershell
# === TUI 채팅창 (대화형 — 권장) ===
# OpenCode 세션 시작 후 (omO 설치 후 default agent = native OpenCode build, picker 이름 `OpenCode-Builder`; Sisyphus는 보존되어 `@sisyphus`/Tab으로 명시 호출)

# 특정 agent 호출 (@ 멘션)
@sisyphus 작업을 끝까지 진행해줘
@oracle 이 race condition 디버깅
@momus 이 PR 리뷰해줘
@explore auth 관련 코드 찾아줘

# Ultrawork mode (prefix)
ultrawork: README.md 영문 번역
ulw: 테스트 커버리지 80% 달성

# 슬래시 커맨드 (그냥 입력)
/goal "REST API with authentication 구축"
/refactor src/auth --strategy=safe
/ulw-execute --make-pr
# /handoff

# 슬래시 커맨드 출처 (2026-09-03 정정)
# /goal, /refactor, /handoff, /ulw-execute는 omO .opencode/command/*.md 파일이 아닌
# 공유 OpenCode 스킬 (packages/shared-skills)에서 제공됩니다.
# omO @beta는 .opencode/command/에 5개 슬래시 커맨드만 ship합니다:
#   /security-research, /publish, /remove-deadcode, /omomomo, /get-unpublished-changes
# Ultrawork mode는 슬래시 커맨드가 아니라 메시지 prefix 키워드(`ultrawork:`/`ulw:`)입니다.

# /goal + ultrawork 결합 (멀티세션 장기 작업)
/goal "Next.js 마이그레이션 완료"
ultrawork: 시작
# ... 200K 도달 → compaction → 다음 세션에서 자동 재개

# Team Mode (8병렬, max_parallel_members=4) — 우리 환경은 ON (.omo/omo.jsonc team_mode.enabled: true, 사용자 명시 요청 2026-09-01).
# MiniMax quota 소모가 크므로 실제 8병렬 호출은 신중히 사용할 것.
```

### Plugin precedence / load order

OpenCode는 plugin을 다음 순서로 로드한다 (후순위가 우선):

1. 글로벌 `~/.config/opencode/opencode.jsonc` 의 `plugin` 배열 (omO installer가 등록)
2. 프로젝트 `opencode.jsonc` 의 `plugin` 배열 (`"oh-my-openagent"` — 우리가 명시 등록)
3. 프로젝트 `.opencode/` plugin assets

omO installer는 글로벌 등록만 하므로, **프로젝트 plugin 등록은 repo clone 후 자동 적용**된다.

### Disable Sisyphus (Sisyphus만 끄기, omO plugin은 유지)

omO plugin 자체는 유지하되 default agent를 native로 두고 Sisyphus도 picker에 남기는 현재 설정에서, Sisyphus를 **완전 OFF** 하려면:

1. `.omo/omo.jsonc`의 `sisyphus_agent` 블록을 다음으로 교체:
   ```jsonc
   "sisyphus_agent": {
     "disabled": true,
     "default_builder_enabled": true,
     "planner_enabled": true,
     "replace_plan": false
   }
   ```
   또는 더 간단히: `sisyphus_agent` 블록 전체를 삭제.
2. TUI 재시작.

이 경우 `@sisyphus` / `ultrawork:` / `ulw:` 호출은 무시됨 (Sisyphus 자체가 등록 안 됨). `build`, `plan`, Prometheus는 그대로 사용 가능. 되돌릴 때는 `disabled: false`로 복원.

> **왜 `disabled_agents: ["sisyphus"]`가 아니라 `sisyphus_agent.disabled: true`인가?** — omO의 `disabled_agents`는 Sisyphus를 강제로 제거해서 `@sisyphus`로 재호출도 불가. `sisyphus_agent.disabled`는 Sisyphus의 오케스트레이션 동작만 끄고 등록은 유지 — 더 부드러운 동작 (실제로 omO v5에서 후자가 권장 방식).

### Disable omO (롤백)

```powershell
# 1. 글로벌 config에서 plugin 제거
$cfg = Get-Content $env:USERPROFILE\.config\opencode\opencode.jsonc -Raw | ConvertFrom-Json
$cfg.plugin = @()
$cfg | ConvertTo-Json -Depth 10 | Set-Content $env:USERPROFILE\.config\opencode\opencode.jsonc

# 2. 프로젝트 opencode.jsonc에서 plugin 제거
# "plugin": ["oh-my-openagent"] 라인 삭제

# 3. omO runtime 정리 (선택)
Remove-Item -Recurse ~\.config\opencode\plugins\oh-my-openagent -ErrorAction SilentlyContinue
Remove-Item -Recurse ~\.omo -ErrorAction SilentlyContinue
```

### frankbria-minimax 통합 (2026-09-21 추가)

[frankbria/ralph-claude-code](https://github.com/frankbria/ralph-claude-code)의 dual-gate (completion_indicators + EXIT_SIGNAL) + circuit-breaker + session-resume 알고리즘을 빌려와서 우리 환경에서 동작하도록 `claude` CLI 호출을 `opencode run`으로 전부 교체한 통합이다. **784-test 검증된 알고리즘을 보존하면서 MiniMax 정책 100% 준수.**

#### What's added

- `scripts/install-frankbria.ps1` — Windows PowerShell 5.1 호환 installer (clone + patch + smoke test)
- `$HOME/.frankbria-ralph/` — runtime artifact (submodule 아님; repo 외부에 clone + patch)
- `scripts/opencode-shim.sh` — claude CLI 호출을 opencode run으로 변환하는 123줄 bash shim (canonical source; install-frankbria.ps1이 사용자 home `~/Scripts/opencode-shim.sh`에 동기화)
#### Install (1회, 멱등)

```powershell
.\scripts\install-frankbria.ps1          # clone + patch + smoke test (idempotent)
.\scripts\install-frankbria.ps1 -VerboseOutput  # 상세 로그
```

**스크립트가 하는 일**:
1. OpenCode >= 1.18 / bash / jq / git / MINIMAX_API_KEY 검증
2. bash PATH 영구 등록 (Git Bash 미설치 시)
3. `$HOME/.frankbria-ralph` clone (없으면) 또는 pull (있으면)
4. `claude` → `opencode run --agent OpenCode-Builder --auto --format json` patch
5. `opencode-shim.sh` 사용자 home 동기화 (`C:\Users\<user>\Scripts\opencode-shim.sh`, mtime 비교로 idempotent)
6. 사용자 home `~/.ralphrc`에 절대경로 `CLAUDE_CODE_CMD` + `CLAUDE_MODEL=""` (고정값 없음, 마커 `## MINIMAX-M3 PATCH ## (ralphrc)`)
7. `bash -n` syntax check + DRY_RUN smoke test
#### Use

```powershell
# 기본 — 자동 루프 (completion 시까지 반복)
bash $HOME\.frankbria-ralph\ralph_loop.sh --prompt .ralph\PROMPT.md

# tmux 3-pane UI 모니터링
bash $HOME\.frankbria-ralph\ralph_loop.sh --monitor

# 1-iteration dry-run (LLM 호출 없이 알고리즘 검증)
$env:DRY_RUN = "true"; bash $HOME\.frankbria-ralph\ralph_loop.sh --max-calls 1
```

#### 알고리즘 차용 vs 무효화

| 차용 (preserved) | 무효화 (patched: no-op) |
|---|---|
| Dual-gate exit (completion + EXIT_SIGNAL) | `--allowedTools` (OpenCode는 permission config 사용) |
| Circuit breaker (5 consecutive completion indicators) | `--output-format json` (OpenCode는 `--format json` 사용) |
| 3-layer rate limit detection | `--resume <session_id>` (OpenCode session continuity 미지원) |
| `.ralphrc` + `.ralph/` 프로젝트 구조 | `--append-system-prompt` (OpenCode CLI 미지원) |
| tmux 3-pane UI (`--monitor`) | `--dangerously-skip-permissions` (OpenCode는 `--auto`; 영향 없음) |
| Live streaming (`--live`) | |
| 784 tests 알고리즘 검증 (borrowed) | |

상세 통합 결정 + ADR: `docs/2026-10-21-frankbria-and-mnm-integration.md` (아카이브 — 이전에 참조되던 `docs/2026-09-21-frankbria-minimax-integration.md` handover 는 커밋된 적 없음). AGENTS.md §13 참조.

### Reproducibility across PCs

다른 PC에서 이 repo를 clone하면:
1. Bun 설치 (§ Prerequisites)
2. `MINIMAX_API_KEY` 설정
3. OpenCode 글로벌 config 복사 (Quick start §4)
4. `scripts/install-omo.ps1` 실행 → omO 자동 설치 + model pin 없는 override 적용
5. `scripts/install-frankbria.ps1` 실행 → frankbria clone + patch + opencode-shim 설치 + `.ralphrc` 동기화
6. `scripts/install-mnm.ps1` 실행 → make-no-mistakes clone + 5개 skill junction + settings.json hook merge + .githooks/pre-commit wiring

7. `scripts/install-cross-project-session-insight.ps1` 실행 → cross-project-session-insight skill을 user-level `~/.config/opencode/skills/`로 동기화 (idempotent). 이후 어떤 cwd에서든 `opencode run --auto '모든 세션 한눈에'`로 HTML 대시보드 생성.

8. `scripts/install-pm-skills.ps1` 실행 → [product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills) (Apache-2.0, 708★) 의 **68개 product management skill + 6개 agent + 11개 workflow command** 를 user-level `~/.config/opencode/`로 동기화 (idempotent). 이후 어떤 cwd에서든 `opencode run --auto 'Use the prd skill for ...'` 같은 자연어로 PM 전문 워크플로우 발동 가능.

9. **`scripts/install-self-audit-complete.ps1` 실행** → 5-layer LLM Self-Audit enforcement (veritaserum + SelfCheckGPT + CoVe + I-CALM + harsh-critic + MnM + AbstentionBench). omO + mnm 설치 후에 실행. 한 줄로 6개 omO rule + 3개 SKILL.md + 2개 OpenCode plugin + 외부 저장소(veritaserum clone + SelfCheckGPT pip) 설치. 상세: [AGENTS.md §17 Cross-PC Self-Audit Installer](AGENTS.md) 및 각 `scripts/create-self-audit-*.ps1` helper script. `veritaserum`의 Jev classifier는 TYPESAFE_API_KEY 미발급 (의도적) - fail-open.

10. `scripts/sync-global-config.ps1` 실행 → 전역 `~/.config/opencode/opencode.jsonc` 에 superpowers plugin 항목 반영. 그 다음 `scripts/install-superpowers.ps1` 실행 → [obra/superpowers](https://github.com/obra/superpowers) (MIT, v7.0.0) 의 **15개 개발 방법론 스킬** 을 plugin 으로 등록 (idempotent). telemetry 은 `SUPERPOWERS_DISABLE_TELEMETRY=1` 로 차단. 이후 어떤 cwd 에서든 `opencode run --auto 'Tell me about your superpowers'` 로 확인 가능.

11. `scripts/install-mattpocock-skills.ps1` 실행 → [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, v1.3.1) 의 **engineering 20개 + productivity 7개 = 27개 skill** 을 user-level `~/.config/opencode/skills/mattpocock-skills/` 로 동기화 (idempotent). 이후 어떤 cwd 에서든 `opencode run --auto 'grill me about this plan'` / `'use the tdd skill ...'` 로 호출 가능. Linux/macOS 는 `install-mattpocock-skills.sh`.

12. `scripts/install-verifier-team-loop.ps1` 실행 → 비공개 repo [ezreal12/verifier-team-loop](https://github.com/ezreal12/verifier-team-loop) 의 **primary agent 1 + 검증 subagent 1 + 스킬 1** 을 user-level `~/.config/opencode/` 로 설치 (idempotent, SHA 고정). `gh auth login` 등 비공개 repo 접근 권한이 필요하다.

13. `.opencode/agents/Verifier-Sisyphus.md` 는 `scripts/sync-global-config.ps1` 이 전역 `~/.config/opencode/agents/` 로 복사한다. `TASK`/`COND` 검증 오케스트레이터. 상세: [`docs/12-verifier-sisyphus.md`](docs/12-verifier-sisyphus.md).

14. `.opencode/plugins/verifier-engine/` + `verifier-engine.js` 는 `parallel-sisyphus` 의 복제본이며 `sync-global-config.ps1` 이 전역으로 복사한다. 도구 이름은 `vs_*` 이고 원본은 수정하지 않는다. 상세: [`docs/12-verifier-sisyphus.md`](docs/12-verifier-sisyphus.md).

15. `scripts/install-graphify.ps1` 실행 → [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify) (Apache-2.0) 의 CLI + MCP server (`graphifyy[mcp]`, 버전 핀) 를 uv tool 로 설치 (idempotent). 설치 후 `mcp.graphify` 가 `graphify-mcp` 를 띄운다. 그래프는 프로젝트마다 `graphify extract . --code-only` 로 만든다.
16. `scripts/install-tokensave.ps1` 실행 → [tokensave-dev/tokensave-cli](https://github.com/tokensave-dev/tokensave-cli) (MIT, Rust) 의 MCP server 바이너리를 설치한다 (prebuilt zip, SHA256 검증, User PATH 등록, idempotent). 설치 후 `mcp.tokensave` 가 `tokensave serve` 를 띄운다. 인덱스는 프로젝트마다 `.tokensave/` 에 생기고 `auto_init=true` 라 git repo 는 첫 serve 에서 자동 초기화된다. Windows 배포 자산이 v7.17.3 까지만 나와 installer 기본 핀이 7.17.3 이다.
17. `scripts/install-mdbook.ps1` 실행 → [rust-lang/mdBook](https://github.com/rust-lang/mdBook) (MPL-2.0, 22.4k★, v0.5.4) 의 mdBook CLI 를 설치한다 (prebuilt zip, SHA256 핀 검증, User PATH 등록, idempotent). `mdbook init` → `mdbook build` (`book/`) / `mdbook serve --open`.
18. `scripts/install-opendeepwiki.ps1` 실행 → [AIDotNet/OpenDeepWiki](https://github.com/AIDotNet/OpenDeepWiki) (MIT, 3.7k★, 태그 v2.0.6) 를 `~/.opendeepwiki` 에 clone 하고 `.env` + portable `compose.opencode.yaml` 을 준비한다. 서버 기동 후 `mcp.opendeepwiki` (`http://localhost:18081/api/mcp`) 의 `enabled` 를 `true` 로 바꾼다.

→ **동일 환경 재현** (omO + frankbria + mnm + cpsi + pm-skills + self-audit + superpowers + mattpocock-skills + verifier-team-loop + mdbook + opendeepwiki 모두).

---

## 🔒 make-no-mistakes 통합 (2026-10-01 결정, 2026-10-03 정직 재작성, **2026-10-04 L1 제거 + L4 bridge 확인**)
[momomuchu/make-no-mistakes](https://github.com/momomuchu/make-no-mistakes) (mnm) v0.13.0 는 verification harness 자체는 강력하지만, **2026-10-01 의 "omO + mnm 결합으로 force 100% 충족" 주장은 검증되지 않았다** (2026-10-03 진단). 2026-10-04 정정: 그 가설의 **일부** (omO bridge) 가 실제로 작동 중임이 TUI log 78/66/50 trace 로 확인됨. **L1 (OpenCode-native `mnm-force` plugin) 은 2026-10-04 에 제거** — 0% 작동 + omO bridge 가 같은 일을 더 잘 하기 때문. mnm source 100% 보존.

### 3-layer enforcement 구조 (2026-10-04 정직)

| Layer | 메커니즘 | 강제 범위 | 한계 |
|---|---|---|---|
| **L2: mnm source** | `~/.make-no-mistakes/` 의 18+ 스크립트 (mnm_start.sh, log_verdict.sh, verdict_state.py, pretooluse-protect.sh, stop-loop.sh). mnm source 자체가 source of truth. | verdict-log + PreToolUse (L4 경유) + Stop (L4 경유) | 설치 + 명시 시작 필요 (`mnm_start.sh <task-id> <tier>`). self-gating 으로 미시작 시 자동 pass-through. |
| **L3: `.githooks/pre-commit`** | commit 시점에 `.mnm/verdict.log` hash-chain 검증. `DONE` verdict + integrity OK 일 때만 commit 허용. | **commit 단위** | `git config core.hooksPath .githooks` 설정 필수. |
| **L4: omO `claude_code.hooks` bridge → mnm hook scripts** | omO 5.1.10 `dist/index.js:136426` `claudeCodeHooks` flag → `createClaudeCodeHooksHook` (line 97805) 가 `~/.claude/settings.json` 의 mnm PreToolUse + Stop entry 를 읽어 mnm `pretooluse-protect.sh` / `stop-loop.sh` 를 OpenCode lifecycle event (`tool.execute.before` / `session.idle`) 에 자동 spawn. | **turn 단위 + tool 단위** (5/12 events wired) | omO 는 5/12 events 만 wired — SessionStart, SessionEnd 등 7개는 no-op. 우리 mnm 의 hooks.json 은 PreToolUse + Stop 만 정의하므로 100% 호환. |

### 사용자 정의 force 기준 충족 (2026-10-03 재정렬)

> "hook 등의 시스템적인 내용없이 md 파일로만 강제하는 구조는 강제로 부르지 않습니다." — 2026-10-01
사용자 의도 (2026-10-04 재확인) = **turn 단위 강제**. 충족 구조:
- ✅ **L4 (omO bridge)**: mnm source 가 의도한 PreToolUse + Stop timing 에 자동으로 `pretooluse-protect.sh` / `stop-loop.sh` 가 spawn 됨. **turn 단위 = 사용자 정의 force 충족** (2026-10-04 verified: 78 `pretooluse-protect` + 66 `stop-loop` traces in TUI log).
- ✅ **L3 (commit gate)**: 추가 commit-time gate.
- ✅ **L2 (mnm source)**: L4 가 호출하는 script 의 source of truth. **100% 보존됨** — sha256 unchanged.
### Install (한 번, 다른 PC 재현 시)

```powershell
# omO 5.1.10 bridge 가 이미 설치되어 있고, mnm source + PreToolUse wiring + git-hook 만 추가하면 됨:

.\scripts\install-mnm.ps1

# install-mnm.ps1 이 하는 일:
#   1. prereq 검증 (Git / Python 3 / OpenCode)
#   2. git clone https://github.com/momomuchu/make-no-mistakes ~/.make-no-mistakes
#   3. install.sh CRLF -> LF 변환 (Windows clone 호환)
#   4. 5개 skill 을 ~/.claude/skills/ + ~/.agents/skills/ 에 junction 생성
#   5. ~/.claude/settings.json 에 mnm PreToolUse matcher + Stop hook 안전하게 merge
#   6. 현재 git repo 에 .githooks/pre-commit wiring (git config core, core.hooksPath .githooks)
#   # L4 (omO bridge) 는 omO install + 이 settings.json merge 만으로 자동 활성. 추가 install 불필요.
```

```powershell
# 1. omO bridge 가 enabled 인지 확인
opencode debug config | Select-String -Pattern "claude_code"
# expected: "claude_code": { ..., "hooks": true }

# 2. mnm source hook script syntax check
bash -n "$env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\pretooluse-protect.sh"
bash -n "$env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\stop-loop.sh"
# expected: no output (syntax OK)

# 3. settings.json mnm wiring 확인
Test-Path "$env:USERPROFILE\.claude\settings.json"
(Get-Content "$env:USERPROFILE\.claude\settings.json" -Raw | Select-String -Pattern "pretooluse-protect").Matches.Count
# expected: True, >= 1

# 4. mnm source 보존 확인 (sha256)
(Get-FileHash "$env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\pretooluse-protect.sh" -Algorithm SHA256).Hash
# expected: 225A4E83A51E450696786ECFE029C1A64A0B6F05D65F4406D5D984BB31CE75BD (upstream v0.13.0)

# 5. omO bridge 가 발동 중인지 확인 (TUI log)
(Get-Content "$env:USERPROFILE\.local\share\opencode\log\opencode.log" -Raw | Select-String -Pattern "pretooluse-protect|stop-loop").Matches.Count
# expected: >= 100 (지속적으로 증가)
```

### Use (omO bridge 자동 발동)

- **omO bridge 가 mnm hook 자동 호출**: OpenCode 의 `tool.execute.before` / `session.idle` lifecycle event 발생 시 omO 5.1.10 의 `createClaudeCodeHooksHook` (line 97805) 이 `~/.claude/settings.json` 의 mnm PreToolUse + Stop entry 를 읽어 mnm `pretooluse-protect.sh` / `stop-loop.sh` 를 자동 spawn. 매번 stdin 으로 Claude Code 호환 JSON (tool_name, tool_input, hook_source="opencode-plugin") 전달.
- **mnm self-gating**: spawn 된 mnm script 는 `.mnm/lock` 부재 시 자동 `exit 0` (silent pass). `mnm_start.sh <task-id> M` 으로 mnm session 시작 후에만 실제 verdict 평가. 일반 작업 session 에서는 silent pass 가 정상 동작.
- **turn/text annotation 은 mnm session 내에서만 활성**: mnm 이 `verdict_state.py` 로 `DONE` / `GAMING-DETECTED` / `INTEGRITY-COMPROMISED` 등을 결정하면 다음 turn 의 mnm `UserPromptSubmit` hook (omO 5 wired events 중 하나) 가 block 함.
- **commit-time gate**: `.githooks/pre-commit` 이 commit 시점에 verdict.log hash chain 검증. `MNM_OVERRIDE=reason` 으로 우회 가능 (audit log 기록).

### 다른 프로젝트에서도 mnm 강제 (2026-10-04, multi-project)

다른 프로젝트 (예: `~/Desktop/다른-프로젝트`) 에서 `opencode TUI` 를 재시작해도 mnm 강제가 발동합니다. 이는 **글로벌 wiring** 으로 자동 적용되기 때문:

- **L4 (omO bridge)**: 글로벌 `~/.config/opencode/node_modules/oh-my-openagent/` + 글로벌 `~/.claude/settings.json` 의 mnm PreToolUse/Stop wiring. 다른 프로젝트에서 OpenCode TUI 재시작 시 자동 활성.
- **L2 (mnm source)**: `~/.make-no-mistakes/` 글로벌. 모든 프로젝트에서 detect.
- **L3 (git-hook)**: **per-repo**. `git config core.hooksPath .githooks` 는 각 repo 에서 manual 설정 필요. 글로벌 강제 안 함 (각 프로젝트의 git settings 침범 회피).

**runtime 검증 절차** (다른 프로젝트):
1. `cd ~/Desktop/다른-프로젝트`
2. OpenCode TUI 재시작
3. 한 turn (tool call 포함) 실행
4. `grep -c "pretooluse-protect\|stop-loop" $env:USERPROFILE\.local\share\opencode\log\opencode.log` (TUI log 카운트) — omO bridge 발동 확인
5. mnm session 시작 시 (lock 기반) mnm source 의 `verdict.log` 가 `.mnm/` 아래에 생성됨

- **L4 (omO bridge) 의 hook 은 matcher 기반**: `Write|Edit|MultiEdit|Read|Bash` matcher 가 `~/.claude/settings.json` 의 PreToolUse entry 에 정의되어 있음. `MultiEdit` 가 OpenCode 1.18.34 에 없으므로 실질적으로 `Write|Edit|Read|Bash` 4개 tool 만 protection. `Glob` / `Grep` / `WebFetch` 는 mnm matcher 에 없어서 protection 안 됨 (omO 5/12 events 만 wired 라는 한계).
- **python3 + bash in PATH 필요**: install-mnm.ps1 의 git-hook + verdict_state.py 호출에 사용. Windows 에서 `python` (또는 `py -3`) 와 Git Bash (또는 WSL bash) PATH 보장.
- **MNM_OVERRIDE escape hatch**: commit 시점에만 적용. L4 turn/tool 단계에는 override 없음 (사용자 의도와 일치).
- **omO 5.1.10 의 `claude_code.hooks=true` 가 이 모든 것을 가능하게 함**: 5/12 events wired (PreToolUse, PostToolUse, UserPromptSubmit, Stop, PreCompact). 7 events (SessionStart, SessionEnd 등) 는 declared but no-op. mnm source 의 hooks.json 이 5/12 와 100% 호환 (PreToolUse + Stop 만 정의).
### Anti-patterns

### Anti-patterns

1. omO 만 단독 사용 금지 (S1a 부재로 부모 tool 호출 차단 안 됨) → omO bridge (L4) + mnm source (L2) 동시 활성 필수.
2. `~/.claude/settings.json` 직접 덮어쓰기 금지 → `install-mnm.ps1` 의 `ConvertFrom-Json` merge 만 사용.
3. Windows 에서 설치 (CRLF 그대로 실행 금지) → `install-mnm.ps1` 이 CRLF → LF 자동 변환.
4. mnm source 수동 수정 금지 → L4 bridge 가 upstream sha 와 다른 script 를 spawn 하면 동기성 깨짐. 업데이트는 upstream v0.13.0 release 만 사용.
---

---
---
## 📋 product-on-purpose/pm-skills 통합 (2026-10-03 추가)

[product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills) (Apache-2.0, 708★) 은 **product management 전문 skill 68개 + agent 6개 + workflow command 11개** 의 Agent Skills Spec 호환 카탈로그다. 우리 환경은 고정 모델 pin 없이 동작하며, **`anthropic/*` 모델은 사용하지 않음** — pm-skills 자체가 LLM 호출 없이 prompt template 만 제공하므로 자연 호출 시 OpenCode 의 세션 기본 모델로 라우팅된다.

### What pm-skills adds

- **68 skills** — Triple Diamond phase (Discover/Define/Develop/Deliver/Measure/Iterate) + Foundation + Utility + Tool family (Foundation Sprint / Design Sprint). 각 skill 은 `SKILL.md` + `references/{TEMPLATE.md, EXAMPLE.md}` 3-파일 구조.
- **6 sub-agents** (`pm-critic`, `pm-skill-auditor`, `pm-changelog-curator`, `pm-release-conductor`, `pm-workflow-orchestrator`, `pm-skill-router`) — `~/.config/opencode/agents/pm-skills/` 배치.
- **11 workflow commands** (`/workflow-customer-discovery`, `/workflow-design-sprint`, `/workflow-feature-kickoff` 등) — `~/.config/opencode/commands/pm-skills/` 배치.
- **12 multi-skill workflows** (`_workflows/`) — upstream 별도, OpenCode 호출 시 자동 참조.
- **200+ sample outputs** (`library/`) — reference.

### Install (1회, 멱등)

```powershell
.\scripts\install-pm-skills.ps1          # git clone + sync (default v2.33.0)
.\scripts\install-pm-skills.ps1 -Version v2.34.0  # 명시 version 핀
.\scripts\install-pm-skills.ps1 -VerboseOutput    # 상세 로그
```

**스크립트가 하는 일**:
1. **prereq 검증** (Git / OpenCode)
2. **git clone** `https://github.com/product-on-purpose/pm-skills` → `~/.pm-skills/` (없으면 shallow clone, 있으면 `fetch + checkout v2.33.0` — idempotent)
3. **skills/ (68개)** → `~/.config/opencode/skills/pm-skills/skills/` (재귀 복사)
4. **agents/ (6개 pm-* agent)** → `~/.config/opencode/agents/pm-skills/` (재귀 복사)
5. **commands/ (11개 workflow-*)** → `~/.config/opencode/commands/pm-skills/` (재귀 복사)
6. **검증**: skill 폴더 ≥ 60개, 첫 SKILL.md > 100 bytes, `.claude-plugin/plugin.json` version 일치
7. **mtime compare** + 3-`.bak` rotation: source 가 더 오래됐으면 SKIP

### Use (자연어 호출)

```powershell
# PRD 작성
opencode run --auto 'Use the prd skill to create requirements for a todo app'

# Lean Canvas
opencode run --auto 'Use the lean-canvas skill for our startup idea'

# 회고
opencode run --auto 'Use the retrospective skill for last sprint'

# OKR
opencode run --auto 'Use the okr-writer skill to set Q4 goals'

# User Stories
opencode run --auto 'Use the user-stories skill to break down the checkout feature'

# Stakeholder update
opencode run --auto 'Use the stakeholder-briefings skill for exec update'

# 5 user interviews 합성
opencode run --auto 'Use the interview-synthesis skill for 5 user interviews'

# Growth bets opportunity tree
opencode run --auto 'Use the opportunity-tree skill for our growth bets'
```

### 검증 (설치 후)

```powershell
# 1. Source clone 확인
Test-Path "$env:USERPROFILE\.pm-skills\.claude-plugin\plugin.json"
# expected: True

# 2. 68 skill 디렉토리 카운트
(Get-ChildItem "$env:USERPROFILE\.config\opencode\skills\pm-skills\skills" -Directory).Count
# expected: 68

# 3. 6 agent 파일 카운트
(Get-ChildItem "$env:USERPROFILE\.config\opencode\agents\pm-skills" -Filter "*.md").Count
# expected: 6

# 4. 11 command 파일 카운트
(Get-ChildItem "$env:USERPROFILE\.config\opencode\commands\pm-skills" -Filter "*.md").Count
# expected: 11

# 5. OpenCode 가 인식하는지
opencode debug skill | Select-String -Pattern "pm-skills|lean-canvas|prd|retrospective"
# expected: skill name 매칭

# 6. End-to-end 호출 테스트
opencode run --auto 'Use the prd skill to outline requirements for a todo app'
# expected: Skill "prd" header + 3-5 clarifying questions
```

### 업데이트 / 제거

```powershell
# 업데이트: installer 재실행
.\scripts\install-pm-skills.ps1
.\scripts\install-pm-skills.ps1 -Version v2.35.0  # 명시 핀

# 제거 (3개 user-level 위치 + source)
Remove-Item "$env:USERPROFILE\.config\opencode\skills\pm-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.config\opencode\agents\pm-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.config\opencode\commands\pm-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.pm-skills" -Recurse -Force  # source 도
```

### 다른 PC 재현

`git clone` our opencode-config repo → `.\scripts\install-pm-skills.ps1` 한 줄 실행 → OpenCode TUI 재시작 → 68개 skill 자동 노출.

### 알려진 한계 / Anti-patterns

- **`npx skills add` / `vercel-labs/skills` CLI 사용 금지** — telemetry opt-out 분기 + npm install 추가 발생. 우리 installer 는 GitHub source 직접 clone 만 사용.
- **`pm-skills-mcp` 설치 금지** — upstream 자체가 maintenance mode 표시 (2026-05-04). 신규 사용자 권장 안 함.
- **OpenCode 의 `skills_dir` key 이름 uncertain** (upstream docs 미공개) — 우리는 `~/.config/opencode/skills/pm-skills/skills/` 의 user-level 자동 스캔 메커니즘에 의존. 별도 `opencode.jsonc` 수정 불필요.
- **Skill name 충돌 가능성** — pm-skills 의 `prd` / `lean-canvas` / `retrospective` 등은 우리 repo 의 skill name (`spec-writer` / `persistent-agent` / `detail-explainer` / `subagent-delegation`)과 다르므로 현재 충돌 없음. 향후 동일 이름 추가 시 trigger keyword 모호화 가능.
- **Token 부하** — 68개 skill description 이 모두 tool list 에 등록. MiniMax-M3 1M context 대비 안전하나 `opencode debug config` 로 점검 권장.
- **version check 주기** — npm 같은 release tag 자동 감시 불가. [GitHub releases](https://github.com/product-on-purpose/pm-skills/releases) 주기 확인 필요.
- **LICENSE** — Apache-2.0. 우리 repo 에 vendored copy 없이 user home runtime 만 사용하므로 `LICENSE` 추적 의무 없음.
- **E2E 검증 미실행** — 2026-10-03 installer 작성 + syntax check 만 완료. 실 PC 에서 1회 실행 후 §"검증" 6개 항목 통과 확인 필요. AGENTS.md §16 참조.

---

## 🧰 mattpocock/skills 통합 (2026-10-26 추가)

[mattpocock/skills](https://github.com/mattpocock/skills) (MIT, v1.3.1) 는 **실무 엔지니어링 스킬 27개** 모음이다. plugin·marketplace 방식이 아니라 파일 복사 방식이라 OpenCode 가 startup 시 `~/.config/opencode/skills/` 에서 그대로 스캔한다. 우리 환경은 upstream 이 배포하는 두 묶음만 가져온다 (`skills/engineering` + `skills/productivity`). `deprecated` / `in-progress` / `misc` 는 제외한다.

### What mattpocock/skills adds

- **engineering 20개** — `ask-matt` (스킬 라우터), `grill-with-docs`, `triage`, `improve-codebase-architecture`, `setup-matt-pocock-skills`, `to-spec`, `to-tickets`, `implement`, `implement-spec`, `wayfinder`, `retro`, `prototype`, `diagnosing-bugs`, `research`, `tdd`, `domain-modeling`, `codebase-design`, `code-review`, `pr`, `wizard`
- **productivity 7개** — `grill-me`, `grilling`, `handoff`, `teach`, `to-questionnaire`, `wait-what`, `writing-for-agents`
- 각 스킬 폴더에는 `SKILL.md` 외에 `agents/`, `*.md` 참조 문서, `scripts/`, `template.sh` 가 함께 들어 있다. installer 는 폴더 전체를 복사하므로 상대경로 참조가 유지된다.
- 모델 정책: 스킬은 LLM 을 직접 호출하지 않는다. 자연 호출 시 세션 기본 모델을 쓴다. `anthropic/*` 모델을 추가하지 않는다.

### Install (1회, 멱등)

```powershell
# Windows PowerShell
.\scripts\install-mattpocock-skills.ps1                 # 기본 v1.3.1
.\scripts\install-mattpocock-skills.ps1 -Version v1.4.0 # 명시 version 핀
.\scripts\install-mattpocock-skills.ps1 -DryRun         # 선행 조건만 검사
```

```bash
# Linux / macOS
./scripts/install-mattpocock-skills.sh
./scripts/install-mattpocock-skills.sh --version v1.4.0
./scripts/install-mattpocock-skills.sh --dry-run
```

**스크립트가 하는 일**:

1. **prereq 검증** (Git / OpenCode)
2. **clone** `https://github.com/mattpocock/skills.git` → `~/.mattpocock-skills/` (없으면 shallow clone, 있으면 `fetch + checkout <version>` — idempotent)
3. **이름 충돌 검사** — `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills` 에 같은 이름의 `SKILL.md` 가 있으면 그 항목은 복사하지 않는다 (OpenCode 에 같은 name 이 두 번 등록되는 것을 피한다). 강제 복사는 `-IncludeCollisions` / `--include-collisions`.
4. **복사** `skills/engineering|productivity/<name>/` → `~/.config/opencode/skills/mattpocock-skills/skills/<category>/<name>/` (폴더 전체, 보조 파일 포함)
5. **검증** — `SKILL.md` 개수, 첫 파일 ≥ 100 bytes, `.claude-plugin/plugin.json` version
6. **mtime compare** + 3-`.bak` rotation: 같은 version 이고 source 가 더 오래됐으면 SKIP. 백업은 `~/.opencode-skill-backups/` 에 둔다 (skills 스캔 경로 밖이라 중복 로드가 없다).

### Use (자연어 호출)

```powershell
opencode run --auto 'grill me about this plan'
opencode run --auto 'use the tdd skill for the checkout feature'
opencode run --auto 'use the to-spec skill on this conversation'
opencode run --auto 'use the to-tickets skill on this spec'
opencode run --auto 'use the code-review skill on the current diff'
opencode run --auto 'use the diagnosing-bugs skill on this failing test'
opencode run --auto 'use the improve-codebase-architecture skill on this repo'
opencode run --auto 'use the setup-matt-pocock-skills skill'   # repo 당 1회
```

`setup-matt-pocock-skills` 는 repo 마다 한 번 실행한다. issue tracker (GitHub / GitLab / local files), triage label, 문서 저장 위치를 정한다. 나머지 engineering 스킬은 이 설정을 참조한다.

### 검증 (설치 후)

```powershell
# 1. source clone 확인
Test-Path "$env:USERPROFILE\.mattpocock-skills\.claude-plugin\plugin.json"
# expected: True

# 2. 설치된 SKILL.md 개수 (충돌이 없으면 27, 이 PC 는 grill-me/grilling 이 이미 있어 25)
(Get-ChildItem "$env:USERPROFILE\.config\opencode\skills\mattpocock-skills" -Filter SKILL.md -Recurse -File).Count

# 3. OpenCode 인식 확인
opencode debug skill | Select-String -Pattern 'mattpocock-skills' | Measure-Object | Select-Object -ExpandProperty Count
# expected: 설치 개수와 동일
```

### 업데이트 / 제거

```powershell
# 업데이트: installer 재실행 (pin version 유지)
.\scripts\install-mattpocock-skills.ps1

# 제거
Remove-Item "$env:USERPROFILE\.config\opencode\skills\mattpocock-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.mattpocock-skills" -Recurse -Force  # source 도
```

### 알려진 한계 / Anti-patterns

- **`npx skills@latest add mattpocock/skills` 사용 금지** — upstream README 의 범용 경로다. `vercel-labs/skills` CLI 를 통해 npm install + 대화형 선택이 발생한다. 우리 installer 는 GitHub source 직접 clone 만 사용한다.
- **upstream plugin marketplace 등록 안 함** — Claude Code / Codex / Copilot 용 marketplace 항목은 OpenCode 에서 쓰지 않는다. 파일 복사만 한다.
- **이름 충돌 (`grill-me`, `grilling`)** — 이 PC 에는 `~/.agents/skills` 와 `~/.claude/skills` 에 같은 이름이 이미 있어 installer 가 건너뛴다. 현재 설치본은 기능적으로 동일하다 (`grill-me` 는 hash 까지 같고, `grilling` 은 문구 한 곳만 다르다). 최신 upstream 판을 쓰려면 기존 사본을 지우고 installer 를 다시 실행한다.
- **`handoff` 이름 겹침** — OpenCode 내장 `/handoff` command 와 이름이 같다. command 는 `/handoff` 로, skill 은 `skill` tool 의 `handoff` 로 부른다. 둘 다 남아 있어도 동작에는 문제가 없다.
- **`disable-model-invocation` / `argument-hint`** — Claude Code 전용 frontmatter 다. OpenCode 는 알 수 없는 필드를 무시하므로 그대로 둔다. `grill-me` 는 OpenCode 에서도 model-invoked 가 될 수 있다.
- **Token 부하** — skill description 이 tool list 에 등록된다. 27개는 pm-skills 68개보다 작다. 추가 시 `opencode debug config` 로 점검한다.
- **LICENSE** — MIT. vendored copy 없이 user home runtime 만 사용한다.

---


## 🧠 obra/superpowers 통합 (2026-10-21 추가)

[obra/superpowers](https://github.com/obra/superpowers) (MIT, v7.0.0) 는 **15개 스킬**로 이루어진 개발 방법론이다. plugin 이 `config.skills.paths` 에 스킬 디렉토리를 주입해 스킬을 자동 등록한다. `using-superpowers` 부트스트랩이 세션 첫 메시지에 주입되어 "작업 전에 스킬을 확인하라"를 강제한다.

### What superpowers adds

- **15 skills** — TDD (`test-driven-development`), 디버깅 (`systematic-debugging`, `verification-before-completion`, `diagnosing-superpowers`), 계획 (`brainstorming`, `writing-plans`, `executing-plans`), subagent 실행 (`subagent-driven-development`, `dispatching-parallel-agents`), 리뷰 (`requesting-code-review`, `receiving-code-review`), 격리 (`using-git-worktrees`), 마무리 (`finishing-a-development-branch`), 메타 (`writing-skills`, `using-superpowers`).
- **부트스트랩** — `using-superpowers` 스킬 내용 + 도구 매핑이 세션 첫 메시지에 자동 주입된다. 응답 전에 스킬을 확인하는 순서가 강제된다.
- **모델 정책**: superpowers 는 provider 를 지정하지 않는다. 자연 호출 시 세션 기본 모델을 쓴다. `anthropic/*` 추가 금지.

### 등록 방식

`opencode.jsonc` 의 `plugin` 배열에 git spec 으로 등록한다.

```jsonc
"plugin": [
  "oh-my-openagent@5.1.10",
  "superpowers@git+https://github.com/obra/superpowers.git#v7.0.0"
]
```

- **버전 핀** — 태그로 고정. `@latest` 금지 (AGENTS.md §2 와 동일 원칙).
- **이식성** — plugin 항목은 절대경로가 없고, `skills.paths` 는 `~/` 만 쓴다. PC마다 같은 항목이 그대로 동작한다.
- **전역 반영** — `scripts/sync-global-config.ps1` 이 프로젝트 config 를 전역으로 복사하므로 등록은 한 곳에서만 하면 된다.

### 슬래시 명령 노출 (2026-10-26 추가)

plugin 이 런타임에 추가하는 `skills.paths` 는 OpenCode 의 **`/` 명령 목록 생성에서 빠집진다**. 그래서 plugin 만 등록하면 모델은 `skill` tool 로 사용할 수 있지만, TUI 슬래시 명령으로는 보이지 않는다. npm 설치 사본을 `opencode.jsonc` 의 `skills.paths` 에 **정적**으로 선언하면 15개가 모두 명령 목록에 나타난다.

```jsonc
"skills": {
  "paths": ["~/.config/opencode/node_modules/superpowers/skills"]
}
```

- `~/.config/opencode/node_modules/superpowers/` 는 `install-superpowers.ps1` 이 설치하는 안정 경로다. `~` 는 config 로드 시 사용자 홈으로 확장된다.
- plugin 과 npm 사본은 **같은 version** 을 쓰므로 내용이 같다. skill registry 는 plugin 사본을, `/` 명령은 npm 사본을 사용한다.
- `scripts/sync-global-config.ps1` 이 이 블록을 전역 config 로 복사한다.
- 검증: `opencode debug config` 의 `command` 목록에 `using-superpowers`, `brainstorming`, `test-driven-development` 등이 있는지 확인한다.

### Install (1회, 멱등)

```powershell
# Windows PowerShell
.\scripts\sync-global-config.ps1          # 전역 config 에 plugin 항목 반영
.\scripts\install-superpowers.ps1          # package 설치 + telemetry off + 검증
```

```bash
# Linux/macOS
./scripts/install-superpowers.sh
```

**스크립트가 하는 일**:

1. **prereq 검증** (Git / Node / npm / OpenCode)
2. **V1/V2 판별** — OpenCode 버전으로 config key 를 `plugin`(V1) / `plugins`(V2) 로 결정
3. **package 설치** — `npm install superpowers@git+... --prefix ~/.config/opencode` (upstream 이 Windows 용으로 안내한 fallback. OpenCode 내부 bun 이 `git+https` cache path 를 못 잡는 Windows 문제 회피)
4. **telemetry 차단** — `SUPERPOWERS_DISABLE_TELEMETRY=1` 을 User scope 환경변수로 영구 설정 (omO PostHog 차단과 같은 정책)
5. **검증** — `opencode debug skill` 로 superpowers 스킬 15개 등록 확인

### 도구 매핑 오버라이드 (필수)

superpowers plugin 이 주입하는 V1 매핑은 파일 수정을 `apply_patch` 로 지시한다. 우리 환경에는 `apply_patch` 도구가 없다 (omO `hashline_edit` 조합). `.opencode/instructions/superpowers-tool-mapping.md` 가 이 매핑을 덮어쓴다.

| superpowers 가 말하는 행동 | 우리 환경 도구 |
|---|---|
| Create a file | `write` |
| Edit a file | `edit` (LINE#ID 앵커) |
| Delete a file | `bash` (`Remove-Item` / `rm`) |
| Run shell commands | `bash` (timeout 명시 필수 — AGENTS.md §10 규칙) |

skill 이름에도 접두어가 없다. `superpowers:brainstorming` 이 아니라 `brainstorming` 이다.

### Use (자연어 호출)

```powershell
# 스킬 목록 확인
opencode run --auto 'use skill tool to list skills'

# 부트스트랩 확인
opencode run --auto 'Tell me about your superpowers'

# 방법론 스킬 자연 발동
opencode run --auto 'write a plan for adding OAuth login'
opencode run --auto 'debug this failing test systematically'
```

### 우리 repo 스킬과의 충돌 규칙

| superpowers | 우리 repo | 선택 기준 |
|---|---|---|
| `brainstorming` | `spec-writer` | 대화로 결정 → `brainstorming`. 문서 산출물 → `spec-writer` |
| `writing-plans` | `compound-engineering-loop` (`/ce-plan`) | 단일 작업 계획 → `writing-plans`. 6단계 파이프라인 → `/ce-plan` |
| `verification-before-completion` | `@verifier` (subagent) | 완료 주장 검증 → superpowers. 변경 후 3단계 검증 → `@verifier` |

### 검증 (설치 후)

```powershell
# 1. package 설치 확인
Test-Path "$env:USERPROFILE\.config\opencode\node_modules\superpowers\package.json"
# expected: True

# 2. telemetry 차단 확인
[Environment]::GetEnvironmentVariable("SUPERPOWERS_DISABLE_TELEMETRY", "User")
# expected: 1

# 3. 스킬 15개 등록 확인 (installer 와 동일한 location 기반 카운트)
$raw = opencode debug skill 2>$null | Out-String
([regex]::Matches($raw, '"location"\s*:\s*"[^"]*superpowers[^"]*"')).Count
opencode debug skill | Select-String -Pattern "superpowers" | Measure-Object | Select-Object -ExpandProperty Count
# expected: 15

# 4. plugin 로드 확인 (로그)
opencode run --print-logs "hello" 2>&1 | Select-String -Pattern "superpowers"
```

### 알려진 한계

- **Windows 콘솔 한글 깨짐** — `install-superpowers.ps1` 출력의 한글이 CP949 콘솔에서 깨진다. `chcp 65001` 로 해결 (repo 공통 문제 — §"Windows-specific notes" 참조).
- **Plugin 은 startup 시 1회 로드** — config 변경 후 OpenCode TUI 재시작 필요.
- **Git spec 캐시** — OpenCode/Bun 이 git 의존성을 lock/cache 할 수 있어 갱신이 안 보일 때 `install-superpowers.ps1` 재실행.
- **부트스트랩이 모든 세션에 적용** — `using-superpowers` 는 질문에도 스킬 확인을 요구한다. 애매한 요청은 사용자에게 먼저 확인한다.

## 🧪 verifier-team-loop 통합 (2026-11-18 추가)

비공개 repo [ezreal12/verifier-team-loop](https://github.com/ezreal12/verifier-team-loop) 의 **primary agent 1개 + 검증 subagent 1개 + 절차 스킬 1개**를 user-level 로 설치한다. 소스를 이 repo 에 복사하지 않고, installer 가 ref(SHA) 고정으로 clone 해 3파일만 배치한다.

- **리드는 파일을 쓰지 않는다** — `write`/`edit` 도구가 없고 `permission.edit: deny`. 진행 기록은 `todowrite` 뿐이다.
- **조건 1개 = 검증자 1명.** `COND` 가 0개면 검증을 생략한다.
- **모든 조건 PASS 여야 완료 보고.** 실패하면 최대 3라운드 재검증한다.
- **`opencode.jsonc` 수정 불필요** — skill 과 agent 모두 user-level 자동 스캔 경로에 놓인다.

### Install (1회, 멱등)

```powershell
.\scripts\install-verifier-team-loop.ps1                 # 기본 SHA (bcd6776)
.\scripts\install-verifier-team-loop.ps1 -Ref main       # 최신 main
.\scripts\install-verifier-team-loop.ps1 -Ref <sha|tag>  # 특정 버전
.\scripts\install-verifier-team-loop.ps1 -DryRun         # 선행 조건만 검사
```

**선행 조건**: Git, OpenCode ≥ 1.19 (`permission.edit` 경로 패턴), 그리고 **비공개 repo 접근 권한**. 권한이 없으면 installer 가 `git ls-remote` 단계에서 즉시 실패하고 해결 방법을 출력한다 (`gh auth login` 또는 git credential helper).

### 산출물

| 대상 | 경로 |
|---|---|
| primary agent | `~/.config/opencode/agents/Verifier-Team-Lead.md` |
| 검증 subagent | `~/.config/opencode/agents/Verifier-Team-Member.md` |
| 스킬 | `~/.config/opencode/skills/verifier-team-loop/SKILL.md` |
| version marker | `~/.verifier-team-loop/.version` (HEAD SHA) |

### 검증

```powershell
opencode agent list | Select-String 'Verifier-Team'
opencode debug skill | Select-String 'verifier-team-loop'
```

### 업데이트

```powershell
.\scripts\install-verifier-team-loop.ps1 -Ref main     # 최신
.\scripts\install-verifier-team-loop.ps1 -Ref v1.0.1   # upstream 에 태그가 생긴 뒤
```

upstream 에 아직 태그·LICENSE 가 없다. 재현성을 위해 installer 기본 `$Ref`(SHA) 를 갱신하며 올린다. 상세: [`docs/11-verifier-team-loop.md`](docs/11-verifier-team-loop.md), AGENTS.md §21.

## 🔍 Diagnose OpenCode environment

If something looks broken (`team_*` tools missing, default agent wrong, plugins not loaded) and you can't tell from a casual `opencode debug config` glance what the actual state is — **don't read the 700-line debug dump by hand**. Run:

```powershell
.\scripts\diagnose-opencode-env.ps1
```

The script extracts the ~10 facts that matter into a small JSON document and tells you which checks pass/fail. It has zero prompt cost — it's a one-shot read-only tool you run instead of a chat loop.

**Compare two runs** (e.g. before vs. after a config change):

```powershell
# Snapshot a run as the "before"
.\scripts\diagnose-opencode-env.ps1 -OutputPath .opencode/state/diagnosis/prev.json
# ... make the change ...
.\scripts\diagnose-opencode-env.ps1 -OutputPath .opencode/state/diagnosis/latest.json
.\scripts\compare-diagnosis.ps1   # shows what's different; exit 0 = identical, exit 1 = changed
```

This defends against the failure mode where an LLM (or a tired human) repeats an earlier diagnostic conclusion with new confidence. The diff forces every change to be explicit.

**Exit codes** (useful in CI / hooks):

| Code | Meaning |
|---|---|
| 0 | All checks pass |
| 1 | At least one CRITICAL check failed (e.g. plugin missing) |
| 2 | One or more WARNINGs (e.g. `tools.task_*` off — restart OpenCode) |

**Why this exists**: on 2026-09-21 an LLM agent misdiagnosed a missing `team_*` tool registry **twice in a row** because it read a 700-line dump by hand and re-affirmed its first conclusion on the next pass without re-verifying. The fix is to reason over small structured facts and diff snapshots, not mental dumps.

Full state workflow + schema: `.opencode/state/diagnosis/README.md`.

---


## ✅ Verification checklist

After completing Full setup, run these and confirm:

| Command | Expected output |
|---|---|
| `opencode --version` | `1.19.4+minimax.4` |
| `rg --version` | `ripgrep <version>` 출력 (Windows 필수). 없으면 `.\scripts\install-ripgrep.ps1` 실행 후 TUI 재시작 |
| `mdbook --version` | `mdbook v0.5.4` 출력. 없으면 `.\scripts\install-mdbook.ps1` 실행 후 새 터미널에서 PATH 확인 |
| `opencode models MiniMax` | Lists 6 models (M3.1-Flash, M3, M2.7, M2.7-highspeed, M2.1, M2) |
| `opencode debug config` | JSON showing the `MiniMax` provider (model definitions only), no top-level `model`/`small_model`, plugin `oh-my-openagent` + `superpowers`, 10 project skills + 15 plugin skills, 9 agents, `mcp.playwright` + `mcp.chrome-devtools` blocks, `permission` block |

| `opencode mcp list` | Shows `playwright` (timeout=30000ms), `chrome-devtools` (60000ms), `markmap` (120000ms), `graphify` (180000ms), `tokensave` (120000ms) servers plus the omO built-ins, status `connected`/`enabled`. `opendeepwiki` (remote) shows `disabled` until the `~/.opendeepwiki` stack is started and `enabled` is set to `true` |
| `opencode debug skill` | Lists project skills + **15 superpowers skills** (location under `~/.config/opencode/node_modules/superpowers/skills/`) |
| `opencode run --auto 'Tell me about your superpowers'` | Shows the superpowers bootstrap (using-superpowers skill content + tool mapping) |



| `opencode agent list` | 10+ agents including `verifier` (subagent), `research-coordinator` (subagent), `ste100-sisyphus` (primary, 2026-10-13 신규, ASD-STE100 Issue 9 기반 한국어 출력), and omO agents (Sisyphus, Prometheus, Atlas, Oracle, Momus, etc.). `hephaestus`는 `disabled_agents`로 비활성화되어 있어 목록에 나타나지 않음 (의도된 동작) |
| `opencode run '명세 작성해줘: hello world'` | Shows `Skill "spec-writer"` header, then 3 clarification questions (default agent `OpenCode-Builder`, native build renamed by omO's picker, 통해 MiniMax-M3 호출) |
| `opencode run 'ELI5: OpenCode subagent'` | Shows `Skill "detail-explainer"` header, then 4-layer explanation |
| `opencode run '위임할까? 검증 task'` | Shows `Skill "subagent-delegation"` header, then 7-step decision flow |
| `opencode run --auto '@verifier AGENTS.md'` | Shows `Verifier Agent` header, then 3-stage verification report |
| `opencode run --agent "Sisyphus - ultraworker" 'ultrawork: simple task'` | omO ultrawork mode (Sisyphus가 작업을 끝까지 진행) |
| `opencode run 'ultrawork: simple task'` | 동일 (`ultrawork:` prefix는 Sisyphus ultrawork mode 트리거 — `@sisyphus`로 명시 호출) |
| `opencode run '간단한 작업: hello 출력'` | default agent `OpenCode-Builder`(native build, omO picker에서 재명명됨)가 직접 처리 (Sisyphus 자동 개입 없음) |
| `opencode run --agent OpenCode-Builder '간단한 파일 수정'` | native build 명시 호출. **`--agent build`는 사용하지 말 것** — `build`는 subagent로 등록되어 있어 `agent "build" is a subagent, not a primary agent. Falling back to default agent` 경고 후 default로 대체됨 (2026-09-09 확인) |
| `opencode run --agent ste100-sisyphus '간단한 hello world 함수를 파이썬으로 작성해줘'` | ASD-STE100 Issue 9 기반 한국어 답변. 짧은 문장, 능동태, 외래어 최소화. 2026-10-13 추가. |
### TUI 채팅창 검증 (대화형 — 권장)

OpenCode TUI 세션 시작 후 채팅창에 다음을 입력하고 동작 확인:

| 입력 | 예상 동작 |
|---|---|
| `@oracle 이 모듈의 race condition 분석` | Oracle agent가 분석 결과 보고 (MiniMax-M3 호출) |
| `@momus README.md 리뷰해줘` | Momus agent가 리뷰 결과 보고 |
| `ultrawork: README.md 영문 번역` | Sisyphus가 작업을 끝까지 진행 |
| `/goal "REST API 구축"` | goal이 설정되고 TUI 상단에 표시. idle마다 재주입 |
| `/goal` (인자 없이) | 현재 goal 표시 |
| `/refactor src/auth --strategy=safe` | Refactor workflow 시작 |
| `/handoff` | 새 세션 인수인계 문서 생성 |
| `현재 변경사항을 커밋` | git-master skill 자동 활성 |
| `방금 한 작업 리뷰해줘` | review-work skill 자동 활성 (5개 서브에이전트 fan-out) |
| `localhost:3000 스크린샷 찍어서 UI 검토` | playwright skill 자동 활성 |
| `Tab` 누름 | agent picker 순환: `build` → `plan` → `Sisyphus` → `Prometheus` (omO issue #3900 우회 결과) |
| `@sisyphus 작업 끝까지 진행해줘` | Sisyphus 명시 호출 (보존됨) — ultrawork mode 실행 |
| `@prometheus 이 작업 plan 짜줘` | Prometheus 명시 호출 (보존됨) — interview mode 실행 |
| `opencode run --agent OpenCode-Builder '간단한 파일 수정'` | native build로 직접 호출. default_agent 무관하게 native 보장 (`--agent build`는 subagent 취급되어 fallback됨, 사용 금지) |

If any of these fail, see [Troubleshooting](#-troubleshooting).

---

## 🧩 Skills & Agents catalog

### Skills (auto-trigger on keyword match)

| Skill | Trigger (verbatim, English) | Trigger (Korean) | Purpose |
|---|---|---|---|
| `spec-writer` | "write a spec", "draft requirements", "document the design", "what should we build" | "명세 작성", "스펙", "API 설계", "요구사항 정리", "design doc" | 모호한 요청 → 검증 가능한 SPEC.md로 변환 (Karpathy Goal-Driven Execution) |
| `persistent-agent` | "let's work on X over time", "pick this up tomorrow", "resume the task", "continue where we left off" | "장기 작업", "내일 이어서", "multi-step", "DB 마이그레이션", "멀티세션" | multi-session / compaction-survive 작업 진행 (.opencode/state/<task>/{plan,progress,tests.json,active}.md) |
| `detail-explainer` | "explain X in detail", "how does Y work under the hood", "walk me through Z" | "자세히 설명", "ELI5", "비전문가용 설명", "어떻게 동작해", "deep dive" | 사용자 수준 맞춤 4-layer 설명 (30초 → 10분 → expert) |
| `subagent-delegation` | "should I use a subagent?", "is this task worth delegating?", "help me decide the delegation strategy" | "위임할까", "subagent 써?", "7단계 위임", "위임 전략", "fan-out 결정" | 작업 위임 결정 7단계 플로우 (context 영향 → 복잡도 → read/write → 독립성 → 검증 → 비용 → 결정) |
| `frankbria-orchestrator` | "frankbria 실행해줘", "랄프 루프 시작", "PRD 따라서 알아서 구현해줘", "iterate until complete" | (frankbria-ralph 루프) | frankbria autonomous loop 실행 (OpenCode+MiniMax-M3, 2026-09-21 추가) |
| `compound-engineering-loop` | "compound engineering", "/ce-brainstorm", "/ce-plan", "/ce-work", "/ce-code-review", "/ce-compound", "/lfg", "brainstorm → plan → work" | "PIFRA 실행", "전체 파이프라인 실행" | EveryInc/compound-engineering-plugin (25.2k★) 6-stage 파이프라인 패턴 (brainstorm→plan→work→simplify→review→compound) 래퍼. plugin 직접 설치 X — MiniMax 정책 + omO 충돌 회피 (2026-09-22 추가) |
| `superpowers` (15 skills) | "before any creative work", "write a spec", "implementing any feature or bugfix", "any bug, test failure", "requesting code review" | "개발 방법론", "TDD", "plan 세우기" | [obra/superpowers](https://github.com/obra/superpowers) (MIT, v7.0.0) 의 15개 스킬. plugin 등록 방식 — `plugin` 배열의 git spec. 상세: §"obra/superpowers 통합" |
| `verifier-team-loop` | "verifier team", "verifier-team-loop", "verify each condition" | "병렬 검증 루프", "조건별 검증 에이전트", "검증 팀 루프" | 비공개 repo 의 검증 팀 루프. 리드가 파일을 쓰지 않고 TODO 만 관리하며, `COND` 1개당 검증자 1명을 붙인다. `Verifier-Team-Lead`/`Verifier-Team-Member` 에이전트 필요. 상세: §"verifier-team-loop 통합" |

**superpowers 스킬은 `.opencode/skills/` 에 복사되지 않는다.** plugin 이 `config.skills.paths` 에 자기 디렉토리를 주입해 등록한다. 그래서 `opencode debug skill` 에서 `location` 이 `~/.config/opencode/node_modules/superpowers/skills/...` 로 표시된다.

**How to trigger**: just include any of the trigger keywords in your message. OpenCode matches against the `description:` field in each `SKILL.md`'s YAML frontmatter.

### Subagents (manual `@<name>` invocation)

| Agent | Mode | Tools | Use case |
|---|---|---|---|
| `@verifier` | subagent | read, grep, glob, bash(git diff/log/status only) | 코드/설정 변경 후 3-stage 검증 (Content/Format/Visual QA) |
| `@research-coordinator` | subagent | read, grep, glob, webfetch, websearch (write/edit/bash ❌) | 3-5 workstream 병렬 research fan-out. **본문은 텍스트로만 반환 — 디스크 저장 불가**. 호출자가 `background_output`으로 본문 회수 후 직접 저장 필요. |

All subagents run on `MiniMax/MiniMax-M3.1-Flash` with **isolated context** (메인 세션과 분리). Subagent는 read-only — 직접 수정 못함.

> **🚨 2026-09-01 사건 교훈 (harness-core-research)** — `@research-coordinator`는 **write/edit/bash 권한이 없음**. `task(subagent_type='research-coordinator', run_in_background=true)`로 디스패치해도 시스템 알림이 "completed"를 표시해도 **파일이 디스크에 저장되지 않을 수 있음**. 호출자는 반드시 다음 절차를 따른다: ① `background_output(task_id='bg_...', block=true)`로 본문 회수 ② 본문 직접 파일로 저장 ③ 파일 존재·크기 검증. 동시 디스패치는 ≤ 4개로 제한. 상세: `~/.config/opencode/agents/research-coordinator.md`의 "🚨 HARD CONTRACT" 섹션 참조.

### Parallel-Sisyphus (v2 plugin)

| Item | Path |
|---|---|
| Orchestrator agent (primary) | `.opencode/agents/Parallel-Sisyphus.md` |
| Worker agent (primary; may spawn children) | `.opencode/agents/Parallel-Worker.md` |
| Verification orchestrator agent (primary) | `.opencode/agents/Verifier-Sisyphus.md` → [`docs/12-verifier-sisyphus.md`](docs/12-verifier-sisyphus.md) |
| Plugin entry | `.opencode/plugins/parallel-sisyphus.js` |
| Dedicated verification engine (clone) | `.opencode/plugins/verifier-engine.js` + `.opencode/plugins/verifier-engine/` → [`docs/12-verifier-sisyphus.md`](docs/12-verifier-sisyphus.md) |
| Engine / tools / hooks | `.opencode/plugins/parallel-sisyphus/{core,tools,plugin-hooks,runtime-inserver,render,event-map}.mjs` |
| Coordination modules | `lease.mjs`, `journal.mjs`, `escalation.mjs`, `inherit.mjs`, `scope.mjs`, `cmdnorm.mjs`, `messageid.mjs`, `fsport.mjs`, `fork-prover.mjs`, `guard-store.mjs`, `verify-store.mjs` |
| Journal (runtime state) | `<OpenCode data>/parallel-sisyphus/<directory hash>/<run-id>.jsonl` |

- 자식은 외부 `opencode run` 프로세스가 아니라 **같은 서버의 자식 세션(`parentID`)** 입니다. 별도 worker 설정 파일은 없습니다.
- **항상 병렬**: 독립 Task 2개 이상, `max_concurrent >= 2`. 단일/순차 계획은 `ps_plan`이 거부합니다.
- 흐름: `ps_plan` → `ps_start` → `ps_wait`(폴링 없음) → 사건별 `ps_control` → `ps_view(mode="report")`.
- 상한: 동시 실행 15(설정 가능), depth는 표시용(강제 없음), 하위 트리 Task 30, `ps_wait` 최대 600초, 보고 본문 1,000자, 도구 출력 1,500자(status 4,000자).
- 상태의 유일한 근거는 run별 append-only journal입니다. 재시작 시 journal replay로 복구합니다.
- 도구: 부모 `ps_plan` `ps_start` `ps_wait` `ps_control` `ps_view`, 자식 `ps_report` `ps_ask`.
- 설치: 세 agent 파일과 플러그인(진입점 + 모듈 디렉터리)을 전역 config로 복사합니다. `scripts/sync-global-config.ps1`이 이 복사를 수행합니다.

### Slash command

| Command | Invocation | Purpose |
|---|---|---|
| `/orchestrate <args>` | TUI에서 `/orchestrate` + 인자 | 7단계 multi-agent 워크플로우 실행기 (의도 파악 → 4요소 검증 → 위임 → 통합 → adversarial verification → 보고) |

> Slash command는 TUI 전용. CLI `opencode run --command` 미지원.

---

## 📖 Configuration reference

### `opencode.jsonc` — provider + permission + subagent config

| Field | Value | Purpose |
|---|---|---|
| `$schema` | `https://opencode.ai/config.json` | Schema reference (jsonc) |
| `provider.MiniMax` | 5 models + Anthropic-compatible endpoint | MiniMax provider 정의 (baseURL, apiKey via env) |
| `model` | (없음) | 2026-10-26 제거. top-level 기본값이 없으면 OpenCode 가 `~/.local/state/opencode/model.json` 의 `recent[0]` 을 쓴다 |
| `plugin` | `["oh-my-openagent@5.1.10", ".opencode/plugins/" (5개), "superpowers@git+https://github.com/obra/superpowers.git#v7.0.0"]` | omO + Behavior Constraints 4개 + bash-timeout-guard 1개 + obra/superpowers plugin 등록 (글로벀 install과 무관하게 프로젝트 단독 활성화) |
| `small_model` | (없음) | 2026-10-26 제거. provider 기본 small model 선택 |
| `subagent_depth` | `2` | 2-level nested subagent 허용 (primary → parent → child) |
| `default_agent` | `"OpenCode-Builder"` | **native OpenCode build agent, renamed by omO's picker** (omO plugin이 native `build`를 숨기고 `mode: subagent`로 강등시키는 동작을 `sisyphus_agent.default_builder_enabled=true` + `replace_plan=false`로 보존한 결과 — 살아남은 항목의 실제 이름은 `"build"`가 아니라 `"OpenCode-Builder"`. **2026-09-09 E2E 검증에서 확인**: `default_agent: "build"`를 그대로 두면 `Error: default agent "build" is a subagent`로 즉시 실패). Sisyphus는 picker에 그대로 남아 `@sisyphus`/Tab으로 명시 호출 가능 (issue #3900 우회) |
| `snapshot` | `false` | 2026-12-17: 파일 스냅샷 비활성화. 매 assistant 단계마다 별도 git 저장소로 워크트리를 스캔하는데, pnpm 정션 순환·대용량 작업 트리에서 git 이 멈추면 프로젝트 스냅샷 잠금이 풀리지 않아 세션 응답이 멈춘다. 파일 되돌리기·메시지별 diff 복원은 사용할 수 없다 |
| `instructions` | `["AGENTS.md", 3개 instruction 파일]` | OpenCode startup 시 자동 inject. 3개 = sycophancy-prevention · bash-hygiene · superpowers-tool-mapping. 온디맨드 `markmap-mcp-usage` 는 AGENTS.md 조건부 표가 참조. 구 bash-hang-prevention + bash-mandatory-timeout 는 bash-hygiene 로 병합 (2026-11-07) |
| `compaction` | `auto: true, prune: false, reserved: 10000` | 200K 도달 시 자동 compaction |
| `permission.bash` | git/npm/test allow, else ask | bash 명령 정책 |
| `permission.edit` | `.opencode/**, README.md` allow, `opencode.jsonc` ask | edit 정책 |
| `permission.skill` | `*` allow, `internal-*` deny | skill 자동 로딩 정책 |
| `permission.task` | `*` deny, `verifier` · `research-coordinator` · `general` · `explore` · `sisyphus-junior` · `ste100-sisyphus` allow. `agent.build.permission.task: allow` 로 `OpenCode-Builder` 예외 | subagent 호출 정책 |
| `permission.call_omo_agent` | `*` allow. `explore`/`librarian` 은 agent-specific deny 유지 | omO subagent 위임 도구 정책 |
| `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` | `true` (User env, `scripts/install-omo.ps1`; Linux/macOS: `export OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`) | `run_in_background=true` subagent 실행 |
| `lsp` | `{}` | LSP 활성화 (built-in servers) |

> **Nested subagent (2026-11-02)** — `OpenCode-Builder` 는 `task`/`call_omo_agent` 사용 가능. `explore`/`librarian` 은 계속 leaf 다. `run_in_background=false` 는 현재 `No assistant or tool response found` 로 실패하므로 `true` 를 쓴다. `subagent_type="sisyphus-junior"` 직접 호출은 omO 가 막고 `category` 를 요구한다 (`category: "quick"` 등).

### `.omo/omo.jsonc` — omO agent override (opt-in features)

omO의 공식 config schema는 `[opencode]` 블록 안에 `agents`, `categories` + opt-in feature 플래그를 둡니다. 프로젝트 config가 user home config보다 우선 (closest-wins).

| Field | Value | Purpose |
|---|---|---|
| `[opencode].agents.sisyphus.{...}.model` | `MiniMax/MiniMax-M3.1-Flash` | main orchestrator (M3) |
| `[opencode].agents.hephaestus.model` | `MiniMax/MiniMax-M3.1-Flash` | deep worker (M3). **model 값은 재활성화에 대비해 유지되지만, 현재 `disabled_agents: ["hephaestus"]`로 실제 등록은 비활성화됨** — 2026-09-03: omO hardcoded `requiresProvider` 필터 (PR #5568)에 막혀 전환됨. 2026-09-09 재검증: v4/v5 stable 모두 동일하게 비호환 확인 (version 한정 문제 아님). omO upstream fix 후 disabled_agents에서 제거하면 재활성화 가능. |
| `[opencode].agents.prometheus.model` | `MiniMax/MiniMax-M3.1-Flash` | strategic planner (M3) |
| `[opencode].agents.oracle.model` | `MiniMax/MiniMax-M3.1-Flash` | architecture/debugging (M3) |
| `[opencode].agents.momus.model` | `MiniMax/MiniMax-M3.1-Flash` | high-accuracy reviewer (M3) |
| `[opencode].agents.metis.model` | `MiniMax/MiniMax-M3.1-Flash` | plan reviewer (M3) |
| `[opencode].agents.atlas.model` | `MiniMax/MiniMax-M3.1-Flash` | todo orchestrator (M3) |
| `[opencode].agents.{sisyphus-junior,OpenCode-Builder,plan,build}.model` | `MiniMax/MiniMax-M3.1-Flash` | built-in agents (M3) |
| `[opencode].agents.{explore,librarian}.model` | `MiniMax/MiniMax-M3.1-Flash` | utility agent |
| `[opencode].agents.multimodal-looker.model` | `opencode-go/deepseek-v4.1-flash` | vision/screenshots (`look_at`) |
| `[opencode].categories.{*}.model` | `MiniMax/MiniMax-*` | 8개 category (visual-engineering, deep, quick, ultrabrain, artistry, unspecified-low/high, writing) |
| `[opencode].team_mode.enabled` | `true` | Lead + 8 members parallel team system (opt-in) |
| `[opencode].team_mode.tmux_visualization` | `true` | team members를 tmux pane에 실시간 시각화 (tmux 설치 필수) |
| `[opencode].team_mode.max_parallel_members` | `4` | 동시 실행 멤버 수 (max 8) |
| `[opencode].hashline_edit` | `true` | LINE#ID hash-anchored edit tool (MiniMax-M3 미검증, 위험 감수) |
| `[opencode].comment_checker` | `{}` | 주석에서 AI slop 자동 제거 ("no AI slop in comments") |
| `[opencode].telemetry` | `false` | PostHog telemetry 비활성화 (env var와 이중 안전망) |
| `[opencode].auto_update` | `true` | omO plugin 자동 업데이트 허용 |
| `[opencode].sisyphus_agent.disabled` | `false` | Sisyphus 보존. `true`로 바꾸면 Sisyphus 완전 OFF (단 `@sisyphus`/ultrawork:도 불가) |
| `[opencode].sisyphus_agent.default_builder_enabled` | `true` | native `build`를 `OpenCode-Builder`로 picker에 보존 (issue #3900 우회) |
| `[opencode].sisyphus_agent.replace_plan` | `false` | native `plan`을 Prometheus와 함께 보존 |
| `[opencode].sisyphus_agent.planner_enabled` | `true` | Prometheus 보존 |
| `[opencode].agent_order` | `["build", "plan", "sisyphus", "prometheus"]` | **Tab cycling 순서 override** (omO PR #3858, omO 1.3+). sort shim이 picker 정렬을 강제. issue #3900 우회의 핵심 — startup이 `OpenCode-Builder`(native build)로 시작되게 만듦. omO 1.3 미만에서는 무시 (Sisyphus 1순위 fallback) |

> **omO 버전 고정**: `plugin: ["oh-my-openagent@5.1.10"]` (v5 stable, 5.1.10)로 고정한다. `@beta`(5.1.0) / `@next`(4.5.12)는 정식 stable이 아니므로 사용하지 않는다. 2026-10-03 결정: npm dist-tags.latest가 v5.1.10으로 이동 (5.1.7 컷오버 후 2개 patch release, 2026-10-03 update); v4.19.4는 더 이상 `@latest`가 아님. 이슈 회피는 AGENTS.md §2의 3중 조합 (`default_agent: "OpenCode-Builder"` + `sisyphus_agent.default_builder_enabled: true` + `agent_order`)으로 처리. 2026-09-09 검증된 회귀 (v5.0.0-beta.49에서 native build 강등)가 5.1.10에서도 fix 미확인 — 격리 검증(`feat/omo-upgrade-2026-10-01` 브랜치) 통과 후 main 머지. 5.1.10 update는 2026-10-03 별도 commit. |

**Model ID 형식**: `<subscription-prefix>/<model-id>`
- `MiniMax` = 우리 minimax.io 구독 (opencode.jsonc에 정의)
- `MiniMax/MiniMax-M3.1-Flash` = provider model definition (not a default)
- 고정 agent pin 없음. 모델은 `recent[0]` → provider 기본값

**Telemetry 비활성화**: config (`telemetry: false`) + install script (`OMO_DISABLE_POSTHOG=1` 환경변수). 2026-09 schema에서 정식 지원.

**Rules Injection (built-in, toggle 없음)**: `AGENTS.md` + `.omo/rules/**` 매 prompt 자동 inject. omO plugin 로드 시 항상 active.

**omO config 위치 우선순위**: 프로젝트 `.omo/omo.jsonc` > 사용자 home `~/.omo/omo.jsonc` (closest-wins). 우리 repo는 프로젝트 버전을 추적하여 PC 간 동일 설정 보장.

### `AGENTS.md` — project rules

`AGENTS.md` 는 **핵심 규칙만** 담고(170줄), 세부 이력·표·설치 절차는 `docs/01~09` 로 분리했다 (2026-11-07 리팩토링). 구조:

- **우선순위** — AGENTS.md > `.opencode/skills` > `.opencode/agents` > 사용자 지시
- **조건부 로딩 표** — Gradle / markmap / PowerShell / mnm / 진단 / pm-skills / superpowers / mattpocock / bash-hang 상황에서만 해당 문서를 연다
- **규칙 파일 지도 (4-layer)** — L0 `AGENTS.md` · L1 `.opencode/instructions/*` · L2 `~/.omo/rules/*` (evidence-gate, verification-gate, execute-or-stop, mnm, veritaserum, selfcheck) · L3 프로젝트 `.omo/rules/*`
- **§1~§19** — 프로젝트 목적 · 모델 규칙 · Skill 트리거 · Subagent · Context 보호 · 금지 행위 · Post-work · 디렉토리 · Behavior Constraints · Bash hang · 진단 · frankbria · mnm · PowerShell/bunx · pm-skills · self-audit · superpowers · mattpocock

분리된 문서: `docs/01-model-and-versions.md` · `docs/02-directory-and-plugins.md` · `docs/03-diagnostics.md` · `docs/04-frankbria-and-mnm.md` · `docs/05-powershell-pitfalls.md` · `docs/06-pm-skills.md` · `docs/07-self-audit-installer.md` · `docs/08-superpowers.md` · `docs/09-mattpocock.md`


### `mcp` — Model Context Protocol servers

OpenCode는 MCP server를 통해 외부 도구 (browser, GitHub, DB 등)를 agent tool로 노출한다. 우리 프로젝트는 **Playwright MCP** + **chrome-devtools-mcp** + **markmap MCP** + **graphify MCP** + **tokensave MCP** (로컬 5개, 활성) + **opendeepwiki MCP** (remote 1개, 기본 `enabled: false`) 구성이다 (역할 분담: Playwright = cross-browser UI 자동화, chrome-devtools = Chrome DevTools 전문, markmap = 마인드맵 생성, graphify = 코드베이스 knowledge graph 조회, tokensave = 코드 심볼/콜그래프 질의로 토큰 절감, opendeepwiki = self-hosted AI repository wiki 조회).


| Field | Value | Purpose |
|---|---|---|
| `mcp.playwright.type` | `local` | 로컬 stdio MCP server |
| `mcp.playwright.command` | `["npx", "@playwright/mcp@0.0.80", "--caps", "vision,pdf,devtools"]` | npm registry 핀 고정 (0.0.80 = 2026-09-04 latest). caps: 스크린샷 vision / PDF 캡처 / Chrome DevTools |
| `mcp.playwright.enabled` | `true` | OpenCode startup 시 자동 로드 |
| `mcp.playwright.timeout` | `30000` | MCP 서버 tool fetch timeout (ms). default 5000은 첫 npx resolve + chromium 부팅에 충분치 않음 |
| `mcp.chrome-devtools.type` | `local` | 로컬 stdio MCP server (Google 공식, Apache-2.0) |
| `mcp.chrome-devtools.command` | `["npx", "chrome-devtools-mcp@1.10.1", "--userDataDir=...", "--no-usage-statistics"]` | npm registry 핀 고정 (1.10.1 = 2026-09-23 latest, weekly 3.2M DL). `--userDataDir` = `%USERPROFILE%\.cache\chrome-devtools-mcp\chrome-profile`. `--no-usage-statistics` = Google usage telemetry opt-out (`CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1` env 권장) |
| `mcp.chrome-devtools.enabled` | `true` | OpenCode startup 시 자동 로드 |
| `mcp.chrome-devtools.timeout` | `60000` | chrome-devtools-mcp cold start는 Chromium 자체 spawn이 포함되어 Playwright보다 무거움 (30s는 빠듯) |
| `mcp.markmap.type` | `local` | 로컬 stdio MCP server (마인드맵 생성) |
| `mcp.markmap.command` | `["npx", "-y", "@jinzcdev/markmap-mcp-server@0.2.0"]` | 0.2.0 이 `bin` 을 노출하므로 npx 로 바로 띄운다. 절대경로가 없어 PC 간 이식 가능 (playwright / chrome-devtools 와 같은 패턴) |
| `mcp.markmap.environment` | `MARKMAP_OPEN=never` / `MARKMAP_RETURN_MODE=path` | 서버 시작 시 결정되는 설정. `MARKMAP_DIR` 는 생략하면 서버 기본값 `~/.markmap-mcp`. `MARKMAP_QUALITY` 는 0.2.0 에 없는 env 라 넣지 않는다 |
| `mcp.markmap.enabled` | `true` | OpenCode startup 시 자동 로드 |
| `mcp.markmap.timeout` | `120000` | PNG/JPG/SVG 내보내기는 Playwright 브라우저 spawn이 포함되어 기본 30s는 부족 |
| `mcp.graphify.type` | `local` | 로컬 stdio MCP server (코드 knowledge graph 조회) |
| `mcp.graphify.command` | `["graphify-mcp"]` | `scripts/install-graphify.ps1` 이 uv tool 로 설치하는 `graphify-mcp` 실행 파일. 절대경로가 없어 PC 간 이식 가능 |
| `mcp.graphify.environment` | `GRAPHIFY_BACKEND=none` | **LLM 전면 OFF.** 이 값이 있으면 provider 자동 선택도 API key 탐색도 하지 않는다. 문서·PDF·이미지·영상 시맨틱 추출이 스킵되고, community 이름은 `Community N` 플레이스홀더로 남는다 |
| `mcp.graphify.enabled` | `true` | OpenCode startup 시 자동 로드 |
| `mcp.graphify.timeout` | `180000` | 첫 실행에서 graph.json 로드 + trigram index 빌드가 일어나 기본 30s 는 부족 |
| `mcp.tokensave.type` | `local` | 로컬 stdio MCP server (코드 semantic knowledge graph) |
| `mcp.tokensave.command` | `["tokensave", "serve"]` | `scripts/install-tokensave.ps1` 이 설치하는 실행 파일을 PATH 로 해석한다 (절대경로 없음 → PC 간 이식 가능). `tokensave install` / `tokensave upgrade` 의 자동 config 수정은 쓰지 않는다 — 이 파일이 source of truth 다 |
| `mcp.tokensave.enabled` | `true` | OpenCode startup 시 자동 로드 |
| `mcp.tokensave.timeout` | `120000` | 첫 serve 는 git repo 를 auto_init 하며 색인을 만든다 (대기 상한 30s). 큰 repo 의 첫 tool 호출을 고려해 기본 5s/30s 보다 길게 둔다 |
| `mcp.opendeepwiki.type` | `remote` | 원격 Streamable HTTP MCP server (self-hosted OpenDeepWiki) |
| `mcp.opendeepwiki.url` | `http://localhost:18081/api/mcp` | `~/.opendeepwiki` 의 Docker Compose backend (host 18081 → container 8080). repo-scoped 경로는 `/api/mcp/{owner}/{repo}` |
| `mcp.opendeepwiki.enabled` | `false` | 기본 비활성 — 서버를 띄우기 전 연결 시도/실패를 피한다. 스택 기동 후 `true` 로 바꾸고 `scripts/deploy-all.ps1 -Only global-config` |
| `mcp.opendeepwiki.timeout` | `120000` | 첫 wiki 질의가 LLM 호출을 포함할 수 있어 기본 5s 보다 길게 둔다 |

**tokensave (코드 semantic graph)** — [tokensave-dev/tokensave-cli](https://github.com/tokensave-dev/tokensave-cli) (MIT, Rust, 구 `aovestdipaperino/tokensave`) 는 레포를 tree-sitter 로 파싱해 심볼·호출·타입 그래프를 로컬 libSQL DB 에 넣고, 80+ MCP tool 로 노출한다. 기본 목록은 core 11개 + `tokensave_more` 이고, `~/.tokensave/config.toml` 에 `tools = "full"` 을 두면 전체가 노출된다. 코드는 기기를 떠나지 않고 API key 도 쓰지 않는다.

- **설치**: ``.\scripts\install-tokensave.ps1`` (Windows) / `./scripts/install-tokensave.sh` (Linux·macOS). 버전 핀 + SHA256SUMS 검증 + PATH 등록, idempotent. 설치 후 OpenCode TUI 재시작.
- **인덱스**: 프로젝트마다 `.tokensave/` 가 생긴다. `auto_init` 기본값이 켜져 있어 git repo 는 `serve` 가 자동 초기화하고, 수동으로 하려면 `tokensave init`, 증분 갱신은 `tokensave sync`. `.tokensave/` 는 커밋하지 않는다.
- **Windows 핀**: upstream 은 v7.18.0 이후 Windows 자산을 아직 안 낸다 (마지막 Windows 빌드 v7.17.3, 2026-11-23). installer 기본값도 7.17.3 이며 macOS/Linux 도 같은 핀을 쓴다. 최신 Windows 자산이 나오면 `-Version` / `--version` 만 올린다.
- **금지**: npm 패키지 `tokensave` 는 다른 프로젝트(contentforge-press/tokensaver)다. `tokensave install --agent opencode` 는 우리 `opencode.jsonc` 를 덮어쓰고 instructions 항목을 추가하므로 실행하지 않는다.
- **텔레메트리 OFF**: tokensave 의 유일한 텔레메트리는 worldwide counter 업로드(토큰 수 + IP 국가)다. MCP `environment` 에 `TOKENSAVE_TELEMETRY=off` 를 두어 serve 세션을 끄고, 이 PC 에서는 `tokensave disable-upload-counter` 로 도구 설정에도 기록한다. 상세: upstream `docs/guide/PRIVACY.md`.

**opendeepwiki (AI repository wiki + MCP)** — [AIDotNet/OpenDeepWiki](https://github.com/AIDotNet/OpenDeepWiki) (MIT, 3.7k★, C#/.NET 10 + Next.js) 는 Git repo/ZIP/로컬 디렉터리를 색인해 위키·채팅·MCP 를 제공하는 self-hosted 지식베이스다.

- **설치**: `.\scripts\install-opendeepwiki.ps1` (Windows) / `./scripts/install-opendeepwiki.sh` (Linux·macOS). 고정 태그 `v2.0.6` 을 `~/.opendeepwiki` 에 clone 하고, 없을 때만 `.env` 를 `.env.example` 에서 만들며(`LOCAL_IMPORT_ROOT=/data`), 이식 가능한 `compose.opencode.yaml` 을 쓴다. 비밀 값은 쓰지 않는다.
- **기동**: `~/.opendeepwiki/.env` 에 LLM 키(`CHAT_*`, `WIKI_CATALOG_*`, `WIKI_CONTENT_*`)를 채운 뒤 `cd ~/.opendeepwiki; docker compose -f compose.opencode.yaml up -d --build`. backend `http://localhost:18081/health`, web UI `http://localhost:8090`.
- **MCP**: global `http://localhost:18081/api/mcp`, repo-scoped `http://localhost:18081/api/mcp/{owner}/{repo}`. `opencode.jsonc` 의 `mcp.opendeepwiki` 는 서버 기동 전까지 `enabled: false` 다. 기동 후 `true` 로 바꾸고 `scripts\deploy-all.ps1 -Only global-config`.
- **한계**: Docker Compose 와 LLM API key 가 필요하다. installer 는 Docker 를 시작하지 않는다. upstream `compose.yaml` 은 author 전용 Linux bind mount(`/home/zhangruibo`, `/etc/ssl/certs/...`)를 포함하므로 우리는 그것을 제거한 `compose.opencode.yaml` 을 쓴다. MCP endpoint 는 upstream `MapMcp` 에 authorization 이 없어 헤더가 필요 없다.



**Headed mode (default)** — `--headless` 플래그 사용 안 함. 브라우저 창이 실제로 뜨므로 사용자가 직접 로그인/디버깅 가능.

**Persistent profile** — `%USERPROFILE%\AppData\Local\ms-playwright\mcp-{channel}-{workspace-hash}\` (Windows) — workspace별로 프로필 분리, 로그인/쿠키 자동 보존. **다른 PC/디렉토리에서 같은 사이트 작업 시에도 자동 로그인 유지.** `--isolated` 플래그 사용 안 함 (영속성 포기).

**버전 업그레이드 절차 (Playwright)**:

1. `npm view @playwright/mcp version` (registry latest 확인)
2. `opencode.jsonc`의 `command` 배열에서 버전 번호만 교체
3. TUI 재시작 (config는 startup에 1회 로드)
4. README § Model specs 표 + AGENTS.md § MCP 섹션 갱신

**버전 업그레이드 절차 (chrome-devtools)**: 동일 — `npm view chrome-devtools-mcp version` → command 갱신 → AGENTS.md §2 MCP + README § MCP 동시 갱신. `--userDataDir` / `--no-usage-statistics` flag는 유지

**Token 부하 주의**: MCP는 모든 agent의 tool list에 schema를 등록한다. MiniMax-M3 1M context 대비 안전하지만, MCP를 추가할 때마다 `opencode debug config`로 토큰 사용량 점검.

**graphify (코드 knowledge graph)** — [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify) (Apache-2.0) 는 레포를 tree-sitter AST 로 파싱해 함수·클래스·import·call 을 node/edge 로 기록한 `graphify-out/graph.json` 을 만든다. 코드 파싱은 전부 로컬이고 LLM·API key·벡터 스토어를 쓰지 않는다. 문서·PDF·이미지·영상만 선택적으로 assistant 모델을 쓴다.

- **설치**: `.\scripts\install-graphify.ps1` (`graphifyy[mcp]` 를 uv tool 로 핀 고정 설치). 설치 후 OpenCode TUI 재시작.
- **그래프 생성**: `graphify extract . --code-only` 로 `graphify-out/graph.json` 을 만들고, `graphify cluster-only . --no-label` 로 `GRAPH_REPORT.md` + `graph.html` 을 만든다. `graphify-out/` 은 git 에 넣지 않는다.
- **MCP 도구 11개**: `query_graph`, `get_node`, `get_section`, `get_neighbors`, `get_community`, `god_nodes`, `graph_stats`, `shortest_path`, `list_prs`, `get_pr_impact`, `triage_prs`.
- **graph 경로**: 기본값은 `<cwd>/graphify-out/graph.json` — 프로젝트마다 자기가 만든 그래프를 본다. 그래프가 없는 디렉토리에서도 서버는 정상 기동하고, tool 호출에 `project_path` 를 넘기면 그 프로젝트의 그래프를 쓴다.
- **한계**: 동적 호출(reflection, DI, 문자열 기반 dispatch)과 레포 밖 호출자는 그래프에 안 잡힌다. 관계를 신뢰하기 전에 source citation 을 확인한다.
- **LLM OFF (기본값)**: `GRAPHIFY_BACKEND=none` 을 MCP `environment` 와 User 환경변수 양쪽에 둔다. 이 모드에서 graphify 는 provider 를 고르지도, API key 를 찾지도 않는다. `extract` 는 코드 AST 만 색인하고 문서·PDF·이미지·영상 시맨틱 추출과 LLM dedup 을 스킵하며, `cluster-only`/`label` 은 `Community N` 플레이스홀더를 유지한다. 그 밖의 시맨틱 호출은 provider 대신 명확한 에러로 끝난다. 되돌리려면 `GRAPHIFY_BACKEND` 를 지우고 `.\scripts\install-graphify.ps1 -AllowLlm` 을 쓴다

### Permission matrix (built-in default + project override)

OpenCode has built-in permission policies for all built-in agents. Our project adds:
- `bash."*": "ask"` (default) + explicit allow for git/npm/test commands
- `edit."*": "ask"` + allow for `.opencode/**` and `README.md` + `opencode.jsonc: ask`
- `task."*": "deny"` + allow for `verifier`, `research-coordinator`, `general`, `explore`, `scout`

---

## 📖 mdBook 통합 (2026-12-19 추가)

[rust-lang/mdBook](https://github.com/rust-lang/mdBook) (MPL-2.0, 22.4k★, Rust) 는 Markdown 에서 검색·코드 하이라이트가 있는 정적 문서 책(HTML)을 만드는 CLI 다.

- **설치**: `.\scripts\install-mdbook.ps1` (Windows) / `./scripts/install-mdbook.sh` (Linux·macOS). 고정 v0.5.4 prebuilt 바이너리, SHA256 핀 검증(릴리스에 체크섬 파일이 없어 installer 에 해시를 고정), PATH 등록, idempotent. Windows `%LOCALAPPDATA%\Programs\mdbook\mdbook.exe`, Linux/macOS `~/.local/bin/mdbook`.
- **사용**: `mdbook init` → `mdbook build` (출력 `book/`) 또는 `mdbook serve --open`. 책 설정은 `book.toml`.
- **버전**: v0.5.4 (2026-07-06 릴리스, 2026-12-19 확인). 업그레이드는 두 installer 의 `Version` + 해시 맵을 함께 올린다.

## 🌐 OpenDeepWiki 통합 (2026-12-19 추가)

[AIDotNet/OpenDeepWiki](https://github.com/AIDotNet/OpenDeepWiki) (MIT, 3.7k★, C#/.NET 10 + Next.js) 는 Git repo·ZIP·로컬 디렉터리를 구조화된 위키로 만들고 chat/MCP 로 제공하는 self-hosted 플랫폼이다.

- **설치**: `.\scripts\install-opendeepwiki.ps1` (Windows) / `./scripts/install-opendeepwiki.sh` (Linux·macOS). 고정 태그 `v2.0.6` 을 `~/.opendeepwiki` 에 clone, `.env`(없을 때만), portable `compose.opencode.yaml` 준비. Docker 를 시작하거나 비밀 값을 쓰지 않는다.
- **기동**: `.env` 의 `CHAT_*` / `WIKI_CATALOG_*` / `WIKI_CONTENT_*` 를 설정하고 `docker compose -f compose.opencode.yaml up -d --build`. backend `18081`, web `8090`.
- **연결**: `opencode.jsonc` 의 `mcp.opendeepwiki` (`http://localhost:18081/api/mcp`, remote) 는 `enabled: false` 로 시작한다. 서버 기동 후 `true` 로 바꾸고 `scripts\deploy-all.ps1 -Only global-config` → TUI 재시작.

---

## 🛠 Customization — add your own skill/agent/command

### Add a new skill

```bash
mkdir -p .opencode/skills/<name>
```

Then create `.opencode/skills/<name>/SKILL.md`:
```yaml
---
name: <name>
description: Use this skill when [trigger phrase 1], [trigger phrase 2]. Do NOT use for [anti-trigger].
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Write Edit Glob Grep
---

# <Skill Title>

<instruction body>
```

**Critical**: `description:` is how OpenCode decides whether to trigger. Front-load concrete trigger keywords and gate with "Use ONLY when..." for narrow skills.

### Add a new agent

Create `.opencode/agents/<name>.md`:
```yaml
---
description: Use this skill when [trigger]. Returns [format].
mode: subagent
model: MiniMax/MiniMax-M3.1-Flash
tools:
  "*": false
  read: true
  grep: true
  glob: true
  bash: true
  edit: false
  webfetch: false
  skill: false
permission:
  bash:
    "git diff*": "allow"
    "git log*": "allow"
---
```

Then add `permission.task.<name>: "allow"` in `opencode.jsonc`.

### Add a new slash command

Create `.opencode/commands/<name>.md`:
```yaml
---
description: <one-line summary>
agent: OpenCode-Builder
model: MiniMax/MiniMax-M3.1-Flash
---

# Command body

$ARGUMENTS is replaced with user input when invoked via `/<name> <args>` in TUI.
```

### Don't forget the catalogs

After adding a skill/agent/command, also update:
- `.opencode/skills/README.md` (skill catalog)
- `.opencode/agents/README.md` (agent catalog)
- Top-level `README.md` §7 (this section)

---

## 🔄 Keeping project ↔ global in sync

The project repo is the **source of truth**. When you modify a skill/agent/command:

1. Edit `.opencode/skills/<name>/SKILL.md` (or agents/commands)
2. Test in project
3. Copy to global:
   ```powershell
   Copy-Item .\.opencode\skills\<name> $env:USERPROFILE\.config\opencode\skills\ -Recurse -Force
   ```
4. Restart OpenCode TUI
5. Commit to project (this propagates to other developers via git)

**글로벌 반영은 `scripts/deploy-all.ps1` 을 쓴다.** `sync-all.ps1` 은 config 두 개(`opencode.jsonc` + `~/.omo/omo.jsonc`)만 처리하므로, 스킬 트리·행동 제약 플러그인·experience 서비스 번들은 포함하지 않는다. 그 셋을 `sync-all` 로 처리했다고 믿은 것이 2026-12-07 누락 사고의 직접 원인이었다.

```powershell
.\scripts\deploy-all.ps1 -Tier assets   # 전역 자산 전체 + 검증
.\scripts\deploy-all.ps1 -Verify        # 누락 감사만
```

내부적으로는 여전히 `sync-global-config.ps1` + `sync-omo-user.ps1` 을 호출하고, 그 위에 `mirror-*` 엔트리가 스킬/에이전트/플러그인/명령/지침 트리를 해시 비교로 맞춘다. legacy 개별 호출은 디버깅용으로만 남긴다:

```powershell
.\scripts\sync-all.ps1          # config 2개만 (전체 설치 아님)
.\scripts\sync-global-config.ps1 # opencode.jsonc + AGENTS.md + instruction 파일
.\scripts\sync-omo-user.ps1      # omO user config
```

모두 idempotent + UTF-8 BOM 저장 + 백업 rotation (최대 3개 .bak).

---

## 🤖 Model policy

- provider 는 `MiniMax` 를 정의하지만 고정 모델은 없다
- **`anthropic/claude-*` 모델은 절대 사용 안 함** (어떤 변형이든 금지)
- top-level `model`: 없음 (2026-10-26 제거). 새 세션 기본 모델은 `~/.local/state/opencode/model.json` 의 `recent[0]`
- agent/category `model` pin: `.omo` 의 5개 agent (`sisyphus`, `sisyphus-junior`, `prometheus`, `atlas`, `metis`) + `multimodal-looker` + 8개 category 를 `opencode-go/deepseek-v4.1-flash` 로 고정 (Claude fallback 차단 + `look_at` vision path, 2026-10-26)
- 나머지 agent: 고정 pin 없음 → `recent[0]` / provider 기본값
- `small_model`: 없음 (2026-10-26 제거)
- 모델은 TUI 선택 또는 provider 기본값이 결정한다

---

## 🔑 API key — 3 options (pick ONE)

The committed `opencode.jsonc` references `{env:MINIMAX_API_KEY}`. You must make this value available **somewhere on your machine** for OpenCode to read.

### Option A — Environment variable (recommended; what this repo expects)

**Windows PowerShell (user-level, persists across sessions):**
```powershell
[Environment]::SetEnvironmentVariable("MINIMAX_API_KEY", "<YOUR-MINIMAX-KEY>", "User")
```
Then **close and reopen** your terminal so the new env var is picked up.

Verify:
```powershell
[Environment]::GetEnvironmentVariable("MINIMAX_API_KEY", "User")
```
Should print your key.

**Linux / macOS:**
```bash
echo 'export MINIMAX_API_KEY="<YOUR-MINIMAX-KEY>"' >> ~/.bashrc
source ~/.bashrc
```

### Option B — `auth.json` (created by `opencode auth login`)

This is what OpenCode itself manages when you run `/connect` or `opencode auth login`. Place this file at:

| OS | Path |
|----|------|
| Windows | `%USERPROFILE%\.local\share\opencode\auth.json` |
| Linux/macOS | `~/.local/share/opencode/auth.json` |

Content:
```json
{
  "MiniMax": {
    "type": "api",
    "key": "<YOUR-MINIMAX-KEY>"
  }
}
```

You can also let OpenCode create this for you interactively:
```powershell
opencode auth login --provider MiniMax
```

### Option C — Hardcode in `opencode.jsonc` (NOT recommended)

Edit `opencode.jsonc` and replace:
```jsonc
"apiKey": "{env:MINIMAX_API_KEY}"
```
with:
```jsonc
"apiKey": "<YOUR-MINIMAX-KEY>"
```

⚠️ **Never commit a file with a real key.** Use this only on a personal machine and keep the file out of any repo.

---

## 🧠 Provider notes

- **Endpoint**: Anthropic-compatible (`https://api.minimax.io/anthropic/v1`)
- **SDK package**: `@ai-sdk/anthropic` — the Anthropic AI SDK supports MiniMax's compatible interface
- **Auth header**: API key is sent as `x-api-key` (handled by the SDK automatically)
- **Thinking control**:
  - **M3.1**: 강도 5단계만 (`low` `medium` `high` `xhigh` `max`). thinking 을 끌 수 없다 (HTTP 400)
  - **M3**: supports thinking toggle variants (`none`, `minimal`, `low`, `medium`, `high`, `max`, `thinking`)
  - **M2.x**: thinking always on, variants only change depth
- **Variant cycle in TUI**: press `Ctrl+T`
- **Show thinking blocks in TUI**: `/thinking` slash command
- **포크 빌드에서는** 방향키로 강도를 바꾸고 `ctrl+o` 또는 `/effort` 로 전용 창을 연다 (→ §OpenCode 버전)

---

## 🔍 Built-in web search (Exa / Parallel)

OpenCode ships a first-party `websearch` tool (independent of any MCP/plugin — it survives a full `oh-my-openagent` removal). It is **off by default** and gated by an environment variable, not by a key in `opencode.jsonc`.

**Root cause history**: we initially assumed the tool needed `EXA_API_KEY` to work. Live testing proved that wrong — the tool needs an **activation flag**, and both backends work with zero API key (opencode's own free, rate-limited proxy). A key only upgrades you to your own account's rate limit; it does not gate availability. Full investigation: [`docs/2026-09-05-opencode-clean-reinstall-and-websearch.md`](docs/2026-09-05-opencode-clean-reinstall-and-websearch.md).

| Backend | Activation flag | Works with no API key? | Optional key (higher rate limit) |
|---|---|---|---|
| Exa | `OPENCODE_ENABLE_EXA=1` | ✅ yes (verified live) | `EXA_API_KEY` |
| Parallel | `OPENCODE_ENABLE_PARALLEL=1` | ✅ yes (verified live) | `PARALLEL_API_KEY` |

If both flags are set, **Parallel takes priority** over Exa.

### Why this can't live in `opencode.jsonc`

`OPENCODE_ENABLE_EXA` / `OPENCODE_ENABLE_PARALLEL` are read directly from `process.env` by the OpenCode binary — they are **not** part of the `Config.Info` JSON schema, so adding them as keys inside `opencode.jsonc` has no effect. We also tried dropping a `.env` file next to `opencode.jsonc` in `~/.config/opencode/`, assuming Bun's automatic `.env` loading would pick it up globally — it does not; Bun only auto-loads `.env` from the **process's working directory**, not from the config directory. The only mechanism that actually works is a real environment variable.

### Enable it (recommended: persistent, one time)

**Windows PowerShell (user-level):**
```powershell
[Environment]::SetEnvironmentVariable("OPENCODE_ENABLE_EXA", "1", "User")
```
Open a **new** terminal (or start a new session) for it to take effect — the shell you ran this in does not retroactively inherit the change.

**Linux / macOS:**
```bash
echo 'export OPENCODE_ENABLE_EXA=1' >> ~/.bashrc
source ~/.bashrc
```

**One-off (current command only):**
```bash
OPENCODE_ENABLE_EXA=1 opencode run "..."
```

### Switch to Parallel instead

Unset/remove `OPENCODE_ENABLE_EXA` and set `OPENCODE_ENABLE_PARALLEL=1` the same way (persistent var, or inline per-command).

### Verify

```bash
opencode run "use only the websearch tool to search for one thing and report it back"
```
If the tool is active you'll see a `websearch` tool call in the transcript (`opencode run ... --format json --print-logs` shows `"tool":"websearch"` and `"metadata":{"provider":"exa"}` or `"parallel"`).

---

## 📊 Model specs

| Model | Context | Output | Multimodal | Thinking variants |
|-------|---------|--------|------------|-------------------|
| MiniMax-M3.1-Flash | 1,000,000 | 131,072 | text/image/video | ✅ always-on (thinking cannot be disabled; effort depth configurable via low/medium/high/xhigh/max) |
| MiniMax-M3 | 1,000,000 | 524,288 | text/image/video | ✅ toggle |
| MiniMax-M2.7 | 204,800 | 196,608 | text | ❌ (always on) |
| MiniMax-M2.7-highspeed | 204,800 | 196,608 | text | ❌ |
| MiniMax-M2.1 | 204,800 | 131,072 | text | ❌ |
| MiniMax-M2 | 204,800 | 128,000 | text | ❌ |
| DeepSeek-Flash (minimax-coding-plan) | 1,000,000 | 393,216 | text/image | ✅ toggle (effort low–max, default high) |

> **DeepSeek-Flash** (DeepSeek V4.1 Flash 1214) 는 MiniMax 토큰 플랜에서 쓸 수 있지만, models.dev 의 `minimax-coding-plan` 항목에 없어서 `opencode.jsonc` 의 `provider.minimax-coding-plan.models` 에 직접 선언했다 (2026-12-15). `output` 393,216 은 문서의 Max 384K (384 × 1024) 이고, OpenCode 는 실제 요청에서 이보다 낮출 수 있다.

---

## 🆘 Troubleshooting

### Setup issues

| Symptom | Likely cause | Fix |
|---|---|---|
| `opencode: command not found` | OpenCode not installed or PATH not refreshed | Run `npm install -g opencode-ai`, then **open a new terminal** |
| `login fail: Please carry the API secret key in the 'Authorization' field` | API key env var not set or wrong shell | Re-set with Option A and restart terminal. Verify with `[Environment]::GetEnvironmentVariable("MINIMAX_API_KEY", "User")` |
| `Provider not found: MiniMax` | `opencode.jsonc` not in the right location | Check `$env:USERPROFILE\.config\opencode\opencode.jsonc` exists |
| `404 page not found` | baseURL wrong | Should be `https://api.minimax.io/anthropic/v1` (with `/v1`) |
| `Configuration is invalid at .opencode/agents/...` | Agent frontmatter syntax error | Run `opencode debug config` — error message specifies the wrong field. Our agents use `tools: { "*": false, read: true }` (boolean) and `permission:` (object), not `tools: { read: "allow" }` (string). See `02-opencode-skills/example-agent.md` reference. |

### Runtime issues

| Symptom | Fix |
|---|---|
| Skill not auto-triggering | 1) Trigger phrase가 `description:` 필드와 매칭되는지 확인 (`opencode debug skill`로 description 출력). 2) OpenCode 재시작. 3) `description:`을 더 명확한 trigger keyword로 수정. |
| Subagent 호출이 안 됨 | 1) `opencode.jsonc`의 `permission.task.<name>`이 `"allow"`인지 확인. 2) Frontmatter에 `mode: subagent` 있는지 확인. 3) CLI `--agent <subagent>`는 primary agent만 허용 — TUI에서 `@<name>` 호출. |
| `/orchestrate` 인식 안 됨 | TUI에서만 동작 (CLI `--command` 미지원). 파일이 `.opencode/commands/`에 있고 frontmatter에 `description:`, `agent:`, `model:` 있는지 확인. |
| Skill triggered but actions blocked | Permission policy가 차단. `opencode.jsonc`의 `permission.bash`, `permission.edit` 확인. 우리 기본은 `*: ask` + 명시적 allow. |
| `opencode run`(headless)이 최종 응답 텍스트 없이 조용히 끝남 | `permission.bash: {"*": "ask", ...}` 정책 때문. 허용 목록에 없는 명령(예: `ls`, `dir`)을 에이전트가 실행하려 하면, 비대화형 `opencode run`에는 확인해줄 사람이 없어 자동 거부되고 그 즉시 세션이 종료됨 (로그에 `permission requested: ...; auto-rejecting` 후 `disposing instance`). **작업 자체(파일 생성, MCP 호출 등)는 이미 성공했을 수 있음** — 텍스트 응답이 없다고 실패로 단정하지 말고 로그(`--print-logs`)와 실제 산출물을 직접 확인할 것. 상세 사례: [`docs/2026-09-06-project-to-global-port-and-headless-run.md`](docs/2026-09-06-project-to-global-port-and-headless-run.md) |
| Model says it has no `websearch` tool (only `webfetch`) | Built-in websearch is off by default and gated by an **env var**, not a config key. See [Built-in web search](#-built-in-web-search-exa--parallel) -- set `OPENCODE_ENABLE_EXA=1` (or `OPENCODE_ENABLE_PARALLEL=1`) as a **persistent user env var**, then open a new terminal. No API key required. |
| `duplicate skill name` 경고 (같은 이름이 두 곳에서 발견됨) | `~/.claude/skills` 와 `~/.agents/skills` 가 같은 스킬을 각각 등록해서다. 이 PC 는 두 루트에 같은 24개가 있고, 이름 기반이라 realpath 가 같아도 중복 경고가 난다. `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` 을 **User env** 로 두면 `~/.claude/` 스캔만 꺼지고 `~/.agents/` 의 24개는 그대로 로드된다 (스킬 총계 122 유지). 되돌리려면 값을 지우거나 `0` 으로 둔다. 설정 예: `[Environment]::SetEnvironmentVariable('OPENCODE_DISABLE_CLAUDE_CODE_SKILLS','1','User')` |
| 변경 사항이 반영 안 됨 | OpenCode config는 시작 시 1회 로드. **TUI 종료 후 재시작** 필요. |
| omO 설치 후에도 Sisyphus로 시작되거나, default agent를 `OpenCode-Builder`로 바꿨는데 Sisyphus가 첫 agent로 표시됨 | omO **issue #3900**: `reorderAgentsByPriority()`가 `default_agent`를 무시하고 Sisyphus를 강제 1순위로 배치. **우회 (이미 우리 repo에 적용됨)**: `.omo/omo.jsonc`에 `sisyphus_agent.default_builder_enabled: true` + `replace_plan: false` + `agent_order: ["build", "plan", "sisyphus", "prometheus"]` 동시 적용 (omO PR #3858의 agent_order가 sort shim에 startup 우선순위까지 강제). Sisyphus 완전 OFF는 `sisyphus_agent.disabled: true`. omO upstream PR로 fix 시 자동 해결 예정. |
| `Error: default agent "build" is a subagent` (`opencode run` 즉시 실패) | omO가 native `build`를 `mode: subagent`로 강등하고 `OpenCode-Builder`라는 별도 이름으로 primary 슬롯에 재등록하기 때문. `opencode.jsonc`의 `default_agent`에 `"build"`가 아니라 **`"OpenCode-Builder"`**를 지정할 것 (2026-09-09 E2E 검증으로 확인, 현재 repo는 이미 이 값으로 설정됨). |
| 같은 에러가 `default_agent: "OpenCode-Builder"`로 바꿔도 재발함 | `oh-my-openagent@beta`(v5 prerelease, 5.1.0) / `@next`(4.5.12) 플러그인을 쓰고 있는지 확인. 정식 stable은 `oh-my-openagent@5.1.10` (npm `dist-tags.latest`). 5.1.10에서 fix 미확인 — 3중 조합으로 우회 (`default_agent: "OpenCode-Builder"` + `sisyphus_agent.default_builder_enabled: true` + `agent_order`). |
| `verify_command_unavailable` 경고 (계획 검증 단계) | 원인: 계획의 `verify.commands` 가 이 호스트에 없는 실행 파일을 가리킴 (예: `rg`). 해결: `.\scripts\install-ripgrep.ps1` 실행 후 OpenCode/TUI 를 재시작해 새 PATH 를 서버에 반영하거나, 계획의 verify 명령을 이 호스트에서 실행 가능한 명령으로 교체한다. |

### Model behavior

| Symptom | Fix |
|---|---|
| Thinking always shown even with `--variant none` | Expected for MiniMax — variants only change depth, not on/off. M3 always thinks. |
| Want to disable thinking entirely | Not supported via OpenCode variant system. Use raw API calls with `thinking: {"type": "disabled"}` (curl/Python SDK). |
| `MiniMax-M2.x` thinking 안 꺼짐 | M2.x는 always-on. M3만 toggle 가능. |

### Plugin issues

| Symptom | Fix |
|---|---|
| Plugin 설치 후 config 손상 | `opencode debug config`로 검증. 손상 시 `~/.opencode/opencode.jsonc` 또는 `.opencode/opencode.jsonc` 삭제. |
| `bunx oh-my-openagent install` TUI 멈춤 | `--no-tui` + 모든 subscription flag 명시. `scripts/install-omo.ps1`은 이미 적용. |
| `bunx oh-my-openagent doctor` Models check 실패 | `.omo/omo.jsonc`의 agent model이 실제 `MiniMax` provider에 존재하는지 확인. 우리 config는 모두 `MiniMax/MiniMax-M3.1-Flash`. OpenCode 글로벌 `~/.config/opencode/opencode.jsonc`에서 `MiniMax` provider 등록 확인. |
| omO 설치 후 `anthropic/claude-*` 모델 호출 발생 | `.omo/omo.jsonc`의 `[opencode].agents.*.model` override 누락. 14개 agent 모두 `MiniMax/MiniMax-M3.1-Flash`로 설정되어 있는지 확인. |
| Team Mode 8병렬 호출 시 rate limit / quota 부담 | `team_mode.enabled` 를 false로 토글. 우리 환경은 default ON (사용자 명시 요청). MiniMax quota 영향 측정 후 조정. |
| tmux_visualization 활성화 후 tmux pane 안 열림 | tmux 설치 확인 (`tmux -V`). **Windows**: `winget install arndawg.tmux-windows` (PATH reload 필요, 새 터미널 창). 미설치 시 tmux 설치 또는 `tmux_visualization: false`로 롤백. |
| `hashline_edit: true` 후 edit 실패율 증가 | MiniMax-M3 미검증. 즉시 `hashline_edit: false`로 롤백. 일반 edit은 정상 동작. |
| `comment_checker` 가 의도한 주석도 제거 | `comment_checker.custom_prompt` 로 검사 기준 조정. 또는 `comment_checker: null` 로 비활성화. |
| `~/.omo/omo.jsonc`가 프로젝트 override와 충돌 | 우선순위는 프로젝트 (closest-wins). 글로벌 파일 삭제 또는 프로젝트를 우선하도록 명시적 설정. |
| **`ProviderModelNotFoundError: opencode/gpt-5-nano` when calling metis (or other agents)** | omO installer가 `` 없이 실행되어 user `~/.omo/omo.jsonc`에 `opencode/gpt-5-nano` (omO `ULTIMATE_FALLBACK`)이 기록됨. project layer override는 repo 내부에서만 작동하므로 외부 디렉토리 호출 시 발생. fix: `.\scripts\sync-omo-user.ps1` — project `.omo/omo.jsonc`를 user config에 강제 동기화. Idempotent + 자동 backup. |
| **frankbria loop이 `status.json: completed` 인데 OpenCode 셸이 hang** | (2026-09-22 추가, my-paper 사례) 원인 가설: `.ralph/launch.sh` 의 `nohup ... &` + PowerShell `Start-Process -NoNewWindow` 패턴이 orphaned process group을 만들어 SIGTERM/SIGINT 미수신 상태. 진단: `bash .\scripts\diagnose-frankbria-launch.ps1 -ProjectDir "<project>"` — `run.out` 0 bytes + `run.pid` alive 패턴 확인. 해결: (1) `Stop-Process -Id <run.pid> -Force` (2) SKILL.md 권장 패턴 A (foreground) 또는 권장 패턴 B (PowerShell `Start-Job`) 사용. 상세: `docs/2026-09-22-frankbria-hang-incident.md`. SKILL.md 의 `nohup ... &` 패턴은 DEPRECATED. |
| **bash tool이 대화형 명령에서 무한 대기 (vim, ssh password, REPL 등)** | (2026-09-20 추가) `.opencode/research/hang-issue/SYNTHESIS.md` 참고. 자동 보호: `tmux.enabled=true` (omO `interactive_bash`), `team_mode.tmux_visualization=true`, `OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS=7200000` (2시간, install-omo.ps1이 영구 설정), `.opencode/instructions/bash-hygiene.md` 룰 (매 prompt 주입). 진짜 hang은 tmux pane polling으로 검출. 정상 장시간 작업은 `timeout: 3600000` 명시. |
| **Gradle 빌드가 끝났는데 도구 호출이 멈춘다 (로딩 계속)** | (2026-10-25 추가) 빌드 자체는 정상이지만 Gradle 데몬이 stdout 파이프 핸들을 상속받아 살아남는다. 도구는 EOF 를 못 받아 무한 대기. `Get-CimInstance Win32_Process -Filter "Name='java.exe'"` 로 데몬 확인. 해결: `Start-Process` + `-RedirectStandardOutput`/`-RedirectStandardError` (파일) + `Wait-Process -Timeout` 패턴으로 실행하고, 작업 후 `gradle --stop`. 상세 룰: `.opencode/skills/gradle-build/SKILL.md` |

---

## 📚 Background research

`research/2026-08-27-skill-prompt-research/` 폴더에 2026-08-27에 작성된 219개 파일의 background research 자산이 있음:
- `HANDOVER.md` — 인수인계 개요
- `OPENCODE-CONFIG-PLAN.md` — 8가지 사용자 고민 → 솔루션 매핑 (141KB)
- `SYNTHESIS.md` — 7개 토픽 종합 (87KB)
- `INDEX.md` — 모든 파일 + URL 인덱스
- `02-opencode-skills/example-agent.md` — 올바른 agent frontmatter 형식 (이 repo의 agent 작성 참고)

이 폴더는 참고용이며 운영에는 `.opencode/`가 활성. 새 PC에 복제할 필요 없음 (또는 선택적).


---

## 🎯 Behavior Constraints (오버띵킹 방지 통합, 2026-09-19 추가)

이 저장소는 omO plugin 외에 **LLM 6가지 행동 문제**(과잉 사고 / 어려운 단어 / 장황 응답 / "정리해달라" 과잉 / scope creep / 아부형 응답)를 강제로 제약하는 **5-layer enforcement model** 통합 환경도 포함합니다.

### 이게 뭔가

| 도구 | Pain Point | 강제 수준 |
|---|---|---|
| **Outlines** (Python) | 1 (과잉 사고) / 2 (어려운 단어) / 3 (장황) | A — schema로 토큰 마스크 |
| **Instructor** (Python) | 4 ("정리해달라" 과잉) | B — Pydantic 결정적 검증 |
| **Guardrails** (JS plugin) | 2 (어려운 단어) | B — regex 후처리 거부 |
| **Sycophancy Defense** (JS plugin) | 6 (아부형 응답) | A — 입력 변환 + 회로 차단 |
| **OpenCode permission** | 5 (scope creep) | B — bash 정책 |

### 배포 시 같이 복제되는 파일

다른 PC에서 `git clone`하면 다음이 자동 적용됩니다 (omO installer와 동일 메커니즘):

```
opencode-config/
├── src/constraints/                ← Python 통합 (outlines_layer, instructor_layer, guardrails_layer, sycophancy_defense)
├── tests/                          ← pytest 25 tests
├── pytest.ini
└── .opencode/
    ├── plugins/                    ← 5개 production plugin (outlines-tools, instructor-tools, guardrails-validator, sycophancy-defense, bash-timeout-guard)
    │   └── .test/                  ← smoke + e2e tests
    └── instructions/
        └── sycophancy-prevention.md  ← 자동 주입 룰 문서
```

`opencode.jsonc`의 `plugin` 배열과 `instructions` 배열에 등록되어 OpenCode startup 시 자동 로드.

### Bash timeout guard (2026-11-11 추가)

같은 `plugins/` 디렉토리에 있는 **`bash-timeout-guard.js`** 는 행동 제약이 아니라 **행잉 방지** 장치입니다. `tool.execute.before` 에서 `timeout` 이 없는 bash 호출을 실행 전에 `throw` 로 거부하고, 모델에게 "timeout 을 넣어 재실행 / timeout 으로 끊겼으면 값을 늘려 재시도 / 서버·데몬은 백그라운드 런처로 분리" 를 담은 오류를 tool 결과로 돌려줍니다. AGENTS.md §10 규칙을 플러그인으로 강제한 것입니다.

전역 적용은 `scripts/sync-global-config.ps1` 이 담당합니다. 이 스크립트가 `bash-timeout-guard.js` 를 `~/.config/opencode/plugins/` 로 복사하고, OpenCode 는 `<configDir>/{plugin,plugins}/*.{ts,js}` 를 자동 스캔하므로 **이 PC 의 모든 프로젝트**에서 동일하게 차단됩니다. 전역 로드는 `opencode debug config` 에서 `file:///.../.config/opencode/plugins/bash-timeout-guard.js` 로 확인합니다.

### 필요 의존성 (다른 PC)

```powershell
pip install outlines==1.3.3 instructor==1.17.0 guardrails-ai==0.11.0 pydantic==2.13.5
```

이들은 `scripts/install-omo.ps1`이 자동으로 설치하지 않음. 수동 설치 필요.

### 검증 명령

```powershell
# Python 단위 테스트
python -m pytest tests/ -v
# 예상: 25 passed

# Plugin 로드 확인
node .opencode/plugins/.test/_smoke.js
# 예상: All 5 plugins loaded successfully.

# E2E hook 동작
node .opencode/plugins/.test/_e2e.js
# 예상: E2E Tests: 6 passed, 0 failed

# OpenCode plugin 등록 확인
opencode debug config
# plugin_origins에 oh-my-openagent + 4개 우리 plugin = 5개 모두 표시
```

### 검증 상태

| 검증 | 결과 | 비고 |
|---|---|---|
| pytest | **25/25 PASS** | 한글/영어/jargon/sycophancy 6가지 Pain Point 모두 검증 |
| smoke | **5/5 OK** | 4 plugin + HookChain = 5개 로드 검증 |
| E2E | **6/6 PASS** | transform + circuit breaker + guardrails reject + tool 등록 + integration |
| opencode debug config | **5 plugin_origins** | oh-my-openagent + 우리 4 plugin |

### 원본 출처

이 통합은 `opencode-behavior-constraints` 프로젝트에서 가져옴. 자세한 내용은 원본 프로젝트의 `README.md` §6 (5-Layer Enforcement Model) 참조.

### 알려진 한계

- **Pain Point 1, 3, 4 (Outlines/Instructor)는 LLM이 tool을 호출해야 적용됨** — schema는 LLM이 `outlines_generate`/`instructor_summarize` tool을 선택적으로 사용해야 강제됨. 자동 post-processing (Guardrails, Sycophancy)과 달리 LLM 의존적.
- **PowerShell 5.1 환경에서 한글이 깨질 수 있음** — `opencode.jsonc`는 UTF-8 BOM 없음 (기존 컨벤션 유지).
- **Python subprocess spawnSync 사용** — Windows에서 stdin pipe 이슈 회피 위해 tmpfile 패턴 사용 (이미 코드로 처리됨).

---

## OpenCode 버전 (MiniMax thinking effort fork)

우리 프로젝트는 공식 npm 배포판이 아니라 **private fork** 를 권장한다.

| 항목 | 값 |
|---|---|
| 저장소 | https://github.com/ezreal12/opencode-bun144-thinking-effort |
| 기준 | upstream `anomalyco/opencode` **v1.19.4** (`148842ef7cb1bc34192b3fff57d0f9721ab9c801`) |
| 빌드 런타임 | **Bun 1.4.4** — upstream PR `anomalyco/opencode#58087`, merge `37d973754ba6cc31732f93421c0c18b675841573` (v1.19.4 에 포함) |
| 브랜치 | `main` — v1.19.4 위 minimax vendoring `a572775f7a` (2026-11-28) + 모델 상속 수정과 허브/웹 콘솔 `579bcb0db8` (2026-12-09, 2026-12-15 main 병합) + 허브 파일 감시 `7faef80ba4` (2026-12-17) + `default agent not found` 수정·TUI 스트림 안정화 `c9db0a8c65` (2026-12-18) + `Tool execution aborted` 자동 복구 `ee2db8026f` (2026-12-19) + 구버전 허브 자동 교체·배너 `3a68c865b9` (2026-12-19) |
| 라이선스 | MIT (upstream 승계) |
| 추가 기능 | MiniMax M3.1 thinking 강도 5단 조절 (방향키 · `ctrl+o` 전용 창 · 푸터 표시), 모델 상속 수정, 허브/웹 콘솔, 허브 파일 감시(전역 설정·스킬 변경을 허브 재시작 없이 반영), `Tool execution aborted` 자동 복구, 구버전 허브 자동 교체·구버전 허브 버전 배너 |

### 왜 fork 인가

MiniMax M3.1 은 thinking 을 끌 수 없다. `thinking: {type:"disabled"}` 를 보내면 HTTP 400 이다.
그래서 공식 빌드에서는 M3 용 켜고 끄기 항목(`none` / `thinking`)만 나온다.
fork 는 이 분기를 끊고 M3.1 전용 5단계(`low` `medium` `high` `xhigh` `max`)를 낸다.

강도 5단계 자체는 `opencode.jsonc` 의 `reasoning_options` 설정만으로 공식 1.19.4 에서도 나온다.
fork 가 더 주는 것은 **조작 방식**이다. (방향키 · 전용 창)

### 설치 — `scripts/install-opencode.ps1`

```powershell
# 저장소 clone 후
.\scripts\install-opencode.ps1
```

스크립트가 하는 일:

1. 선행 조건 검증 (git / node / npm 필수, gh / bun 선택)
2. `gh` 로 private 저장소 접근 판정
3. 접근 가능하면 clone → `bun install` → 빌드 (Bun 1.4.4+ 필요) → `~/.opencode/bin/opencode.exe` 배치
4. npm 전역 `opencode-ai` 제거 + PATH 맨 앞 등록 (포크가 `opencode` 명령이 된다)
5. `OPENCODE_DISABLE_AUTOUPDATE=1` · `OPENCODE_DISABLE_CHANNEL_DB=1` 설정
6. `opencode --version` 확인

**접근 불가할 때** — gh 미설치 / 로그인 없음 / 권한 없음 / 클론 실패 / 빌드 실패

포크를 건너뛴다. 그때는 사용자가 직접 설치한 `opencode` 가 있는지 확인한다.
있으면 그 버전으로 계속 진행한다. 없으면 설치를 강제하고 `exit 1` 한다.

```powershell
npm install -g opencode-ai@1.19.4   # 사용자가 직접 설치
.\scripts\install-opencode.ps1      # 그 다음 다시 실행
```

### fork 경로 선행 조건

| 항목 | 필요 이유 | 비고 |
|---|---|---|
| **gh** + private 저장소 권한 | clone | `gh auth login` 후 `gh auth switch --user ezreal12` |
| **bun** | 모노레포 빌드 | `packages/script/src/index.ts` 가 `bun@^1.4.4` 요구. 1.4.4 미만이면 빌드 실패 (`install-opencode.ps1` 이 사전 차단) |
| **디스크 약 2 GB** | `node_modules` | |
| **Visual Studio Build Tools** (선택) | `tree-sitter-powershell` 네이티브 빌드 | 없으면 건너뛴다. WASM 문법이 대체한다 |

### 업데이트를 포기한다

포크를 쓰는 동안 자동 갱신이 없다. 이건 의도다.

- `OPENCODE_CHANNEL=minimax` 로 빌드한다. 이 채널은 npm 에 없다.
  그래서 내부 갱신 조회가 실패하고 `opencode upgrade` 가 "Couldn't check for updates" 로 끝난다.
  (`packages/opencode/src/installation/index.ts` — `NPM_TAG = InstallationChannel`)
- `OPENCODE_DISABLE_AUTOUPDATE=1` 이 자동 갱신 알림도 끈다.
- `OPENCODE_DISABLE_CHANNEL_DB=1` 이 기존 `opencode.db` 를 공유하게 한다.
  이게 없으면 채널이 화이트리스트 밖이라 `opencode-minimax.db` 로 분리된다.
  (`packages/core/src/database/database.ts` — `path()`)

### 검증 (2026-10-21 / 2026-11-28 실측 · 재현 명령 미수록)

| 항목 | 결과 |
|---|---|
| 빌드 (2026-10-21) | `bun run build --single` → smoke test `1.19.3+minimax.1` 통과 |
| 빌드 (2026-11-28) | upstream v1.19.4 + Bun 1.4.4 + minimax 14커밋 cherry-pick(충돌 0) → `bun run build --single` exit 0 (57s). exe `213,084,672 B`, sha256 `8EF88F4D4F32A5A9804E95227103559536B12CE7B2AC071C02D284B45CE1A918`, `--version` = `1.19.4+minimax.1`, FileVersion `1.4.4` (Bun) |
| 기존 환경 유지 | `debug skill` 837줄 · `agent list` 47566줄 · `debug config` 오류 0 — 도입 전 설치본(1.19.0) 과 동일 |
| 세션 기록 | `opencode session list` 93개 — 기존 `opencode.db` 그대로 |
| 강도 변형 | 서버가 `{"low":{"effort":"low"},…,"max":{"effort":"max"}}` 발행 |
| `opencode run` | `OpenCode-Builder · MiniMax-M3.1-Flash` 로 정상 응답 |

### 주의

- `opencode upgrade` 를 실행하지 마라. 공식 빌드로 포크를 잃는다.
- 새 터미널을 열어야 PATH 와 환경변수가 반영된다.
- 다른 PC 에서 fork 를 쓰려면 `gh` 로 private 저장소 접근 권한이 있어야 한다.
  없으면 위의 fallback 경로로 공식 빌드를 쓴다.

- **fork main 은 `7faef80ba4`** — 2026-12-17 에 허브 파일 감시(`server/hub-watch.ts` + `POST /global/reload`)를 추가했다. 허브 모드에서 전역 `opencode.jsonc`·`AGENTS.md`·스킬/agent/command/instruction 파일 변경을 감지해 캐시를 비우므로 허브를 재시작하지 않아도 반영된다. `install-opencode.ps1`·`.sh` 는 `main` 을 fetch/reset 후 재빌드하므로 재설치해도 유지된다. 이전 커밋 `579bcb0db8` 은 모델 상속 수정 + 허브/웹 콘솔(`1.19.4+minimax.2`).
- **fork main 은 `c9db0a8c65`** (2026-12-18) — `default agent "OpenCode-Builder" not found` 근본 수정. 재로딩 도중 처리된 요청이 omO 직원이 빠진 명단을 만들어 캐시에 남기던 문제를, 명단이 플러그인이 수정한 config 객체(`plugin.config()`)로 만들어지게 해 없앰다. 허브 파일 감시는 연속 변경을 한 번으로 묶고(조용 2 s, 최대 10 s, 간격 10 s) `~/.claude/skills/synced`·`.staging` 을 무시한다. `OPENCODE_HUB_WATCH=0` 이면 감시를 끈다. 검증 증거: [`docs/evidence/2026-12-18-default-agent-not-found/`](docs/evidence/2026-12-18-default-agent-not-found/README.md).
- **fork main 은 `ee2db8026f`** (2026-12-19) — `Tool execution aborted` 자동 복구. reload·설정 갱신·인스턴스 dispose로 진행 중 tool이 중단되면 사유와 상세 내용을 모델에 전달하고 세션을 이어서 실행한다(최대 3회). 명시적 user abort·task 자식 취소·provider 오류는 자동 재개하지 않는다. 버전은 `1.19.4+minimax.3` 이다.
- **fork main 은 `3a68c865b9`** (2026-12-19) — 구버전 허브 자동 교체 + 구버전 허브 배너. TUI 시작 시 구버전 허브를 감지해 활성 세션이 없으면 자동 교체하고, 활성 세션이 있으면 구버전 허브를 유지한 채 `server.hub.outdated` 이벤트로 모든 TUI 세션에 현재/새 허브 버전 배너를 표시한다. 버전은 `1.19.4+minimax.4` 이다. 검증: typecheck 30/30, 관련 unit/UI 테스트, 격리 실서버 E2E(SSE 2클라이언트 이벤트 수신·idle restart exit 0·새 허브 health `.5`). 상세: `docs/PROJECT.md` §18 (fork).
- **미확정** — Bun 1.4.4 가 `opencode run` 세그폴트를 고친다는 증명은 없다 (미수정 빌드 43회 크래시 0 관측일 뿐). 라이브 바이너리도 미교체. 상세·롤백: [`docs/2026-11-28-opencode-bun144-upgrade.md`](docs/2026-11-28-opencode-bun144-upgrade.md).
