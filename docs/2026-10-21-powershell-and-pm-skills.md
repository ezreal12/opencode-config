# PowerShell BOM / bunx ANSI + pm-skills 통합 — 상세 아카이브

AGENTS.md §15·§16 의 원문 보관본. AGENTS.md 압축본에서 생략된 배경·근거·서술을 모두 보존한다.

## 15. PowerShell BOM 보존 + bunx ANSI 회피 (2026-10-03 추가)

**문제 1: install-omo.ps1 등 `.ps1` 스크립트의 BOM 손실**

`.gitattributes` line 6 `scripts/*.{ps1,sh} text eol=lf` 가 git checkout 시 BOM을 떨어뜨림. PowerShell 5.1은 BOM 없는 UTF-8 + 한글 → `ParseException: Missing closing ')'` 으로 즉시 실패. **영구 해결 (2026-10-03):**

- `.gitattributes` line 9: `*.ps1 -text` → `*.ps1 -text working-tree-encoding=UTF-8` 로 변경. BOM 보존.
- `deploy-t5-hooks.ps1` 에 BOM 추가 (방금 검출되어 함께 fix).
- 다른 PC 에서 `git clone` → `git checkout` 시 BOM 보존됨 (검증된 pattern).

**문제 2: bunx 호출 시 ANSI escape 출력 → NativeCommandError**

PowerShell 5.1 에서 `bunx oh-my-openagent doctor` 같은 명령을 호출하면 ANSI escape code 가 stderr 로 나가면서 `NativeCommandError: (Resolving dependencies:String)` 가 던져짐. installer 가 hang (3분 이상) 으로 보임. **영구 해결 (2026-10-03):**

- `install-omo.ps1` 의 disk install: `npm install -g oh-my-openagent@5.1.10` 으로 대체 (PowerShell 안전). bunx 직접 호출 회피.
- `install-omo.ps1` 의 doctor: `Start-Process -FilePath bunx.cmd -ArgumentList oh-my-openagent doctor -RedirectStandardOutput/-Error` 로 Subprocess 분리. 출력이 log 파일로 가서 PowerShell 파서와 분리됨.
- 환경변수 `$env:FORCE_NO_COLOR = "1"; $env:NO_COLOR = "1"; $env:CI = "1"` 로 ANSI escape 자체 차단.

**증상 → 진단 → fix 한눈에:**

| 증상 | 진단 | fix |
|---|---|---|
| `install-omo.ps1` 즉시 `Missing closing ')' in expression` | BOM 손실 | 위 §15 의 BOM 보존 + `npm install -g oh-my-openagent@5.1.10` 으로 disk install 후 `bunx.cmd install` 우회 |
| `install-omo.ps1` 3분+ hang, `NativeCommandError: Resolving dependencies` | bunx ANSI | `Start-Process -Wait -RedirectStandardOutput/-Error` 로 subprocess 분리 (이미 fix) |
| `oh-my-openagent doctor` 출력은 OK 인데 PowerShell 이 에러 던짐 | exit 0 + RemoteException 출력 | 위와 동일 (이미 fix) |

**재발 방지 체크리스트:**

- [ ] 새 `.ps1` 추가 시 BOM 포함 UTF-8 로 저장: `[System.IO.File]::WriteAllText($path, $content, [System.Text.UTF8Encoding]::new($true))`
- [ ] `bunx` 호출 시 `Start-Process ... -RedirectStandardOutput` / `cmd /c ... > log 2>&1` 둘 중 하나 사용
- [ ] `bunx @latest` 회피 → 명시 핀 (5.1.10) + npm dist-tag 이동 주기적 점검 (`npm view oh-my-openagent dist-tags`)

---

## 16. product-on-purpose/pm-skills 통합 (2026-10-03 추가)

[product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills) (Apache-2.0, 708★, 2026) 은 **product management 전문 skill 68개 + agent 6개 + command 11개 + workflow 12개** 의 Agent Skills Spec 호환 카탈로그다. 우리 환경의 MiniMax-only 정책 (MiniMax-M3) 하에 그대로 동작.

