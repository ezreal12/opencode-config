param(
  [string]$ConfigRoot = "$env:USERPROFILE\.config\opencode",
  [string]$OmoRules   = "$env:USERPROFILE\.omo\rules"
)

# Measures the always-on rule context: instructions[] from opencode.jsonc,
# the global AGENTS.md, and every .omo/rules/*.md. Char counts are used because
# byte counts inflate Korean text; tokens are a rough estimate (chars / 3.5).

function Get-CharCount([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  return (Get-Content -LiteralPath $path -Raw -ErrorAction SilentlyContinue).Length
}

$rows = @()
$seen = @{}  # resolved paths already counted (AGENTS.md is listed in instructions[] AND measured below)

# 1) instructions[] — opencode.jsonc has comments, so parse with regex.
$jsonc = Join-Path $ConfigRoot 'opencode.jsonc'
$raw = Get-Content -LiteralPath $jsonc -Raw
$m = [regex]::Match($raw, '"instructions"\s*:\s*\[(?<body>[\s\S]*?)\]')
if (-not $m.Success) { throw "instructions[] not found in $jsonc" }
$entries = [regex]::Matches($m.Groups['body'].Value, '"([^"]+)"') | ForEach-Object { $_.Groups[1].Value }

foreach ($e in $entries) {
  $p = if ([System.IO.Path]::IsPathRooted($e)) { $e } else { Join-Path $ConfigRoot $e }
  if ($seen.ContainsKey($p)) { continue }
  $seen[$p] = $true
  $c = Get-CharCount $p
  if ($null -eq $c) { $rows += [pscustomobject]@{ Group='instructions'; File=$e; Chars=0; Missing=$true } }
  else { $rows += [pscustomobject]@{ Group='instructions'; File=$e; Chars=$c; Missing=$false } }
}

# 2) global AGENTS.md
$g = Join-Path $ConfigRoot 'AGENTS.md'
$c = Get-CharCount $g
if ($null -ne $c -and -not $seen.ContainsKey($g)) { $rows += [pscustomobject]@{ Group='global'; File='AGENTS.md'; Chars=$c; Missing=$false } }

# 3) omo rules
if (Test-Path -LiteralPath $OmoRules) {
  Get-ChildItem -LiteralPath $OmoRules -Filter *.md -File | ForEach-Object {
    $rows += [pscustomobject]@{ Group='omo-rules'; File=$_.Name; Chars=(Get-Content -LiteralPath $_.FullName -Raw).Length; Missing=$false }
  }
}

$rows | Sort-Object Group, @{Expression='Chars';Descending=$true} | Format-Table -AutoSize

$total = ($rows | Measure-Object -Property Chars -Sum).Sum
$missing = ($rows | Where-Object Missing).Count
Write-Output ""
Write-Output ("TOTAL_CHARS   = {0}" -f $total)
Write-Output ("EST_TOKENS    = {0:N0}  (chars / 3.5, rough)" -f ($total / 3.5))
Write-Output ("FILES         = {0}" -f $rows.Count)
Write-Output ("MISSING_REFS  = {0}" -f $missing)
