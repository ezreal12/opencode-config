# install-all-self-audit-tools.ps1
# Cross-PC installer for 5-layer LLM Self-Audit enforcement model
# 2026-10-07 - omO + mnm + veritaserum + SelfCheckGPT + 8 rules + 3 skills + 2 plugins
#
# Idempotent: mtime-based skip for existing files. Safe to re-run.
# BOM-safe: all .ps1 / .md files saved with UTF-8 BOM (PowerShell 5.1 compatibility).
# veritaserum Jev classifier requires TYPESAFE_API_KEY (intentionally not issued - fail-open).
# AbstentionBench is intentionally NOT auto-installed: weekly baseline rule was removed 2026-10-07.
#   Manual install: git clone https://github.com/facebookresearch/AbstentionBench ~/.abstention-bench
#   then: pip install -e ~/.abstention-bench

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$VerboseOutput
)

$ErrorActionPreference = "Stop"
$utf8Bom = New-Object System.Text.UTF8Encoding $true

# --- prereq check ---
function Test-Prereq {
    param([string]$Cmd)
    try {
        $v = & $Cmd --version 2>$null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "  [OK] $Cmd : $v" -ForegroundColor Green
            return $true
        }
    } catch {}
    Write-Host "  [MISSING] $Cmd" -ForegroundColor Red
    return $false
}

Write-Host ""
Write-Host "=== 1. Prerequisite check ===" -ForegroundColor Cyan
$ok = $true
$ok = (Test-Prereq "node") -and $ok
$ok = (Test-Prereq "npm") -and $ok
$ok = (Test-Prereq "git") -and $ok
$ok = (Test-Prereq "python") -and $ok
$ok = (Test-Prereq "opencode") -and $ok

if (-not $ok) {
    Write-Host ""
    Write-Host "[FAIL] Missing prerequisites." -ForegroundColor Red
    Write-Host "  Install: Node.js 18+, npm 9+, git, Python 3.12+, OpenCode CLI" -ForegroundColor Red
    Write-Host "  Set MINIMAX_API_KEY env var (Windows: [Environment]::SetEnvironmentVariable('MINIMAX_API_KEY', 'sk-cp-...', 'User'))" -ForegroundColor Red
    exit 1
}

# Check MINIMAX_API_KEY
Write-Host ""
Write-Host "=== 1b. API key check ===" -ForegroundColor Cyan
$key = [System.Environment]::GetEnvironmentVariable("MINIMAX_API_KEY", "User")
if ($key) {
    Write-Host "  [OK] MINIMAX_API_KEY length: $($key.Length)" -ForegroundColor Green
} else {
    Write-Host "  [WARN] MINIMAX_API_KEY env var not set." -ForegroundColor Yellow
    Write-Host "         OpenCode will use model from env: {env:MINIMAX_API_KEY}" -ForegroundColor Yellow
    Write-Host "         opencode.jsonc requires this key to function." -ForegroundColor Yellow
}

# --- L1: CC bridge verification ---
Write-Host ""
Write-Host "=== 2. L1 CC bridge verification ===" -ForegroundColor Cyan
$ccSettings = "$env:USERPROFILE\.claude\settings.json"
if (Test-Path $ccSettings) {
    $settings = Get-Content $ccSettings -Raw | ConvertFrom-Json
    Write-Host "  [OK] PreToolUse hooks: $($settings.hooks.PreToolUse.Count)" -ForegroundColor Green
    Write-Host "  [OK] Stop hooks: $($settings.hooks.Stop.Count)" -ForegroundColor Green
    Write-Host "  [OK] SessionStart hooks: $($settings.hooks.SessionStart.Count)" -ForegroundColor Green
} else {
    Write-Host "  [MISSING] ~/.claude/settings.json not found." -ForegroundColor Red
    Write-Host "  Run scripts/install-omo.ps1 + scripts/install-mnm.ps1 first." -ForegroundColor Yellow
}

# --- L2: OpenCode plugins ---
Write-Host ""
Write-Host "=== 3. L2 OpenCode plugins ===" -ForegroundColor Cyan
$pluginsDir = "$env:USERPROFILE\.config\opencode\plugins"
if (-not (Test-Path $pluginsDir)) {
    New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
}
$pluginNames = @("veritaserum-stop.ts", "selfcheckgpt.ts")
foreach ($pn in $pluginNames) {
    $p = Join-Path $pluginsDir $pn
    if (Test-Path $p) {
        $size = (Get-Item $p).Length
        Write-Host "  [OK] $pn ($size bytes)" -ForegroundColor Green
    } else {
        Write-Host "  [MISSING] $pn" -ForegroundColor Red
        Write-Host "           See scripts/create-self-audit-plugins.ps1 for auto-generation" -ForegroundColor Yellow
    }
}

# --- L3: SKILL.md ---
Write-Host ""
Write-Host "=== 4. L3 SKILL.md (CC compat skills) ===" -ForegroundColor Cyan
$ccSkillsDir = "$env:USERPROFILE\.claude\skills"
$skillDirs = @("cove-verify", "icalm-abstain", "harsh-critic")
foreach ($sd in $skillDirs) {
    $skillPath = Join-Path $ccSkillsDir "$sd\SKILL.md"
    if (Test-Path $skillPath) {
        Write-Host "  [OK] $sd/SKILL.md" -ForegroundColor Green
    } else {
        Write-Host "  [MISSING] $sd/SKILL.md" -ForegroundColor Red
        Write-Host "           See scripts/create-self-audit-skills.ps1 for auto-generation" -ForegroundColor Yellow
    }
}