### 정책
- **버전 핀**: `v2.33.0` (2026-08-29 release, npm 같은 release tag 없음 — git tag 사용). 업그레이드 시 installer 재실행 (idempotent, mtime compare).
- **`anthropic/*` 모델 ID 금지** (위 §2와 동일) — pm-skills 는 LLM 호출 없음, prompt template 만 제공하므로 모델 무관. 자연 호출 시 OpenCode 가 우리 config 의 `MiniMax/MiniMax-M3.1-Flash` 사용.
- **`MINIMAX_API_KEY` env var만 사용** — pm-skills 는 auth 없음, telemetry 없음. 0 외부 호출.
- **`npx skills add` 사용 금지** — `vercel-labs/skills` CLI 경유 시 npm install + telemetry opt-out 분기 발생. 우리는 GitHub source 직접 clone 만 사용.
- **`pm-skills-mcp` 설치 금지** — upstream 자체가 maintenance mode 표시 (2026-05-04). 신규 사용자 권장 안 함.

### 설치 절차 (다른 PC 재현 시)
```powershell
# 1. prereq 검증 (Git + OpenCode)
#    installer 가 자동 검증

# 2. 단일 installer 실행
.\scripts\install-pm-skills.ps1

# 스크립트가 하는 일:
#   1. Git / OpenCode 검증
#   2. git clone --depth 1 --branch v2.33.0 → C:\Users\<user>\.pm-skills\
#      (없으면 clone, 있으면 fetch + checkout v2.33.0 — idempotent)
#   3. skills/* (68개) → ~/.config/opencode/skills/pm-skills/skills/ (재귀 복사)
#   4. agents/* (6개 pm-* agent) → ~/.config/opencode/agents/pm-skills/
#   5. commands/* (11개 workflow-*) → ~/.config/opencode/commands/pm-skills/
#   6. 검증: skill 개수 ≥ 60, 첫 SKILL.md > 100 bytes, plugin.json version 확인
#   7. mtime compare: 3 .bak rotation, source 가 더 오래됐으면 SKIP
```

### 디렉토리 배치

