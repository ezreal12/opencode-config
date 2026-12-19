# 07. Cross-PC Self-Audit Installer

> AGENTS.md §17 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 17. Cross-PC Self-Audit Installer (2026-10-07 추가)

- **목적**: 다른 PC의 다른 사용자도 본 repo 의 opencode-config 환경 + 5-layer self-audit 통합을 한 줄로 재현 가능.
- **Prerequisites**: Node.js 18+, npm 9+, git, OpenCode CLI 1.18+, Python 3.12+
- **한 줄 설치**: `git clone https://github.com/<user>/opencode-config.git` → `.\scripts\install-omo.ps1` → `.\scripts\install-mnm.ps1` → `.\scripts\install-self-audit-complete.ps1` → OpenCode TUI 재시작
- **개별 step**: `.\scripts\install-omo.ps1` (omO 5.1.10) · `.\scripts\install-mnm.ps1` (mnm source + settings.json merge) · `.\scripts\create-self-audit-rules.ps1` (6 omO rules) · `.\scripts\create-self-audit-skills.ps1` (3 SKILL.md) · `.\scripts\create-self-audit-plugins.ps1` (2 OpenCode plugins) · `.\scripts\install-all-self-audit-tools.ps1` (검증 + 외부 repos)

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
| L4 | 6 omO rules | `~/.omo/rules/{evidence-gate,verification-gate,execute-or-stop,veritaserum,selfcheck,mnm}.md` (2026-11-07 병합. 구 이름은 `{cove,icalm-abstain,harsh-critic,veritaserum,selfcheck,mnm}-mandatory.md`) |
| L5 | veritaserum clone | `~/.veritaserum/` |
| L5 | SelfCheckGPT pip | site-packages |

- **Manual plugin registration (opencode.jsonc)**: `install-self-audit-complete.ps1` 는 auto-modify 안 함 (safety). 수동 edit — `~/.config/opencode/opencode.jsonc` 의 `plugin` 배열에 `["oh-my-openagent", "~/.config/opencode/plugins/veritaserum-stop.ts", "~/.config/opencode/plugins/selfcheckgpt.ts"]` 추가
- **AbstentionBench (manual only)**: auto-install 안 됨 (intentional, 2026-10-07) — `git clone https://github.com/facebookresearch/AbstentionBench $env:USERPROFILE\.abstention-bench` → `pip install -e $env:USERPROFILE\.abstention-bench` → `python -m spacy download en_core_web_sm`
- **Required env var**: Windows PowerShell 5.1 — `[Environment]::SetEnvironmentVariable("MINIMAX_API_KEY", "sk-cp-...", "User")` / Linux·macOS — `export MINIMAX_API_KEY="sk-cp-..."`
- **Known Issues (2026-10-07)**: ① **AGENTS.md rule 51**, **line 680**, **line 689**: stale "9 rules" mentions (AbstentionBench rule removed 2026-10-07). Updated to 8 rules. (해당 line 번호는 2026-10-07 당시 AGENTS.md 기준 — 2026-10-21 압축 후에는 무효) ② **installer**: PowerShell 5.1 Set-Content may strip newlines (workaround: use `write` tool + manual BOM addition). ③ **veritaserum Jev**: TYPESAFE_API_KEY not issued. fail-open with `Jev did not run` verdict. ④ **SelfCheckGPT**: n=1 degraded mode. N=20 full mode requires stochastic sampling endpoint.
- **Verification commands**: `opencode run --print-logs --log-level INFO --format json 'use the harsh-critic skill: 5-phase review'` / `Get-Content "$env:USERPROFILE\.local\share\opencode\state\veritaserum-stop.log" -Tail 3` / `Get-Content "$env:USERPROFILE\.selfcheckgpt-state\last-report.json"` / `(Select-String -Path "$env:USERPROFILE\.local\share\opencode\log\opencode.log" -Pattern "claudeCodeHooks" -AllMatches).Count`

> 추가 이력: `docs/2026-10-21-cross-pc-self-audit-installer.md`

> 2026-11-07 규칙 통합 메모: 위 L4 의 6개 규칙 중 구 `cove-mandatory` / `harsh-critic-mandatory` / `icalm-abstain-mandatory` 는 `evidence-gate.md` · `verification-gate.md` · `execute-or-stop.md` 로 흡수됐다. installer 를 다시 실행하면 새 이름으로 생성된다.
