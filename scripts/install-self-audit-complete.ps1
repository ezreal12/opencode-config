# install-self-audit-complete.ps1
# Master installer: orchestrates all 3 helper scripts + external repos
# Run on a fresh PC after install-omo.ps1 + install-mnm.ps1

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Force,
    [switch]$SkipExternal,
    [switch]$SkipOpencode
)

$ErrorActionPreference = "Stop"
$utf8Bom = New-Object System.Text.UTF8Encoding $true

$scriptDir = $PSScriptRoot

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  5-Layer Self-Audit Tools Installer" -ForegroundColor Cyan
Write-Host "  (omO + mnm + veritaserum + SelfCheckGPT + 8 rules + 3 skills + 2 plugins)" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan

# --- Step 0: detect opencode-config repo ---
$repoRoot = Split-Path $scriptDir -Parent
Write-Host ""
Write-Host "[0] opencode-config repo: $repoRoot" -ForegroundColor Cyan
if (-not (Test-Path (Join-Path $repoRoot "AGENTS.md"))) {
    Write-Host "  [FAIL] AGENTS.md not found in $repoRoot" -ForegroundColor Red
    Write-Host "         Run this from the opencode-config repo root." -ForegroundColor Red
    exit 1
}

# --- Step 1: prerequisite ---
Write-Host ""
Write-Host "[1] Prerequisites" -ForegroundColor Cyan
$prereqOk = $true
foreach ($cmd in @("node", "npm", "git", "python", "opencode")) {
    try {
        $v = & $cmd --version 2>$null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "  [OK] $cmd : $v" -ForegroundColor Green
        } else {
            throw "not found"
        }
    } catch {
        Write-Host "  [MISSING] $cmd" -ForegroundColor Red
        $prereqOk = $false
    }
}
if (-not $prereqOk) {
    Write-Host ""
    Write-Host "[FAIL] Missing prerequisites. Install Node.js 18+, npm 9+, git, Python 3.12+, OpenCode CLI" -ForegroundColor Red
    exit 1
}

# --- Step 2: omO + mnm prerequisite ---
Write-Host ""
Write-Host "[2] omO + mnm prerequisite check" -ForegroundColor Cyan
$omoInstalled = $false
$mnmInstalled = $false

$omoPkg = Get-ChildItem "$env:USERPROFILE\.config\opencode\node_modules\oh-my-openagent" -Directory -ErrorAction SilentlyContinue
if ($omoPkg) {
    Write-Host "  [OK] omO installed" -ForegroundColor Green
    $omoInstalled = $true
} else {
    Write-Host "  [MISSING] omO" -ForegroundColor Yellow
    Write-Host "           Run: .\scripts\install-omo.ps1" -ForegroundColor Yellow
}

$mnmSrc = "$env:USERPROFILE\.make-no-mistakes"
if (Test-Path $mnmSrc) {
    Write-Host "  [OK] mnm source installed" -ForegroundColor Green
    $mnmInstalled = $true
} else {
    Write-Host "  [MISSING] mnm source" -ForegroundColor Yellow
    Write-Host "           Run: .\scripts\install-mnm.ps1" -ForegroundColor Yellow
}

if (-not ($omoInstalled -and $mnmInstalled)) {
    Write-Host ""
    Write-Host "[WARN] omO + mnm prerequisite missing. Run install-omo.ps1 + install-mnm.ps1 first." -ForegroundColor Yellow
    Write-Host "       Continuing with self-audit-only installation (rules/skills/plugins can be created without omO)" -ForegroundColor Yellow
}

# --- Step 3: Create 6 omO rules ---
Write-Host ""
Write-Host "[3] Create 6 omO rules (L4 layer)" -ForegroundColor Cyan
& "$scriptDir\create-self-audit-rules.ps1" -Force:$Force

# --- Step 4: Create 3 SKILL.md ---
Write-Host ""
Write-Host "[4] Create 3 SKILL.md (L3 layer)" -ForegroundColor Cyan
& "$scriptDir\create-self-audit-skills.ps1" -Force:$Force

# --- Step 5: Create 2 OpenCode plugins ---
Write-Host ""
Write-Host "[5] Create 2 OpenCode plugins (L2 layer)" -ForegroundColor Cyan
& "$scriptDir\create-self-audit-plugins.ps1" -Force:$Force