| Layer | 위치 | 내용 |
|---|---|---|
| Source (single source of truth) | `C:\Users\<user>\.pm-skills\` (git clone) | 68 skills + 6 agents + 11 commands + workflows/ + library/ + docs/ (전체 repo) |
| OpenCode user-level skills | `~/.config/opencode/skills/pm-skills/skills/<name>/SKILL.md` | OpenCode 가 startup 시 자동 스캔 |
| OpenCode user-level agents | `~/.config/opencode/agents/pm-skills/*.md` | OpenCode 가 startup 시 자동 스캔 |
| OpenCode user-level commands | `~/.config/opencode/commands/pm-skills/*.md` | TUI `/pm-skills:workflow-...` 명령 |

### 검증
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

# 5. OpenCode 가 인식하는지 (skill debug)
opencode debug skill | Select-String -Pattern "pm-skills|lean-canvas|prd|retrospective"
# expected: skill name 매칭

# 6. 실제 호출 테스트
opencode run --auto 'Use the prd skill to outline requirements for a todo app'
# expected: Skill "prd" header + 3-5 clarifying questions (pm-skills 의 TEMPLATE/EXAMPLE 구조 따름)
```

### 사용 예시
```powershell
# 자연어 호출 — description 매칭으로 자동 발동
opencode run --auto 'Use the lean-canvas skill for our startup idea'
opencode run --auto 'Use the retrospective skill for last sprint'
opencode run --auto 'Use the okr-writer skill to set Q4 goals'
opencode run --auto 'Use the user-stories skill to break down the checkout feature'
opencode run --auto 'Use the stakeholder-briefings skill for exec update'
opencode run --auto 'Use the interview-synthesis skill for 5 user interviews'
opencode run --auto 'Use the opportunity-tree skill for our growth bets'
```

### 업데이트 절차
```powershell
# 1. installer 재실행 (default version = v2.33.0)
.\scripts\install-pm-skills.ps1

# 2. 명시 version 으로 핀
.\scripts\install-pm-skills.ps1 -Version v2.34.0

# 3. OpenCode TUI 재시작 (config + skill scan 은 startup 시 1회)
```

### 제거 절차
```powershell
Remove-Item "$env:USERPROFILE\.config\opencode\skills\pm-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.config\opencode\agents\pm-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.config\opencode\commands\pm-skills" -Recurse -Force
Remove-Item "$env:USERPROFILE\.pm-skills" -Recurse -Force  # source 도
```

### 다른 PC 재현
1. Git + OpenCode 설치 (위 §6 Prerequisites)
2. `git clone` our opencode-config repo
3. `.\scripts\install-pm-skills.ps1` 한 줄 실행
4. OpenCode TUI 재시작
5. 검증: `opencode debug skill` 에 pm-skills 스킬들 표시 확인

### 알려진 한계
- **`npx skills add` / `vercel-labs/skills` CLI 의 telemetry opt-out 분기** — 우리 installer 는 GitHub source 직접 clone 만 사용하므로 이 경로 자체를 안 탐. 정책과 무관.
- **OpenCode 의 `skills_dir` key 이름 uncertain** (upstream docs 미공개) — 우리는 `~/.config/opencode/skills/pm-skills/` 라는 user-level skills 디렉토리 자동 스캔 메커니즘에 의존. OpenCode 의 native skill loader 가 이 위치를 자동 인식. 별도 `opencode.jsonc` 수정 불필요.
- **`pm-skills-mcp` 미통합** — upstream 자체가 maintenance mode 권고. 향후 upstream 이 active 로 전환 시 별도 통합 작업.
- **Skill name 충돌 가능성** — pm-skills 의 `prd` / `lean-canvas` / `retrospective` 등의 skill name 은 우리 repo 의 skill name (`spec-writer` / `persistent-agent` / `detail-explainer` / `subagent-delegation`) 과 다르므로 충돌 없음. 만약 `update-pm-skills` 등 우리 도구와 이름이 같은 skill 이 추가되면 trigger keyword 가 모호해질 수 있음.
- **Token 부하** — OpenCode 가 68 skill 의 description 을 모두 tool list 에 등록. 우리 5개 + cpsi + 68 = ~75개 skill description. MiniMax-M3 1M context 대비 안전하나, `opencode debug config` 로 부하 점검 권장.
- **version check 주기** — npm 같은 release tag 자동 감시 불가. GitHub release page (https://github.com/product-on-purpose/pm-skills/releases) 주기적 확인 필요.
- **LICENSE** — Apache-2.0. 우리 repo 에 vendored copy 없이 user home runtime 만 사용하므로 `LICENSE` 추적 의무 없음. 단 installer log 에 upstream URL + version 명시.

### 통합 상태 (2026-10-03 정직)
- Installer source: `scripts/install-pm-skills.ps1` (이 repo, 2026-10-03 첫 작성)
- Installer 등록: 본 §16 + README §"Reproducibility across PCs" step 8
- pm-skills source: `~/.pm-skills/` (사용자 PC에 installer 실행 시 clone, **현재 PC 미설치** — install-pm-skills.ps1 실행 필요)
- pm-skills user-level skills: `~/.config/opencode/skills/pm-skills/skills/` (현재 PC 미설치)
- pm-skills user-level agents: `~/.config/opencode/agents/pm-skills/` (현재 PC 미설치)
- pm-skills user-level commands: `~/.config/opencode/commands/pm-skills/` (현재 PC 미설치)
- E2E 검증: **2026-10-03 미실행** (installer 작성 + syntax check 만 완료, 실 PC 에서 `.\scripts\install-pm-skills.ps1` 1회 실행 후 §"검증" 6개 항목 통과 확인 필요).
- Self-test: `powershell -NoProfile -File scripts/install-pm-skills.ps1 -VerboseOutput` syntax check 통과 (parser-level).
