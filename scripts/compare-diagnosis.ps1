# scripts/compare-diagnosis.ps1
# ────────────────────────────────────────────────────────────────────
# Diff two diagnosis snapshots produced by diagnose-opencode-env.ps1.
#
# Why this exists:
#   On 2026-09-21, the same wrong diagnosis was repeated twice. The fix is
#   not to forbid repeating diagnoses — sometimes the second one is correct
#   and the first was wrong. The fix is to make any difference EXPLICIT so
#   a reader (or the next LLM session) can immediately see whether the
#   environment state changed or the agent simply re-affirmed its first
#   answer with new confidence.
#
# Usage:
#   .\scripts\compare-diagnosis.ps1 -Left prev.json -Right latest.json
#   .\scripts\compare-diagnosis.ps1                         # uses .opencode/state/diagnosis/{prev,latest}.json by default
#   .\scripts\compare-diagnosis.ps1 -Markdown               # single Markdown block suitable for pasting into a chat
#
# Exit codes:
#   0  - no structural diffs; values are identical
#   1  - one or more values changed (worth reading)
#   2  - schema_version mismatch (one snapshot is incompatible)
#   3  - file missing / parse error

[CmdletBinding()]
param(
    [string]$Left,
    [string]$Right,
    [switch]$Markdown
)

$ErrorActionPreference = "Stop"

$stateDir = Join-Path (Join-Path (Split-Path -Parent $PSScriptRoot) ".opencode") "state\diagnosis"
if (-not $Left)  { $Left  = Join-Path $stateDir "prev.json" }
if (-not $Right) { $Right = Join-Path $stateDir "latest.json" }

if (-not (Test-Path -LiteralPath $Left)) {
    Write-Error "Left snapshot not found: $Left"
    exit 3
}
if (-not (Test-Path -LiteralPath $Right)) {
    Write-Error "Right snapshot not found: $Right"
    exit 3
}

try {
    $leftObj  = Get-Content -LiteralPath $Left  -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
}
catch {
    Write-Error "Failed to parse $Left : $_"
    exit 3
}
try {
    $rightObj = Get-Content -LiteralPath $Right -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
}
catch {
    Write-Error "Failed to parse $Right : $_"
    exit 3
}

# Schema gate
if ($leftObj.schema_version -ne $rightObj.schema_version) {
    Write-Host "[schema_version] differs: left=$($leftObj.schema_version), right=$($rightObj.schema_version) — outputs are not directly comparable" -ForegroundColor Red
    exit 2
}

# Compare via (path, leftVal, rightVal) tuples for the keys that matter.
$diffs = @()
function Add-Diff {
    param([string]$Path, $L, $R)
    if (($null -ne $L) -or ($null -ne $R)) {
        if (-not ($L -eq $R)) {
            $script:diffs += [pscustomobject]@{ Path = $Path; Left = $L; Right = $R }
        }
    }
}

# High-impact keys (don't bother listing trivial `cwd` diffs unless asked)
Add-Diff "opencode_debug.ran"                       $leftObj.opencode_debug.ran                       $rightObj.opencode_debug.ran
Add-Diff "opencode_debug.plugins_loaded"            ($leftObj.opencode_debug.plugins_loaded  -join ",") ($rightObj.opencode_debug.plugins_loaded -join ",")
Add-Diff "opencode_debug.tools_task_enabled"        $leftObj.opencode_debug.tools_task_enabled         $rightObj.opencode_debug.tools_task_enabled
Add-Diff "opencode_debug.tools_teammate_enabled"    $leftObj.opencode_debug.tools_teammate_enabled     $rightObj.opencode_debug.tools_teammate_enabled
Add-Diff "opencode_debug.default_agent"             $leftObj.opencode_debug.default_agent              $rightObj.opencode_debug.default_agent
Add-Diff "opencode_debug.model"                     $leftObj.opencode_debug.model                      $rightObj.opencode_debug.model
Add-Diff "opencode_debug.permission_task_allow"     ($leftObj.opencode_debug.permission_task_allow -join ",") ($rightObj.opencode_debug.permission_task_allow -join ",")
Add-Diff "global_omo_config.team_mode_enabled"      $leftObj.global_omo_config.team_mode_enabled       $rightObj.global_omo_config.team_mode_enabled
Add-Diff "project_omo_config.exists"                $leftObj.project_omo_config.exists                 $rightObj.project_omo_config.exists
Add-Diff "team_spec.project_exists"                 $leftObj.team_spec.project_exists                  $rightObj.team_spec.project_exists
Add-Diff "team_spec.user_exists"                    $leftObj.team_spec.user_exists                     $rightObj.team_spec.user_exists

# Check-level diffs (treat checks as an array of {id, pass}; diff only id+pass)
$leftChecks  = @{}
$rightChecks = @{}
foreach ($c in $leftObj.checks)  { $leftChecks[$c.id]  = $c.pass }
foreach ($c in $rightObj.checks) { $rightChecks[$c.id] = $c.pass }
$allIds = @($leftChecks.Keys) + @($rightChecks.Keys) | Sort-Object -Unique
foreach ($id in $allIds) {
    $l = if ($leftChecks.ContainsKey($id))  { $leftChecks[$id] }  else { $null }
    $r = if ($rightChecks.ContainsKey($id)) { $rightChecks[$id] } else { $null }
    if ($l -ne $r) {
        $script:diffs += [pscustomobject]@{
            Path  = "check.$id"
            Left  = if ($l -eq $true) { "PASS" } elseif ($l -eq $false) { "FAIL" } else { "ABSENT" }
            Right = if ($r -eq $true) { "PASS" } elseif ($r -eq $false) { "FAIL" } else { "ABSENT" }
        }
    }
}

# Render
if ($Markdown) {
    Write-Host "| Field | Left | Right |"
    Write-Host "|---|---|---|"
    foreach ($d in $diffs) {
        Write-Host ("| {0} | {1} | {2} |" -f $d.Path, $d.Left, $d.Right)
    }
    if ($diffs.Count -eq 0) {
        Write-Host "(no differences)"
    }
    exit 0
}

if ($diffs.Count -eq 0) {
    Write-Host "No structural differences between the two snapshots." -ForegroundColor Green
    exit 0
}

Write-Host ""
Write-Host "Differences ($($diffs.Count)):" -ForegroundColor Yellow
Write-Host ""
foreach ($d in $diffs) {
    Write-Host ("  {0}" -f $d.Path) -ForegroundColor Cyan
    Write-Host ("    left = {0}"  -f ($d.Left  | Out-String).Trim())
    Write-Host ("    right = {0}" -f ($d.Right | Out-String).Trim())
}
Write-Host ""
exit 1
