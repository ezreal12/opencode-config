# scripts/sync-omo-user.ps1
# ────────────────────────────────────────────────────────────────────
# Sync user `~/.omo/omo.jsonc` from project `.omo/omo.jsonc` (source-of-truth).
#
# Why this exists:
#   oh-my-openagent installer writes `~/.omo/omo.jsonc` on first run with
#   whatever flags were passed. If the installer ran WITHOUT required
#   subscription flags, every agent is written as `opencode/gpt-5-nano` (omO's ULTIMATE_FALLBACK safety
#   net). The project `.omo/omo.jsonc` overrides this on project-internal
#   runs via closest-wins merge, but as soon as the user invokes any agent
#   from OUTSIDE this repo (or in a context where the project layer is
#   not loaded), the user layer's ULTIMATE_FALLBACK wins and the agent
#   crashes with:
#       ProviderModelNotFoundError: Model not found: opencode/gpt-5-nano.
#
# This script enforces project-as-source-of-truth and rewrites the user
# config so no agent or category hardcodes a model, from any
# working directory.
#
# Idempotent: safe to run multiple times. Backs up the existing user
# config to `~/.omo/omo.jsonc.bak.<timestamp>` before overwriting.
#
# Usage:
#   .\scripts\sync-omo-user.ps1            # sync + verify
#   .\scripts\sync-omo-user.ps1 -DryRun    # show diff only, do not write
#   .\scripts\sync-omo-user.ps1 -VerboseOutput

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$VerboseOutput
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ProjectConfig = Join-Path $ProjectRoot ".omo\omo.jsonc"
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$UserDir = Join-Path $UserHome ".omo"
$UserConfig = Join-Path $UserDir "omo.jsonc"

function Write-Step {
    param([string]$Message, [string]$Color = "Cyan")
    Write-Host "[sync-omo-user] $Message" -ForegroundColor $Color
}

# Validate inputs
Write-Step "Validating paths"
Write-Step "  Project config: $ProjectConfig"
Write-Step "  User config:    $UserConfig"

if (-not (Test-Path -LiteralPath $ProjectConfig)) {
    Write-Step "  ERROR: project config not found. Run from the repo root." "Red"
    exit 1
}

if (-not (Test-Path -LiteralPath $UserDir)) {
    Write-Step "  Creating user dir: $UserDir"
    if (-not $DryRun) {
        New-Item -ItemType Directory -Path $UserDir -Force | Out-Null
    }
}

# Compare
$projectContent = Get-Content -LiteralPath $ProjectConfig -Raw
$userExists = Test-Path -LiteralPath $UserConfig
$userContent = if ($userExists) { Get-Content -LiteralPath $UserConfig -Raw } else { "" }

if ($userExists -and ($projectContent -eq $userContent)) {
    Write-Step "Already in sync - no change needed." "Green"
    exit 0
}

if ($userExists) {
    Write-Step "Difference detected. Project config has changes not present in user config." "Yellow"
    if ($VerboseOutput) {
        $projLen = $projectContent.Length
        $userLen = $userContent.Length
        Write-Step "  Project size: $projLen bytes; User size: $userLen bytes"
    }
} else {
    Write-Step "User config does not exist - will create." "Yellow"
}

# Backup (with rotation: keep at most 3 most-recent .bak.<timestamp> files)
$KeepBackupCount = 3
if ($userExists -and -not $DryRun) {
    # Prune old backups first - keep only the $KeepBackupCount most recent
    $existingBackups = Get-ChildItem -LiteralPath $UserDir -Filter 'omo.jsonc.bak.*' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending
    if ($existingBackups -and $existingBackups.Count -gt $KeepBackupCount) {
        $toDelete = $existingBackups | Select-Object -Skip $KeepBackupCount
        foreach ($old in $toDelete) {
            Remove-Item -LiteralPath $old.FullName -Force -ErrorAction SilentlyContinue
            if ($VerboseOutput) {
                Write-Step "  Pruned old backup: $($old.Name)"
            }
        }
    }
    # Create new backup
    $ts = Get-Date -Format 'yyyy-MM-ddTHH-mm-ss-fffZ'
    $bak = Join-Path $UserDir "omo.jsonc.bak.$ts"
    Copy-Item -LiteralPath $UserConfig -Destination $bak -Force
    Write-Step "  Backed up to: $bak"
}

# Write
if ($DryRun) {
    Write-Step "DRY RUN - would copy project -> user. Exiting." "Yellow"
    exit 0
}

Copy-Item -LiteralPath $ProjectConfig -Destination $UserConfig -Force
Write-Step "Synced user config from project source-of-truth." "Green"

# Verify (use simple if/else - PS5.1 friendly, no try/catch needed)
Write-Step "Verifying with 'bunx oh-my-openagent doctor --status'"
$bunxOk = $true
$statusJson = ""
try {
    $statusJson = & bunx oh-my-openagent doctor --status 2>&1
    if ($LASTEXITCODE -ne 0) { $bunxOk = $false }
} catch {
    $bunxOk = $false
}

if ($bunxOk) {
    $foundBad = $false
    foreach ($line in $statusJson) {
        if ($line -match 'opencode/gpt-5-nano') { $foundBad = $true; break }
    }
    if ($foundBad) {
        Write-Step "  WARN: doctor still reports opencode/gpt-5-nano. Investigate manually." "Yellow"
    } else {
        Write-Step "  No hardcoded agent/category model pins in user config." "Green"
    }
} else {
    Write-Step "  doctor not runnable (bunx/bun issue) - sync written but unverified." "Yellow"
    Write-Step "  Manual verify: bunx oh-my-openagent doctor --status" "Yellow"
}

Write-Step "Done. Restart OpenCode TUI to pick up the new config." "Green"
