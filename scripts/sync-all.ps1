# scripts/sync-all.ps1
# ────────────────────────────────────────────────────────────────────
# One-shot wrapper: sync BOTH global configs from project source-of-truth.
#
#   1. `~/.config/opencode/opencode.jsonc`  <-  project `opencode.jsonc`
#   2. `~/.omo/omo.jsonc`                   <-  project `.omo/omo.jsonc`
#
# Use this whenever the project config changes (new MCP, default_agent swap,
# omO override block addition, etc.) and you want those changes to apply
# in OTHER working directories too — not just inside this repo.
#
# Idempotent: safe to run multiple times. Backs up existing files with
# timestamped .bak.<ts> before overwriting.
#
# Usage:
#   .\scripts\sync-all.ps1            # sync both + verify
#   .\scripts\sync-all.ps1 -DryRun    # show what would happen, no writes

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$VerboseOutput
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ScriptDir = $PSScriptRoot

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  opencode-config global sync (one-shot)" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# 1) opencode.jsonc -> ~/.config/opencode/opencode.jsonc
Write-Host "[1/2] Syncing opencode.jsonc" -ForegroundColor Magenta
& "$ScriptDir\sync-global-config.ps1" @PSBoundParameters
if ($LASTEXITCODE -ne 0) {
    Write-Host "[sync-all] opencode.jsonc sync FAILED (exit $LASTEXITCODE)" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host ""

# 2) .omo/omo.jsonc -> ~/.omo/omo.jsonc
Write-Host "[2/2] Syncing .omo/omo.jsonc" -ForegroundColor Magenta
& "$ScriptDir\sync-omo-user.ps1" @PSBoundParameters
if ($LASTEXITCODE -ne 0) {
    Write-Host "[sync-all] .omo/omo.jsonc sync FAILED (exit $LASTEXITCODE)" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host ""
Write-Host "========================================" -ForegroundColor Green
Write-Host "  All global configs in sync" -ForegroundColor Green
Write-Host "  Restart OpenCode TUI to apply." -ForegroundColor Green
Write-Host "========================================" -ForegroundColor Green