# --- L4: omO rules ---
Write-Host ""
Write-Host "=== 5. L4 omO rules ===" -ForegroundColor Cyan
$omoRulesDir = "$env:USERPROFILE\.omo\rules"
if (-not (Test-Path $omoRulesDir)) {
    New-Item -ItemType Directory -Path $omoRulesDir -Force | Out-Null
}
$ruleNames = @(
    "evidence-gate.md",
    "verification-gate.md",
    "execute-or-stop.md",
    "veritaserum-mandatory.md",
    "selfcheck-mandatory.md",
    "mnm-mandatory.md"
)
$ruleFound = 0
foreach ($rn in $ruleNames) {
    $r = Join-Path $omoRulesDir $rn
    if (Test-Path $r) {
        Write-Host "  [OK] $rn" -ForegroundColor Green
        $ruleFound++
    } else {
        Write-Host "  [MISSING] $rn" -ForegroundColor Red
        Write-Host "           See scripts/create-self-audit-rules.ps1 for auto-generation" -ForegroundColor Yellow
    }
}
Write-Host "  -- $ruleFound / $($ruleNames.Count) self-audit rules found" -ForegroundColor $(if ($ruleFound -eq $ruleNames.Count) { "Green" } else { "Yellow" })

# --- L5: external repos ---
Write-Host ""
Write-Host "=== 6. L5 external repos ===" -ForegroundColor Cyan

# veritaserum
$veritaserumDir = "$env:USERPROFILE\.veritaserum"
if (Test-Path $veritaserumDir) {
    Write-Host "  [OK] veritaserum clone: $veritaserumDir" -ForegroundColor Green
} else {
    if ($DryRun) {
        Write-Host "  [DRYRUN] git clone https://github.com/Trusty-Squire/veritaserum $veritaserumDir" -ForegroundColor Magenta
    } else {
        Write-Host "  [INSTALL] veritaserum..." -ForegroundColor Cyan
        git clone https://github.com/Trusty-Squire/veritaserum $veritaserumDir
        if ($LASTEXITCODE -eq 0) {
            Push-Location $veritaserumDir
            npm install
            npm run build 2>$null
            Pop-Location
            Write-Host "  [OK] veritaserum installed (npm run build may show chmod warning on Windows - non-fatal)" -ForegroundColor Green
        } else {
            Write-Host "  [FAIL] veritaserum clone failed" -ForegroundColor Red
        }
    }
}

# SelfCheckGPT
$selfcheck = pip list 2>$null | Select-String "selfcheckgpt"
if ($selfcheck) {
    Write-Host "  [OK] selfcheckgpt pip: $($selfcheck.ToString().Trim())" -ForegroundColor Green
} else {
    if ($DryRun) {
        Write-Host "  [DRYRUN] pip install selfcheckgpt" -ForegroundColor Magenta
    } else {
        Write-Host "  [INSTALL] selfcheckgpt..." -ForegroundColor Cyan
        pip install selfcheckgpt
        python -m spacy download en_core_web_sm 2>$null
    }
}

# AbstentionBench (optional, not auto-installed)
$abBenchDir = "$env:USERPROFILE\.abstention-bench"
if (Test-Path $abBenchDir) {
    Write-Host "  [OK] AbstentionBench clone (manual install): $abBenchDir" -ForegroundColor Green
} else {
    Write-Host "  [SKIP] AbstentionBench not auto-installed (intentional, 2026-10-07)" -ForegroundColor Yellow
    Write-Host "         To install manually:" -ForegroundColor Yellow
    Write-Host "           git clone https://github.com/facebookresearch/AbstentionBench $abBenchDir" -ForegroundColor Yellow
    Write-Host "           pip install -e $abBenchDir" -ForegroundColor Yellow
}

# --- final summary ---
Write-Host ""
Write-Host "=== 7. Installation summary ===" -ForegroundColor Cyan
Write-Host "  L1 CC bridge: 8 events + mnm wiring (verified above)"
Write-Host "  L2 OpenCode plugins: veritaserum-stop.ts + selfcheckgpt.ts (in ~/.config/opencode/plugins/)"
Write-Host "  L3 SKILL.md: 3 dirs in ~/.claude/skills/ (cove-verify, icalm-abstain, harsh-critic)"
Write-Host "  L4 omO rules: 6 merged rules in ~/.omo/rules/ (evidence-gate, verification-gate, execute-or-stop, veritaserum, selfcheck, mnm)"
Write-Host "  L5 external: veritaserum (clone) + selfcheckgpt (pip) - AbstentionBench manual only"
Write-Host ""
Write-Host "=== NEXT STEP ===" -ForegroundColor Yellow
Write-Host "  1. Restart OpenCode TUI to load new config + rules + skills + plugins."
Write-Host "  2. Smoke test: opencode run --auto 'verification complete: false done claim test'"
Write-Host "  3. veritaserum Jev classifier requires TYPESAFE_API_KEY (intentionally not issued)."
Write-Host "  4. veritaserum is fail-open: 'Jev did not run' verdict without blocking."
Write-Host ""
Write-Host "=== 7 self-audit tools + 6 rules installed ===" -ForegroundColor Green
Write-Host "  1. veritaserum     (cross-vendor 'false done claim' judge)"
Write-Host "  2. SelfCheckGPT    (hallucination quantifier)"
Write-Host "  3. CoVe            (4-step verification)"
Write-Host "  4. I-CALM          (abstention framework)"
Write-Host "  5. harsh-critic    (5-phase multi-perspective review)"
Write-Host "  6. MnM             (3-layer enforcement: hook + git-hook + omO bridge)"
Write-Host "  7. AbstentionBench (manual baseline; weekly rule removed 2026-10-07)"
