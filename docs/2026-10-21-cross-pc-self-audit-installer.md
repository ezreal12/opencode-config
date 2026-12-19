# Cross-PC Self-Audit Installer — 상세 레퍼런스

AGENTS.md §17 의 5-layer self-audit installer 절차를 원문 그대로 보관한 상세 문서다. 다른 PC에서 이 repo 의 opencode-config 환경 + 5-layer self-audit 통합을 한 줄로 재현할 때 쓴다.

---

## 17. Cross-PC Self-Audit Installer (2026-10-07 추가)

**목적**: 다른 PC의 다른 사용자도 본 repo 의 opencode-config 환경 + 5-layer self-audit 통합을 한 줄로 재현 가능.

### Prerequisites (다른 PC에서)

```powershell
# 1. Node.js 18+, npm 9+, git, OpenCode CLI 1.18+, Python 3.12+
node --version    # 18+
npm --version     # 9+
git --version
opencode --version  # 1.18.x
python --version    # 3.12+
```

### 한 줄 설치 (5-layer self-audit)

```powershell
# 1. 이 repo clone
git clone https://github.com/<user>/opencode-config.git
cd opencode-config

# 2. omO + mnm prerequisite (필수)
.\scripts\install-omo.ps1
.\scripts\install-mnm.ps1

# 3. 5-layer self-audit installer (master orchestrator)
.\scripts\install-self-audit-complete.ps1
# -> 자동으로 다음을 실행:
#    - 6 omO rules 생성 (L4)
#    - 3 SKILL.md 생성 (L3)
#    - 2 OpenCode plugin 생성 (L2)
#    - veritaserum clone + npm install (L5)
#    - SelfCheckGPT pip install (L5)
#    - opencode.jsonc plugin[] 등록 가이드 출력

# 4. Restart OpenCode TUI (config 1회 load)
exit
opencode
```

### Step-by-Step Installer (granular control)

```powershell
# 개별 step 실행
.\scripts\install-omo.ps1                    # omO 5.1.10
.\scripts\install-mnm.ps1                    # mnm source + settings.json merge
.\scripts\create-self-audit-rules.ps1        # 6 omO rules
.\scripts\create-self-audit-skills.ps1       # 3 SKILL.md
.\scripts\create-self-audit-plugins.ps1      # 2 OpenCode plugins
.\scripts\install-all-self-audit-tools.ps1   # 검증 + 외부 repos
```

### Flags

| Script | Flag | Purpose |
|---|---|---|
| `install-self-audit-complete.ps1` | `-DryRun` | Show commands without executing |
| `install-self-audit-complete.ps1` | `-Force` | Overwrite existing rules/skills/plugins |
| `install-self-audit-complete.ps1` | `-SkipExternal` | Don't install veritaserum/SelfCheckGPT |
| `install-self-audit-complete.ps1` | `-SkipOpencode` | Don't modify opencode.jsonc |
| `create-self-audit-rules.ps1` | `-Force` | Overwrite existing rules |
| `create-self-audit-skills.ps1` | `-Force` | Overwrite existing skills |

### What gets installed

| Layer | Component | Location |
|---|---|---|
| L1 | CC bridge (rtk + mnm + weave) | `~/.claude/settings.json` (via install-mnm.ps1) |
| L2 | veritaserum-stop.ts | `~/.config/opencode/plugins/veritaserum-stop.ts` |
| L2 | selfcheckgpt.ts | `~/.config/opencode/plugins/selfcheckgpt.ts` |
| L3 | cove-verify SKILL | `~/.claude/skills/cove-verify/SKILL.md` |
| L3 | icalm-abstain SKILL | `~/.claude/skills/icalm-abstain/SKILL.md` |
| L3 | harsh-critic SKILL | `~/.claude/skills/harsh-critic/SKILL.md` |
| L4 | 6 omO rules | `~/.omo/rules/{cove,icalm-abstain,harsh-critic,veritaserum,selfcheck,mnm}-mandatory.md` |
| L5 | veritaserum clone | `~/.veritaserum/` |
| L5 | SelfCheckGPT pip | site-packages |

### Manual plugin registration (opencode.jsonc)

`install-self-audit-complete.ps1` does NOT auto-modify opencode.jsonc (safety). Manual edit:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugin": [
    "oh-my-openagent",
    "~/.config/opencode/plugins/veritaserum-stop.ts",
    "~/.config/opencode/plugins/selfcheckgpt.ts"
  ]
}
```

### AbstentionBench (manual only)

```powershell
# AbstentionBench 는 auto-install 안 됨 (intentional, 2026-10-07)
git clone https://github.com/facebookresearch/AbstentionBench $env:USERPROFILE\.abstention-bench
pip install -e $env:USERPROFILE\.abstention-bench
python -m spacy download en_core_web_sm
```

### Required env var

```powershell
# Windows PowerShell 5.1
[Environment]::SetEnvironmentVariable("MINIMAX_API_KEY", "sk-cp-...", "User")

# Linux / macOS
export MINIMAX_API_KEY="sk-cp-..."
```

### Known Issues (2026-10-07)

- **AGENTS.md rule 51**, **line 680**, **line 689**: stale "9 rules" mentions (AbstentionBench rule removed 2026-10-07). Updated to 8 rules.
- **installer**: PowerShell 5.1 Set-Content may strip newlines (workaround: use `write` tool + manual BOM addition).
- **veritaserum Jev**: TYPESAFE_API_KEY not issued. fail-open with `Jev did not run` verdict.
- **SelfCheckGPT**: n=1 degraded mode. N=20 full mode requires stochastic sampling endpoint.

### Verification commands

```powershell
# After install + OpenCode restart
opencode run --print-logs --log-level INFO --format json `
    --model MiniMax/MiniMax-M3.1-Flash `
    'use the harsh-critic skill: 5-phase review'

# Expect: 5-phase protocol + 4-verdict schema in output

# veritaserum log
Get-Content "$env:USERPROFILE\.local\share\opencode\state\veritaserum-stop.log" -Tail 3

# SelfCheckGPT state
Get-Content "$env:USERPROFILE\.selfcheckgpt-state\last-report.json"

# mnm trace count in TUI log
(Select-String -Path "$env:USERPROFILE\.local\share\opencode\log\opencode.log" -Pattern "claudeCodeHooks" -AllMatches).Count
```

---