# --- Step 6: External repos (L5 layer) ---
if (-not $SkipExternal) {
    Write-Host ""
    Write-Host "[6] External repos (L5 layer)" -ForegroundColor Cyan

    # veritaserum
    $veritaserumDir = "$env:USERPROFILE\.veritaserum"
    if (Test-Path $veritaserumDir) {
        Write-Host "  [OK] veritaserum already cloned: $veritaserumDir" -ForegroundColor Green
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
                Write-Host "  [OK] veritaserum installed" -ForegroundColor Green
            } else {
                Write-Host "  [FAIL] veritaserum clone failed" -ForegroundColor Red
            }
        }
    }

    # SelfCheckGPT
    $selfcheckPip = pip list 2>$null | Select-String "selfcheckgpt"
    if ($selfcheckPip) {
        Write-Host "  [OK] selfcheckgpt already installed: $($selfcheckPip.ToString().Trim())" -ForegroundColor Green
    } else {
        if ($DryRun) {
            Write-Host "  [DRYRUN] pip install selfcheckgpt" -ForegroundColor Magenta
        } else {
            Write-Host "  [INSTALL] selfcheckgpt..." -ForegroundColor Cyan
            pip install selfcheckgpt
            python -m spacy download en_core_web_sm 2>$null
        }
    }

    # AbstentionBench (manual, not auto)
    $abBenchDir = "$env:USERPROFILE\.abstention-bench"
    if (Test-Path $abBenchDir) {
        Write-Host "  [OK] AbstentionBench already cloned (manual install): $abBenchDir" -ForegroundColor Green
    } else {
        Write-Host "  [SKIP] AbstentionBench not auto-installed (intentional, 2026-10-07)" -ForegroundColor Yellow
        Write-Host "         To install manually:" -ForegroundColor Yellow
        Write-Host "           git clone https://github.com/facebookresearch/AbstentionBench $abBenchDir" -ForegroundColor Yellow
        Write-Host "           pip install -e $abBenchDir" -ForegroundColor Yellow
    }
} else {
    Write-Host ""
    Write-Host "[6] External repos SKIPPED (-SkipExternal)" -ForegroundColor Yellow
}

# --- Step 7: OpenCode jsonc plugin registration ---
if (-not $SkipOpencode) {
    Write-Host ""
    Write-Host "[7] OpenCode plugin registration" -ForegroundColor Cyan
    $ocConfig = "$env:USERPROFILE\.config\opencode\opencode.jsonc"
    if (Test-Path $ocConfig) {
        $content = Get-Content $ocConfig -Raw -Encoding UTF8
        $needsUpdate = $false
        $additions = @()

        if ($content -notmatch "veritaserum-stop\.ts") {
            $needsUpdate = $true
            $additions += "~/.config/opencode/plugins/veritaserum-stop.ts"
        }
        if ($content -notmatch "selfcheckgpt\.ts") {
            $needsUpdate = $true
            $additions += "~/.config/opencode/plugins/selfcheckgpt.ts"
        }

        if ($needsUpdate -and $additions.Count -gt 0) {
            Write-Host "  [WARN] opencode.jsonc needs manual plugin entry:" -ForegroundColor Yellow
            foreach ($a in $additions) {
                Write-Host "          Add to plugin[]: `"$a`"" -ForegroundColor Yellow
            }
            Write-Host "          See https://opencode.ai/docs/plugins/" -ForegroundColor Yellow
        } else {
            Write-Host "  [OK] opencode.jsonc already has self-audit plugins" -ForegroundColor Green
        }
    } else {
        Write-Host "  [WARN] opencode.jsonc not found" -ForegroundColor Yellow
    }
} else {
    Write-Host ""
    Write-Host "[7] OpenCode plugin registration SKIPPED (-SkipOpencode)" -ForegroundColor Yellow
}

# --- Final summary ---
Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  Installation Summary" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "  7 self-audit tools:"
Write-Host "    1. veritaserum     (cross-vendor 'false done claim' judge)"
Write-Host "    2. SelfCheckGPT    (hallucination quantifier)"
Write-Host "    3. CoVe            (4-step verification)"
Write-Host "    4. I-CALM          (abstention framework)"
Write-Host "    5. harsh-critic    (5-phase multi-perspective review)"
Write-Host "    6. MnM             (3-layer enforcement)"
Write-Host "    7. AbstentionBench (manual baseline; not auto-installed)"
Write-Host ""
Write-Host "  5 layers (3 omO bridge, 2 plugins, 3 skills, 8 rules, 2 external):"
Write-Host "    L1 CC bridge       - omO 5.1.10 + ~/.claude/settings.json"
Write-Host "    L2 OpenCode plugin - veritaserum-stop.ts + selfcheckgpt.ts"
Write-Host "    L3 SKILL.md        - cove-verify, icalm-abstain, harsh-critic"
Write-Host "    L4 omO rules       - 8 rules (auto-injected via alwaysApply)"
Write-Host "    L5 external repos  - veritaserum clone + selfcheckgpt pip"
Write-Host ""
Write-Host "=== NEXT STEPS ===" -ForegroundColor Yellow
Write-Host "  1. Add self-audit plugins to opencode.jsonc plugin[] array (if not done)" -ForegroundColor Yellow
Write-Host "  2. Set MINIMAX_API_KEY env var (Windows: [Environment]::SetEnvironmentVariable('MINIMAX_API_KEY', 'sk-cp-...', 'User'))" -ForegroundColor Yellow
Write-Host "  3. Restart OpenCode TUI to load new config + rules + skills + plugins" -ForegroundColor Yellow
Write-Host "  4. Smoke test: opencode run --auto 'verification complete: false done claim test'" -ForegroundColor Yellow
Write-Host "  5. veritaserum Jev classifier requires TYPESAFE_API_KEY (intentionally not issued)" -ForegroundColor Yellow
Write-Host "  6. veritaserum is fail-open: 'Jev did not run' verdict without blocking" -ForegroundColor Yellow
Write-Host ""
Write-Host "=== Installation complete ===" -ForegroundColor Green
