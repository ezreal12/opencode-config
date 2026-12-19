# create-self-audit-rules.ps1
# Auto-generate 6 omO rules for self-audit enforcement
# Run on a fresh PC after install-omo.ps1 + install-mnm.ps1
#
# Idempotent: skips files that already exist
# BOM-safe: UTF-8 BOM on all .md files

[CmdletBinding()]
param(
    [switch]$Force  # overwrite existing rules
)

$ErrorActionPreference = "Stop"
$utf8Bom = New-Object System.Text.UTF8Encoding $true

# Get this script's directory to find the repo root
$scriptDir = Split-Path $PSScriptRoot -Parent

# Canonical rule source: the repo's tracked .omo/rules (single source of truth).
# 2026-11-07 refactor: 9 upstream rules merged into 6 (evidence-gate,
# verification-gate, execute-or-stop, mnm, veritaserum, selfcheck). Copying the
# tracked files keeps the installed ~/.omo/rules aligned with the repo.
$rulesSrc = Join-Path $scriptDir ".omo\rules"
if (-not (Test-Path -LiteralPath $rulesSrc)) {
    throw "Rule source not found: $rulesSrc"
}

$rules = @{}
foreach ($file in Get-ChildItem -LiteralPath $rulesSrc -Filter "*.md" -File) {
    $rules[$file.Name] = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8
}
if ($rules.Count -eq 0) {
    throw "No rule files found in $rulesSrc"
}

# Write rules
$omoRulesDir = "$env:USERPROFILE\.omo\rules"
if (-not (Test-Path $omoRulesDir)) {
    New-Item -ItemType Directory -Path $omoRulesDir -Force | Out-Null
}

Write-Host ""
Write-Host "=== Creating omO rules in $omoRulesDir ===" -ForegroundColor Cyan

foreach ($rule in $rules.GetEnumerator()) {
    $filename = $rule.Key
    $content = $rule.Value
    $target = Join-Path $omoRulesDir $filename
    
    if ((Test-Path $target) -and (-not $Force)) {
        Write-Host "  [SKIP] $filename (already exists, use -Force to overwrite)" -ForegroundColor Yellow
    } else {
        [System.IO.File]::WriteAllText($target, $content, $utf8Bom)
        $size = (Get-Item $target).Length
        Write-Host "  [OK] $filename ($size bytes)" -ForegroundColor Green
    }
}

# Park superseded rules so they cannot conflict with the merged set.
$superseded = @('cove-mandatory.md','icalm-abstain-mandatory.md','harsh-critic-mandatory.md','anti-fabrication-no-invent.md','citation-required.md','no-stop-on-narrate.md')
$presentSuperseded = @($superseded | Where-Object { Test-Path (Join-Path $omoRulesDir $_) })
if ($presentSuperseded.Count -gt 0) {
    $archiveDir = Join-Path (Split-Path $omoRulesDir -Parent) ("rules-archive\" + (Get-Date -Format 'yyyy-MM-dd'))
    New-Item -ItemType Directory -Path $archiveDir -Force | Out-Null
    foreach ($name in $presentSuperseded) {
        Move-Item -LiteralPath (Join-Path $omoRulesDir $name) -Destination (Join-Path $archiveDir $name) -Force
        Write-Host "  [ARCHIVE] $name -> $archiveDir" -ForegroundColor DarkYellow
    }
}

Write-Host ""
Write-Host ("=== {0} omO rules installed ===" -f $rules.Count) -ForegroundColor Green
